// /api/passkey: the administrator signs in with a passkey (WebAuthn) and manages them from the profile page.
// Challenges are stateless (HMAC-signed with JWT_TOKEN) and single use (marked in wl_Limits).
import crypto from 'node:crypto';

import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';

import { signToken, verifyToken } from './auth.js';
import { equals } from './db.js';
import { JSON_TYPE } from './http.js';
import { StoreError, cleanName, entryOf } from './passkey-store.js';

const PREFIX = '/api/passkey';

const CHALLENGE_TTL = 5 * 60 * 1000;
const BODY_LIMIT = 64 * 1024;
const B64URL = /^[A-Za-z0-9_-]+$/u;
const HEADERS = { 'content-type': JSON_TYPE, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

class PasskeyError extends Error {
  constructor(status, errno, message) {
    super(message);
    this.status = status;
    this.errno = errno;
  }
}

/** The path, slashes collapsed, when it is under /api/passkey. */
export function passkeyPath(path) {
  const collapsed = path.replace(/\/{2,}/gu, '/');

  return collapsed === PREFIX || collapsed.startsWith(`${PREFIX}/`) ? collapsed : null;
}

const originOf = (value) => {
  try {
    const url = new URL(String(value || '').trim());

    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
};

export function createChallenges({ secret, limits, now = Date.now, ttl = CHALLENGE_TTL }) {
  const invalid = () => new PasskeyError(400, 'passkey_challenge_invalid', 'The sign-in request is not valid. Try again.');

  const key = () => {
    if (!secret) throw new PasskeyError(503, 'passkey_not_configured', 'Passkeys are not configured on this server.');

    return crypto.createHmac('sha256', String(secret)).update('line-passkey-challenge').digest();
  };
  const mac = (body) => crypto.createHmac('sha256', key()).update(body).digest('base64url');

  return {
    issue(purpose, extra = {}) {
      const bytes = crypto.randomBytes(32);
      const challenge = bytes.toString('base64url');
      const body = Buffer.from(JSON.stringify({ ...extra, p: purpose, c: challenge, e: now() + ttl })).toString('base64url');

      return { bytes: new Uint8Array(bytes), challenge, token: `${body}.${mac(body)}` };
    },
    async verify(token, purpose) {
      const parts = typeof token === 'string' ? token.split('.') : [];

      if (parts.length !== 2 || !B64URL.test(parts[0]) || !B64URL.test(parts[1])) throw invalid();

      const expected = Buffer.from(mac(parts[0]));
      const given = Buffer.from(parts[1]);

      if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) throw invalid();

      let payload;

      try {
        payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      } catch {
        throw invalid();
      }

      if (payload?.p !== purpose || typeof payload.c !== 'string' || typeof payload.e !== 'number') throw invalid();
      if (payload.e <= now()) throw new PasskeyError(400, 'passkey_challenge_expired', 'The sign-in request expired. Try again.');
      if (!(await limits.once(`challenge:${payload.c}`, payload.e))) {
        throw new PasskeyError(400, 'passkey_challenge_used', 'This sign-in request was already used. Try again.');
      }

      return payload;
    },
  };
}

async function readBody(request) {
  const text = await request.text();

  if (text.length > BODY_LIMIT) throw new PasskeyError(413, 'passkey_body_too_large', 'Request body is too large.');

  try {
    const body = text ? JSON.parse(text) : {};

    return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  } catch {
    throw new PasskeyError(400, 'passkey_bad_request', 'Request body must be JSON.');
  }
}

const blocked = (user) => user?.type === 'banned' || /^verify:/iu.test(user?.type ?? '');

const respond = (status, payload, headers = {}) => new Response(JSON.stringify(payload), { status, headers: { ...HEADERS, ...headers } });

/**
 * The passkey routes for one request. `ctx` carries env, settings, db, limits, passkeys (the store), ip, and
 * userAvatar(user).
 */
export async function handlePasskey(ctx, path) {
  const { request, env, settings } = ctx;
  const secret = settings.jwtKey;
  const challenges = createChallenges({ secret, limits: ctx.limits });
  const store = ctx.passkeys;

  const expected = () => {
    const origin = originOf(env.PASSKEY_ORIGIN) || new URL(request.url).origin;
    const rpID = String(env.PASSKEY_RP_ID || '').trim().toLowerCase() || new URL(origin).hostname;

    return { origin, rpID };
  };

  const rpName = () => {
    const name = settings.siteName || 'Steve Hoang';

    return /^comments\b/iu.test(name) ? name : `Comments · ${name}`;
  };

  const limit = async (name, max) => {
    const { count } = await ctx.limits.hit(`${name}:${ctx.ip}`, 60 * 1000);

    if (count > max) throw new PasskeyError(429, 'passkey_rate_limited', 'Too many attempts. Wait a minute and try again.');
  };

  const findUser = async (id) => (await ctx.db.users.select([equals('id', id)]))[0] ?? null;

  async function admin() {
    const match = /^Bearer\s+(\S+)$/u.exec(request.headers.get('authorization') || '');
    const userId = match ? verifyToken(match[1], secret) : '';

    if (!userId) throw new PasskeyError(401, 'passkey_unauthorized', 'Sign in first.');

    const user = await findUser(userId);

    if (!user || blocked(user)) throw new PasskeyError(401, 'passkey_unauthorized', 'Sign in first.');
    if (user.type !== 'administrator') throw new PasskeyError(403, 'passkey_forbidden', 'Only the administrator can manage passkeys.');

    return user;
  }

  const view = (user, list) =>
    list.map(({ id, name, createdAt, lastUsedAt = '', transports = [], userId }) => ({ id, name, createdAt, lastUsedAt, transports, mine: userId === String(user.objectId) }));

  async function summary(user) {
    const passkeys = await store.list();

    return { enabled: passkeys.length > 0, rpID: expected().rpID, passkeys: view(user, passkeys) };
  }

  async function registerOptions() {
    const user = await admin();
    const { rpID } = expected();
    const userId = String(user.objectId);
    const passkeys = await store.list();
    const { bytes, token } = challenges.issue('register', { u: userId });
    const options = await generateRegistrationOptions({
      rpName: rpName(),
      rpID,
      userName: user.email || user.display_name || userId,
      userDisplayName: user.display_name || user.email || userId,
      userID: new Uint8Array(Buffer.from(userId, 'utf8')),
      challenge: bytes,
      timeout: CHALLENGE_TTL,
      attestationType: 'none',
      excludeCredentials: passkeys
        .filter((entry) => entry.userId === userId)
        .map(({ id, transports }) => ({ id, transports: transports?.length ? transports : undefined })),
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    });

    return { options, challengeToken: token };
  }

  async function register() {
    const user = await admin();
    const body = await readBody(request);
    const payload = await challenges.verify(body.challengeToken, 'register');
    const userId = String(user.objectId);

    if (payload.u !== userId) throw new PasskeyError(400, 'passkey_challenge_invalid', 'The sign-in request is not valid. Try again.');

    const { origin, rpID } = expected();
    let verification;

    try {
      verification = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: payload.c,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
      });
    } catch (err) {
      throw new PasskeyError(400, 'passkey_invalid', `The passkey could not be verified: ${err.message}`);
    }

    if (!verification.verified) throw new PasskeyError(400, 'passkey_invalid', 'The passkey could not be verified.');

    const { credential } = verification.registrationInfo;
    const passkeys = await store.list();
    const entry = entryOf({
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      userId,
      name: cleanName(body.name) || `Passkey ${passkeys.length + 1}`,
      transports: credential.transports,
    });

    if (!entry) throw new PasskeyError(400, 'passkey_invalid', 'The passkey could not be stored.');

    const saved = await store.add(entry);

    return { ...(await summary(user)), entry: view(user, [saved || entry])[0] };
  }

  const credentialId = (id) => {
    if (!/^[A-Za-z0-9_-]{1,1400}$/u.test(id)) throw new PasskeyError(404, 'passkey_unknown', 'This passkey is not registered.');

    return id;
  };

  async function remove(id) {
    const user = await admin();
    const removed = await store.remove(credentialId(id));

    return { ...(await summary(user)), removed: removed.id };
  }

  async function rename(id) {
    const user = await admin();
    const body = await readBody(request);

    await store.rename(credentialId(id), body.name);

    return summary(user);
  }

  async function loginOptions() {
    await limit('passkey-options', 30);

    if (!(await store.list()).length) throw new PasskeyError(404, 'passkey_not_configured', 'Passkeys are not configured on this server.');

    const { rpID } = expected();
    const { bytes, token } = challenges.issue('login');
    const options = await generateAuthenticationOptions({ rpID, challenge: bytes, timeout: CHALLENGE_TTL, userVerification: 'required' });

    return { options, challengeToken: token };
  }

  async function login() {
    await limit('passkey-verify', 10);

    const body = await readBody(request);
    const payload = await challenges.verify(body.challengeToken, 'login');
    const response = body.response && typeof body.response === 'object' ? body.response : {};
    const entry = typeof response.id === 'string' && response.id ? await store.find(response.id) : null;

    if (!entry) throw new PasskeyError(404, 'passkey_unknown', 'This passkey is not registered for this site.');

    const userHandle = response.response?.userHandle;

    if (userHandle && userHandle !== Buffer.from(entry.userId, 'utf8').toString('base64url')) {
      throw new PasskeyError(400, 'passkey_invalid', 'The passkey could not be verified.');
    }

    const { origin, rpID } = expected();
    let verification;

    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: payload.c,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: {
          id: entry.id,
          publicKey: new Uint8Array(Buffer.from(entry.publicKey, 'base64url')),
          counter: 0,
          transports: entry.transports?.length ? entry.transports : undefined,
        },
        requireUserVerification: true,
      });
    } catch (err) {
      throw new PasskeyError(400, 'passkey_invalid', `The passkey could not be verified: ${err.message}`);
    }

    if (!verification.verified) throw new PasskeyError(400, 'passkey_invalid', 'The passkey could not be verified.');

    const user = await findUser(entry.userId);

    if (!user || blocked(user) || user.type !== 'administrator') {
      throw new PasskeyError(403, 'passkey_forbidden', 'This passkey belongs to an account that cannot sign in.');
    }

    await store.touch(entry.id);

    return { ...user, avatar: ctx.userAvatar(user), password: null, token: signToken(user.objectId, secret) };
  }

  const ROUTES = {
    '': { GET: async () => summary(await admin()) },
    'register/options': { POST: registerOptions },
    register: { POST: register },
    'login/options': { POST: loginOptions },
    login: { POST: login },
  };
  const ITEM = { DELETE: remove, PATCH: rename };

  const name = path.slice(PREFIX.length).replace(/^\/|\/$/gu, '');
  let methods = ROUTES[name];
  let param;

  if (!methods && name && !name.includes('/')) {
    methods = ITEM;
    try {
      param = decodeURIComponent(name);
    } catch {
      param = '';
    }
  }

  try {
    if (!methods) throw new PasskeyError(404, 'passkey_not_found', 'Not found.');

    const handler = methods[request.method];

    if (!handler) return respond(405, { errno: 'passkey_method_not_allowed', errmsg: 'Method not allowed.' }, { allow: Object.keys(methods).join(', ') });

    return respond(200, { errno: 0, errmsg: '', data: await handler(param) });
  } catch (err) {
    if (err instanceof PasskeyError || err instanceof StoreError) return respond(err.status, { errno: err.errno, errmsg: err.message });

    console.error('[passkey]', err);

    return respond(500, { errno: 'passkey_server_error', errmsg: 'Server error.' });
  }
}
