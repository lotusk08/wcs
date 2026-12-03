// D1 access for Waline's tables. Rows come back as Waline's storage answered them: `id` renamed `objectId`.
import { TABLES } from './config.js';

export const COMMENT_COLUMNS = ['user_id', 'comment', 'insertedAt', 'ip', 'link', 'mail', 'nick', 'pid', 'rid', 'sticky', 'status', 'like', 'ua', 'url', 'addr', 'createdAt', 'updatedAt'];
export const USER_COLUMNS = ['display_name', 'email', 'password', 'type', 'label', 'url', 'avatar', 'github', 'twitter', 'facebook', 'google', 'weibo', 'qq', 'oidc', 'huawei', '2fa', 'createdAt', 'updatedAt'];
export const COUNTER_COLUMNS = ['time', 'reaction0', 'reaction1', 'reaction2', 'reaction3', 'reaction4', 'reaction5', 'reaction6', 'reaction7', 'reaction8', 'url', 'createdAt', 'updatedAt'];
export const PUBLIC_FIELDS = ['status', 'comment', 'insertedAt', 'link', 'mail', 'nick', 'pid', 'rid', 'ua', 'ip', 'user_id', 'sticky', 'like'];
export const USER_FIELDS = ['display_name', 'email', 'url', 'type', 'avatar', 'label'];

const q = (name) => `"${name.replaceAll('"', '""')}"`;
const fields = (list) => (list ? ['id', ...list].map(q).join(', ') : '*');

/** 'YYYY-MM-DD HH:MM:SS' in UTC, the form TiDB stored and SQLite compares as text. */
export const datetime = (date = new Date()) => new Date(date).toISOString().slice(0, 19).replace('T', ' ');

/** Milliseconds for a stored date: UTC 'YYYY-MM-DD HH:MM:SS', or any form Date reads. */
export function timeOf(value) {
  if (value instanceof Date) return value.getTime();

  const text = String(value ?? '');
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/u.exec(text);

  return new Date(match ? `${match[1]}T${match[2]}Z` : text).getTime();
}

const toObject = ({ id, ...row }) => ({ ...row, objectId: id });

/** A WHERE clause from conditions: [sql, ...params] pairs, falsy entries skipped. */
export function where(conditions) {
  const parts = conditions.filter(Boolean);

  return {
    sql: parts.length ? ` WHERE ${parts.map(([sql]) => `(${sql})`).join(' AND ')}` : '',
    params: parts.flatMap(([, ...params]) => params),
  };
}

/** `column = ?`, or `column IS NULL` for a missing value, as Waline's SQL storage read `undefined`. */
export const equals = (column, value) => (value === undefined || value === null ? [`${q(column)} IS NULL`] : [`${q(column)} = ?`, value]);

export const notHidden = () => [`${q('status')} NOT IN ('waiting', 'spam')`];

export const inList = (column, values) => (values.length ? [`${q(column)} IN (${values.map(() => '?').join(', ')})`, ...values] : ['0']);

export function createDb(d1) {
  const all = async (sql, params = []) => (await d1.prepare(sql).bind(...params).all()).results;
  const first = async (sql, params = []) => d1.prepare(sql).bind(...params).first();

  async function select(table, conditions = [], { field, order, limit, offset } = {}) {
    const { sql, params } = where(conditions);
    let query = `SELECT ${fields(field)} FROM ${q(table)}${sql}`;

    if (order) query += ` ORDER BY ${order}`;
    if (limit !== undefined || offset) query += ` LIMIT ${Math.max(0, Math.trunc(limit ?? -1))} OFFSET ${Math.max(0, Math.trunc(offset ?? 0))}`;

    return (await all(query, params)).map(toObject);
  }

  async function count(table, conditions = []) {
    const { sql, params } = where(conditions);

    return (await first(`SELECT COUNT(*) AS count FROM ${q(table)}${sql}`, params)).count;
  }

  async function groupCount(table, conditions, group) {
    const { sql, params } = where(conditions);
    const cols = group.map(q).join(', ');

    return all(`SELECT ${cols}, COUNT(*) AS count FROM ${q(table)}${sql} GROUP BY ${cols}`, params);
  }

  async function insert(table, columns, data) {
    const keys = columns.filter((key) => data[key] !== undefined);
    const row = await first(
      `INSERT INTO ${q(table)} (${keys.map(q).join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`,
      keys.map((key) => data[key]),
    );

    return row.id;
  }

  async function update(table, columns, data, conditions) {
    const keys = columns.filter((key) => data[key] !== undefined);

    if (!keys.length) return;

    const { sql, params } = where(conditions);

    await d1
      .prepare(`UPDATE ${q(table)} SET ${keys.map((key) => `${q(key)} = ?`).join(', ')}${sql}`)
      .bind(...keys.map((key) => data[key]), ...params)
      .run();
  }

  async function remove(table, conditions) {
    const { sql, params } = where(conditions);

    await d1.prepare(`DELETE FROM ${q(table)}${sql}`).bind(...params).run();
  }

  return {
    d1,
    select,
    count,
    groupCount,
    insert,
    update,
    remove,
    comments: {
      select: (conditions, options) => select(TABLES.comment, conditions, options),
      count: (conditions) => count(TABLES.comment, conditions),
      groupCount: (conditions, group) => groupCount(TABLES.comment, conditions, group),
      insert: (data) => insert(TABLES.comment, COMMENT_COLUMNS, data),
      update: (data, conditions) => update(TABLES.comment, COMMENT_COLUMNS, data, conditions),
      remove: (conditions) => remove(TABLES.comment, conditions),
      byId: async (id) => (await select(TABLES.comment, [equals('id', id)]))[0],
      raw: async (id) => first(`SELECT * FROM ${q(TABLES.comment)} WHERE "id" = ?`, [id]),
    },
    users: {
      select: (conditions, options) => select(TABLES.users, conditions, options),
      count: (conditions) => count(TABLES.users, conditions),
      insert: (data) => insert(TABLES.users, USER_COLUMNS, data),
      update: (data, conditions) => update(TABLES.users, USER_COLUMNS, data, conditions),
      remove: (conditions) => remove(TABLES.users, conditions),
      byId: async (id) => (await select(TABLES.users, [equals('id', id)]))[0],
      byIds: async (ids, field = USER_FIELDS) => (ids.length ? select(TABLES.users, [inList('id', ids)], { field }) : []),
    },
    counter: {
      select: () => select(TABLES.counter),
    },
  };
}
