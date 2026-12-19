// Which store an operator's script writes (the full index run, the custody rebuild). Node only — the Worker names
// its store in `worker.ts` from its own bindings and never imports this file.
//
//   KB_STORE=sqlite   a SQLite file (`KB_SQLITE_PATH`, default abox-out/public-index.sqlite). No account, no server.
//   KB_STORE=d1       the town's D1 database over Cloudflare's API: CLOUDFLARE_ACCOUNT_ID, KB_D1_DATABASE_ID,
//                     CLOUDFLARE_API_TOKEN (D1 edit on that database).
//   KB_STORE=graphdb  GraphDB over SPARQL: GRAPHDB_URL (+ GRAPHDB_QUERY_URL, credentials).
//   KB_STORE=jsonld   a JSON-LD snapshot file (`ABOX_OUT`).
//   unset             as these scripts always ran: GraphDB when GRAPHDB_URL is set, otherwise the JSON-LD file.
//
// One store per run. A declared store whose settings are missing is an error, never another store in its place.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { assertAtomic } from '@ap-town/kb';
import { d1Rest } from '@ap-town/kb/d1';
import { JsonLdFileStore, SparqlGraphStore, type AboxStore, type KbStore } from './store.js';
import { SqlKbStore } from './sql-store.js';

function need(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is required for KB_STORE=${process.env.KB_STORE}`);
  return v;
}

function graphdb(): SparqlGraphStore {
  return new SparqlGraphStore(need('GRAPHDB_URL'), {
    token: process.env.GRAPHDB_TOKEN,
    gdbToken: process.env.GRAPHDB_GDB_TOKEN,
    user: process.env.GRAPHDB_USER,
    password: process.env.GRAPHDB_PASSWORD,
  }, process.env.GRAPHDB_QUERY_URL);
}

/** The SQL store a script declared (`sqlite` or `d1`), proven to apply a batch whole before anything is written. */
export async function sqlStoreFromEnv(): Promise<SqlKbStore> {
  const kind = process.env.KB_STORE?.trim();
  if (kind === 'sqlite') {
    const path = process.env.KB_SQLITE_PATH?.trim() || 'abox-out/public-index.sqlite';
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    const { nodeSqlite } = await import('@ap-town/kb/node');
    return new SqlKbStore(nodeSqlite(path));
  }
  if (kind === 'd1') {
    const db = d1Rest({ accountId: need('CLOUDFLARE_ACCOUNT_ID'), databaseId: need('KB_D1_DATABASE_ID'), apiToken: need('CLOUDFLARE_API_TOKEN') });
    await assertAtomic(db);
    return new SqlKbStore(db);
  }
  throw new Error(`KB_STORE=${kind ?? ''} is not a SQL store (sqlite | d1)`);
}

export async function storeFromEnv(): Promise<AboxStore | KbStore> {
  const kind = process.env.KB_STORE?.trim();
  if (kind === 'sqlite' || kind === 'd1') return sqlStoreFromEnv();
  if (kind === 'graphdb') return graphdb();
  if (kind === 'jsonld') return new JsonLdFileStore(process.env.ABOX_OUT ?? 'abox-out/discovery-graph.jsonld');
  if (kind) throw new Error(`KB_STORE=${kind} is not a store (sqlite | d1 | graphdb | jsonld)`);
  return process.env.GRAPHDB_URL ? graphdb() : new JsonLdFileStore(process.env.ABOX_OUT ?? 'abox-out/discovery-graph.jsonld');
}
