# demo-discovery-mcp

Discovery **MCP server** — exposes discovery tools (`search_agents`, `get_agent`) over the discovery
knowledge base (GraphDB @ `agentkg.io`, populated by `agent-indexer` from agent-naming + on-chain facets,
spec 279). Holds the GraphDB credentials server-side; the browser never sees them.

Surfaced two ways: a **REST seam** the A2A agent calls (`GET /search`, `GET /agent`) and an **MCP
JSON-RPC** endpoint (`POST /mcp`: `initialize` / `tools/list` / `tools/call`). Mirrors `demo-bible-mcp`
from `verifiable-content-demo`.

Chain: **browser → demo-discovery-a2a → demo-discovery-mcp → the declared store**.

## The store is declared (spec 459)
`KB_STORE = "d1"` reads the public index from the `KB_DB` database (`src/sql.ts`); `KB_STORE = "graphdb"` reads
GraphDB (`src/graphdb.ts`). `src/store.ts` is the only place that chooses, and it chooses by the declaration alone —
an unset value, or a declared store whose binding is missing, is an error; the other store is never tried.

Every base read answers in the same shape from either: `/search` `/kinds` `/lookup` `/names` `/agents` `/agent` `/offerings`
`/trust` `/facets` `/custody`, and `/kb/retrieve` (the vector index, neither store). The graph-only surfaces —
`/kb/query`, `/kb/construct`, `/kb/schema`, `/ontology/term`, `/ontology/shapes` — answer **501** on D1 with a
reason that names itself. `/kb/export` (D1 only) pages the index out as N-Triples for a domain that wants its own
graph store.

## Agent service + custodial management
This MCP is itself an **agent service**: it has (will have) a Smart Agent identity in agent-naming
(`discovery-mcp.agent`), and its lifecycle — config, secret rotation (GraphDB creds), deploy, the
registry entry it self-publishes — is **governed by its custodian SA** (custody-policy authorized), the
same model as any agent. It's intended as a reference example of running + managing an agent-backed
service. Admin operations route through the custodian, not ambient operator keys.

## Run / deploy
```bash
pnpm --filter @ap-town/discovery-mcp dev      # local (port 8790)
pnpm --filter @ap-town/discovery-mcp deploy   # no public hostname (workers_dev = false): reached by service binding
wrangler secret put GRAPHDB_USER ; wrangler secret put GRAPHDB_PASSWORD
```
Reached by service binding only (audit P9-3): the registry (`demo-discovery-a2a*`) binds it as `MCP`; the workers.dev URL is retired.

## Callers that must move (cutover, audit P9-3)
This reader keeps **no public hostname**. Its two public reads — `POST /kb/query` (read-only SPARQL, the browser /
admin surface) and `POST /kb/retrieve` (spec 413 passages) — are served by the **registry** as a read-only
pass-through over its `MCP` service binding. The reader still runs the guard, the result cap and its own deadline
on every such request; the registry forwards only `{query}` / `{query, topK, topics}`, bounds the request body at
**256 KiB** (262,144 bytes; a larger body is answered `413` with the cap in the error, before the reader is called — a
deliberate bound, so a very large `VALUES` query must be split), gives up after 16 s (504), and passes no other route (`/kb/construct`, `/lookup`, `/custody`'s raw form, anything
mutating) through.

| Town | Was (retired) | Now |
| --- | --- | --- |
| faithnet (34348) | `https://demo-discovery-mcp-faithnet.richardpedersen3.workers.dev/kb/{query,retrieve}` | `https://discovery-a2a.faithnet.io/kb/{query,retrieve}` (also `discovery-a2a.faithnet.town`) |
| hopenet (34349) | `https://hopechain-discovery-mcp.richardpedersen3.workers.dev/kb/{query,retrieve}` | `https://discovery-a2a.hopenet.town/kb/{query,retrieve}` |
| Base Sepolia demo | `https://demo-discovery-mcp.richardpedersen3.workers.dev/kb/{query,retrieve}` | `https://demo-discovery-a2a.richardpedersen3.workers.dev/kb/{query,retrieve}` |

The request and answer bodies are unchanged (the registry returns the reader's status and JSON as they are).

Callers to repoint BEFORE this reader (or the indexer) deploys with `workers_dev = false`:

1. ap-home `scripts/ask-truth.mts` (the `check:ask-truth` gate) — `KB` / `DISCOVERY_MCP_URL` → the faithnet row above.
2. ap-home `scripts/fixture.mts` `publicKb.discovery`, read by `scripts/verify-kb-retrieve.mts` → the faithnet row.
3. ap-demos `apps/demo-admin/src/lib/kb.ts` default `VITE_MCP_URL` → the Base Sepolia row (or faithnet).
4. ap-home `apps/home/src/lib/reindex.ts` (browser `POST /project` to the indexer, unauthenticated) and
   `scripts/set-service-facets.mts` — these are INDEXER mutations, not reads: the indexer requires
   `Authorization: Bearer <INDEXER_TOKEN>` and has no public hostname either. Remove the browser call (the
   one-minute watcher picks the change up) or move it behind a server route with a service binding and the bearer.

Unaffected: ap-home's agent runtime (`DISCOVERY_MCP` service binding), this repo's registry, town-agent, naming,
discovery-web and the connector.

