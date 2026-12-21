// The Worker itself, in workerd with a fresh local D1: the API in Waline's formats, the Referer check, CORS, the
// sign-in limit, the admin page and bundle as deployed, and a Waline export imported with scripts/waline-to-d1.js.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createHmac, randomBytes } from 'node:crypto';

import jwt from 'jsonwebtoken';
import phpass from 'phpass';
import { unstable_startWorker } from 'wrangler';

import { regionLookup, toSql } from '../scripts/waline-to-d1.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'worker-test-key';
const HUB_SECRET = 'a-hub-secret-that-is-long-enough-for-line';
const ORIGIN = 'http://localhost:8360';
const BLOG = 'https://stevehoang.com/posts/hello/';
const ADMIN = { email: 'owner@example.com', password: 'correct horse battery', display_name: 'Owner', url: 'https://stevehoang.com' };
const READER = { email: 'reader@example.com', password: 'reader password', display_name: 'Reader' };

let worker;

/**
 * The Worker on a fresh local D1 (migrated, then `seed` SQL run on it, if any); stopped after the suite. Answers
 * `query(sql)`: the rows of a statement run on that D1 from outside the Worker.
 */
function start({ seed } = {}) {
  let state;

  const wrangler = (...args) =>
    execFileSync(process.execPath, [path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js'), 'd1', ...args, '--local', '--persist-to', state], {
      cwd: root,
      env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    });

  before(async () => {
    state = fs.mkdtempSync(path.join(os.tmpdir(), 'line-worker-'));

    wrangler('migrations', 'apply', 'DB');
    if (seed) {
      fs.writeFileSync(path.join(state, 'seed.sql'), seed);
      wrangler('execute', 'DB', '--file', path.join(state, 'seed.sql'));
    }

    const vars = { JWT_TOKEN: KEY, SERVER_URL: ORIGIN, ALLOW_REGISTER: 'true', IPQPS: '0', HUB_SECRET };

    worker = await unstable_startWorker({
      config: path.join(root, 'wrangler.jsonc'),
      envFiles: [],
      bindings: Object.fromEntries(Object.entries(vars).map(([name, value]) => [name, { type: 'plain_text', value }])),
      dev: { server: { hostname: '127.0.0.1', port: 0 }, inferOriginFromRoutes: false, inspector: false, persist: state, logLevel: 'none', watch: false },
    });
    await worker.ready;
  });

  after(async () => {
    await worker?.dispose();
    fs.rmSync(state, { recursive: true, force: true });
  });

  return { query: (sql) => JSON.parse(wrangler('execute', 'DB', '--json', '--command', sql))[0].results };
}

/** One request to the Worker; a Referer from the blog unless `headers` says otherwise. */
async function call(target, { method = 'GET', body, token, ip = '198.51.100.1', headers = {} } = {}) {
  const all = { referer: BLOG, 'cf-connecting-ip': ip, ...headers };

  if (token) all.authorization = `Bearer ${token}`;
  if (body !== undefined) all['content-type'] = 'application/json';
  for (const [name, value] of Object.entries(all)) if (value === null) delete all[name];

  const res = await worker.fetch(`${ORIGIN}${target}`, { method, headers: all, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await res.text();
  let json;

  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }

  return { status: res.status, headers: res.headers, text, json };
}

const signIn = async (user, ip) => (await call('/api/token', { method: 'POST', body: { email: user.email, password: user.password }, ip })).json;

describe('the Worker', () => {
  const d1 = start();

  let adminToken;
  let readerToken;

  test('the admin page and its bundle', async () => {
    const page = await call('/');

    assert.equal(page.status, 200);
    assert.match(page.text, /window\.serverURL = "http:\/\/localhost:8360\/api\/";/u);

    const hash = page.text.match(/admin\.js\?v=([0-9a-f]{12})/u)[1];
    const bundle = await call(`/admin.js?v=${hash}`);

    assert.equal(bundle.status, 200);
    assert.equal(bundle.text, fs.readFileSync(path.join(root, 'admin', 'dist', 'admin.js'), 'utf8'));
    assert.equal(bundle.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(hash, JSON.parse(fs.readFileSync(path.join(root, 'admin', 'dist', 'admin.json'), 'utf8')).hash);
    assert.equal((await call('/admin.json')).status, 404);

    const head = await call('/', { method: 'HEAD' });

    assert.equal(head.status, 200);
    assert.equal(head.text, '');
    assert.equal((await call('/ui/login')).headers.get('location'), '/login');
  });

  test('unknown routes and actions are 404', async () => {
    for (const [method, target] of [['GET', '/api/nope'], ['GET', '/loginx'], ['DELETE', '/api/token'], ['PATCH', '/api/comment/1'], ['GET', '/api/user/password']]) {
      const res = await call(target, { method });

      assert.equal(res.status, 404, `${method} ${target}`);
      assert.equal(res.text, 'Not Found', `${method} ${target}`);
    }
  });

  test('the API answers only the blog and this server (Referer, else Origin)', async () => {
    for (const headers of [{ referer: null }, { referer: 'https://evil.example/' }, { referer: null, origin: 'https://evil.example' }, { referer: 'https://stevehoang.com.evil.example/' }]) {
      const res = await call('/api/comment?path=%2Fx', { headers });

      assert.equal(res.status, 403, JSON.stringify(headers));
      assert.deepEqual(res.json, { errno: 403, errmsg: 'Forbidden' });
    }
    for (const headers of [{}, { referer: null, origin: 'https://line.stevehoang.com' }, { referer: 'http://localhost:4000/x' }]) {
      assert.equal((await call('/api/comment?path=%2Fx', { headers })).json.errno, 0, JSON.stringify(headers));
    }
  });

  test('CORS as @koa/cors: the Origin echoed, preflights answered 204', async () => {
    const res = await call('/api/comment?path=%2Fx', { headers: { origin: 'https://stevehoang.com' } });

    assert.equal(res.headers.get('access-control-allow-origin'), 'https://stevehoang.com');
    assert.match(res.headers.get('vary'), /Origin/u);

    const preflight = await call('/api/comment', {
      method: 'OPTIONS',
      headers: { origin: 'https://stevehoang.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,authorization' },
    });

    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://stevehoang.com');
    assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET,HEAD,PUT,POST,DELETE,PATCH');
    assert.equal(preflight.headers.get('access-control-allow-headers'), 'content-type,authorization');
  });

  test('sign-up: the first account is the administrator, then guests', async () => {
    assert.equal((await call('/api/user', { method: 'POST', body: ADMIN })).json.errno, 0);
    assert.equal((await call('/api/user', { method: 'POST', body: ADMIN })).json.errno, 1000);
    assert.equal((await call('/api/user', { method: 'POST', body: READER })).json.errno, 0);

    const admin = await signIn(ADMIN);

    assert.equal(admin.errno, 0);
    assert.equal(admin.data.type, 'administrator');
    assert.equal(admin.data.password, null);
    assert.equal(admin.data.token, jwt.sign('1', KEY));
    adminToken = admin.data.token;

    const reader = await signIn(READER);

    assert.equal(reader.data.type, 'guest');
    readerToken = reader.data.token;
  });

  test("sign-in answers in Waline's shapes", async () => {
    const wrong = await call('/api/token', { method: 'POST', body: { email: ADMIN.email, password: 'nope' }, ip: '198.51.100.50' });

    assert.equal(wrong.status, 200);
    assert.equal(wrong.text, '{"errno":1000}');

    const invalid = await call('/api/token', { method: 'POST', body: { email: 'not-an-email' }, ip: '198.51.100.50' });

    assert.deepEqual(invalid.json, { errno: 1001, errmsg: { email: 'email need an email under your options', password: 'password can not be blank' } });

    const me = await call('/api/token', { token: adminToken });

    assert.equal(me.json.data.email, ADMIN.email);
    assert.equal(me.json.data.objectId, 1);
    assert.deepEqual((await call(`/api/token/2fa?email=${encodeURIComponent(ADMIN.email)}`)).json, { errno: 0, errmsg: '', data: { enable: false } });
    assert.match((await call('/api/token/2fa', { token: adminToken })).json.data.secret, /^[A-Z2-7]{32}$/u);
    assert.deepEqual((await call('/api/token/2fa')).json, { errno: 401, errmsg: '' });
  });

  test('ten failed sign-ins lock an address out; a success clears its count', async () => {
    const ip = '203.0.113.9';

    for (let i = 0; i < 10; i++) assert.equal((await call('/api/token', { method: 'POST', body: { email: ADMIN.email, password: 'wrong' }, ip })).json.errno, 1000);

    const locked = await call('/api/token', { method: 'POST', body: { email: ADMIN.email, password: ADMIN.password }, ip });

    assert.equal(locked.status, 429);
    assert.equal(locked.json.errno, 429);
    assert.ok(Number(locked.headers.get('retry-after')) > 800);
    assert.equal((await signIn(ADMIN, '203.0.113.10')).errno, 0);

    const other = '203.0.113.11';

    for (let i = 0; i < 9; i++) await call('/api/token', { method: 'POST', body: { email: ADMIN.email, password: 'wrong' }, ip: other });
    assert.equal((await signIn(ADMIN, other)).errno, 0);
    for (let i = 0; i < 9; i++) assert.equal((await call('/api/token', { method: 'POST', body: { email: ADMIN.email, password: 'wrong' }, ip: other })).status, 200);
  });

  test('comments: a reader waits for approval, the administrator does not', async () => {
    const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const guest = await call('/api/comment', { method: 'POST', body: { url: '/posts/hello/', comment: 'Hello **there**', nick: 'Guest', mail: 'guest@example.com', ua } });

    assert.equal(guest.json.errno, 0);
    assert.equal(guest.json.data.status, 'waiting');
    assert.equal(guest.json.data.comment, '<p>Hello <strong>there</strong></p>\n');
    assert.equal(guest.json.data.browser, 'Chrome131.0');
    assert.equal(guest.json.data.os, 'macOS 10.15.7');
    assert.equal(guest.json.data.mail, undefined);
    assert.equal(guest.json.data.ip, undefined);
    assert.equal(guest.json.data.avatar, 'https://stevehoang.com/assets/img/cat.webp');
    assert.equal(typeof guest.json.data.time, 'number');
    assert.equal((await call('/api/comment', { method: 'POST', body: { url: '/posts/hello/', comment: 'Hello **there**', nick: 'Guest', mail: 'guest@example.com' } })).json.errno, 1000);

    const own = await call('/api/comment', { method: 'POST', token: adminToken, body: { url: '/posts/hello/', comment: 'Thanks!', pid: guest.json.data.objectId, rid: guest.json.data.objectId, ua } });

    assert.equal(own.json.data.status, 'approved');
    assert.equal(own.json.data.nick, ADMIN.display_name);

    const shown = await call('/api/comment?path=%2Fposts%2Fhello%2F');

    // The reply is approved and counted; its root waits, so no thread is shown yet.
    assert.equal(shown.json.data.count, 1);
    assert.deepEqual(shown.json.data.data, []);
    assert.deepEqual(Object.keys(shown.json.data), ['page', 'totalPages', 'pageSize', 'count', 'data']);

    const listed = await call('/api/comment?type=list', { token: adminToken });

    assert.equal(listed.json.data.waitingCount, 1);
    assert.equal(listed.json.data.data.find(({ status }) => status === 'waiting').ip, '198.51.100.1');

    const approved = await call(`/api/comment/${guest.json.data.objectId}`, { method: 'PUT', token: adminToken, body: { status: 'approved' } });

    assert.equal(approved.json.errno, 0);

    const thread = (await call('/api/comment?path=%2Fposts%2Fhello%2F')).json.data;

    assert.equal(thread.count, 2);
    assert.equal(thread.data[0].children[0].reply_user.nick, 'Guest');
    assert.equal(thread.data[0].mail, undefined);
    assert.equal((await call('/api/comment?path=%2Fposts%2Fhello%2F', { token: adminToken })).json.data.data[0].mail, 'guest@example.com');

    const liked = await call(`/api/comment/${guest.json.data.objectId}`, { method: 'PUT', body: { like: true } });

    assert.equal(liked.json.data.like, 1);
    assert.deepEqual((await call('/api/comment?type=count&url=%2Fposts%2Fhello%2F', { token: readerToken })).json.data, [2]);
    assert.deepEqual((await call('/api/comment?type=count&url=%2Fposts%2Fhello%2F&url=%2Fnone', { token: readerToken })).json.data, [2, 0]);
    assert.equal((await call('/api/comment?type=recent&count=1', { token: readerToken })).json.data.length, 1);
    assert.deepEqual((await call(`/api/comment/${own.json.data.objectId}`, { method: 'DELETE' })).json, { errno: 401, errmsg: 'Unauthorized' });
    assert.deepEqual((await call(`/api/comment/${own.json.data.objectId}`, { method: 'DELETE', token: readerToken })).json, { errno: 403, errmsg: 'Forbidden' });
    assert.deepEqual((await call('/api/comment')).json, { errno: 1001, errmsg: { path: 'path can not be blank' } });
  });

  test('profile changes and the export', async () => {
    assert.equal((await call('/api/user', { method: 'PUT', token: readerToken, body: { display_name: 'Reader Two' } })).json.errno, 0);
    assert.equal((await call('/api/token', { token: readerToken })).json.data.display_name, 'Reader Two');
    assert.equal((await call('/api/user/1', { method: 'PUT', token: readerToken, body: { type: 'administrator' } })).status, 403);
    assert.deepEqual((await call('/api/db')).json, { errno: 401, errmsg: '' });
    assert.deepEqual((await call('/api/db', { token: readerToken })).json, { errno: 403, errmsg: '' });

    const exported = (await call('/api/db', { token: adminToken })).json.data;

    assert.equal(exported.type, 'waline');
    assert.deepEqual(exported.tables, ['Comment', 'Counter', 'Users']);
    assert.equal(exported.data.Comment.length, 2);
    assert.equal(exported.data.Users.length, 2);
  });

  test('passkeys are for the signed-in administrator', async () => {
    const summary = await call('/api/passkey', { token: adminToken });

    assert.equal(summary.status, 200);
    assert.deepEqual(summary.json.data, { enabled: false, rpID: 'localhost', passkeys: [] });
    assert.equal((await call('/api/passkey')).status, 401);
    assert.equal((await call('/api/passkey', { token: readerToken })).status, 403);
  });

  test('a write request clears expired limits afterwards, not live ones', async () => {
    const keys = () => d1.query("SELECT key FROM wl_Limits WHERE key IN ('expired', 'live') ORDER BY key").map((row) => row.key);

    d1.query(`INSERT INTO wl_Limits (key, count, reset) VALUES ('expired', 1, 1), ('live', 1, ${Date.now() + 3_600_000})`);
    assert.deepEqual(keys(), ['expired', 'live']);
    await call('/api/comment?path=/posts/hello/');
    assert.deepEqual(keys(), ['expired', 'live']);
    await call('/api/token', { method: 'POST', body: { email: READER.email, password: 'wrong' }, ip: '198.51.100.99' });

    let left = keys();

    for (let tries = 0; left.includes('expired') && tries < 20; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      left = keys();
    }
    assert.deepEqual(left, ['live']);
  });
});

describe('a Waline export, imported', () => {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';
  const stamp = (iso) => ({ insertedAt: iso, createdAt: iso, updatedAt: iso });
  // As the old server's /api/db answered it from TiDB: ids in TiDB's steps, ISO dates, the API's wrapper.
  const exported = {
    errno: 0,
    errmsg: '',
    data: {
      type: 'waline',
      version: 1,
      time: 1_733_000_000_000,
      tables: ['Comment', 'Counter', 'Users'],
      data: {
        Users: [
          { objectId: 7, display_name: 'Steve', email: 'steve@example.com', password: new phpass.PasswordHash().hashPassword('old password'), type: 'administrator', label: null, url: 'https://stevehoang.com', avatar: null, github: null, '2fa': '', createdAt: '2023-01-02T03:04:05.000Z', updatedAt: '2023-01-02T03:04:05.000Z' },
        ],
        Comment: [
          { objectId: 30001, user_id: null, comment: "It's **great**", ip: '113.161.1.1', link: '', mail: 'reader@example.com', nick: 'Reader', pid: null, rid: null, sticky: 0, status: 'approved', like: 2, ua: UA, url: '/posts/hello/', ...stamp('2024-05-06T07:08:09.000Z') },
          { objectId: 30002, user_id: 7, comment: 'Thanks', ip: '', link: null, mail: 'steve@example.com', nick: 'Steve', pid: 30001, rid: 30001, sticky: null, status: 'approved', like: null, ua: UA, url: '/posts/hello/', ...stamp('2024-05-06T08:00:00.000Z') },
          { objectId: 60001, user_id: null, comment: 'Buy now', ip: '8.8.8.8', mail: 'spam@example.com', nick: 'Spam', status: 'spam', url: '/posts/hello/', ...stamp('2024-05-07 00:00:00') },
        ],
        Counter: [{ objectId: 1, time: 42, reaction0: 1, url: '/posts/hello/', createdAt: '2024-05-06T07:08:09.000Z', updatedAt: '2024-05-06T07:08:09.000Z' }],
        // Not in the admin's export: scripts/tidb-to-d1.js reads it from TiDB, in the same columns as D1's.
        Passkeys: [
          { objectId: 1, credential_id: 'AbCdEfGhIjKlMnOpQrStUvWxYz0', public_key: 'pQECAyYgASFYIA', user_id: '7', name: 'iPhone', transports: 'internal,hybrid', source: 'app', created_at: '2026-09-26T09:40:19.673Z', last_used_at: '2026-11-18T14:32:57.049Z', removed_at: '' },
          { objectId: 2, credential_id: 'Removed0000000000000000000', public_key: '', user_id: '7', name: 'Old', transports: '', source: 'app', created_at: '2026-01-01T00:00:00.000Z', last_used_at: null, removed_at: '2026-02-01T00:00:00.000Z' },
        ],
      },
    },
  };
  const token = jwt.sign('7', KEY);

  start({ seed: toSql(exported, { region: regionLookup() }).sql });

  test('the old password and the old sign-in token still work', async () => {
    const res = await signIn({ email: 'steve@example.com', password: 'old password' });

    assert.equal(res.errno, 0);
    assert.equal(res.data.objectId, 7);
    assert.equal(res.data.token, token);
    assert.equal((await call('/api/token', { token })).json.data.email, 'steve@example.com');
  });

  test('threads keep their ids, dates, likes and authors', async () => {
    const { data } = (await call('/api/comment?path=%2Fposts%2Fhello%2F')).json;
    const [root] = data.data;

    assert.equal(data.count, 2);
    assert.equal(root.objectId, 30001);
    assert.equal(root.time, Date.parse('2024-05-06T07:08:09.000Z'));
    assert.equal(root.like, 2);
    assert.equal(root.comment, '<p>It’s <strong>great</strong></p>\n');
    assert.equal(root.addr, undefined);
    assert.equal(root.children[0].objectId, 30002);
    assert.equal(root.children[0].type, 'administrator');
    assert.equal(root.children[0].reply_user.nick, 'Reader');
  });

  test('the administrator sees regions and spam; new comments follow the old ids', async () => {
    const { data } = (await call('/api/comment?type=list', { token })).json;
    const region = regionLookup()('113.161.1.1');

    assert.equal(data.spamCount, 1);
    assert.ok(region);
    assert.equal(data.data.find(({ objectId }) => objectId === 30001).addr, region);
    assert.equal((await call('/api/comment', { method: 'POST', token, body: { url: '/posts/hello/', comment: 'New' } })).json.data.objectId, 60002);
    assert.equal((await call('/api/db', { token })).json.data.data.Counter[0].time, 42);
  });

  test('passkeys pulled from TiDB are listed as before', async () => {
    const { passkeys } = (await call('/api/passkey', { token })).json.data;

    assert.deepEqual(passkeys, [{ id: 'AbCdEfGhIjKlMnOpQrStUvWxYz0', name: 'iPhone', createdAt: '2026-09-26T09:40:19.673Z', lastUsedAt: '2026-11-18T14:32:57.049Z', transports: ['internal', 'hybrid'], mine: true }]);
  });
});

describe('comment pages', () => {
  const at = (minute) => `2025-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`;
  const row = (id, minute, extra = {}) => ({ objectId: id, comment: `#${id}`, nick: 'Reader', mail: 'reader@example.com', status: 'approved', url: '/posts/paged/', insertedAt: at(minute), createdAt: at(minute), updatedAt: at(minute), ...extra });
  const Comment = [
    row(101, 1),
    row(102, 2, { sticky: 1 }),
    row(103, 3),
    row(104, 4, { status: 'waiting' }),
    row(201, 5, { pid: 101, rid: 101 }),
    row(202, 6, { pid: 201, rid: 101 }),
    row(203, 7, { pid: 103, rid: 103 }),
    row(204, 8, { pid: 103, rid: 103, status: 'spam' }),
    row(301, 9, { url: '/posts/other/' }),
  ];

  start({ seed: toSql({ type: 'waline', data: { Comment, Counter: [], Users: [] } }).sql });

  const page = async (query) => (await call(`/api/comment?path=/posts/paged/&pageSize=2&${query}`)).json.data;
  const shape = (data) => data.data.map((cmt) => [cmt.objectId, cmt.children.map((child) => child.objectId)]);

  test('sticky threads first, then by date; replies newest last; hidden ones left out', async () => {
    const first = await page('page=1&sortBy=insertedAt_desc');

    assert.deepEqual({ page: first.page, totalPages: first.totalPages, count: first.count }, { page: 1, totalPages: 2, count: 6 });
    assert.deepEqual(shape(first), [[102, []], [103, [203]]]);
    assert.deepEqual(shape(await page('page=2&sortBy=insertedAt_desc')), [[101, [201, 202]]]);
    assert.deepEqual(shape(await page('page=1&sortBy=insertedAt_asc')), [[102, []], [101, [202, 201]]]);
    assert.deepEqual(shape(await page('page=3&sortBy=insertedAt_desc')), []);
  });
});

/** A service ticket as IO mints it: kind.app.expires.nonce.signature, HMAC-SHA256 in base64url. */
function ticket({ secret = HUB_SECRET, kind = 's1', app = 'line', expires = Date.now() + 60_000 } = {}) {
  const body = `${kind}.${app}.${expires}.${randomBytes(16).toString('base64url')}`;

  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

describe('the summary for IO', () => {
  const seed = [
    "INSERT INTO wl_Comment (comment, nick, mail, url, status, insertedAt) VALUES ('one', 'A', 'a@example.com', '/posts/a/', 'approved', strftime('%Y-%m-%d %H:%M:%S', 'now', '-1 day'))",
    "INSERT INTO wl_Comment (comment, nick, mail, url, status, insertedAt) VALUES ('two', 'B', 'b@example.com', '/posts/a/', '', strftime('%Y-%m-%d %H:%M:%S', 'now', '-2 days'))",
    "INSERT INTO wl_Comment (comment, nick, mail, url, status, insertedAt) VALUES ('old', 'C', 'c@example.com', '/posts/b/', 'approved', '2020-01-01 00:00:00')",
    "INSERT INTO wl_Comment (comment, nick, mail, url, status) VALUES ('hold', 'D', 'd@example.com', '/posts/b/', 'waiting')",
    "INSERT INTO wl_Comment (comment, nick, mail, url, status) VALUES ('buy', 'E', 'e@example.com', '/posts/c/', 'spam')",
  ].join(';\n');

  start({ seed });

  test('counts comments for a live ticket, and names no one', async () => {
    const res = await call('/api/hub/summary', { headers: { authorization: `Hub ${ticket()}`, referer: null } });

    assert.equal(res.status, 200);
    assert.equal(res.json.shown, 3);
    assert.equal(res.json.waiting, 1);
    assert.equal(res.json.spam, 1);
    assert.equal(res.json.pages, 2);
    assert.equal(res.json.days.reduce((sum, day) => sum + day.comments, 0), 2);
    assert.deepEqual(res.json.top[0], { url: '/posts/a/', comments: 2, last: res.json.top[0].last });
    assert.equal(res.json.latest.length, 3);
    assert.match(res.json.latest[0].at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u);
    for (const word of ['a@example.com', '"A"', 'one', 'hold']) assert.ok(!res.text.includes(word), word);
  });

  test('refuses a missing, foreign, expired or wrongly signed ticket', async () => {
    for (const authorization of [
      null,
      `Hub ${ticket({ secret: 'another-secret-that-is-long-enough-too' })}`,
      `Hub ${ticket({ app: 'plan' })}`,
      `Hub ${ticket({ kind: 'h1' })}`,
      `Hub ${ticket({ expires: Date.now() - 1 })}`,
      `Hub ${ticket({ expires: Date.now() + 10 * 60_000 })}`,
    ]) {
      const res = await call('/api/hub/summary', { headers: { authorization, referer: null } });

      assert.equal(res.status, 401, String(authorization));
    }
  });
});
