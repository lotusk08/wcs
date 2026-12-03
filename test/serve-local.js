// The Worker on this machine (workerd, local D1 in .local/), behind a small HTTP server that does what Cloudflare's
// edge and the tests need: a 400 for a request whose target is a whole URL, a Referer for requests with neither
// Referer nor Origin (as a browser on the admin sends), X-Real-IP passed on as CF-Connecting-IP, and POST /__register
// to create an account while registration stays closed to everyone else (the first one is the administrator).
//
//   npm run start:local            PORT=8360, data kept in .local/
//   LOCAL_FRESH=1 npm run start:local   start from an empty database
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { unstable_startWorker } from 'wrangler';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const state = path.join(root, '.local', 'state');
const port = Number(process.env.PORT) || 8360;
const origin = `http://localhost:${port}`;
const wrangler = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

if (process.env.LOCAL_FRESH) fs.rmSync(state, { recursive: true, force: true });
fs.mkdirSync(state, { recursive: true });

execFileSync(process.execPath, [wrangler, 'd1', 'migrations', 'apply', 'DB', '--local', '--persist-to', state], {
  cwd: root,
  env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
  stdio: ['ignore', 'ignore', 'inherit'],
});

const vars = (extra = {}) =>
  Object.fromEntries(
    Object.entries({
      JWT_TOKEN: process.env.JWT_TOKEN || 'local-development-secret',
      SERVER_URL: origin,
      // The tests post many comments from one address; IPQPS=60 (the default) would refuse all but the first.
      IPQPS: '0',
      ...Object.fromEntries(
        ['SITE_NAME', 'AVATAR_PROXY', 'GRAVATAR_STR', 'IPQPS', 'LEVELS', 'FORBIDDEN_WORDS', 'MARKDOWN_CONFIG', 'TURNSTILE_KEY', 'TURNSTILE_SECRET', 'RECAPTCHA_V3_KEY', 'RECAPTCHA_V3_SECRET', 'PASSKEY_ORIGIN', 'PASSKEY_RP_ID']
          .filter((name) => process.env[name] !== undefined)
          .map((name) => [name, process.env[name]]),
      ),
      ...extra,
    }).map(([name, value]) => [name, { type: 'plain_text', value: String(value) }]),
  );

const worker = await unstable_startWorker({
  config: path.join(root, 'wrangler.jsonc'),
  envFiles: [],
  bindings: vars(),
  dev: { server: { hostname: '127.0.0.1', port: 0 }, inferOriginFromRoutes: false, inspector: false, persist: state, logLevel: process.env.LOCAL_LOG || 'warn', watch: false },
});

await worker.ready;

// /__register: the Worker is reloaded with registration open (ALLOW_REGISTER), takes the sign-up, and is reloaded
// with it closed again; other requests wait meanwhile. /api/verification answers 403 only while registration is
// closed, which tells when a reload has taken effect.
let gate = Promise.resolve();

async function registration(open) {
  await worker.patchConfig({ bindings: vars(open ? { ALLOW_REGISTER: 'true' } : {}) });

  for (let i = 0; i < 100; i++) {
    const { status } = await worker.fetch(`${origin}/api/verification`, { headers: { 'cf-connecting-ip': '127.0.0.1' } });

    if ((status === 403) !== open) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`The Worker did not reload with registration ${open ? 'open' : 'closed'}.`);
}

async function forward(target, stream, res, url, req) {
  const headers = new Headers();

  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined && !['host', 'connection', 'cf-connecting-ip'].includes(name)) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  if (!headers.has('referer') && !headers.has('origin')) headers.set('referer', `${origin}/`);
  if (req.headers['x-real-ip']) headers.set('cf-connecting-ip', String(req.headers['x-real-ip']));
  else headers.set('cf-connecting-ip', '127.0.0.1');

  const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Readable.toWeb(stream);
  const response = await target.fetch(`${origin}${url}`, { method: req.method, headers, body, duplex: body ? 'half' : undefined, redirect: 'manual' });
  const out = {};

  response.headers.forEach((value, name) => {
    if (name !== 'content-encoding' && name !== 'transfer-encoding') out[name] = value;
  });

  const payload = req.method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await response.arrayBuffer());

  res.writeHead(response.status, out);
  res.end(payload);
}

const server = http.createServer((req, res) => {
  const url = String(req.url || '');

  if (!url.startsWith('/')) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Bad request.\n');

    return;
  }

  const fail = (err) => {
    console.error(err);
    if (!res.headersSent) res.writeHead(502);
    res.end();
  };

  if (url === '/__register' && req.method === 'POST') {
    const body = new Promise((resolve) => {
      const chunks = [];

      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
    });

    gate = gate.then(async () => {
      try {
        await registration(true);
        req.headers['content-length'] = String((await body).length);
        await forward(worker, Readable.from([await body]), res, '/api/user', req);
      } catch (err) {
        fail(err);
      } finally {
        await registration(false).catch(fail);
      }
    });

    return;
  }

  gate.then(() => forward(worker, req, res, url, req)).catch(fail);
});

server.listen(port, () => console.log(`${origin}/`));

const stop = async () => {
  server.close();
  await worker.dispose().catch(() => {});
  process.exit(0);
};

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
