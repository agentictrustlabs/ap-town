# DEPLOYER — who deploys what

Two deployers must never both believe they own a live environment. This file names, per Worker, the repository that
deploys it. A move between repositories keeps the Worker name, its hosts, its Durable Object classes and its
migration tags exactly as they were (spec 429 D5).

| App | Env | Worker | Deployer of record | Since | Was |
| --- | --- | --- | --- | --- | --- |
| `apps/registry` | faithnet | `demo-discovery-a2a-faithnet` | **ap-town** | 2026-10-05 | ap-discovery |
| `apps/discovery-mcp` | faithnet | `demo-discovery-mcp-faithnet` | **ap-town** | 2026-10-05 | ap-discovery |
| `apps/discovery-indexer` | faithnet | `demo-discovery-indexer-faithnet` | **ap-town** | 2026-10-05 | ap-discovery |
| `apps/discovery-connector` | faithnet | `demo-discovery-connector-faithnet` | **ap-town** | 2026-10-05 | ap-discovery |
| `apps/discovery-connector` | richcanvas | `gc-discovery-connector` (separate account) | **ap-town** | 2026-10-05 | ap-discovery |
| `apps/discovery-web` | faithnet | `demo-discovery-web-faithnet` | **ap-town** | 2026-10-05 | ap-discovery |
| `apps/chain-gateway` | faithnet | `faithchain-rpc-gateway` | **ap-town** | 2026-10-05 | ap-home `apps/rpc-gateway` |
| `apps/town-agent` | faithnet | `faithchain-town-agent` (`town.faithnet.io` — the portal, its API, the agent) | **ap-town** | 2026-10-05 | new |
| `apps/naming` | faithnet | `faithchain-naming` (`names.faithnet.io`) | **ap-town** | 2026-10-05 | new |
| `apps/town-finality` | fr-town-2 | `fr-town-2-finality` (`fr-town-2-finality.richardpedersen3.workers.dev`) | **ap-town** | 2026-12-25 | new |
| `apps/town-finality` | hn-town | `hn-town-finality` | **ap-town** | 2026-12-28 | new |
| `apps/town-finality` | faithchain | `faithchain-finality` | **ap-town** | 2026-12-28 | new |
| `apps/town-accreditation` | — | not deployed: no env declared until a town's roots, documents and accreditor pins exist (`apps/town-accreditation/README.md`) | **ap-town** | | new |
| `apps/registry`, `discovery-mcp`, `discovery-indexer` | default (Base Sepolia demo town) | — | **retired 2026-12-19** (Workers `demo-discovery-a2a`, `-mcp`, `-indexer` deleted; these apps have no default environment) | | |

Not deployed from here (listed in `towns/faithchain/town.yaml`): the estate's Workers (ap-home), skills (skills),
AKCS (faithkms), Game Night (pokernight), the field apps (engage).

Chain access: each town Worker that reads the chain holds its own read-only app token for the town's gateway as an
`RPC_URL` secret (`discovery-indexer-faithnet`, `naming-faithnet`; the skills service holds `skills-a2a-production`).
A new token is one KV entry on the gateway (`apps/chain-gateway/README.md`) and is set with the deploy
(`wrangler deploy --env faithnet --secrets-file <file>`), so the Worker never runs without it.

Secrets are set per Worker with `wrangler secret put` and survive a redeploy from a new repository; nothing secret is
committed (`.secrets.<env>` and `*.local.json` are gitignored).
