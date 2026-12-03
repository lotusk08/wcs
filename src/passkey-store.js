// The administrator's passkeys, in D1 (wl_Passkeys). A removed passkey keeps its row, without its public key.
import { TABLES } from './config.js';

const B64URL = /^[A-Za-z0-9_-]+$/u;
const TRANSPORT = /^[a-z-]{1,32}$/u;
const MAX_ID = 1400;
const MAX_KEY = 8000;
const MAX_USER = 64;
const MAX_NAME = 64;
const TABLE = `"${TABLES.passkeys}"`;

export class StoreError extends Error {
  constructor(status, errno, message) {
    super(message);
    this.status = status;
    this.errno = errno;
  }
}

export const cleanName = (value) =>
  typeof value === 'string'
    ? value
        .replace(/\p{Cc}+/gu, ' ')
        .replace(/\s{2,}/gu, ' ')
        .trim()
        .slice(0, MAX_NAME)
    : '';

const reasonOf = (err) => String(err?.message || err).split(/, SQL: |\n/u)[0];

/** A passkey to store, checked: base64url id and key within bounds, a user id, a name, known-looking transports. */
export function entryOf(item) {
  if (!item || typeof item !== 'object') return null;

  const id = typeof item.id === 'string' ? item.id.trim() : '';
  const publicKey = typeof item.publicKey === 'string' ? item.publicKey.trim() : '';
  const userId = ['string', 'number'].includes(typeof item.userId) ? String(item.userId).trim() : '';

  if (!B64URL.test(id) || id.length > MAX_ID) return null;
  if (!B64URL.test(publicKey) || publicKey.length > MAX_KEY) return null;
  if (!userId || userId.length > MAX_USER) return null;

  const transports = Array.isArray(item.transports) ? [...new Set(item.transports.filter((t) => typeof t === 'string' && TRANSPORT.test(t)))] : [];

  return { id, publicKey, userId, name: cleanName(item.name) || 'Passkey', transports, createdAt: typeof item.createdAt === 'string' ? item.createdAt : '' };
}

const rowOf = (row) => ({
  id: String(row.credential_id),
  publicKey: String(row.public_key || ''),
  userId: String(row.user_id || ''),
  name: cleanName(row.name) || 'Passkey',
  transports: String(row.transports || '')
    .split(',')
    .filter((t) => TRANSPORT.test(t)),
  createdAt: String(row.created_at || ''),
  lastUsedAt: String(row.last_used_at || ''),
  removedAt: String(row.removed_at || ''),
});

const active = (row) => !row.removedAt && row.publicKey;

export function createPasskeyStore(d1, { now = Date.now, logger = console } = {}) {
  const time = () => new Date(now()).toISOString();

  const guard = async (what, run) => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof StoreError) throw err;
      logger.error(`[passkey] could not ${what}:`, err);
      throw new StoreError(503, 'passkey_storage_error', `Passkeys could not be ${what === 'read passkeys' ? 'read' : 'saved'}: ${reasonOf(err)}`);
    }
  };

  const rows = () => guard('read passkeys', async () => (await d1.prepare(`SELECT * FROM ${TABLE} ORDER BY id ASC`).all()).results.map(rowOf));
  const one = (id) =>
    guard('read passkeys', async () => {
      const row = await d1.prepare(`SELECT * FROM ${TABLE} WHERE credential_id = ?`).bind(id).first();

      return row ? rowOf(row) : null;
    });

  /** The passkeys in use. */
  const list = async () => (await rows()).filter(active);

  async function add(entry) {
    const existing = await one(entry.id);

    if (existing && active(existing)) throw new StoreError(409, 'passkey_exists', 'This passkey is already registered.');

    const at = time();
    const data = [entry.publicKey, entry.userId, entry.name, entry.transports.join(','), 'app', at];

    await guard('save the passkey', () =>
      existing
        ? d1
            .prepare(`UPDATE ${TABLE} SET public_key = ?, user_id = ?, name = ?, transports = ?, source = ?, created_at = ?, last_used_at = '', removed_at = '' WHERE credential_id = ?`)
            .bind(...data, entry.id)
            .run()
        : d1
            .prepare(`INSERT INTO ${TABLE} (public_key, user_id, name, transports, source, created_at, credential_id) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .bind(...data, entry.id)
            .run(),
    );

    return one(entry.id);
  }

  async function remove(id) {
    const found = await one(id);

    if (!found || !active(found)) throw new StoreError(404, 'passkey_unknown', 'This passkey is not registered.');

    await guard('remove the passkey', () => d1.prepare(`UPDATE ${TABLE} SET public_key = '', removed_at = ? WHERE credential_id = ?`).bind(time(), id).run());

    return found;
  }

  async function rename(id, name) {
    const clean = cleanName(name);

    if (!clean) throw new StoreError(400, 'passkey_bad_request', 'Give the passkey a name.');

    const found = await one(id);

    if (!found || !active(found)) throw new StoreError(404, 'passkey_unknown', 'This passkey is not registered.');

    await guard('rename the passkey', () => d1.prepare(`UPDATE ${TABLE} SET name = ? WHERE credential_id = ?`).bind(clean, id).run());

    return { ...found, name: clean };
  }

  /** The passkey in use with this credential id, or null. */
  async function find(id) {
    const found = await one(id);

    return found && active(found) ? found : null;
  }

  async function touch(id) {
    try {
      await d1.prepare(`UPDATE ${TABLE} SET last_used_at = ? WHERE credential_id = ?`).bind(time(), id).run();
    } catch (err) {
      logger.error('[passkey] could not record the sign-in:', err);
    }
  }

  return { list, add, remove, rename, find, touch };
}
