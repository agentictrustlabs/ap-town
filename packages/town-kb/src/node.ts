// A SQLite FILE as the public index — the zero-account store: a local environment, a test, or a full index run
// whose result is inspected before anything is deployed. Node only (`node:sqlite`); never imported by a Worker.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SqlClient, SqlRow, SqlStatement } from './index.js';

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

/** Every migration, in file order — the same files `wrangler d1 migrations apply` runs against a D1 database. */
export function schemaSql(): string {
  return readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(join(MIGRATIONS, f), 'utf8')).join('\n');
}

/** The schema as separate statements (comments removed) — for a transport that takes one statement at a time. */
export function schemaStatements(): string[] {
  return schemaSql().split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').split(';').map((x) => x.trim()).filter(Boolean);
}

/** Open (and create if absent) the index at `path`; `:memory:` for a test. The schema is applied on open: every
 *  statement of it is `IF NOT EXISTS`, so opening an existing index changes nothing. */
export function nodeSqlite(path: string): SqlClient & { close(): void } {
  const db = new DatabaseSync(path);
  db.exec(schemaSql());
  return {
    async batch(statements: SqlStatement[]): Promise<SqlRow[][]> {
      if (!statements.length) return [];
      db.exec('BEGIN IMMEDIATE');
      try {
        const out = statements.map((s) => db.prepare(s.sql).all(...((s.params ?? []) as never[])) as SqlRow[]);
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    describe: () => `SQLite file ${path}`,
    close: () => db.close(),
  };
}
