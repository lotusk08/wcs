// The summary IO, the owner's hub, shows on Line's page: comment counts only, never a name, an address or a text.
// IO asks with a service ticket signed with the secret both share (HUB_SECRET here, HUB_SECRET_LINE in IO).
const APP = 'line';
const KIND = 's1';
const TICKET_MS = 60_000;
const encoder = new TextEncoder();
const SHOWN = "status NOT IN ('waiting', 'spam')";

function fromBase64url(value) {
  if (!/^[A-Za-z0-9_-]*$/u.test(value)) return null;
  const padded = value.replace(/-/gu, '+').replace(/_/gu, '/') + '==='.slice((value.length + 3) % 4);

  try {
    return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Whether `token` is a live service ticket for Line, signed with `secret`. */
async function validTicket(secret, token, now = Date.now()) {
  if (typeof secret !== 'string' || secret.length < 32 || typeof token !== 'string' || token.length > 256) return false;
  const parts = token.split('.');

  if (parts.length !== 5) return false;
  const [kind, app, expiresText, nonce, signatureText] = parts;

  if (kind !== KIND || app !== APP || !/^[0-9]{13}$/u.test(expiresText) || !/^[A-Za-z0-9_-]{16,64}$/u.test(nonce)) return false;
  const expires = Number(expiresText);

  if (expires <= now || expires > now + 2 * TICKET_MS) return false;
  const signature = fromBase64url(signatureText);

  if (!signature || signature.length !== 32) return false;
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);

  return crypto.subtle.verify('HMAC', key, signature, encoder.encode(`${kind}.${app}.${expiresText}.${nonce}`));
}

const count = (row) => Number(row?.n ?? 0);

/** The counts IO shows: by status, the last 30 days by day, the pages most talked about and when comments came. */
async function summary(db) {
  const [statuses, pages, days, top, latest] = await db.batch([
    db.prepare('SELECT status, COUNT(*) AS n FROM wl_Comment GROUP BY status'),
    db.prepare(`SELECT COUNT(DISTINCT url) AS n FROM wl_Comment WHERE ${SHOWN}`),
    db.prepare(`SELECT substr(insertedAt, 1, 10) AS day, COUNT(*) AS n FROM wl_Comment WHERE ${SHOWN} AND insertedAt >= strftime('%Y-%m-%d %H:%M:%S', 'now', '-30 days') GROUP BY day ORDER BY day`),
    db.prepare(`SELECT url, COUNT(*) AS n, MAX(insertedAt) AS last FROM wl_Comment WHERE ${SHOWN} GROUP BY url ORDER BY n DESC, last DESC LIMIT 8`),
    db.prepare(`SELECT url, insertedAt AS at FROM wl_Comment WHERE ${SHOWN} ORDER BY insertedAt DESC LIMIT 10`),
  ]);
  const of = (status) => statuses.results.filter((row) => row.status === status).reduce((sum, row) => sum + count(row), 0);
  const waiting = of('waiting');
  const spam = of('spam');
  const shown = statuses.results.reduce((sum, row) => sum + count(row), 0) - waiting - spam;
  const stamp = (value) => (typeof value === 'string' && value ? `${value.replace(' ', 'T')}Z` : '');

  return {
    shown,
    waiting,
    spam,
    pages: count(pages.results[0]),
    days: days.results.map((row) => ({ day: String(row.day), comments: count(row) })),
    top: top.results.map((row) => ({ url: String(row.url ?? ''), comments: count(row), last: stamp(row.last) })),
    latest: latest.results.map((row) => ({ url: String(row.url ?? ''), at: stamp(row.at) })),
  };
}

/** GET /api/hub/summary with `authorization: Hub <ticket>`. */
export async function hubSummary(request, env) {
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

  if (request.method !== 'GET') return new Response('{"error":"GET only"}', { status: 405, headers: { ...headers, allow: 'GET' } });
  const token = (request.headers.get('authorization') || '').replace(/^Hub /u, '');

  if (!(await validTicket(env.HUB_SECRET, token))) return new Response('{"error":"Not linked"}', { status: 401, headers });

  return new Response(JSON.stringify(await summary(env.DB)), { headers });
}
