# Runbook — a new town on a new chain

**What this stands up:** a chain's shared services, so that estates can be built on it at all — the contracts, the
name registries, the public graph and registry, chain access, and the portal that shows the town. Rung 4 of the
[five builds](https://github.com/agentictrustlabs/agentic-primitives/blob/main/docs/builds.md); the two runbooks
below it are [publish an estate](publish-an-estate.md) (this repo) and
[new estate](https://github.com/agentictrustlabs/ap-home/blob/master/docs/runbooks/new-estate.md) (`ap-home`).

**Do this only if you need your own chain.** A town is single-chain by definition: every service in it is either a
contract on that chain or a read of that chain's state. If you want your own people, your own names and your own
vault but not your own chain, you want an **estate in an existing town**, which is a day's work instead of a
quarter's. Two towns exist to copy from: `towns/faithchain` (a private Besu network, full services, live) and
`towns/base-sepolia` (a public testnet, `status: demo`, fewer services).

## 0. Decide the chain first

| Decision | Why it is hard to change later |
| --- | --- |
| **Public or private** | a private chain gives you free gas, fast finality and no public verifiability; a public one gives you a chain anyone can check and gas that costs money. The federation design assumes some of each |
| **Chain id** | it is in every CAIP-10 identifier, every deployment record and every signature domain |
| **Gas policy** | free gas (dev-mode paymaster) removes funding from every ceremony. Paid gas means a funded relay per estate and a paymaster policy you maintain |
| **Finality** | every ceremony in this substrate is a transaction someone waits on |
| **Who operates the nodes** | a town whose chain has one operator has one operator |

Record the answers in the manifest (§3) before the first deploy: `town.yaml` is the file every app, check and
generator reads, and a value that only lives in someone's terminal is a value that will disagree with the chain.

## 1. Deploy the substrate contracts

The contracts are the substrate's, not the town's — you deploy the same set every other town runs, from
`@agenticprimitives/contracts`. The Foundry scripts are in that package (`script/Deploy.s.sol`,
`DeployRegistries.s.sol`, `AddTypedRoots.s.sol`, `AddAgentTypeRoots.s.sol`, `DeployPaymaster.s.sol`,
`DeployPaymentEscrow.s.sol`, and the predicate/term scripts that follow them).

The operator supplies the public deployment record. Studio puts the entire record in
`chain.deploymentOverlay` in the town manifest. For the two existing towns, `deployments/hopechain.json`
holds the demo record and `deployments/faithchain.json` holds unchanged public addresses. Faithchain's
generation 5 replacements are in `towns/faithchain/town.yaml`. Read the combined record with
`deploymentOf` in `deployments/index.ts`.

`pnpm check:town` validates the chain and generation and derives the deployment epoch with
`@agenticprimitives/contracts/deployment-epoch`. It rejects a conflicting epoch. Only the existing
Hopechain demo can use generation 4.

- **Never copy an address from prose**, including this file. Read it from the deployment record.
- **Pin the generation.** `chain.generation` in the manifest says which contract generation the town runs. A fix
  that changes a contract is a new generation, and nothing in the town runs it until the manifest says so.
- **Verify the runtime code**, not the source you think you deployed (`eth_getCode` against the record).

## 2. Hand over governance

A town whose contracts are owned by a deployer key is a demo, and should say `status: demo` in its manifest.
Before it is anything else, run the governance handoff: deploy the long-lived multisig, wire it into the timelock,
rotate the guardian, renounce the timelock admin, and write down who holds what. The substrate's runbook for this
is `docs/runbooks/deploy-governance-handoff.md` in the source monorepo; its acceptance list is what "production"
means for a chain.

**Before anyone holds the guardian role, decide who can lift a pause** (audit H-3, 2026-11-10). On the current
contract generation `AgenticGovernance.unpause()` is callable only by the timelock, and every outbound call of an
`AgentAccount` is blocked while its factory's governance is paused. So if the timelock's only proposers or executors
are `AgentAccount`s of the factory this governance pauses, **a pause cannot be lifted and every account of that
factory stays frozen**. Until the substrate ships the exemption (its spec 445 §1.2), at least one proposer and one
executor must be an address the pause does not reach. The warning, the pre-flight that checks it, and the pause
procedure are in `docs/operators/runbooks/pause-and-unpause.md` in the source monorepo — run the pre-flight when
the roles are assigned, write the choice in the manifest's governance notes, and never pause a town where it fails.

## 3. Write the manifest

`towns/<chain>/town.yaml` — copy `towns/base-sepolia/town.yaml` for the small shape or `towns/faithchain/town.yaml`
for the full one.

```yaml
town: <chain>
status: demo            # demo → live only after §2 and a service that answers
chain:
  id: <id>
  generation: "5"
  rpc: https://<the town's gateway>
  deployment: <chain>
  deploymentOverlay: { … }  # the full public deployment record from §1
  coin: { address: "0x…", symbol: "…", decimals: 6 }   # only if names are paid for (§5)
accounts: { … }         # the accounts the town's resources live in — ids and labels, never a credential
estates: []             # §7
services: [ … ]         # §4
```

Then `pnpm check` (`check:town` — hosts do not collide, every estate has its own agent zone and KMS tenant;
`check:no-estate-binding` — a town Worker binds only town Workers or a declared lane) and `pnpm gen:town`, which
writes what the manifest decides into the apps. `pnpm probe:town` reports every listed service's health.

### Or keep the manifest in the town's store, with no commit here

A town Worker with a `TOWN_DATA` binding (one KV namespace per town) reads its town from that store when it runs:
the store's `manifest` replaces the town-level rows, and each `estate:<id>` record is laid over the estates by id.
The composed town meets the same rules `pnpm check:town` applies, and a store that would break them is ignored and
reported, never served. So a new town needs no `town.yaml` in this repository and no `gen:town`:

- `PUT /api/registry/manifest` on the town agent, with the town ops token, writes the manifest.
- `PUT /api/registry/estates/<id>` writes an estate's row; `POST …/status` with `{status: "stopped" | "running"}`
  stops or starts it; `PUT …/heartbeat` stores the token the town presents to its `/ops/heartbeat` (never served).
- `PUT /api/registry/writers` (ops token) registers another writer — the create-estate site, the estate builder —
  by the sha256 of its token. A writer writes estates, never the manifest.
- `PUT /api/registry/descriptor` (ops token) stores the town's signed descriptor, served at
  `/.well-known/ap-town.json`.

No lanes: the town's Workers run with `global_fetch_strictly_public`, so they reach a same-account workers.dev
estate by its address. A lane an existing manifest declares still works.

## 4. Stand up the services

Deploy from this repository, in this order — each needs the one before it:

| # | Service | App | What it is |
| --- | --- | --- | --- |
| 1 | **Chain access** | `apps/chain-gateway` | the town's RPC door. Every other service and every estate holds its own app token (`t:<sha256>` in the gateway's `TOKENS` KV) with its own read/write limits. Nothing in the town talks to a node directly |
| 2 | **Naming** | `apps/naming` | the chain's name registries and the service agent that operates them. Typed roots (`.me`, `.org`, `.svc`, …) are added by the contract scripts in §1; this is their front door |
| 3 | **The public graph** | `apps/discovery-indexer` (the only writer) + `apps/discovery-mcp` (the reader) | what the chain can prove, projected for reading. It holds **only** world-readable, on-chain-derivable facts — never per-viewer state, never vault contents, not even hashed |
| 4 | **The registry** | `apps/registry` | the town's registry agent, its ARD document, its ACP registry and search |
| 5 | **The portal + the town agent** | `apps/town-agent` | the town, visible: its estates, its services, its Pulse |
| 6 | **Key custody** | external (AKCS) | a tenant per estate. Not strictly a town service — but an estate without one has no vault, so plan it with the town |

**The rule every one of them keeps: nothing in a town grants.** A resolver returns an address. A registry's
signature binds only the fact that it lists. The graph holds what anyone could rebuild from the chain. *Authorized*
is the caller's own delegation, every time.

## 5. Names, and whether they cost anything

Free names are a `status: demo` decision: they are claimed first-come and there is nothing to stop a script taking
ten thousand. A town that means to last prices them — a coin, a priced subregistry per root, a price curve
(shorter is dearer), and a **domain rule** so a label that is somebody's `.com` or `.org` is not handed to a
stranger. Each Home then signs claim tickets with its own gate key, allowed on the priced roots by the town's
naming agent, revocable per Home. The design and the cutover are
[spec 431](../../specs/431-paid-names-sheqel-treasuries-and-the-domain-rule.md) and
[the priced-names cutover](431-priced-names-cutover.md).

The third choice is to **root the town's names at another town** (`chain.namesRootedAt: <town>`), which is what hopenet
does. The typed namespace stays one namespace with one root: this town's naming service answers "does it exist, is it
free" from the root town and shows this chain's table only as "on this chain". What it implies: the `NAMING` binding on
this town's apps stays unbound (`gen:town` leaves it out); the chain's local typed roots are closed to claims
(`pnpm naming:close-local-roots`, the root owner's act) so a parallel `.me` cannot grow; nothing here sells a name; and
a name a Home claims here is carried to the root through the estate's gate (U3, still owed — until then the root shows
it as free and the pages say so). A town rooted elsewhere keeps its `.estate` and service names in its local table.

## 6. Decide what the town will never do

Write this into the manifest's comments while it is still cheap, because every one of them is a pressure you will
feel later:

- it will not hold a key, a vault, a delegation or a session for an estate;
- it will not score trust — it lists, it resolves, it indexes, and a reader decides;
- it will not privilege the first estate (if a default anywhere names it, that is a bug);
- it will not let a service's own claim about itself become an authorization input.

## 7. The first estate

A town with no estate is a set of services with nobody to serve. Stand one up with
[the new-estate runbook](https://github.com/agentictrustlabs/ap-home/blob/master/docs/runbooks/new-estate.md), and
publish it here with [publish an estate](publish-an-estate.md). Expect the first one to find what the manifest got
wrong — that is what it is for. Then stand up a **second** one, and expect it to find everything that quietly
defaulted to the first estate's values.

## 8. Done when

| Check | Expect |
| --- | --- |
| `pnpm check` | `check:town` and `check:no-estate-binding` green |
| `pnpm probe:town` | every listed service healthy |
| deployment record | `eth_getCode` non-empty for every address the town uses |
| governance | the multisig owns it; no deployer key is an owner (or `status: demo` says so) |
| a name | a person in the first estate buys one and presents it; it resolves to their account |
| the portal | the town shows its estates and services, none privileged |
