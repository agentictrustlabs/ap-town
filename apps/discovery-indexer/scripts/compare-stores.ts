// Spec 459 — does the SQL index answer what the graph store answers? Runs the discovery service's OWN read functions
// against both: a public index in a SQLite file (KB_SQLITE_PATH, written by `KB_STORE=sqlite pnpm index`) and a
// GraphDB repository (GRAPHDB_QUERY_URL + credentials). Read-only on both. Prints every difference; exits 1 on any.
//
// The two were indexed at different blocks, so a difference is a finding to read, not automatically a defect.
import { nodeSqlite } from '@ap-town/kb/node';
import * as graph from '../../discovery-mcp/src/graphdb.js';
import * as sql from '../../discovery-mcp/src/sql.js';

const path = process.env.KB_SQLITE_PATH;
const url = process.env.GRAPHDB_QUERY_URL;
if (!path || !url) throw new Error('KB_SQLITE_PATH and GRAPHDB_QUERY_URL are required');
const env = { GRAPHDB_QUERY_URL: url, GRAPHDB_USER: process.env.GRAPHDB_USER, GRAPHDB_PASSWORD: process.env.GRAPHDB_PASSWORD, GRAPHDB_TOKEN: process.env.GRAPHDB_TOKEN } as graph.Env;
const db = nodeSqlite(path);
const words = (process.env.COMPARE_QUERIES ?? 'agent,treasury,church,team,registry,service,payment,pastor').split(',');

let differences = 0;
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as object).sort(([a], [b]) => a.localeCompare(b))) : x));
function same(what: string, a: unknown, b: unknown): void {
  if (canon(a) === canon(b)) return;
  differences++;
  console.log(`\n✗ ${what}\n    graphdb: ${canon(a).slice(0, 600)}\n    sqlite:  ${canon(b).slice(0, 600)}`);
}
/** Field-by-field, so one changed field names itself. */
function sameRows<T extends Record<string, unknown>>(what: string, key: (r: T) => string, a: T[], b: T[]): void {
  const A = new Map(a.map((r) => [key(r), r])), B = new Map(b.map((r) => [key(r), r]));
  for (const k of new Set([...A.keys(), ...B.keys()])) {
    const x = A.get(k), y = B.get(k);
    if (!x || !y) { differences++; console.log(`\n✗ ${what}: ${k} is only in ${x ? 'graphdb' : 'sqlite'}`); continue; }
    for (const f of new Set([...Object.keys(x), ...Object.keys(y)])) if (canon(x[f]) !== canon(y[f])) { differences++; console.log(`\n✗ ${what}: ${k} · ${f}\n    graphdb: ${canon(x[f])?.slice(0, 300)}\n    sqlite:  ${canon(y[f])?.slice(0, 300)}`); }
  }
}

const all = { g: await graph.searchAgentsPage(env, '', 1000), s: await sql.searchAgentsPage(db, '', 1000) };
console.log(`agents — graphdb ${all.g.returned}, sqlite ${all.s.returned}`);
sameRows('agent', (r) => r.agent, all.g.results as never[], all.s.results as never[]);
same('listing order (by name)', all.g.results.map((r) => r.agent), all.s.results.map((r) => r.agent));

for (const q of words) {
  const g = await graph.searchAgentsPage(env, q, 1000), s = await sql.searchAgentsPage(db, q, 1000);
  same(`search "${q}" (${g.returned} / ${s.returned})`, g.results.map((r) => r.agent), s.results.map((r) => r.agent));
}

const names = { g: await graph.listNames(env, 500), s: await sql.listNames(db, 500) };
console.log(`names — graphdb ${names.g.length}, sqlite ${names.s.length}`);
sameRows('name', (r) => r.name, names.g as never[], names.s as never[]);

same('facets', await graph.getFacets(env), await sql.getFacets(db));

const contexts = [...new Set(names.s.map((n) => n.appContext).filter(Boolean))] as string[];
for (const c of contexts) same(`agents by context ${c}`, (await graph.listAgentsByContext(env, c, '', 500)).map((n) => n.name), (await sql.listAgentsByContext(db, c, '', 500)).map((n) => n.name));

const sas = all.s.results.map((r) => r.smartAgent);
for (let i = 0; i < sas.length; i += 200) sameRows('lookup', (r) => r.agent, (await graph.lookupAgents(env, sas.slice(i, i + 200))) as never[], (await sql.lookupAgents(db, sas.slice(i, i + 200))) as never[]);

let offerings = 0, edges = 0, attestations = 0, triples = 0;
for (const a of all.s.results) {
  const key = a.smartAgent;
  const [go, so] = [await graph.getOfferings(env, key), await sql.getOfferings(db, key)];
  offerings += so.length;
  sameRows(`offerings of ${a.name ?? key}`, (o) => o.skillId, go as never[], so as never[]);
  const [gt, st] = [await graph.getTrustFabric(env, key), await sql.getTrustFabric(db, key)];
  edges += st.relationships.length; attestations += st.attestations.length;
  sameRows(`relationships of ${a.name ?? key}`, (e) => e.edgeId, gt.relationships as never[], st.relationships as never[]);
  sameRows(`attestations of ${a.name ?? key}`, (t) => t.uid, gt.attestations as never[], st.attestations as never[]);
  const [ga, sa] = [await graph.getAgent(env, key), await sql.getAgent(db, key)];
  const set = (t: { p: string; o: string }[] | undefined) => [...new Set((t ?? []).map((x) => `${x.p} ${x.o}`))].sort();
  triples += sa?.triples.length ?? 0;
  // The observation time and the block are the indexing run's own, so they differ by construction.
  const run = /provenance#|#indexedAt|#observedAt|#atBlock|#blockNumber|generatedAtTime/;
  const [gf, sf] = [set(ga?.triples).filter((t) => !run.test(t)), set(sa?.triples).filter((t) => !run.test(t))];
  const onlyG = gf.filter((t) => !sf.includes(t)), onlyS = sf.filter((t) => !gf.includes(t));
  if (onlyG.length || onlyS.length) { differences++; console.log(`\n✗ facts of ${a.name ?? key}\n    only graphdb: ${JSON.stringify(onlyG).slice(0, 900)}\n    only sqlite:  ${JSON.stringify(onlyS).slice(0, 900)}`); }
}
console.log(`compared ${all.s.returned} agents · ${offerings} offerings · ${edges} relationships · ${attestations} attestations · ${triples} facts`);

// Custody: a credential the chain names for no agent must be nobody's in both; the token SETS are compared by count
// only (the graph's is deliberately not enumerable through the service — ADR-0040).
const stranger = '0x' + '77'.repeat(20);
same('custody of a stranger credential', await graph.checkCustody(env, sas.slice(0, 200), stranger), await sql.checkCustody(db, sas.slice(0, 200), stranger));
for (const c of (process.env.COMPARE_CREDENTIALS ?? '').split(',').filter(Boolean)) {
  for (let i = 0; i < sas.length; i += 200) {
    const [g, s] = [await graph.checkCustody(env, sas.slice(i, i + 200), c), await sql.checkCustody(db, sas.slice(i, i + 200), c)];
    same(`custody by ${c.slice(0, 10)}… (${Object.values(s).filter(Boolean).length} agents)`, g, s);
  }
}

console.log(differences ? `\n${differences} difference(s)` : '\nno differences');
process.exit(differences ? 1 : 0);
