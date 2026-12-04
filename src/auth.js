// Sign-in primitives, compatible with what Waline stored and issued: tokens are jsonwebtoken's
// jwt.sign(objectId, JWT_TOKEN) (HS256, the id as the payload), written out with node:crypto to spare the Worker the
// library; passwords are phpass's bcrypt ($2a$08$); 2FA is speakeasy's TOTP (RFC 6238: base32 secret, SHA-1, 6 digits,
// 30 s steps, two steps either way), written out here because speakeasy's base32 decoder hands node:crypto an Array on
// Workers.
import crypto from 'node:crypto';

import phpass from 'phpass';

const SALT_ALPHABET = './ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

// jsonwebtoken's header for a text payload: no "typ".
const TOKEN_HEADER = Buffer.from('{"alg":"HS256"}').toString('base64url');
const mac = (data, key) => crypto.createHmac('sha256', key).update(data).digest('base64url');
const decoded = (part) => Buffer.from(part, 'base64url').toString('utf8');

/** jsonwebtoken's jwt.sign(String(userId), key), byte for byte. */
export function signToken(userId, key) {
  const body = `${TOKEN_HEADER}.${Buffer.from(String(userId)).toString('base64url')}`;

  return `${body}.${mac(body, key)}`;
}

/** The user id a token was signed for (HS256 with `key`), or '' when the token is not one this key signed. */
export function verifyToken(token, key) {
  const parts = String(token || '').split('.');

  if (!key || parts.length !== 3 || parts.some((part) => !/^[\w-]+$/u.test(part))) return '';

  const [head, payload, signature] = parts;
  const expected = Buffer.from(mac(`${head}.${payload}`, key));
  const given = Buffer.from(signature);

  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return '';

  try {
    const header = JSON.parse(decoded(head));

    if (header?.alg !== 'HS256') return '';

    // As jsonwebtoken: a "JWT"-typed payload is JSON (claims, unless it is a string); otherwise it is the text itself.
    const id = header.typ?.toLowerCase?.() === 'jwt' ? JSON.parse(decoded(payload)) : decoded(payload);

    return typeof id === 'string' ? id : '';
  } catch {
    return '';
  }
}

// phpass draws its salt from Math.random; this draws 16 bytes from crypto and encodes them as phpass does (bcrypt's
// base64, 22 characters), then lets phpass hash.
function salt() {
  const bytes = crypto.randomBytes(16);
  let out = '';
  let bits = 0;
  let value = 0;

  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      out += SALT_ALPHABET[(value >> bits) & 63];
    }
  }
  if (bits) out += SALT_ALPHABET[(value << (6 - bits)) & 63];

  return `$2a$08$${out.slice(0, 22)}`;
}

export function hashPassword(password) {
  return new phpass.PasswordHash().bcrypt.hash(String(password), salt());
}

export function checkPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string' || stored.length < 29) return false;

  const hashed = new phpass.PasswordHash().bcrypt.hash(password, stored.slice(0, 29));

  return hashed.length === stored.length && crypto.timingSafeEqual(Buffer.from(hashed), Buffer.from(stored));
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(bytes) {
  let out = '';
  let bits = 0;
  let value = 0;

  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(value >> bits) & 31];
    }
  }
  if (bits) out += BASE32[(value << (5 - bits)) & 31];

  return out;
}

function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=]/gu, '');
  const out = [];
  let bits = 0;
  let value = 0;

  for (const char of clean) {
    const index = BASE32.indexOf(char);

    if (index === -1) return null;
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 0xff);
    }
  }

  return Buffer.from(out);
}

function totp(secret, counter) {
  const message = Buffer.alloc(8);

  message.writeBigUInt64BE(BigInt(counter));

  const digest = crypto.createHmac('sha1', secret).update(message).digest();
  const offset = digest[digest.length - 1] & 0xf;
  const code = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;

  return String(code).padStart(6, '0');
}

/** Whether `code` is the TOTP for `secret` (base32) within two 30-second steps of `now`. */
export function verifyTotp(secret, code, now = Date.now()) {
  const key = typeof secret === 'string' && secret ? base32Decode(secret) : null;
  const given = String(code ?? '');

  if (!key?.length || !/^\d{6}$/u.test(given)) return false;

  const counter = Math.floor(now / 30_000);

  for (let step = -2; step <= 2; step++) {
    const expected = totp(key, counter + step);

    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given))) return true;
  }

  return false;
}

/** A new 2FA secret, as speakeasy.generateSecret({ length: 20, name }) answered it: 32 base32 characters. */
export function newTotpSecret(name) {
  const secret = base32Encode(crypto.randomBytes(20));

  return { otpauth_url: `otpauth://totp/${encodeURIComponent(name)}?secret=${secret}`, secret };
}
