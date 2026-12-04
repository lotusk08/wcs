// Pulls the old server's data straight from TiDB, for when the admin's export is not at hand, and writes it twice:
// as Waline's export with the passkeys added (waline.json, a backup) and as SQL for D1 (waline.sql, through
// scripts/waline-to-d1.js). It reads over HTTPS with TiDB Cloud's serverless driver, so port 4000 need not be open; the
// cluster must be TiDB Cloud Serverless (Starter). The settings are the old server's Vercel variables:
//
//   TIDB_HOST=… TIDB_USER=… TIDB_PASSWORD=… TIDB_DB=… npm run import:tidb       (TIDB_PREFIX: default wl_)
//   npx wrangler d1 execute line --remote --file waline.sql
//
// Both files hold password hashes, 2FA secrets, e-mail and IP addresses: keep them private, delete them afterwards.
import fs from 'node:fs';
import path from 'node:path';

import { connect } from '@tidbcloud/serverless';

import { regionLookup, toSql } from './waline-to-d1.js';

const TABLES = ['Comment', 'Counter', 'Users', 'Passkeys'];
const NEEDED = ['TIDB_HOST', 'TIDB_USER', 'TIDB_PASSWORD', 'TIDB_DB'];

const setting = (name) => (process.env[name] || '').trim();
const missing = NEEDED.filter((name) => !setting(name));
const prefix = setting('TIDB_PREFIX') || 'wl_';

if (missing.length) {
  console.error(`Set ${missing.join(', ')}: the old server's Vercel variables. Usage: npm run import:tidb -- [out.sql]`);
  process.exit(1);
}
if (!/^\w+$/u.test(prefix)) {
  console.error(`TIDB_PREFIX ${JSON.stringify(prefix)} is not a table prefix.`);
  process.exit(1);
}

const out = process.argv[2] || 'waline.sql';
const backup = path.join(path.dirname(out), `${path.basename(out, path.extname(out))}.json`);
const conn = connect({ host: setting('TIDB_HOST'), username: setting('TIDB_USER'), password: setting('TIDB_PASSWORD'), database: setting('TIDB_DB') });
const data = {};
// One session for every read, so the time zone set here holds: timestamps are read as UTC, as Waline wrote them.
const tx = await conn.begin();

try {
  await tx.execute("SET time_zone = '+00:00'");

  const present = new Set((await tx.execute('SHOW TABLES')).map((row) => Object.values(row)[0]));

  for (const name of TABLES) {
    const table = `${prefix}${name}`;

    if (!present.has(table)) {
      if (name === 'Passkeys') continue;
      throw new Error(`${table} is not in ${setting('TIDB_DB')}: check TIDB_DB and TIDB_PREFIX.`);
    }

    const rows = await tx.execute(`SELECT * FROM \`${table}\` ORDER BY \`id\``);

    data[name] = rows.map(({ id, ...row }) => ({ ...row, objectId: id }));
  }
} finally {
  await tx.rollback();
}

const exported = { type: 'waline', version: 1, time: Date.now(), tables: Object.keys(data), data };
const { sql, counts } = toSql(exported, { region: regionLookup() });

fs.writeFileSync(backup, `${JSON.stringify(exported, null, '\t')}\n`, { mode: 0o600 });
fs.writeFileSync(out, sql, { mode: 0o600 });
console.error(`${out} (and ${backup}): ${counts.Comment} comments, ${counts.Counter} counters, ${counts.Users} users, ${counts.Passkeys ?? 0} passkeys.`);
console.error(`Next: npx wrangler d1 execute line --remote --file ${out}`);
