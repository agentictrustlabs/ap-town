# ap-town — Claude guide

The services every estate on ONE chain shares (spec 429): the registry and the public graph (discovery), chain
access, and — next — naming, the town agent and the Town portal. A product repository on published
`@agenticprimitives/*` packages (ADR-0063). The estates themselves (Home, runtime, vault, edge) live in `ap-home`
(Faithnet) and `ap-demos` (impact); skills (`agentictrustlabs/skills`), the KMS (`faithkms`), Game Night
(`pokernight`) and the field apps (`engage`) deploy from their own repos and are LISTED here, never moved here.

## Start here

- `specs/429-ap-town-the-towns-repository.md` — the charter: what is in the town, what is referenced, the releases.
- `specs/459-the-public-index-without-a-graph-database.md` — the public index lives in the store a deployment DECLARES (`KB_STORE`: `d1` | `graphdb`; `sqlite` for scripts): a town runs every base feature on D1 with no graph database; GraphDB is a domain's choice; one store per deployment, never a fallback; `packages/town-kb` owns the schema.
- `specs/430-the-towns-naming-service.md` — the naming service (`apps/naming`): what it borrows from ENS v2, the four signals, the town of names, waves N1–N5.
- `specs/437-the-pulse-infrastructure-cost-and-performance.md` — infrastructure, cost and performance in the Pulse: Cloudflare GraphQL × 2 accounts, Vercel, Azure, GraphDB as sources; three cadences (status 5 min · metrics hourly · cost daily); every tile labelled `asOf` + lag class; cost DERIVED (meter × `pricing.json`) vs BILLED, never summed unlabelled; a partial read is partial, never a smaller total; attribution DECLARED in `town.yaml` (`accounts:`, `workers:` …) with an Unattributed bucket shown; the performance block on the heartbeat; cost per completed run; the Pulse reads, never acts. **§4a (amended 2026-10-10, the owner's rule):** the credentials and the collection live in `apps/town-mcp` — a private MCP with NO hostname, reachable only by the town agent's `INFRA` service binding, with its own `InfraDO` and its own three crons. The portal retrieves nothing and holds no provider credential; it asks. `infra_config` / `GET /api/config` is each agent's own account of its servers and its security, credentials by NAME only. An estate with its own accounts runs its own estate MCP the same way.
- `specs/436-home-estate-town-federation-the-four-contexts.md` — **read before any dashboard or management work**: the four contexts (Home · Estate · Town · Federation), one operator, one record of truth and one set of surfaces each; the ESTATE is the key context — identity (the Home), capability (endpoint apps per agent type driven by skill artifacts), data (vault MCPs + estate MCPs, where every self-sovereign record lives); the operating entity's recipe; the estate console (ap-home `/estate`); the Pulse tabs incl. **Chain** (`ChainGatewayOpsSummaryV1`, tokens attributed to estate + kind) and Applications.
- `specs/434-ap-model-gateway-and-the-town-pulse.md` — the AP Model Gateway (`inference.svc`, `apps/inference`): one request contract, profiles over a model catalog, reserve-then-settle budgets, declared fallback, receipts in its vault; and the portal re-shaped around the **Pulse** (town · estates · homes · inference, sampled into `HeartbeatDO`) and a steward-gated `/admin/inference`. The town governs model access, acts for no one (D2).
- `specs/435-town-governance-plane-standing-estate-picture-mcp-catalog.md` — the governance plane: the opt-in joint `TownStanding` attestation (agent ⟷ steward; ADR-0025 amended, not broken), estate membership DERIVED from public bindings (attested vs inferred), the MCP catalog as a registry query over signed tool manifests pinned by digest, trust levels computed never stored, the steward-gated admin lens that reads by reference and acts through the steward's Home Ask; the standing checklist as the "shadow agent" column.
- `docs/town-control-plane-gap-analysis-2026-10.md` — the field: Prediction Guard, Microsoft Agent 365 / Entra Agent ID, Okta Agent Gateway, AWS AgentCore Gateway, Kong, Obot, LiteLLM, Portkey, Cloudflare AI Gateway — one verdict each, a capability matrix (today · after 434 · after 435), what we adopt and what we keep different on purpose.
- `towns/<chain>/town.yaml` — the one description of a town; every app, check and generator reads it (`packages/town-model`).
- `DEPLOYER.md` — which Worker this repo deploys, in which env. Worker names, hosts, DO classes and migration tags never change in a move.

## Hard rules (this repository)

- **Nothing in the town grants (D2).** A name resolves, a registry lists, the graph holds what the chain proves, the
  portal shows. No ap-town app holds a delegation, a session key or a mandate, or writes on anyone's behalf.
- **No estate is privileged.** A town Worker binds only town Workers or an estate lane the manifest declares
  (`pnpm check:no-estate-binding`). A second estate is a manifest edit, never a code edit.
- **The public graph holds only chain-derivable facts** (ADR-0040); the indexer is its only writer; no Worker binds a
  vector index beside a vault (`pnpm check:no-vector-over-vault`).
- **Four signals, never a score (D7):** listed · healthy · compatible — and "authorized" is the caller's own delegation.
- **Exact pins, one coherent set** (`agentic.lock.json`); doctrine is projected, never restated (`ap doctor --rules`).

## Validate

`pnpm check` (typecheck · tests · `check:town` · `check:no-estate-binding` · `check:no-vector-over-vault` · `ap doctor`).

## Deploy

Per app, from its directory: `pnpm exec wrangler deploy --env faithnet` (the workspace-pinned wrangler, after `pnpm install --frozen-lockfile`; never `npx`) (the chain gateway: `WRANGLER_ENV=faithnet pnpm run deploy`;
discovery-web, naming and town-agent: `pnpm deploy:faithnet`, which builds first). After editing `towns/*/town.yaml`: `pnpm gen:town`. Never deploy a bare top-level env by accident of a missing `--env`.

## Binding rules (projected)

<!-- ap:rules -->
<!-- Generated by `ap doctor --rules --write` from the pinned rules source; edit the source, never this block (ADR-0063 §8). -->

| Rule | Source | Digest |
| --- | --- | --- |
| Coordination (between agents, discovery, capability level) vs orchestration (within agent, SKILL.md + tools) | `@agenticprimitives/devkit/rules/coordination-vs-orchestration.md` · `.cursor/rules/coordination-vs-orchestration.mdc` | `sha256:f27549392401…` |
| A demo person SA is never also their organization SA (ADR-0046) | `@agenticprimitives/devkit/rules/demo-person-org-distinct.md` · `.cursor/rules/demo-person-org-distinct.mdc` | `sha256:533f89b8c8e5…` |
| Keep external registry integrations out of primitive packages | `@agenticprimitives/devkit/rules/external-registry-integrations.md` · `.cursor/rules/external-registry-integrations.mdc` | `sha256:1e23b29977d0…` |
| The root CLAUDE.md hard rules (canonical identifier, no silent fallbacks, generic packages, web → A2A, vault is the record) | `@agenticprimitives/devkit/rules/hard-rules.md` | `sha256:d58218497104…` |
| Define the capability model once; UX behaviour and agent surfaces are generated from it (specs 354/355/359) | `@agenticprimitives/devkit/rules/one-capability-model-generates-both.md` | `sha256:50d46f01e41c…` |
| Domain relationships live in the ontology T-box, not in prompts or app tables (spec 355) | `@agenticprimitives/devkit/rules/ontology-drives-behavior.md` · `.cursor/rules/ontology-drives-behavior.mdc` | `sha256:1324bb1aec2d…` |
| readiness-by-automated-audit | `@agenticprimitives/devkit/rules/readiness-by-automated-audit.md` | `sha256:1c956c00f45a…` |
| service-agent-birthrights | `@agenticprimitives/devkit/rules/service-agent-birthrights.md` | `sha256:0a1601d625aa…` |
| Service agents sign with a DELEGATE key under a ceremony-minted wire — never custody the identity they act as (ADR-0019) | `@agenticprimitives/devkit/rules/service-agent-signing.md` · `.cursor/rules/service-agent-signing.mdc` | `sha256:3e72aeb79c7d…` |
| Capability as canonical noun; qualify every standards-specific "skill" (ADR-0050, ADR-0051) | `@agenticprimitives/devkit/rules/skill-terminology.md` · `.cursor/rules/skill-terminology.mdc` | `sha256:c28873bc0594…` |
| Prefer vault-backed authority and standards-based ontology patterns | `@agenticprimitives/devkit/rules/vault-and-ontology.md` · `.cursor/rules/vault-and-ontology.mdc` | `sha256:825116963a48…` |
| vault-is-the-record-apps-hold-references | `@agenticprimitives/devkit/rules/vault-is-the-record-apps-hold-references.md` | `sha256:e6a6e859a160…` |
| Vault records are ontology-shaped: record keys bind to T-box classes by IRI | `@agenticprimitives/devkit/rules/vault-records-are-ontology-shaped.md` | `sha256:6a739d1a10d5…` |

<!-- /ap:rules -->
