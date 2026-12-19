# Spec 459 — The public index without a graph database

**Status:** LIVE 2026-12-19 on hopenet and faithnet (the Base Sepolia demo town, the last
environment on GraphDB, was retired the same day — no ap-town environment uses a graph database). **Owner:**
ap-town (`packages/town-kb`, `apps/discovery-indexer`, `apps/discovery-mcp`). **Amends:** 429 (the town's public
graph is a public *index*; a graph database is one way to hold it), ADR-0040 wording only (the rule is unchanged: the
index holds what the chain proves, and the indexer is its only writer). **Supersedes** nothing: GraphDB remains a
supported store.

Owner's brief: *"remove the need for graphdb for the agentic primitives base features so a person can launch a full
ap environment without needing graphdb … supporting both is ok … make graphdb only an issue for specific domain
solutions if they want to use it or not."*

---

## 0. Ground truth (checked 2026-12-19)

- The public tier has ONE writer (`apps/discovery-indexer`) and ONE reader (`apps/discovery-mcp`). Everything else —
  the registry, the connector, Home, the runtime, the vault's custody check, ap-federation — reaches it through the
  reader's routes.
- No read used inference: no property path, no subclass traversal, no rule set. The indexer writes every type and
  every aggregate explicitly. The queries already avoided `GROUP BY` / `DISTINCT` because of GraphDB's heap guard.
- What the estates need from the tier is: names and search, exact lookup, one agent's facts, its offerings, its
  relationships and attestations, facet counts, the custody check, and passages (the vector index, which was never
  in GraphDB).
- What GraphDB uniquely gave: free-form SPARQL (`/kb/query`, `/kb/construct`), the query-grounding schema
  (`/kb/schema`), and the ontology loaded beside the data (`/ontology/*`). Those serve generated-query asks
  (spec 357) and domain exploration, not the base features.

## 1. Decision

The public index is kept in **the store a deployment declares**:

| `KB_STORE` | Store | Where it runs |
| --- | --- | --- |
| `d1` | Cloudflare D1 (SQLite) | Workers (binding `KB_DB`); scripts over the D1 API |
| `sqlite` | a local SQLite file | scripts and tests only |
| `graphdb` | GraphDB over SPARQL | Workers and scripts, as before |

A new town runs on `d1` and needs no graph database. A deployment that wants SPARQL declares `graphdb`, or runs on
`d1` and loads its own graph store from `GET /kb/export`.

**One store per deployment, never one behind another (ADR-0013).** An unset or unknown `KB_STORE`, or a declared
store whose binding or URL is missing, is an error on every read and write. Nothing infers the store from which
settings happen to be present, and no store is tried when the declared one fails.

## 2. Shape

`packages/town-kb` (`@ap-town/kb`) owns the schema (`migrations/0001_public_index.sql`) and the SQL seam:

- `SqlClient.batch(statements)` — **one transaction**. Three transports: the D1 Worker binding, the D1 REST API,
  a SQLite file (`node:sqlite`).
- `facts(s, p, seq, o, kind)` is the record: every statement the indexer projects, by predicate IRI. `agents` is a
  wide row projected from `facts` **by one statement in the same transaction** — what lists and search read.
  `children` + `links` hold offerings, relationship edges and attestations; `custody_tokens` holds only tokens (no
  column links a token to an agent); `works` holds published shelf works (spec 413).
- The reader and the writer share the column → predicate map from this package, so they cannot disagree about which
  IRI a column means. A test holds every IRI in it equal to the indexer's own `PREDICATE`.

`apps/discovery-indexer/src/sql-store.ts` (`SqlKbStore`) implements the same `KbStore` interface as
`SparqlGraphStore`, with the same rules:

1. An agent held from a later block is never replaced. The guard is in the transaction (a `CHECK` on `kb_guard`
   aborts it), so nothing of the write applies; the cause is then read back, not parsed from an error message.
2. A relationship edge shared by two agents has its own block and is replaced only by a same-or-later observation;
   re-projecting one endpoint keeps the other's link.
3. A facet whose read did not complete keeps its children and the predicates it names (`keeps`). A refused child
   keeps what is stored for it. A failed read is never zero.
4. An agent's custody tokens land in the agent's transaction. A full custody replacement is not made over state from
   a later block, or after a run that left an agent unwritten.
5. Every value is a bound parameter or a JSON parameter. No SQL text is built from data.

`apps/discovery-mcp/src/store.ts` is the only place that chooses a store. `src/sql.ts` answers every base read in
the shape `src/graphdb.ts` answers it. Callers change nothing.

## 3. What a `d1` deployment does not serve

`/kb/query`, `/kb/construct`, `/kb/schema`, `/ontology/term`, `/ontology/shapes` answer **501** with a reason that
names the store and the alternatives. The two ontology MCP tools are not listed. A generated-query ask
(`kb.question`, spec 357) therefore refuses honestly on such a town; fixed-tool asks (`find_agents`, facets,
offerings) and passage retrieval are unaffected.

`GET /kb/export?after=&limit=` (d1 only) pages the index as N-Triples — agents, children, links and works under the
ontology's terms; never a custody token. This is the bridge for a domain that wants a graph store: load the export,
load the ontology (`load-ontology`), query there.

### 3.1 The fixed read that replaces the common generated query (added 2026-12-19)

The generated query's everyday use was a listing by KIND — "what organizations are out there" — which a keyword
search cannot answer (nothing is *called* "organizations"). That no longer needs a graph store: `GET /kinds`
(`?kind=person|org|service`, `?agentType=<derived type>`, `?tld=<name root>`, at least one) filters declared facts in
either store and returns the search page shape; `/facets` gives the counts. An empty answer there is a true
emptiness. The MCP tool is `list_agents_by_kind`. Estates offer `kb.question` only where they declare
`KB_GRAPH_QUERIES = "on"` (ap-home); the Ask's `list_agents_by_kind` tool is the Ring 0 half
(`@agenticprimitives/context`).

Search keeps its meaning: every word of three or more characters must appear somewhere in the agent's public text;
results are ordered by name, unranked. (Full-text ranking is a later choice, made on evidence.)

## 4. Limits that shape the code

D1: 100 bound parameters per statement, 100 KB per statement, 2 MB per value — so a batch of rows travels as one
JSON parameter read with `json_each`, chunked under 400k characters. The D1 REST API's `batch` is not documented as
transactional, so a script on that transport runs `assertAtomic()` (a probe that must roll back) before it writes
and refuses the transport if the probe leaks.

## 5. Validation (2026-12-19)

- **Unit, two transports.** The 18 store rules run on Node's SQLite AND on a real local D1 database in Cloudflare's
  runtime (`test/sql-store.test.ts`): block guard, shared edges, kept and refused children, custody replacement,
  works, a full mock-chain index, the export.
- **Routes.** `test/unit/store-switch.test.ts`: on `KB_STORE=d1` every base route answers with no network call at
  all; graph-only routes are 501; an undeclared store is an error; `graphdb` behaves as before.
- **Live chain, no graph database.** A full index of each town into a SQLite file, then
  `scripts/compare-stores.ts` runs the reader's own functions against that file and against the town's GraphDB
  repository. Results in §5.1.
- Suites: indexer 160, reader 100, seam 6 — all green; both apps typecheck; `check:town`, `gen:town --check`,
  `check:no-estate-binding`, `check:no-vector-over-vault` pass.

### 5.1 Comparison results

Both towns were indexed from the live chain into a SQLite file with no graph database involved, each run complete
(no rejected or unwritten agent, custody replaced). The comparison reads both stores with the reader's own functions.

| | hopenet (34349) | faithnet (34348) |
| --- | --- | --- |
| Agents named on chain now (SQL index) | 6 | 133 |
| Agents GraphDB lists | 11 | 458 |
| Agents both hold | 5 | 132 |
| SQL index contents | 61 facts | 1,889 facts · 12 children · 133 custody tokens |

**Agents both stores hold agree on every field** except where the chain has moved since GraphDB was last written:

- the indexing block number (by construction);
- faithnet, 10 registry entries: `bindingProofHash` — read from the registry contract, changed on chain since;
- faithnet, 5 agents: 2 relationship edges and 5 attestations that the fresh index holds and GraphDB does not.

In each of these the SQL index is the one that matches the chain. No difference was found in which the SQL index
lacked or misreported something GraphDB had right.

**GraphDB's extra agents are stale.** 326 of faithnet's 458 and 6 of hopenet's 11 are addresses the chain no longer
names: earlier holders of names that moved in an estate reset (74 faithnet names resolve to a different address in
GraphDB's listing than on chain), retired `.impact` names, test names. Neither store removes an agent whose name has
moved; a fresh index does not carry them. (Decision register J5.)

Also run: the reader Worker itself under `wrangler dev` on a local D1 database created by
`wrangler d1 migrations apply` and seeded from the hopenet index, with no `GRAPHDB_*` setting — every base route
answered, `/kb/query` answered 501, the ontology tools were not listed. Both Workers bundle (`wrangler deploy
--dry-run`) and neither bundle contains `node:sqlite`.

Not validated here: a deployed D1 database (none was created), and the D1 REST transport against Cloudflare (its
atomicity probe is unit-tested against a leaky transport only).

## 6. Cut-over (done for hopenet and faithnet, 2026-12-19)

Both towns were cut over on the owner's word: D1 databases `ap-public-index-hopenet` and `ap-public-index-faithnet`
created and migrated, each filled from a fresh complete index of its chain (6 and 133 agents), reader then indexer
deployed with `KB_STORE = "d1"`. Verified through each town's public registry: facets, roster, agent, trust,
custody, passages; `/kb/query` answers 501; one cron tick of each indexer logged `ok` with no exception. The
`GRAPHDB_*` Worker secrets and the two GraphDB repositories were left in place (step 4 not done) so a return is one
config line. The fill used a SQLite dump loaded with `wrangler d1 execute`, not the D1 REST transport, which remains
unexercised against Cloudflare.

Per environment, in this order; each step is reversible until the last:

1. `wrangler d1 create ap-public-index-<town>`; add the `[[d1_databases]]` block (template at the foot of both
   `wrangler.toml` files); `wrangler d1 migrations apply KB_DB --env <env> --remote`.
2. Fill it without touching the live service: `KB_STORE=d1 pnpm index` from a script (D1 API), then
   `compare-stores` against the still-live GraphDB repository.
3. Set `KB_STORE = "d1"` in that environment of the indexer and of discovery-mcp; deploy both.
4. Remove the environment's `GRAPHDB_*` vars and secrets. The GraphDB repository can then be retired, or kept by a
   domain that wants it.

Until step 3 every existing environment declares `KB_STORE = "graphdb"` and behaves exactly as before.

## 7. Not in this spec

- ap-home: hiding generated-query asks on a `d1` town (today they refuse with the 501 reason).
- The older copies of these two apps in `ap-discovery` / `ap-demos`.
- The Pulse's GraphDB tile (already conditional on `town.accounts.graphdb`).
- Full-text ranking; read replicas.

## Reference: smart-agent patterns to port

None. smart-agent has no public index tier; the store rules here are ported from this repository's own
`SparqlGraphStore`, rule for rule, and the tests are the same scenarios.
