// Turns the export from the old server (admin, Migration, Export: waline.json) into SQL for D1. Comments, page
// counters and users carry over with their ids (so replies and sign-in tokens still match), password hashes and 2FA
// secrets included; dates become UTC 'YYYY-MM-DD HH:MM:SS'. A comment's region (shown to the administrator) is looked
// up from its IP with ip2region, as Waline did. Passkeys carry over too when the export has them (scripts/tidb-to-d1.js
// reads them from TiDB; the admin's export does not include them).
//
//   npm run import:waline -- waline.json            writes waline.sql next to it
//   npx wrangler d1 execute line --remote --file waline.sql
//
// The SQL first empties wl_Comment, wl_Counter and wl_Users (and wl_Passkeys, when the export has passkeys): run it on
// the new database before it takes comments.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import ip2region from 'ip2region';

import { COMMENT_COLUMNS, COUNTER_COLUMNS, USER_COLUMNS, datetime, timeOf } from '../src/db.js';

const PASSKEY_COLUMNS = ['credential_id', 'public_key', 'user_id', 'name', 'transports', 'source', 'created_at', 'last_used_at', 'removed_at'];
const TABLES = [
  { name: 'Comment', table: 'wl_Comment', columns: COMMENT_COLUMNS },
  { name: 'Counter', table: 'wl_Counter', columns: COUNTER_COLUMNS },
  { name: 'Users', table: 'wl_Users', columns: USER_COLUMNS },
  // Only when the export has them; every column is text and required.
  { name: 'Passkeys', table: 'wl_Passkeys', columns: PASSKEY_COLUMNS, optional: true },
];
const DATES = new Set(['insertedAt', 'createdAt', 'updatedAt']);
const INTEGERS = new Set(['user_id', 'pid', 'rid', 'sticky', 'like', 'time', ...Array.from({ length: 9 }, (_, i) => `reaction${i}`)]);
const REQUIRED_TEXT = new Set(['status', 'addr', 'display_name', 'email', 'password', 'type']);

const quote = (name) => `"${name.replaceAll('"', '""')}"`;

function literal(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';

  return `'${String(value).replaceAll("'", "''")}'`;
}

function integer(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return Number(value);

  const number = Number(value);

  return Number.isInteger(number) ? number : null;
}

function date(value) {
  if (value === null || value === undefined || value === '') return null;

  const time = timeOf(typeof value === 'number' ? new Date(value) : value);

  if (Number.isNaN(time)) throw new Error(`Not a date: ${JSON.stringify(value)}`);

  return datetime(time);
}

/** ip2region's answer for `ip` as Waline's admin showed it: province, city and network, without repeats. */
export function regionLookup() {
  const IP2Region = ip2region.default ?? ip2region;
  const search = new IP2Region();

  return (ip) => {
    if (!ip) return '';

    try {
      const found = search.search(String(ip).split(',')[0].trim());

      return found ? [...new Set([found.province, found.city, found.isp].filter(Boolean))].join(' ') : '';
    } catch {
      return '';
    }
  };
}

/** The export's tables: the file as the admin downloaded it, or the API answer around it. */
export function exportedTables(input) {
  const body = input?.type === 'waline' ? input : input?.data;

  if (body?.type !== 'waline' || typeof body.data !== 'object' || body.data === null) {
    throw new Error('This is not a Waline export: expected {"type": "waline", "data": {"Comment": [...], ...}}.');
  }

  return body.data;
}

/** SQL that replaces the tables with the export's rows. `region(ip)` fills in a comment's region. */
export function toSql(input, { region = () => '' } = {}) {
  const data = exportedTables(input);
  const tables = TABLES.filter(({ name, optional }) => !optional || Array.isArray(data[name]));
  const lines = ['-- From a Waline export: comments, page counters and users (and passkeys), with their ids.'];
  const counts = {};

  for (const { table } of tables) lines.push(`DELETE FROM ${table};`);

  for (const { name, table, columns, optional } of tables) {
    const rows = Array.isArray(data[name]) ? data[name] : [];

    counts[name] = rows.length;

    for (const row of rows) {
      const id = integer(row.objectId ?? row.id);

      if (id === null || id < 1) throw new Error(`${name}: ${JSON.stringify(row.objectId ?? row.id)} is not a numeric id; this script reads TiDB/MySQL exports.`);

      const values = { ...row };

      if (name === 'Comment') {
        values.insertedAt ||= values.createdAt || values.updatedAt;
        values.createdAt ||= values.insertedAt;
        values.updatedAt ||= values.createdAt;
        if (!values.addr) values.addr = region(values.ip);
      }

      const names = ['id', ...columns];
      const out = [id];

      for (const column of columns) {
        let value = values[column];

        if (DATES.has(column)) value = date(value);
        else if (INTEGERS.has(column)) value = integer(value);
        else if (value !== null && value !== undefined && typeof value === 'object') value = JSON.stringify(value);

        if ((value === null || value === undefined) && (optional || REQUIRED_TEXT.has(column))) value = '';
        if ((value === null || value === undefined) && name === 'Counter' && column === 'url') value = '';
        out.push(value);
      }

      lines.push(`INSERT INTO ${table} (${names.map(quote).join(', ')}) VALUES (${out.map(literal).join(', ')});`);
    }
  }

  return { sql: `${lines.join('\n')}\n`, counts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [source, target] = process.argv.slice(2);

  if (!source) {
    console.error('Usage: npm run import:waline -- waline.json [out.sql]');
    process.exit(1);
  }

  const out = target || path.join(path.dirname(source), `${path.basename(source, path.extname(source))}.sql`);
  const { sql, counts } = toSql(JSON.parse(fs.readFileSync(source, 'utf8')), { region: regionLookup() });

  fs.writeFileSync(out, sql);
  console.error(`${out}: ${counts.Comment} comments, ${counts.Counter} counters, ${counts.Users} users${counts.Passkeys === undefined ? '' : `, ${counts.Passkeys} passkeys`}.`);
  console.error(`Next: npx wrangler d1 execute line --remote --file ${out}`);
}
