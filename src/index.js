// Line, the comment server for stevehoang.com, as a Cloudflare Worker with D1. It answers the API
// Waline's client and the admin app call, in Waline's formats, and serves the admin app.
import admin from '../admin/dist/admin.json';

import { exportDb, get2fa, getToken, post2fa, postToken, putUser, register, resetPassword, verify } from './account.js';
import { verifyToken } from './auth.js';
import { deleteComment, getComments, postComment, putComment } from './comment.js';
import { SECURE_DOMAINS, settings as settingsOf } from './config.js';
import { createDb } from './db.js';
import { Answer, HttpError, JSON_TYPE, forMethod, json, text } from './http.js';
import { hubSummary } from './hub.js';
import { createLimits } from './limits.js';
import { handlePasskey, passkeyPath } from './passkey.js';
import { createPasskeyStore } from './passkey-store.js';
import { bodyOf, queryOf, signedInUser, userAvatar } from './request.js';
import { USER_ID, decode, guard } from './ui.js';

const LOGIN_LIMIT = 10;
const LOGIN_WINDOW = 15 * 60 * 1000;
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const CORS_METHODS = 'GET,HEAD,PUT,POST,DELETE,PATCH';

// Waline's REST controllers: an action per method (POST ?method=put is PUT); a missing one is Waline's 404.
const CONTROLLERS = {
  comment: { get: getComments, post: postComment, put: (ctx) => putComment(ctx, commentId(ctx)), delete: (ctx) => deleteComment(ctx, commentId(ctx)) },
  token: { get: getToken, post: postToken },
  'token/2fa': { get: get2fa, post: post2fa },
  user: { post: register, put: (ctx) => putUser(ctx, ctx.id) },
  'user/password': { put: resetPassword },
  db: { get: exportDb },
  verification: { get: verify, checks: false },
};
const NESTED = ['user/password', 'token/2fa'];

function commentId(ctx) {
  return /^\d+$/u.test(ctx.id) ? Number(ctx.id) : null;
}

/** Waline's getId(): ?id=, else the last path segment when it looks like an id. */
function idOf(query, path, resource) {
  const { id } = query;

  if (typeof id === 'string' && id) return id;

  const last = decode(path.split('/').pop()) ?? '';

  return last !== resource.split('/').pop() && USER_ID.test(last) ? last : '';
}

const clientIp = (request) => request.headers.get('cf-connecting-ip') || request.headers.get('x-real-ip') || '';

/** Where the request came from, for the administrator: region, city and network, as Waline's ip2region showed. */
function regionOf(request) {
  const cf = request.cf || {};

  return [...new Set([cf.region || cf.country, cf.city, cf.asOrganization].filter(Boolean))].join(' ');
}

/** Waline's SECURE_DOMAINS check: the Referer's host, or else the Origin's, must be the blog's or this server's. */
function referrerAllowed(request) {
  const allowed = [...SECURE_DOMAINS, 'localhost', '127.0.0.1'];
  let checking = '';
  const referer = request.headers.get('referer');

  if (referer) {
    try {
      checking = new URL(referer).hostname;
    } catch {
      checking = '';
    }
  }
  if (!checking) {
    const origin = request.headers.get('origin') || '';

    try {
      checking = origin ? new URL(origin).hostname : '';
    } catch {
      checking = origin;
    }
  }

  return allowed.includes(checking);
}

/** @koa/cors as Waline used it: the request's Origin echoed, preflights answered 204. */
function cors(request, response) {
  const origin = request.headers.get('origin');
  const headers = new Headers(response.headers);

  headers.append('vary', 'Origin');
  if (origin) headers.set('access-control-allow-origin', origin);

  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function preflight(request) {
  const headers = new Headers({ vary: 'Origin', 'access-control-allow-origin': request.headers.get('origin'), 'access-control-allow-methods': CORS_METHODS });
  const asked = request.headers.get('access-control-request-headers');

  if (asked) headers.set('access-control-allow-headers', asked);

  return new Response(null, { status: 204, headers });
}

function answer(result) {
  if (result instanceof Response) return result;
  if (result instanceof Answer) return json(200, result.body);

  return text(404, 'Not Found');
}

function failure(err) {
  if (err instanceof Answer) return json(200, err.body);
  if (err instanceof HttpError) return json(err.status, { errno: err.status, errmsg: err.message });

  console.error(err);

  return json(500, { errno: 500, errmsg: 'Internal Server Error' });
}

/** The API controller for a path under /api, as Waline's router read it, with what follows it. */
function route(path) {
  let rest = path.slice(4);

  if (rest.endsWith('.html')) rest = rest.slice(0, -5);
  rest = rest.replace(/^\/|\/$/gu, '').replace(/\/{2,}/gu, '/');

  const name = NESTED.find((item) => rest === item || rest.startsWith(`${item}/`)) ?? rest.split('/')[0];

  return Object.hasOwn(CONTROLLERS, name) ? name : null;
}

async function api(ctx, name) {
  const { request } = ctx;
  const controller = CONTROLLERS[name];
  const action = ((request.method === 'POST' && ctx.url.searchParams.get('method')) || request.method).toLowerCase();
  const handler = Object.hasOwn(controller, action) && action !== 'checks' ? controller[action] : null;

  if (controller.checks !== false) {
    if (!referrerAllowed(request)) throw new HttpError(403);
    Object.assign(ctx, await signedInUser(ctx));
  }
  if (!handler) return text(404, 'Not Found');

  ctx.body = await bodyOf(request);
  ctx.id = idOf(ctx.query, ctx.path, name);

  return answer(await handler(ctx));
}

/** POST /api/token: ten failed sign-ins from one address in 15 minutes lock it out until the window ends. */
async function signIn(ctx, run) {
  const key = `login:${ctx.ip}`;
  const live = await ctx.limits.peek(key);

  if (live && live.count >= LOGIN_LIMIT) {
    const wait = Math.max(1, Math.ceil((live.reset - Date.now()) / 1000));

    return new Response(JSON.stringify({ errno: 429, errmsg: 'Too many sign-in attempts. Wait a few minutes and try again.' }), {
      status: 429,
      headers: { 'content-type': JSON_TYPE, 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'retry-after': String(wait) },
    });
  }

  const response = await run();
  let errno;

  try {
    ({ errno } = await response.clone().json());
  } catch {
    return response;
  }

  if (errno === 0) await ctx.limits.clear(key);
  else await ctx.limits.hit(key, LOGIN_WINDOW);

  return response;
}

async function handle(request, env, context) {
  const url = new URL(request.url);
  const settings = settingsOf(env);
  // A reader's GET (no sign-in) may be answered by the D1 replica nearest them; a write in it still goes to the primary.
  // Signed-in requests read the primary, so the administrator always sees the latest.
  const reader = READS.has(request.method) && !request.headers.has('authorization') && !url.searchParams.has('state');
  const db = createDb(reader && env.DB.withSession ? env.DB.withSession('first-unconstrained') : env.DB);
  const ctx = {
    request,
    env,
    settings,
    db,
    url,
    adminHash: admin.hash,
    rawPath: url.pathname,
    path: decode(url.pathname) ?? url.pathname,
    query: queryOf(url.searchParams),
    ip: clientIp(request),
    region: regionOf(request),
    lang: url.searchParams.get('lang') || '',
    user: {},
    token: '',
    body: {},
    limits: createLimits(env.DB),
    background: (run) => context.waitUntil(Promise.resolve().then(run).catch((err) => console.error('[background]', err))),
  };

  ctx.passkeys = createPasskeyStore(env.DB);
  ctx.userAvatar = (user) => userAvatar(ctx, user);

  const signedIn = () => verifyToken(url.searchParams.get('state') || (request.headers.get('authorization') || '').replace(/^Bearer /u, ''), settings.jwtKey);
  const guarded = guard(ctx, signedIn);

  if (guarded) return guarded;

  const passkey = passkeyPath(url.pathname);

  if (passkey) return handlePasskey(ctx, passkey);

  const lower = ctx.path.toLowerCase();
  const name = lower === '/api' || lower.startsWith('/api/') ? route(ctx.path) : null;
  const origin = request.headers.get('origin');

  if (request.method === 'OPTIONS' && origin && request.headers.get('access-control-request-method')) return preflight(request);

  let response;

  try {
    if (!name) response = text(404, 'Not Found');
    else if (name === 'token' && request.method === 'POST' && (url.searchParams.get('method') || 'post').toLowerCase() === 'post') response = await signIn(ctx, () => api(ctx, name).catch(failure));
    else response = await api(ctx, name);
  } catch (err) {
    response = failure(err);
  }

  return cors(request, response);
}

export default {
  async fetch(request, env, context) {
    if (new URL(request.url).pathname === '/api/hub/summary') return hubSummary(request, env);
    const response = forMethod(request, await handle(request, env, context));

    // Requests that write (sign-ins, passkey challenges, comments) also clear expired sign-in counters and used
    // passkey challenges from wl_Limits, after the answer: no cron trigger needed.
    if (!READS.has(request.method) && env.DB) {
      context.waitUntil(createLimits(env.DB).sweep().catch((err) => console.error('[sweep]', err)));
    }

    return response;
  },
};
