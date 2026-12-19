# demo-discovery-indexer

Builds the **discovery knowledge base**: enumerates every Smart Agent registered in agent-naming and
projects the available on-chain facets into the A-box (GraphDB @ `agentkg.io`), then loads the
agentic-trust ontology so the graph **self-describes** (T-box + C-box SHACL + A-box together).

Lives in the monorepo (alongside `demo-discovery-a2a` / `demo-discovery-mcp`) and imports
`@agenticprimitives/*` directly — **no vendored ABIs/IRIs**:
- ontology IRIs + SHACL shape IRIs ← `@agenticprimitives/ontology` (`./src/ontology.ts`)
- ontology TTL (for the GraphDB load) ← `@agenticprimitives/ontology/artifacts`
- on-chain view/event ABIs are app-declared (an indexer declares what it reads); `registry-kit` owns the
  registry write/lifecycle ABI this indexer doesn't consume.

> **Ring 0 boundary (ADR-0037):** a *production* indexer is deployed infra and graduates to an external
> `agent-indexer` repo. This is the **demo-grade reference** — kept in the monorepo while the packages are
> unpublished so it imports them cleanly via `workspace:*` (supersedes the earlier standalone sibling).

## Pipeline (extensible facet projection)
Enumerate (`childLabelhashes → childNode → resolveName → reverseResolveString`, recursive, storage views,
no log scan) → run all `FacetProjector`s per SA (naming / profile / registry / relationship / attestation;
attestation via one bounded `Attested`-log sweep) → merge into one ontology-shaped, SHACL-tagged A-box
node → upsert to the store (JSON-LD file | GraphDB SPARQL). Add a source = drop a projector in `projectors.ts`.

## The store is declared (spec 459)
`KB_STORE` names where the public index is kept — one store per deployment, never one behind another:

| `KB_STORE` | Where | Needs |
| --- | --- | --- |
| `d1` | Cloudflare D1 (the Worker's `KB_DB` binding; from a script, the D1 REST API) | nothing but Cloudflare — **no graph database** |
| `sqlite` | a local file (`KB_SQLITE_PATH`, default `abox-out/public-index.sqlite`) — scripts only | nothing |
| `graphdb` | GraphDB over SPARQL (`GRAPHDB_URL` + credentials) | a GraphDB repository |

A town runs every base feature — names, search, lookup, offerings, relationships, attestations, the custody check,
passages — on `d1`. `graphdb` is for a deployment that wants SPARQL and the ontology beside its data; a D1 town can
still feed one from `GET /kb/export`. The schema is `packages/town-kb/migrations`; both stores hold the same facts
under the same block-guard and keep rules (`src/sql-store.ts`, `src/store.ts`).

## Run
```bash
cp .env.example .env   # KB_STORE, and GRAPHDB_USER / GRAPHDB_PASSWORD only for a graph store (gitignored)
KB_STORE=sqlite pnpm --filter @ap-town/discovery-indexer index   # enumerate → a local public index, no services
pnpm --filter @ap-town/discovery-indexer index                    # as .env declares
pnpm --filter @ap-town/discovery-indexer load-ontology            # graph store only: load T-box + C-box
pnpm --filter @ap-town/discovery-indexer exec tsx scripts/compare-stores.ts   # SQL index vs a GraphDB repository, read by read
```
History: first verified against the Base Sepolia demo town + GraphDB (retired 2026-12-19; before the `.impact` name root was retired on 2026-11-10): 16 named agents (incl. `lbsb`/`fbsb`) + the full ontology
(94 `owl:Class`, 11 `sh:NodeShape`) in the `smart-agents` repo.
