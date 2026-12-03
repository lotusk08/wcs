// The Worker's modules on their own, in Node: the guards and the admin page (src/ui.js), avatars, sign-in
// primitives, parameter checks, the user-agent reading and comment rendering. test/worker.test.js runs the Worker.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, test } from 'node:test';

import jwt from 'jsonwebtoken';
import phpass from 'phpass';
import speakeasy from 'speakeasy';

import { checkPassword, hashPassword, newTotpSecret, signToken, verifyToken, verifyTotp } from '../src/auth.js';
import { CAT, createAvatar, proxied, withDefault } from '../src/avatar.js';
import { settings } from '../src/config.js';
import { datetime, inList, timeOf, where } from '../src/db.js';
import { Answer, fail, forMethod, success } from '../src/http.js';
import { render } from '../src/markdown.js';
import { createChallenges, passkeyPath } from '../src/passkey.js';
import { checkRules, isEmail, isEmpty, queryOf } from '../src/request.js';
import { render as template } from '../src/template.js';
import { userAgent } from '../src/ua.js';
import { guard } from '../src/ui.js';

const KEY = 'test-jwt-key';
const BUNDLE = 'console.log("admin");\n';
const tokenFor = (id, key = KEY) => jwt.sign(String(id), key);

/** What src/index.js hands guard(): the request, its URL, the raw path and settings; null means it passes. */
async function call({ method = 'GET', path = '/', headers = {}, env = {}, bundle = BUNDLE, origin = 'https://line.stevehoang.com' } = {}) {
  const request = new Request(`${origin}${path}`, { method, headers });
  const url = new URL(request.url);
  const ctx = { request, url, rawPath: url.pathname, env, settings: settings({ JWT_TOKEN: KEY, ...env }), bundle };
  const signedIn = () => verifyToken(url.searchParams.get('state') || (request.headers.get('authorization') || '').replace(/^Bearer /u, ''), KEY);
  const response = guard(ctx, signedIn);

  if (!response) return null;

  const answered = forMethod(request, response);

  return { status: answered.status, headers: answered.headers, body: await answered.text() };
}

const passes = async (options) => assert.equal(await call(options), null, `${options.method || 'GET'} ${options.path}`);

async function refused(options, status, errmsg) {
  const res = await call(options);
  const label = `${options.method || 'GET'} ${options.path}`;

  assert.ok(res, label);
  assert.equal(res.status, status, label);
  if (errmsg !== undefined && options.method !== 'HEAD') assert.deepEqual(JSON.parse(res.body), { errno: status, errmsg }, label);
}

const globalOf = (body, key) => {
  const line = body.split('\n').find((l) => l.trim().startsWith(`window.${key} =`));

  return line && new Function(`return ${line.split(' = ').slice(1).join(' = ').replace(/;\s*$/u, '')}`)();
};
const globalNames = (body) => [...body.matchAll(/^\s*window\.(\w+) = /gmu)].map((m) => m[1]);
const hashOf = (body) => body.match(/admin\.js\?v=([0-9a-f]+)/u)?.[1];
const policyOf = (res) =>
  Object.fromEntries(
    res.headers
      .get('content-security-policy')
      .split(';')
      .map((part) => {
        const [key, ...values] = part.trim().split(/\s+/u);

        return [key, values];
      }),
  );

describe('admin pages', () => {
  for (const route of ['/', '/login', '/forgot', '/profile', '/migration', '/thread']) {
    for (const path of new Set([route, `${route}/`.replace('//', '/'), `${route}?token=abc&x=1`])) {
      test(`GET ${path} serves the page`, async () => {
        const res = await call({ path });

        assert.equal(res.status, 200);
        for (const [name, value] of Object.entries({
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'strict-origin-when-cross-origin',
          'x-frame-options': 'DENY',
          'cross-origin-opener-policy': 'same-origin',
        })) {
          assert.equal(res.headers.get(name), value, name);
        }
        assert.match(res.body, /^<!doctype html>/u);
        assert.match(res.body, /<meta name="robots" content="noindex, nofollow">/u);
        assert.match(res.body, /<title>Comments · Steve Hoang<\/title>/u);
        assert.match(res.body, /<script type="module" src="\/admin\.js\?v=[0-9a-f]{12}"><\/script>/u);
        assert.deepEqual(globalNames(res.body), ['SITE_URL', 'SITE_NAME', 'recaptchaV3Key', 'turnstileKey', 'serverURL', 'AVATAR_PROXY']);
        assert.equal(globalOf(res.body, 'SITE_URL'), 'https://stevehoang.com');
        assert.equal(globalOf(res.body, 'SITE_NAME'), 'Steve Hoang');
        assert.equal(globalOf(res.body, 'serverURL'), 'https://line.stevehoang.com/api/');
        assert.equal(globalOf(res.body, 'recaptchaV3Key'), undefined);
        assert.equal(globalOf(res.body, 'AVATAR_PROXY'), undefined);
      });
    }
  }

  test('a thread link with any post path in it serves the page without echoing it', async () => {
    for (const path of [`/thread?path=${encodeURIComponent('/posts/xin-chào/')}&focus=42`, `/thread/?path=${encodeURIComponent('https://evil.com/phish')}`, '/thread?path=%2Fposts%2F%3Cscript%3E%2F']) {
      const res = await call({ path });

      assert.equal(res.status, 200, path);
      assert.doesNotMatch(res.body, /<script>|evil\.com/u);
    }
  });

  test('HEAD answers the headers only', async () => {
    const res = await call({ method: 'HEAD', path: '/thread?path=%2Fx%2F' });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(res.body, '');
  });

  test('look-alike pages, other methods and nested paths pass on (to a 404)', async () => {
    for (const path of ['/thread/x', '/threads', '/THREAD', '/thread.json', '/loginx', '/login/extra', '/favicon.ico', '/LOGIN']) await passes({ path });
    for (const path of ['/thread?path=%2Fx', '/login']) await passes({ method: 'POST', path });
  });

  test('the serverURL is the origin the page was asked on', async () => {
    for (const origin of ['https://line.stevehoang.com', 'http://localhost:8360', 'https://line-preview.example.workers.dev']) {
      assert.equal(globalOf((await call({ origin })).body, 'serverURL'), `${origin}/api/`);
    }
    const res = await call({ env: { SERVER_URL: 'https://comments.example/' } });

    assert.equal(globalOf(res.body, 'serverURL'), 'https://line.stevehoang.com/api/');
    assert.ok(!res.headers.get('content-security-policy').includes('comments.example'));
  });

  test('hostile values are escaped', async () => {
    const evil = '</script><script>alert(1)</script>&  "\'';
    const res = await call({ env: { SITE_NAME: evil, RECAPTCHA_V3_KEY: evil, TURNSTILE_KEY: 'tk', AVATAR_PROXY: 'https://p.example/?a=<b>' } });

    assert.equal(res.body.match(/<script\b/gu).length, 2);
    assert.ok(!res.body.includes('<script>alert'));
    assert.ok(!res.body.includes('<b>'));
    assert.ok(!res.body.includes(' '));
    assert.ok(!res.body.includes(' '));
    assert.match(res.body, /<title>Comments · &lt;\/script&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;&amp;/u);
    assert.equal(globalOf(res.body, 'SITE_NAME'), evil);
    assert.equal(globalOf(res.body, 'recaptchaV3Key'), evil);
    assert.equal(globalOf(res.body, 'turnstileKey'), 'tk');
    assert.equal(globalOf(res.body, 'AVATAR_PROXY'), 'https://p.example/?a=<b>');
  });

  test('AVATAR_PROXY reaches the page unless it is off', async () => {
    for (const [value, want] of [[' https://avatar.example/proxy ', 'https://avatar.example/proxy'], ['false', undefined], ['FALSE', undefined], ['0', undefined], ['', undefined]]) {
      assert.equal(globalOf((await call({ env: { AVATAR_PROXY: value } })).body, 'AVATAR_PROXY'), want, JSON.stringify(value));
    }
  });

  test('a site name that already says Comments is not prefixed again', async () => {
    for (const [name, title] of [['Comments · Steve Hoang', 'Comments · Steve Hoang'], ['comments', 'comments'], ['Commentsville', 'Comments · Commentsville']]) {
      const res = await call({ env: { SITE_NAME: name } });

      assert.ok(res.body.includes(`<title>${title}</title>`), name);
      assert.equal(globalOf(res.body, 'SITE_NAME'), name);
    }
  });

  test('the page carries a per-request nonce and a strict policy', async () => {
    const [a, b] = await Promise.all([call(), call()]);
    const nonces = [a, b].map((res) => {
      const nonce = res.body.match(/<script nonce="([^"]+)">/u)?.[1];

      assert.ok(nonce);
      assert.ok(policyOf(res)['script-src'].includes(`'nonce-${nonce}'`));

      return nonce;
    });
    const policy = policyOf(a);

    assert.notEqual(nonces[0], nonces[1]);
    assert.deepEqual(policy['default-src'], ["'self'"]);
    assert.deepEqual(policy['object-src'], ["'none'"]);
    assert.deepEqual(policy['base-uri'], ["'none'"]);
    assert.deepEqual(policy['frame-ancestors'], ["'none'"]);
    assert.ok(!policy['script-src'].includes("'unsafe-inline'"));
    assert.deepEqual(policy['connect-src'], ["'self'", 'https://recaptcha.net', 'https://www.recaptcha.net', 'https://www.google.com', 'https://www.gstatic.com', 'https://challenges.cloudflare.com']);
  });

  test('GET /register redirects to /login with the query', async () => {
    for (const [path, location] of [['/register', '/login'], ['/register/', '/login'], ['/register?redirect=%2Fuser', '/login?redirect=%2Fuser']]) {
      const res = await call({ path });

      assert.equal(res.status, 302, path);
      assert.equal(res.headers.get('location'), location, path);
    }
  });

  test('robots.txt keeps the server out of search engines', async () => {
    const res = await call({ path: '/robots.txt' });

    assert.equal(res.status, 200);
    assert.equal(res.body, 'User-agent: *\nDisallow: /\n');
  });
});

describe('admin bundle', () => {
  test('a matching hash is cached for good, anything else briefly', async () => {
    const hash = hashOf((await call()).body);
    const res = await call({ path: `/admin.js?v=${hash}` });

    assert.equal(res.status, 200);
    assert.equal(res.body, BUNDLE);
    assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(res.headers.get('etag'), `"${hash}"`);
    assert.equal(res.headers.get('content-security-policy'), null);
    for (const path of ['/admin.js', '/admin.js?v=stale']) assert.equal((await call({ path })).headers.get('cache-control'), 'public, max-age=300');
  });

  test('If-None-Match answers 304', async () => {
    const etag = (await call({ path: '/admin.js' })).headers.get('etag');

    for (const tag of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
      const res = await call({ path: '/admin.js', headers: { 'if-none-match': tag } });

      assert.equal(res.status, 304, tag);
      assert.equal(res.body, '');
      assert.equal(res.headers.get('etag'), etag);
    }
    assert.equal((await call({ path: '/admin.js', headers: { 'if-none-match': '"nope"' } })).status, 200);
  });

  test('HEAD has no body', async () => {
    const res = await call({ method: 'HEAD', path: '/admin.js' });

    assert.equal(res.status, 200);
    assert.equal(res.body, '');
  });

  test('without a built bundle /admin.js is 503 and the page still renders', async () => {
    const res = await call({ path: '/admin.js', bundle: '' });

    assert.equal(res.status, 503);
    assert.match(res.headers.get('content-type'), /^text\/plain/u);

    const page = await call({ bundle: '' });

    assert.equal(page.status, 200);
    assert.match(page.body, /src="\/admin\.js"/u);
  });
});

describe('paths', () => {
  test('/ui redirects to the page it was', async () => {
    const cases = {
      '/ui': '/',
      '/ui/': '/',
      '/ui/login': '/login',
      '/ui/profile?token=x': '/profile?token=x',
      '/ui/thread?path=%2Fposts%2Fx%2F&focus=1': '/thread?path=%2Fposts%2Fx%2F&focus=1',
      '/ui/profile/?token=x&a=%20b': '/profile/?token=x&a=%20b',
      '/ui//evil.com': '/evil.com',
      '/ui///evil.com/path': '/evil.com/path',
      '/ui/%2F%2Fevil.com': '/evil.com',
      '/ui/%5C%5Cevil.com': '/evil.com',
      '/ui/%09/evil.com': '/%09/evil.com',
      '/ui/user?page=2': '/user?page=2',
    };

    for (const [from, to] of Object.entries(cases)) {
      for (const method of ['GET', 'HEAD']) {
        const res = await call({ method, path: from });

        assert.equal(res.status, 301, `${method} ${from}`);
        assert.equal(res.headers.get('location'), to, `${method} ${from}`);
        assert.equal(new URL(to, 'https://line.stevehoang.com').host, 'line.stevehoang.com');
      }
    }
  });

  test('/ui refuses other methods; /uix and the like are 404', async () => {
    for (const path of ['/ui', '/ui/', '/ui/login', '/ui/profile?token=x', '/ui//evil.com']) {
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
        const res = await call({ method, path });

        assert.equal(res.status, 405, `${method} ${path}`);
        assert.equal(res.headers.get('allow'), 'GET, HEAD');
      }
    }
    for (const path of ['/uix', '/ui.html', '/uiabc', '/ui-admin/x']) {
      for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'OPTIONS']) await refused({ method, path }, 404);
    }
  });

  test('dot-dot and malformed paths are 404; an encoded page name is read', async () => {
    for (const path of ['/ui/..%2Fx', '/api/..%5Cx', '/api/comment/..%2F..%2Fdb', '/%E0%A4%A']) await refused({ path }, 404);
    assert.equal((await call({ path: '/%6Cogin' })).status, 200);
  });

  test("Waline's demo page (the index and rest controllers) is 404", async () => {
    for (const [method, path] of [['POST', '/'], ['PUT', '/'], ['OPTIONS', '/'], ['POST', '/?x=1'], ['GET', '/api'], ['GET', '/api/'], ['GET', '/api?path=%2Fx'], ['HEAD', '/api'], ['POST', '/api'], ['GET', '/index'], ['GET', '/index.html'], ['GET', '/api/index'], ['GET', '/api/index/index'], ['GET', '/API/INDEX'], ['GET', '/api/rest']]) {
      await refused({ method, path }, 404);
    }
  });

  test('a long last segment that is not an id is refused at once', async () => {
    const evil = `${'a'.repeat(40)}!`;

    for (const [method, path] of [['GET', `/api/comment/${evil}`], ['GET', `/api/comment/${evil.replace('!', '%21')}`], ['PUT', `/api/user/${evil}`], ['DELETE', `/api/comment/${'ab,'.repeat(20)}!`], ['GET', `/${evil}`], ['GET', `/api/comment/${evil}.html`]]) {
      const started = process.hrtime.bigint();

      await refused({ method, path }, 404);
      assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 100, path);
    }
    for (const path of [`/api/comment/${'a'.repeat(40)}`, `/api/comment/${'a1,'.repeat(20)}`, `/api/comment/${'a'.repeat(15)}!`, `/api/passkey/${'Ab-_'.repeat(10)}`]) await passes({ method: 'DELETE', path });
  });

  test('the API and the passkey routes pass, however the passkey path is spelled', async () => {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD']) await passes({ method, path: '/api/comment?path=%2Fposts%2Fx&lang=en', headers: { origin: 'https://stevehoang.com' } });
    for (const [method, path] of [['GET', '/api/passkey'], ['POST', '/api/passkey/login/options'], ['POST', '/api/passkey/login'], ['POST', '//api/passkey/login'], ['POST', '/api//passkey/login/options']]) await passes({ method, path });
    assert.equal(passkeyPath('//api//passkey/login'), '/api/passkey/login');
    assert.equal(passkeyPath('/api/passkeys'), null);
  });
});

describe('retired routes', () => {
  const bearer = { authorization: `Bearer ${tokenFor('7')}` };

  test('social sign-in is 404 for every spelling, method and query', async () => {
    const paths = ['/api/oauth', '/api/oauth/', '/oauth', '/oauth/', '/api/oauth.html', '/api/oauth/index', '/api/oauth/github', '/API/OAUTH', '//api//oauth', '/api//oauth', '/apioauth', '/api/%6fauth'];
    const queries = ['', '?type=github', '?type=weibo&redirect=%2Fprofile', `?type=github&redirect=${encodeURIComponent('https://evil.com')}`, '?code=1&state=x&type=github'];

    for (const path of paths) {
      for (const query of queries) {
        for (const method of ['GET', 'HEAD', 'POST', 'OPTIONS']) await refused({ method, path: `${path}${query}` }, 404, 'Social login is disabled.');
      }
    }
    for (const path of ['/oauthx?type=github', '/api/oauthx', '/api/token?redirect=https%3A%2F%2Fevil.com', '/api/comment/oauth']) await passes({ path });
  });

  test('page views and reactions (/api/article) are 404', async () => {
    for (const path of ['/api/article', '/api/article?path=%2Fx', '/article', '/api/Article', '/api/article.html', '/api//article/']) {
      for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS']) await refused({ method, path, headers: bearer }, 404, 'Page views and reactions are disabled.');
    }
  });

  test('the comment feed is 404', async () => {
    for (const path of ['/api/comment/rss', '/api/comment/rss?url=%2Fx', '/comment/rss', '/api/comment/RSS', '/api/comment/rss.html', '/api/comment/rss/']) {
      for (const method of ['GET', 'HEAD', 'POST']) await refused({ method, path }, 404, 'The comment feed is disabled.');
    }
  });

  test('comment counts and recent comments need a valid token; the blog and admin calls pass', async () => {
    const junk = [{ authorization: 'junk' }, { authorization: 'Bearer junk' }, { authorization: `Bearer ${tokenFor('7', 'another-key')}` }, { authorization: `Bearer ${jwt.sign({ id: '7' }, KEY)}` }];

    for (const path of ['/api/comment?type=count&url=%2Fx', '/api/comment?type=recent', '/api/comment?type=recent&count=50', '/comment?type=count', '/api/comment/?type=recent']) {
      await refused({ path }, 401, 'Sign in first.');
      await refused({ method: 'POST', path: `${path}&method=get` }, 401, 'Sign in first.');
      for (const headers of junk) await refused({ path, headers }, 401, 'Sign in first.');
      await passes({ path, headers: bearer });
      await passes({ path: `${path}&state=${tokenFor('7')}` });
    }
    await refused({ method: 'POST', path: '/api/comment?method=GET&type=count' }, 401, 'Sign in first.');
    for (const [method, path] of [['GET', '/api/comment?path=%2Fposts%2Fx%2F'], ['GET', '/api/comment?type=list&page=1'], ['POST', '/api/comment'], ['PUT', '/api/comment/12'], ['DELETE', '/api/comment/12']]) await passes({ method, path });
  });

  test('/api/db only exports', async () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) await passes({ method, path: '/api/db?lang=en', headers: bearer });
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      for (const path of ['/api/db?table=Comment', '/api/db?table=Users&objectId=1', '/db?table=Comment', '/api/DB', '/api/db?method=get']) {
        await refused({ method, path, headers: bearer }, 403, 'Import is disabled: the database can only be exported.');
      }
    }
  });
});

describe('accounts', () => {
  const OWN = '42';
  const auth = (id = OWN) => ({ authorization: `Bearer ${tokenFor(id)}` });
  const registerPaths = ['/api/user', '/api/user/', '/api/user?lang=en', '/api/user.html', '/api/user/123', '/api/USER', '/api//user', '//api/user', '/apiuser', '/user', '/user/', '/api/user?method=put', '/api/user?method=get', '/api/user/Password', '/api/user/PASSWORD/x'];

  test('sign-up and its e-mail check are closed unless ALLOW_REGISTER=true', async () => {
    for (const path of registerPaths) await refused({ method: 'POST', path }, 403, 'Registration is closed.');
    for (const method of ['GET', 'POST']) {
      for (const path of ['/api/verification?token=1234&email=a%40b.c', '/verification?token=1', '/api/Verification']) await refused({ method, path }, 403, 'Registration is closed.');
    }
    for (const value of ['true', 'TRUE', ' true ']) {
      await passes({ method: 'POST', path: '/api/user', env: { ALLOW_REGISTER: value } });
      await passes({ path: '/api/verification?token=1234&email=a%40b.c', env: { ALLOW_REGISTER: value } });
    }
    for (const value of ['1', 'yes', 'false', '']) await refused({ method: 'POST', path: '/api/user', env: { ALLOW_REGISTER: value } }, 403);
  });

  test('profile updates, password reset, sign-in and 2FA pass', async () => {
    for (const [method, path] of [['PUT', '/api/user'], ['PUT', '/api/user/'], ['PUT', '/api/user?lang=en'], ['PUT', '/api/user/password'], ['PUT', '/api/user/password?lang=en'], ['POST', '/api/user/password'], ['POST', '/api/token'], ['GET', '/api/token/2fa?email=a%40b.c'], ['POST', '/api/token/2fa'], ['POST', '/api/comment'], ['POST', '/api/users'], ['OPTIONS', '/api/user']]) {
      await passes({ method, path });
    }
  });

  test('the user list is refused, with or without a token', async () => {
    for (const path of ['/api/user', '/api/user/', '/api/user?page=1', '/api/user?email=a%40b.c', `/api/user/${OWN}`, '/api/user.html', '/api//user', '/user', '/user?page=2', '/api/user/Password']) {
      for (const headers of [{}, auth()]) {
        await refused({ path, headers }, 404, 'The user list is disabled.');
        await refused({ method: 'HEAD', path, headers }, 404);
      }
    }
  });

  test('removing a user is refused, even with ALLOW_REGISTER on', async () => {
    for (const path of ['/api/user/123', `/api/user/${OWN}`, '/api/user', '/api/user?id=123', '/user/123', '/api/user/Password']) {
      await refused({ method: 'DELETE', path, headers: auth() }, 403, 'Only your own account can be changed.');
    }
    const env = { ALLOW_REGISTER: 'true' };

    await refused({ method: 'POST', path: '/api/user/123?method=delete', headers: auth(), env }, 403);
    await refused({ method: 'POST', path: '/api/user?method=get', headers: auth(), env }, 404);
    await refused({ method: 'POST', path: '/api/user?method=put&id=123', headers: auth(), env }, 403);
  });

  test('editing another account is refused; naming your own passes', async () => {
    for (const path of ['/api/user/123', '/api/user?id=123', '/api/user/123?id=123', '/api/user/abc,def', '/api/user/Password', '/api/user/%31%32%33', '/user/123', `/api/user/${OWN}?id=123`]) {
      await refused({ method: 'PUT', path, headers: auth() }, 403, 'Only your own account can be changed.');
    }
    for (const headers of [{}, { authorization: 'Bearer not-a-token' }, { authorization: `Bearer ${tokenFor(OWN, 'other-key')}` }]) {
      await refused({ method: 'PUT', path: `/api/user/${OWN}`, headers }, 403, 'Only your own account can be changed.');
    }
    for (const [path, headers] of [['/api/user', auth()], ['/api/user', {}], [`/api/user/${OWN}`, auth()], [`/api/user?id=${OWN}`, auth()], [`/api/user/${OWN}?state=${tokenFor(OWN)}`, {}], ['/api/user?id=', auth()], ['/api/user?id=1&id=2', auth()], ['/api/user/x.html', auth()], ['/api/user/123/', auth()], ['/api/user/password', {}]]) {
      await passes({ method: 'PUT', path, headers });
    }
  });
});

describe('avatars', () => {
  const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');

  test('a guest comment gets the cat, whatever the template', () => {
    for (const template of [undefined, 'https://www.gravatar.com/avatar/{{mail|md5}}']) {
      const avatar = createAvatar(template);

      for (const user_id of [undefined, null, '', 0]) assert.equal(avatar({ user_id, mail: 'reader@example.com', nick: 'Reader' }), CAT);
    }
  });

  test('an account without an avatar gets libravatar, the cat as its fallback', () => {
    const avatar = createAvatar();

    for (const user of [{ mail: ' Owner@Example.com ', nick: 'Owner' }, { user_id: 1, mail: 'owner@example.com' }]) {
      const url = new URL(avatar(user));

      assert.equal(url.hostname, 'seccdn.libravatar.org');
      assert.equal(url.pathname, `/avatar/${md5('owner@example.com')}`);
      assert.equal(url.searchParams.get('d'), CAT);
    }
  });

  test('a GRAVATAR_STR template keeps its options; its default image becomes the cat', () => {
    const url = new URL(createAvatar('https://www.gravatar.com/avatar/{{mail|md5}}?s=80&d=mp&default=identicon')({ mail: 'a@b.c' }));

    assert.equal(url.hostname, 'www.gravatar.com');
    assert.equal(url.searchParams.get('s'), '80');
    assert.equal(url.searchParams.get('d'), CAT);
    assert.equal(url.searchParams.has('default'), false);
    assert.equal(new URL(createAvatar('https://weavatar.com/avatar/{{mail|sha256}}')({ mail: 'a@b.c' })).pathname.length, '/avatar/'.length + 64);
  });

  test('other services, broken templates and the proxy', () => {
    assert.equal(withDefault('https://avatars.example.com/u/1.png', CAT), 'https://avatars.example.com/u/1.png');
    assert.equal(withDefault('not a url', CAT), 'not a url');
    assert.equal(createAvatar('{{ nothing }}')({}), CAT);
    assert.equal(createAvatar('{% if %}')({ mail: 'a@b.c' }).startsWith('https://seccdn.libravatar.org/avatar/'), true);
    assert.equal(proxied('https://a.example/x.png', 'https://p.example/'), `https://p.example/?url=${encodeURIComponent('https://a.example/x.png')}`);
    assert.equal(proxied('https://p.example/?url=x', 'https://p.example/'), 'https://p.example/?url=x');
    assert.equal(proxied('https://a.example/x.png', ''), 'https://a.example/x.png');
  });
});

describe('sign-in', () => {
  test("tokens are Waline's: the id as the payload, HS256 with JWT_TOKEN", () => {
    const token = signToken(1, KEY);

    assert.equal(token, jwt.sign('1', KEY));
    assert.equal(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()), 1);
    assert.equal(verifyToken(token, KEY), '1');
    assert.equal(verifyToken(token, 'other'), '');
    assert.equal(verifyToken(jwt.sign({ id: '1' }, KEY), KEY), '');
    assert.equal(verifyToken('', KEY), '');
    assert.equal(verifyToken(token, ''), '');
  });

  test("passwords are phpass bcrypt, and Waline's hashes still check", () => {
    const hash = hashPassword('correct horse');

    assert.match(hash, /^\$2a\$08\$[./A-Za-z0-9]{53}$/u);
    assert.notEqual(hashPassword('correct horse'), hash);
    assert.ok(checkPassword('correct horse', hash));
    assert.ok(!checkPassword('wrong', hash));
    assert.ok(!checkPassword('correct horse', ''));
    assert.ok(!checkPassword(undefined, hash));
    // Waline hashed with phpass's own hashPassword(); each side checks the other's.
    assert.ok(checkPassword('admin123', new phpass.PasswordHash().hashPassword('admin123')));
    assert.ok(new phpass.PasswordHash().checkPassword('correct horse', hash));
  });

  test("2FA codes match speakeasy's, two steps either way", () => {
    const { secret, otpauth_url } = newTotpSecret('waline_1');

    assert.match(secret, /^[A-Z2-7]{32}$/u);
    assert.equal(otpauth_url, `otpauth://totp/waline_1?secret=${secret}`);

    const now = Date.UTC(2026, 0, 1, 12);

    for (const step of [-2, -1, 0, 1, 2]) {
      const code = speakeasy.totp({ secret, encoding: 'base32', time: now / 1000 + step * 30 });

      assert.ok(verifyTotp(secret, code, now), String(step));
    }
    for (const step of [-4, 3]) assert.ok(!verifyTotp(secret, speakeasy.totp({ secret, encoding: 'base32', time: now / 1000 + step * 30 }), now), String(step));
    assert.ok(!verifyTotp(secret, '12345', now));
    assert.ok(!verifyTotp('', '123456', now));
    assert.ok(!verifyTotp('!!!', '123456', now));
  });

  test('passkey challenges are signed, expire, and work once', async () => {
    const used = new Set();
    let t = 1000;
    const limits = { once: async (key) => (used.has(key) ? false : (used.add(key), true)) };
    const challenges = createChallenges({ secret: KEY, limits, now: () => t, ttl: 60_000 });
    const { token, challenge } = challenges.issue('login');

    assert.equal((await challenges.verify(token, 'login')).c, challenge);
    await assert.rejects(challenges.verify(token, 'login'), { errno: 'passkey_challenge_used' });
    await assert.rejects(challenges.verify(challenges.issue('login').token, 'register'), { errno: 'passkey_challenge_invalid' });
    await assert.rejects(createChallenges({ secret: 'other', limits }).verify(challenges.issue('login').token, 'login'), { errno: 'passkey_challenge_invalid' });
    await assert.rejects(challenges.verify('x.y', 'login'), { errno: 'passkey_challenge_invalid' });

    const late = challenges.issue('login').token;

    t += 60_000;
    await assert.rejects(challenges.verify(late, 'login'), { errno: 'passkey_challenge_expired' });
    assert.throws(() => createChallenges({ secret: '', limits }).issue('login'), { errno: 'passkey_not_configured' });
  });
});

describe('parameters', () => {
  test('think.isEmpty()', () => {
    for (const value of [undefined, null, '', 0, Number.NaN, false, [], {}]) assert.ok(isEmpty(value), JSON.stringify(value));
    for (const value of ['0', 1, true, [0], { a: 1 }, new Date(0)]) assert.ok(!isEmpty(value), JSON.stringify(value));
  });

  test("validator's isEmail()", () => {
    for (const value of ['a@b.co', 'first.last+tag@sub.example.com', 'tên@ví-dụ.vn', "o'neil@example.org"]) assert.ok(isEmail(value), value);
    for (const value of ['a@b', 'a@b.c', '@b.co', 'a.@b.co', 'a..b@b.co', 'a b@b.co', 'a@-b.co', `${'a'.repeat(65)}@b.co`]) assert.ok(!isEmail(value), value);
  });

  test("ThinkJS's validation answers 1001 with its messages", () => {
    const rules = { path: { string: true, required: true }, page: { int: { min: 1 }, default: 1 }, sortBy: { in: ['insertedAt_desc', 'like_desc'], default: 'insertedAt_desc' }, url: { array: true } };

    assert.deepEqual(checkRules({}, rules, { path: '/x', page: '2', url: 'a,b' }), { path: '/x', page: 2, sortBy: 'insertedAt_desc', url: ['a', 'b'] });

    const failed = (() => {
      try {
        checkRules({}, rules, { page: '0', sortBy: 'x' });
      } catch (err) {
        return err;
      }
    })();

    assert.ok(failed instanceof Answer);
    assert.deepEqual(failed.body, {
      errno: 1001,
      errmsg: { path: 'path can not be blank', page: 'page need an integer under your options', sortBy: 'sortBy need in an array of ["insertedAt_desc","like_desc"]' },
    });
    assert.equal(JSON.stringify(fail().body), '{"errno":1000}');
    assert.deepEqual(fail('No.').body, { errno: 1000, errmsg: 'No.' });
    assert.deepEqual(fail(401).body, { errno: 401, errmsg: '' });
    assert.deepEqual(success([1]).body, { errno: 0, errmsg: '', data: [1] });
  });

  test('a repeated query parameter is an array', () => {
    assert.deepEqual(queryOf(new URLSearchParams('url=a&url=b&path=%2Fx')), { url: ['a', 'b'], path: '/x' });
  });
});

describe('database helpers', () => {
  test('dates are stored as UTC "YYYY-MM-DD HH:MM:SS" and read back as UTC', () => {
    assert.equal(datetime(Date.UTC(2026, 1, 3, 4, 5, 6)), '2026-02-03 04:05:06');
    assert.equal(new Date(timeOf('2026-02-03 04:05:06')).toISOString(), '2026-02-03T04:05:06.000Z');
    assert.deepEqual(where([['"a" = ?', 1], inList('b', [2, 3])]), { sql: ' WHERE ("a" = ?) AND ("b" IN (?, ?))', params: [1, 2, 3] });
    assert.deepEqual(inList('b', []), ['0']);
  });
});

describe('comments', () => {
  test('user agents read as Waline 2 showed them', () => {
    const mac = userAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

    assert.equal(mac.browser.name, 'Chrome');
    assert.equal(mac.os.name, 'macOS');
    assert.equal(userAgent('').browser.name, undefined);
  });

  test('markdown renders, highlights nothing unasked, and is sanitised', () => {
    assert.equal(render('**hi**\nthere'), '<p><strong>hi</strong><br />\nthere</p>\n');
    assert.equal(render('<script>alert(1)</script><img src=x onerror=alert(1)>'), '<img src="x" />');
    assert.match(render('https://example.com'), /<a href="https:\/\/example\.com" target="_blank" rel="ugc nofollow noreferrer noopener">/u);
    assert.doesNotMatch(render('<a href="javascript:alert(1)">x</a>'), /javascript/u);
    assert.doesNotMatch(render('<form><input></form><p style="color:red">x</p>'), /form|input|style/u);
  });

  test("the notification templates use Waline's syntax", () => {
    assert.equal(template('{{ self.nick }} on {{site.name | safe}}{% if parent %} re {{parent.nick}}{% endif %}', { self: { nick: '<b>' }, site: { name: '<i>' } }), '&lt;b&gt; on <i>');
  });
});
