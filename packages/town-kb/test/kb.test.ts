// The SQL seam's one promise: a batch applies whole or not at all, and the guard table is how a write refuses itself.
import { describe, expect, it } from 'vitest';
import { AGENT_COLUMNS, AGENT_INTEGER_COLUMNS, assertAtomic, rows, type SqlClient } from '../src/index.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeSqlite } from '../src/node.js';
import { d1Rest } from '../src/d1.js';

describe('the public index schema', () => {
  it('applies twice without change (every statement is IF NOT EXISTS)', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'ap-town-kb-')), 'index.sqlite');
    const first = nodeSqlite(path);
    await first.batch([{ sql: `INSERT INTO custody_tokens (token) VALUES ('0xaa')` }]);
    first.close();
    const again = nodeSqlite(path); // the schema runs again on open
    expect(await rows(again, `SELECT token FROM custody_tokens`)).toEqual([{ token: '0xaa' }]);
    expect((await rows(again, `SELECT value FROM kb_meta WHERE key = 'schema'`))[0]?.value).toBe('1');
    again.close();
  });

  it('has a column for every projected predicate — the map and the migration agree', async () => {
    const db = nodeSqlite(':memory:');
    const cols = new Set((await rows(db, `SELECT name FROM pragma_table_info('agents')`)).map((r) => String(r.name)));
    for (const c of [...Object.keys(AGENT_COLUMNS), ...Object.keys(AGENT_INTEGER_COLUMNS), 'kind', 'search_text', 'iri', 'sa', 'block']) expect(cols.has(c), c).toBe(true);
  });
});

describe('a batch is one transaction', () => {
  it('a failing statement leaves nothing of the statements before it', async () => {
    const db = nodeSqlite(':memory:');
    await expect(db.batch([
      { sql: `INSERT INTO custody_tokens (token) VALUES ('0xaa')` },
      { sql: `INSERT INTO kb_guard (ok) VALUES (0)` },
    ])).rejects.toThrow(/kb_superseded|CHECK/);
    expect(await rows(db, `SELECT token FROM custody_tokens`)).toEqual([]);
    await assertAtomic(db);
    expect(await rows(db, `SELECT value FROM kb_meta WHERE key = 'atomicity-probe'`)).toEqual([]);
  });

  it('assertAtomic refuses a transport that applies a failed batch in part', async () => {
    const real = nodeSqlite(':memory:');
    // A transport that runs each statement on its own: the first lands although the second fails.
    const leaky: SqlClient = {
      describe: () => 'a leaky transport',
      async batch(statements) {
        const out = [];
        for (const s of statements) out.push((await real.batch([s]))[0]!);
        return out;
      },
    };
    await expect(assertAtomic(leaky)).rejects.toThrow(/does not apply a batch atomically/);
    expect(await rows(real, `SELECT value FROM kb_meta WHERE key = 'atomicity-probe'`)).toEqual([]);
  });
});

describe('the D1 REST transport', () => {
  it('sends one batch body with string parameters and never puts the token in a description or an error', async () => {
    const seen: Array<{ url: string; auth: string | null; body: unknown }> = [];
    const db = d1Rest({
      accountId: 'acct', databaseId: 'db-1', apiToken: 'TOKENsecret9',
      fetchImpl: (async (u: unknown, init?: RequestInit) => {
        seen.push({ url: String(u), auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) });
        return Response.json({ success: true, errors: [], result: [{ results: [{ n: 1 }], success: true }, { results: [], success: true }] });
      }) as typeof fetch,
    });
    const out = await db.batch([{ sql: 'SELECT ?1 AS n', params: [1] }, { sql: 'SELECT 2', params: [null, 'x'] }]);
    expect(out).toEqual([[{ n: 1 }], []]);
    expect(seen[0]!.url).toBe('https://api.cloudflare.com/client/v4/accounts/acct/d1/database/db-1/query');
    expect(seen[0]!.auth).toBe('Bearer TOKENsecret9');
    expect(seen[0]!.body).toEqual({ batch: [{ sql: 'SELECT ?1 AS n', params: ['1'] }, { sql: 'SELECT 2', params: [null, 'x'] }] });
    expect(db.describe()).not.toContain('TOKENsecret9');
  });

  it('a refused query throws the database\'s reason', async () => {
    const db = d1Rest({ accountId: 'a', databaseId: 'd', apiToken: 'TOKENsecret9', fetchImpl: (async () => Response.json({ success: false, errors: [{ code: 7500, message: 'CHECK constraint failed: kb_superseded' }] }, { status: 400 })) as typeof fetch });
    await expect(db.batch([{ sql: 'x' }])).rejects.toThrow(/kb_superseded/);
    await expect(db.batch([{ sql: 'x' }]).catch((e) => String(e))).resolves.not.toContain('TOKENsecret9');
  });
});
