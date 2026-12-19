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
| `apps/registry`, `discovery-mcp`, `discovery-indexer` | default (Base Sepolia demo town) | — | **retired 2026-12-19** (Workers `demo-discovery-a2a`, `-mcp`, `-indexer` deleted; these apps have no default environment) | | |

Not deployed from here (listed in `towns/faithchain/town.yaml`): the estate's Workers (ap-home), skills (skills),
AKCS (faithkms), Game Night (pokernight), the field apps (engage).

Chain access: each town Worker that reads the chain holds its own read-only app token for the town's gateway as an
`RPC_URL` secret (`discovery-indexer-faithnet`, `naming-faithnet`; the skills service holds `skills-a2a-production`).
A new token is one KV entry on the gateway (`apps/chain-gateway/README.md`) and is set with the deploy
(`pnpm deploy:faithnet -- --secrets-file <file>`), so the Worker never runs without it.

Secrets are set per Worker with `wrangler secret put` and survive a redeploy from a new repository; nothing secret is
committed (`.secrets.<env>` and `*.local.json` are gitignored).

## Worker change checks

Use the package deploy scripts. Direct Wrangler commands bypass these checks. For a deployment to
a different declared environment use `node ../../scripts/wrangler-deploy.mjs --env <id>` in the
app directory after its normal build. A root build and `pnpm check:foundation` validate the template
and every present app TOML with Python 3.11+. Deployment validates the selected environment and
top-level defaults. Put all configuration in `wrangler.toml`. The wrapper refuses ad hoc variable,
target and config overrides, including `--keep-vars`.

The registry, discovery connector, indexer and MCP require `WRANGLER_ENV`
for `pnpm run deploy`. The `deploy:faithnet` aliases already select their
target. Both routes pass through the same checks. To build locally without
uploading, use the following from the repository root.

~~~bash
WRANGLER_ENV=hopenet pnpm --filter @ap-town/discovery-indexer run deploy -- --dry-run
pnpm --filter @ap-town/discovery-mcp run deploy:faithnet -- --dry-run
~~~

Check that the indexer and discovery MCP use the same declared `KB_STORE`
and the same `KB_DB` for a D1 town. A dry run does not inspect remote data
or apply migrations. Follow [spec 459](specs/459-the-public-index-without-a-graph-database.md)
for the schema and cutover. The gateway's separate
[origin preflight](apps/chain-gateway/README.md) still applies before upload.

The secret uploader checks the names in the entire `.secrets.<env>` file before writing. Use one
`NAME=value` per line. A deploy with `--secrets-file` also accepts a JSON object of string values.
Local checks cannot establish who holds a key. Before production, review existing remote bindings
and CI secrets, remove stale demo settings, and verify the production authorities use fresh keys
that have never belonged to the development roster. Check this again after deployment.

For an isolated Town visitor test, set `TOWN_DEPLOYMENT=development` and `DEMO_CONNECT=<handle>`
in local `.dev.vars` or the isolated development environment’s vars. Leave the operators list empty.
Keep both settings out of distributed examples. A missing deployment mode disables the visitor
option and rejects demo sessions. The Pulse helper requires `scripts/set-pulse-secrets.sh <env>`.
