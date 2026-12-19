// WHICH STORE ANSWERS — spec 459. A deployment declares one: `KB_STORE = "d1"` (the public index on D1, bound as
// `KB_DB`) or `KB_STORE = "graphdb"` (GraphDB over SPARQL). Every base read — search, lookup, names, one agent, its
// offerings and trust fabric, facets, the custody check — is answered by whichever is declared, in the same shape.
//
// One store per deployment, never one behind the other (ADR-0013): an unset or unknown `KB_STORE`, or a declared
// store whose binding or URL is missing, is an error the caller sees. The graph-only surfaces (free-form SPARQL,
// the grounding schema, ontology term lookup) exist only where a graph store is declared; on D1 they answer
// `GraphQueriesNotServed` — a refusal that names itself, never an empty result.
import { d1Binding, type D1Like } from '@ap-town/kb/d1';
import type { SqlClient } from '@ap-town/kb';
import * as graph from './graphdb.js';
import * as sql from './sql.js';
import { kbSchema as graphKbSchema } from './kb-schema.js';

export interface Env extends Omit<graph.Env, 'GRAPHDB_QUERY_URL'> {
  KB_STORE?: string;
  /** The public index (D1), written by the indexer alone. Required when `KB_STORE = "d1"`. */
  KB_DB?: D1Like;
  GRAPHDB_QUERY_URL?: string;
}

export type StoreKind = 'd1' | 'graphdb';

export function storeKind(env: Env): StoreKind {
  const kind = env.KB_STORE?.trim();
  if (kind === 'd1') {
    if (!env.KB_DB) throw new Error('KB_STORE is "d1" and no KB_DB database is bound');
    return 'd1';
  }
  if (kind === 'graphdb') {
    if (!env.GRAPHDB_QUERY_URL?.trim()) throw new Error('KB_STORE is "graphdb" and GRAPHDB_QUERY_URL is not configured');
    return 'graphdb';
  }
  throw new Error('KB_STORE is not configured — declare "d1" or "graphdb"');
}

const db = (env: Env): SqlClient => d1Binding(env.KB_DB!, 'D1 binding KB_DB');
const g = (env: Env): graph.Env => env as graph.Env;

/** A surface only a graph store serves, asked of a deployment that declared the SQL index. */
export class GraphQueriesNotServed extends Error {
  constructor(what: string) {
    super(`${what} is served only by a graph store, and this knowledge base declares KB_STORE=d1. Use the fixed reads (/search, /lookup, /names, /agent, /offerings, /trust, /facets), /kb/retrieve for passages, or /kb/export to load the public index into a graph store of your own.`);
  }
}

export const searchAgentsPage = (env: Env, q: string, limit?: number) => storeKind(env) === 'd1' ? sql.searchAgentsPage(db(env), q, limit) : graph.searchAgentsPage(g(env), q, limit);
export const listAgentsByKind = async (env: Env, filter: graph.KindFilter, limit?: number) => storeKind(env) === 'd1' ? sql.listAgentsByKind(db(env), filter, limit) : graph.listAgentsByKind(g(env), filter, limit);
export const lookupAgents = (env: Env, agents: string[]) => storeKind(env) === 'd1' ? sql.lookupAgents(db(env), agents) : graph.lookupAgents(g(env), agents);
export const getAgent = (env: Env, key: string) => storeKind(env) === 'd1' ? sql.getAgent(db(env), key) : graph.getAgent(g(env), key);
export const getOfferings = (env: Env, key: string) => storeKind(env) === 'd1' ? sql.getOfferings(db(env), key) : graph.getOfferings(g(env), key);
export const getTrustFabric = (env: Env, key: string) => storeKind(env) === 'd1' ? sql.getTrustFabric(db(env), key) : graph.getTrustFabric(g(env), key);
export const listNames = (env: Env, limit?: number) => storeKind(env) === 'd1' ? sql.listNames(db(env), limit) : graph.listNames(g(env), limit);
export const listAgentsByContext = (env: Env, appContext: string, orgRole?: string, limit?: number) => storeKind(env) === 'd1' ? sql.listAgentsByContext(db(env), appContext, orgRole, limit) : graph.listAgentsByContext(g(env), appContext, orgRole, limit);
export const checkCustody = (env: Env, agents: string[], credential: string) => storeKind(env) === 'd1' ? sql.checkCustody(db(env), agents, credential) : graph.checkCustody(g(env), agents, credential);
export const getFacets = (env: Env) => storeKind(env) === 'd1' ? sql.getFacets(db(env)) : graph.getFacets(g(env));

// ── Graph-only surfaces ──────────────────────────────────────────────────────────────────────────────────
function graphOnly(env: Env, what: string): graph.Env {
  if (storeKind(env) === 'd1') throw new GraphQueriesNotServed(what);
  return g(env);
}
export const runKbQuery = async (env: Env, query: string) => graph.runKbQuery(graphOnly(env, 'A SPARQL query'), query);
export const runKbConstruct = async (env: Env, query: string) => graph.runKbConstruct(graphOnly(env, 'A SPARQL CONSTRUCT'), query);
export const kbSchema = async (env: Env, opts: { fresh?: boolean }) => graphKbSchema(graphOnly(env, 'The query-grounding schema'), opts);
export const describeTerm = async (env: Env, term: string) => graph.describeTerm(graphOnly(env, 'Ontology term lookup'), term);
export const listShapes = async (env: Env) => graph.listShapes(graphOnly(env, 'The shape list'));

// ── SQL-only surface ─────────────────────────────────────────────────────────────────────────────────────
/** The public index as N-Triples, paged. Served where the index is SQL; a graph store answers SPARQL instead. */
export async function exportPage(env: Env, after?: string, limit?: number) {
  if (storeKind(env) !== 'd1') throw new Error('the export is served by the SQL index (KB_STORE=d1); this knowledge base is a graph store — query it over /kb/query');
  return sql.exportPage(db(env), after, limit);
}

/** What `/health` says of the store: its kind, and where a graph store lives by scheme and host only. */
export function storeLabel(env: Env): { store: StoreKind | null; kb: string | null } {
  let kind: StoreKind | null = null;
  try { kind = storeKind(env); } catch { kind = null; }
  if (kind !== 'graphdb') return { store: kind, kb: kind === 'd1' ? 'd1:KB_DB' : null };
  try { const u = new URL(String(env.GRAPHDB_QUERY_URL ?? '')); return { store: kind, kb: `${u.protocol}//${u.host}` }; } catch { return { store: kind, kb: null }; }
}

export { SEARCH_MAX_LIMIT, InputBoundError } from './graphdb.js';
