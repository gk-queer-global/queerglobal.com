// A D1-shaped wrapper over Node's built-in SQLite (node:sqlite), for tests.
// Only the parts of D1 the login throttle uses: prepare, bind, first, run.
// Ported from activism-grandkru-hub test/helpers/memory-d1.js, which uses
// better-sqlite3; node:sqlite needs no dependency (GKT-2204).
import { DatabaseSync } from "node:sqlite";

/**
 * @param {DatabaseSync} [sqlite] an open database; a fresh in-memory one by default
 * @returns {{ prepare(sql: string): any, sqlite: DatabaseSync }}
 */
export function createMemoryD1(sqlite = new DatabaseSync(":memory:")) {
  return {
    sqlite,
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      const returnsRows = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
      const api = (values) => ({
        async first() {
          if (!returnsRows) {
            stmt.run(...values);
            return null;
          }
          return stmt.get(...values) ?? null;
        },
        async run() {
          const info = stmt.run(...values);
          return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
        },
      });
      return { ...api([]), bind: (...values) => api(values) };
    },
  };
}
