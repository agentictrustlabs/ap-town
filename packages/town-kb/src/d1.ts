// The two ways to reach a Cloudflare D1 database: the Worker binding, and Cloudflare's REST API (an operator's
// script — the full index run, a custody rebuild). No Node import: this entry bundles into a Worker.
import type { SqlClient, SqlRow, SqlStatement, SqlValue } from './index.js';

/** The part of a D1 binding this package uses. `batch` is one SQLite transaction (Cloudflare's own contract). */
export interface D1Like {
  prepare(sql: string): { bind(...values: unknown[]): unknown };
  batch(statements: unknown[]): Promise<Array<{ results?: unknown[] }>>;
}

export function d1Binding(db: D1Like, label = 'D1 binding'): SqlClient {
  return {
    async batch(statements: SqlStatement[]): Promise<SqlRow[][]> {
      if (!statements.length) return [];
      const out = await db.batch(statements.map((s) => db.prepare(s.sql).bind(...(s.params ?? []))));
      return out.map((r) => (r.results ?? []) as SqlRow[]);
    },
    describe: () => label,
  };
}

export interface D1RestConfig {
  accountId: string;
  databaseId: string;
  /** A Cloudflare API token with D1 edit on this database. Sent as a bearer; never logged or described. */
  apiToken: string;
  fetchImpl?: typeof fetch;
}

/** Cloudflare's `POST /accounts/{account}/d1/database/{database}/query` with a `batch` body. The documentation
 *  does not state that a REST batch is one transaction, so a caller that writes runs `assertAtomic` first. */
export function d1Rest(cfg: D1RestConfig): SqlClient {
  const f = cfg.fetchImpl ?? fetch;
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/d1/database/${encodeURIComponent(cfg.databaseId)}/query`;
  // The API documents params as strings. Every comparison in this package's SQL casts its parameter, so a number
  // sent as a string means the same thing here as a number bound through the Worker binding.
  const asSent = (v: SqlValue): string | null => (v === null ? null : String(v));
  return {
    async batch(statements: SqlStatement[]): Promise<SqlRow[][]> {
      if (!statements.length) return [];
      const res = await f(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.apiToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ batch: statements.map((s) => ({ sql: s.sql, params: (s.params ?? []).map(asSent) })) }),
      });
      const body = (await res.json().catch(() => null)) as { success?: boolean; errors?: Array<{ message?: string }>; result?: Array<{ results?: unknown[]; success?: boolean }> } | null;
      if (!res.ok || !body?.success || !Array.isArray(body.result)) {
        const why = body?.errors?.map((e) => e.message).filter(Boolean).join('; ') || `HTTP ${res.status}`;
        throw new Error(`D1 query failed: ${String(why).slice(0, 300)}`);
      }
      return body.result.map((r) => (r.results ?? []) as SqlRow[]);
    },
    describe: () => `D1 (REST) database ${cfg.databaseId}`,
  };
}
