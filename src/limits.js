// Window counters and single-use markers in D1 (wl_Limits), shared by every Worker isolate.
const TABLE = 'wl_Limits';

export function createLimits(d1, now = Date.now) {
  const sweep = () => d1.prepare(`DELETE FROM ${TABLE} WHERE reset <= ?`).bind(now()).run();

  return {
    /** The live counter for `key`, or null. */
    async peek(key) {
      const row = await d1.prepare(`SELECT count, reset FROM ${TABLE} WHERE key = ? AND reset > ?`).bind(key, now()).first();

      return row ? { count: row.count, reset: row.reset } : null;
    },

    /** Counts one more for `key` in a window of `window` ms; answers the count so far and when the window ends. */
    async hit(key, window) {
      const t = now();
      const row = await d1
        .prepare(
          `INSERT INTO ${TABLE} (key, count, reset) VALUES (?1, 1, ?2 + ?3)
           ON CONFLICT(key) DO UPDATE SET
             count = CASE WHEN reset <= ?2 THEN 1 ELSE count + 1 END,
             reset = CASE WHEN reset <= ?2 THEN ?2 + ?3 ELSE reset END
           RETURNING count, reset`,
        )
        .bind(key, t, window)
        .first();

      return { count: row.count, reset: row.reset };
    },

    async clear(key) {
      await d1.prepare(`DELETE FROM ${TABLE} WHERE key = ?`).bind(key).run();
    },

    /** Marks `key` used until `expires`; true the first time only. */
    async once(key, expires) {
      const result = await d1.prepare(`INSERT INTO ${TABLE} (key, count, reset) VALUES (?, 1, ?) ON CONFLICT(key) DO NOTHING`).bind(key, expires).run();

      return result.meta.changes === 1;
    },

    sweep,
  };
}
