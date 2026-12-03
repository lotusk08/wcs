// The admin app (its page and bundle), the old /ui addresses, and the guards that refuse what this server does not
// offer before a request reaches the API.
import crypto from 'node:crypto';

import { JSON_TYPE, text } from './http.js';
import { passkeyPath } from './passkey.js';

const UI_ROUTE = /^\/(?:login|forgot|profile|migration|thread)?\/?$/u;
const REGISTER_ROUTE = /^\/register\/?$/u;
const NESTED = ['user/password', 'token/2fa', 'comment/rss'];
const PRIVATE_COMMENTS = new Set(['count', 'recent']);
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const USER_ID = /^(?:[a-z0-9]+(?:,[a-z0-9]+)*,?)?$/iu;
const SEGMENT_LIMIT = 16;
const INDEX = ['', 'index', 'rest'];
const UNSAFE = /[<>&\u2028\u2029]/gu;
const UNSAFE_MAP = { '<': '\\u003c', '>': '\\u003e', '&': '\\u0026', '\u2028': '\\u2028', '\u2029': '\\u2029' };
const HTML_MAP = { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;', '\u2028': '&#8232;', '\u2029': '&#8233;' };

const JSON_HEADERS = { 'content-type': JSON_TYPE, 'cache-control': 'no-store', 'access-control-allow-origin': '*' };

const CAPTCHA_ORIGINS = ['https://recaptcha.net', 'https://www.recaptcha.net', 'https://www.google.com', 'https://www.gstatic.com', 'https://challenges.cloudflare.com'];
const CAPTCHA_FRAMES = ['https://www.recaptcha.net', 'https://www.google.com', 'https://challenges.cloudflare.com'];

const SHELL_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-cache',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
};

const script = (value) => (value === undefined ? 'undefined' : JSON.stringify(value).replace(UNSAFE, (c) => UNSAFE_MAP[c]));
const html = (value) => String(value).replace(/[<>&"'\u2028\u2029]/gu, (c) => HTML_MAP[c]);

export const decode = (path) => {
  try {
    return decodeURIComponent(path);
  } catch {
    return null;
  }
};

let bundle = { source: undefined, value: null };

/** The admin bundle, with a short hash of it for the page's script URL and the ETag; null when it was not built. */
function adminBundle(source) {
  if (bundle.source !== source) {
    const hash = source ? crypto.createHash('sha256').update(source).digest('hex').slice(0, 12) : '';

    bundle = { source, value: source ? { body: source, hash, etag: `"${hash}"` } : null };
  }

  return bundle.value;
}

/** The controllers Waline would have routed `path` to, read every way its router could read it. */
function walineControllers(rawPath, path) {
  const found = new Set();
  const add = (start, fold) => {
    let rest = fold ? start.toLowerCase() : start;

    if (rest.startsWith('/api')) rest = rest.slice(4);
    if (rest.endsWith('.html')) rest = rest.slice(0, -5);
    rest = rest.replace(/^\/|\/$/gu, '').replace(/\/{2,}/gu, '/');

    found.add(NESTED.find((name) => rest === name || rest.startsWith(`${name}/`)) ?? rest.split('/')[0]);
  };

  add(path, true);
  add(path.replace(/\/{2,}/gu, '/'), true);
  add(rawPath, false);

  return found;
}

function targetId(last, params) {
  const ids = params.getAll('id');

  if (ids.length === 1 && ids[0]) return ids[0];

  return last !== 'user' && USER_ID.test(last) ? last : '';
}

function csp(nonce) {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' ${CAPTCHA_ORIGINS.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    'img-src * data: blob:',
    "font-src 'self' https://stevehoang.com data:",
    `connect-src 'self' ${CAPTCHA_ORIGINS.join(' ')}`,
    `frame-src ${CAPTCHA_FRAMES.join(' ')}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

function shell(ctx) {
  const { settings } = ctx;
  const name = settings.siteName || 'Steve Hoang';
  const title = /^comments\b/iu.test(name) ? name : `Comments · ${name}`;
  const loaded = adminBundle(ctx.bundle);
  const src = loaded ? `/admin.js?v=${loaded.hash}` : '/admin.js';
  const nonce = crypto.randomBytes(16).toString('base64');
  const globals = {
    SITE_URL: settings.siteUrl,
    SITE_NAME: name,
    recaptchaV3Key: ctx.env.RECAPTCHA_V3_KEY || undefined,
    turnstileKey: ctx.env.TURNSTILE_KEY || undefined,
    serverURL: `${ctx.url.origin}/api/`,
    AVATAR_PROXY: settings.avatarProxy || undefined,
  };
  const lines = Object.entries(globals).map(([key, value]) => `      window.${key} = ${script(value)};`);

  return new Response(
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex, nofollow">
    <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
    <meta name="theme-color" content="#1b1b1e" media="(prefers-color-scheme: dark)">
    <title>${html(title)}</title>
    <link rel="icon" href="https://stevehoang.com/favicon.ico">
    <script nonce="${nonce}">
${lines.join('\n')}
    </script>
    <script type="module" src="${src}"></script>
  </head>
  <body></body>
</html>
`,
    { status: 200, headers: { ...SHELL_HEADERS, 'content-security-policy': csp(nonce) } },
  );
}

function asset(request, params, source) {
  const loaded = adminBundle(source);

  if (!loaded) return text(503, 'Admin bundle is not built.\n', { 'cache-control': 'no-store' });

  const headers = {
    'content-type': 'text/javascript; charset=utf-8',
    'cache-control': params.get('v') === loaded.hash ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
    etag: loaded.etag,
    'x-content-type-options': 'nosniff',
  };
  const match = (request.headers.get('if-none-match') || '')
    .split(',')
    .some((tag) => tag.trim().replace(/^W\//u, '') === loaded.etag || tag.trim() === '*');

  return new Response(match ? null : loaded.body, { status: match ? 304 : 200, headers });
}

function redirect(path, query) {
  const target = path
    .slice(3)
    .replace(/\\/gu, '/')
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
  const location = `/${target}${path.endsWith('/') && target ? '/' : ''}${query ? `?${query}` : ''}`;

  return new Response(null, { status: 301, headers: { location, 'cache-control': 'public, max-age=3600' } });
}

const refuse = (status, errmsg, headers = {}) => new Response(JSON.stringify({ errno: status, errmsg }), { status, headers: { ...JSON_HEADERS, ...headers } });

/**
 * What answers before the API: the guards, the admin's pages and bundle, the /ui redirects. Answers a Response, or
 * null to let the request through. `ctx` has request, url, rawPath, env, settings and bundle (the admin bundle's
 * text); `signedIn()` answers the token's user id ('' for none).
 */
export function guard(ctx, signedIn) {
  const { request, url, rawPath } = ctx;
  const query = url.search.slice(1);
  const path = decode(rawPath);
  const last = path === null ? null : decode(rawPath.split('/').pop());

  if (path === null || last === null || path.replace(/\\/gu, '/').split('/').includes('..')) return text(404, 'Not found.\n');
  if (last.length > SEGMENT_LIMIT && !USER_ID.test(last) && !passkeyPath(rawPath)) return text(404, 'Not found.\n');

  const controllers = walineControllers(rawPath, path);
  const params = url.searchParams;
  const { method } = request;
  const action = ((method === 'POST' && params.get('method')) || method).toLowerCase();

  if (controllers.has('oauth')) return refuse(404, 'Social login is disabled.');
  if (controllers.has('article')) return refuse(404, 'Page views and reactions are disabled.');
  if (controllers.has('comment/rss')) return refuse(404, 'The comment feed is disabled.');
  if (controllers.has('verification') && !ctx.settings.allowRegister) return refuse(403, 'Registration is closed.');
  if (controllers.has('db') && !READS.has(method)) return refuse(403, 'Import is disabled: the database can only be exported.');

  if (controllers.has('comment') && action === 'get' && PRIVATE_COMMENTS.has(params.get('type')) && !signedIn()) return refuse(401, 'Sign in first.');

  if (controllers.has('user')) {
    if (method === 'POST' && !ctx.settings.allowRegister) return refuse(403, 'Registration is closed.');
    if (action === 'get' || action === 'head') return refuse(404, 'The user list is disabled.');

    const id = action === 'put' ? targetId(last, params) : '';

    if (action === 'delete' || (id && id !== signedIn())) return refuse(403, 'Only your own account can be changed.');
  }

  const legacy = path === '/ui' || path.startsWith('/ui/') || path.startsWith('/ui\\');

  if (legacy || rawPath.startsWith('/ui')) {
    if (!legacy) return text(404, 'Not found.\n');
    if (method === 'GET' || method === 'HEAD') return redirect(path, query);

    return text(405, 'Method not allowed.\n', { allow: 'GET, HEAD' });
  }

  if (method === 'GET' || method === 'HEAD') {
    if (path === '/admin.js') return asset(request, params, ctx.bundle);
    if (REGISTER_ROUTE.test(path)) return new Response(null, { status: 302, headers: { location: `/login${query ? `?${query}` : ''}`, 'cache-control': 'no-cache' } });
    if (UI_ROUTE.test(path)) return shell(ctx);
    if (path === '/robots.txt') return text(200, 'User-agent: *\nDisallow: /\n', { 'cache-control': 'public, max-age=86400' });
  }

  if (!passkeyPath(rawPath) && INDEX.some((name) => controllers.has(name))) return text(404, 'Not found.\n');

  return null;
}
