# Town incident response and recovery

**19 December 2026 · A1202-H-25 and A1110-H-18 · operator rehearsal pending**

A Town outage can affect multiple estates on one chain. Begin with
[deployment ownership](../../DEPLOYER.md), the selected `towns/<chain>/town.yaml`,
the private deployment record and the approved signer roster. Match chain ID,
block hash, contract generation, factory, account, Worker environment and
provider account independently. A development manifest is insufficient for
a Generation 5 response. Stop on discrepancies.

Run `pnpm check:town` and `pnpm gen:town --check` at the repository root
to check the manifest, service bindings and generated files locally. Confirm
the deployed versions separately.

## Declare and isolate

1. Use [private reporting](../../SECURITY.md). Record UTC time, detector,
   last known good block, services, affected estates and observed impact.
   Appoint an incident lead who will not sign response transactions, a Town
   operator, the relevant service owners and an independent verifier. Use
   the private primary and backup contacts and record actual acknowledgements.
   No staffed paging service is established by this document.
2. For unauthorized signing, node control, unexpected governance changes or
   altered name resolution affecting value, declare SEV-1. Page Town, chain,
   governance and affected estate owners immediately and assign the lead
   within 15 minutes. For an isolated exposed app credential or failed
   control without active misuse, target an assigned lead within one hour
   (SEV-2). Escalate if scope is uncertain.
3. Freeze affected deployments and automatic retries. Preserve provider
   access logs, policy and build version IDs, the previous trusted manifest,
   recent block and transaction references, queue positions and provider
   backup IDs. Keep raw evidence encrypted and out of Git. Remove request
   URLs, headers, personal identifiers and credentials from summaries.
4. Notify **every** affected estate operator of the hold, scope and next
   update time. Have them stop affected submissions and automated grants.
   Town cannot retire a Home credential or restore private estate data.

| Failure | Containment and owner |
| --- | --- |
| Gateway, tunnel or node | The host operator isolates the affected access path. Freeze forwarding if origin policy, chain or upstream identity is uncertain. Keep the origin private. Inform all RPC consumers, including log readers. |
| Clerk, naming or root control | Hold new registrations, renewals and name changes on affected paths. Preserve resolver, registry, gate and custodian state by block. Flag suspect resolutions to every consumer. A UI hold alone cannot stop signed chain calls. |
| Public graph mismatch | Stop the discovery indexer cron, targeted projections and manual watch jobs together. Hold derived responses that cannot be verified. Preserve the graph, watermark and retry state before rebuilding. |
| Inference or provider access | Suspend affected clients and admission. Preserve budget reservations, settlements and receipts. Inform the service’s vault owner. Hold retries until duplicate charges are ruled out. |

For shared authority or pending governance operations, follow the current
Core procedures in `docs/operators/runbooks/incident-response.md`,
`key-compromise.md` and `pause-and-unpause.md`. Confirm the exact operation
and whether it can be vetoed. Verify the approvals quorum can lift a pause
before requesting one. Record authorization, receipts, paused state and
paymaster synchronization. The guardian cannot lift the pause. Verify the
actual timelock and all queued operations before the governance lift.
Keep off-chain containment in place independently.

## Rotate the affected access

**Per-app RPC.** Use the [gateway token procedure](../../apps/chain-gateway/README.md)
with the reviewed remote `TOKENS` namespace and named environment. Identify
the affected app and its exact hashed entry from the private issuance register.
Revoke a compromised entry immediately. Issue a distinct replacement with the
reviewed rate limits and read-only access for readers. Update only the owning
consumer’s protected configuration, including both `RPC_URL` and `LOGS_RPC_URL`
where used. For planned rotation confirm the new credential first and then
retire the old one. Check remote state and verify refusal through the deployed
gateway after propagation. A local KV change cannot establish revocation.

**Gateway origin.** The node operator reviews tunnel ingress, DNS, alternate
routes, listener restrictions and the exact Access application. Arrange a
controlled pause for the transition. Replace the environment’s service token,
change the single Service Auth policy to the new token and update both
`ORIGIN_CLIENT_ID` and `ORIGIN_CLIENT_SECRET` via protected Worker storage.
Revoke the old token. Keep forwarding off while either side is inconsistent.
Do not introduce a temporary bypass or an extra allow policy.

From the repository root, the following authorized **remote metadata read**
requires the account ID, reviewed service-token ID and separate read token
described in the [gateway preflight](../../apps/chain-gateway/README.md).
Set `WRANGLER_ENV` to the approved named gateway environment.

~~~bash
(cd apps/chain-gateway && node ../../scripts/check-origin-access.mjs "$WRANGLER_ENV")
~~~

A match checks the expected Worker secret names and policy metadata. The
host operator must separately confirm the new pair works and unauthorized
origin access is denied. For an approved release use the guarded package
deploy script documented in the gateway README. Never pass secret values
in commands, links, evidence or deployment arguments.

**Other access.** Rotate `TOWN_OPS_TOKEN` at its issuers and consumers as
one change. Replace compromised monitoring credentials in the private
Town MCP, and rotate model provider access with the inference operator.
Revoke delegated service access and request fresh, bounded grants from
the authorized owners. Check retired access fails before resuming.

**Clerk and naming authority.** Inventory every current and historical
naming account and treasury held by the affected signer. Obtain authorized
replacement through each account’s custody policy. Verify replacement and
retirement, review prior approvals, and confirm independent control before
reopening. Reconcile the protected build configuration and any Home demo
roster with their respective owners. Recheck existing names, resolvers,
priced roots and per-estate gate authority. Never reprovision an existing
service or recreate a treasury as a rotation shortcut. Record unresolved
legacy accounts separately, even if unused.

## Back up before change and restore in isolation

Have the service owners set recovery time and data-loss limits and a capture
schedule. Capture again before a migration or authority change. Store
encrypted backups outside the affected system. Retain a separate signed
or independently verified capture register with resource, environment,
schema, revision, time, block, counts, digest and restore owner.

| Component | Preserve and reconcile |
| --- | --- |
| Node and naming | Have the chain operator retain its tested node recovery material, genesis and chain configuration, confirmed block hashes, deployment manifests, governance pins and naming registrations. The Town repository has no node backup command. |
| Chain gateway | Capture policy and configuration revisions, `TOKENS` issuance and revocation history, `RateLimiter` and `ChainOpsDO` state. Reconcile post-snapshot revocations before any access resumes. Never reactivate an old token inventory wholesale. |
| Discovery | Capture the declared `KB_STORE`, its database snapshot, schema version, custody tokens and `INDEXER_STATE` at one cutoff. Preserve `watch:lastBlock` with its cursor, pending and retry lists, plus legacy `watch:retry` when present. |
| Inference and Pulse | Preserve `BudgetDO`, service-vault receipts, `HeartbeatDO` and `InfraDO` state with source timestamps. Distinguish derived caches from accounting records. Hold inference if unresolved spend or reservations remain. |

1. Stop writers. Capture consistent provider snapshots or documented
   application exports. Preserve Worker names, object classes, bindings and
   migration tags. Where a store lacks a tested recovery mechanism, record
   the gap and keep that service closed. Restore to isolated resources with
   no public routes, scheduled jobs or outbound production credentials.
2. Confirm the node state and name registry against independent chain
   checkpoints. Have the host operator handle node recovery. Never replace
   chain state from the public index. Restore the declared database and its
   matching watcher checkpoint to the isolated target. For the two shipped
   towns both reader and indexer use `KB_STORE=d1`. Confirm both `KB_DB`
   bindings name the same isolated database, its migrations match
   `packages/town-kb/migrations`, and the second town has a separate database.
   A missing watcher state starts at the latest block and skips historical changes.
3. If a rebuild is needed, use a clean, isolated indexer checkout without
   inherited `.env` files. The CLI has historical network defaults. Pin
   `CHAIN_ID`, `RPC_URL`, `LOGS_RPC_URL`, `TLDS`, `DISCOVERY_REGISTRY_ID`,
   `NAME_REGISTRY`, `RESOLVER`, `NAME_RESOLVER`, `PROFILE_RESOLVER`,
   `RELATIONSHIP`, `ATTESTATION_REGISTRY` and `REGISTRY` to the verified
   recovery target. Only use an empty `REGISTRY` for a chain explicitly
   lacking that registry. Review the history windows and root coverage.
   Block access to other targets. For a D1 rebuild, stage a fresh local
   SQLite file in the protected recovery directory using the indexer's
   shared schema. From the repository root run the following only after
   authorizing the configured chain reads.

   ~~~bash
   KB_STORE=sqlite KB_SQLITE_PATH="${NEW_RECOVERY_FILE:?choose a fresh path}" \
     pnpm --filter @ap-town/discovery-indexer run index
   ~~~

   Follow [spec 459](../../specs/459-the-public-index-without-a-graph-database.md)
   to load the reviewed data into an isolated D1 database. Check the reader
   and writer against that same database. A stale GraphDB repository cannot
   substitute for D1. Only a deployment explicitly using `KB_STORE=graphdb`
   should restore the matching graph and ontology, with isolated
   `GRAPHDB_URL` and `GRAPHDB_QUERY_URL` endpoints.

4. Reject partial coverage, failed writes, unresolved refusals and incomplete
   custody replacement. An index run may have written a subset. Preserve
   the last trusted snapshot. Resume a single isolated watcher from a
   verified checkpoint covering the rebuild interval. Confirm no missing
   blocks, pending work or retries and compare known names, owners, changed
   registrations and custody membership against the chain. Keep the
   private custody records out of public exports.
5. Reconcile budgets, receipts and access history against changes after the
   cutoff. Keep the old resources available but isolated. Have the verifier
   approve the handoff and record any gap and elapsed time. If a check fails,
   hold traffic and preserve both copies.

## Reopen and record

Start one controlled gateway consumer. Verify the expected chain and a
fresh block through an authorized read, refusal of retired credentials and
denial of unauthenticated access. Gateway `/health` alone checks local
readiness. Confirm the registry, naming, graph, inference and Pulse against
known canaries. For approved remote probes run `pnpm probe:town "$TOWN"`
from the repository root after checking the selected manifest and every
probe URL. Require the expected town and service rows. An unmatched name
can return no rows, a redirect can count as up and an unobserved endpoint
still needs its own check. Resume estates in stages, then background jobs.
Record acknowledgement from each affected operator.

### Exercise log

**19 December 2026 · Codex · Town `65f1e4f`.** Local fixtures with external
connections blocked. The following passed with no skips.

~~~bash
node --test checks/worker-config.test.mjs
pnpm --filter @ap-town/chain-gateway exec vitest run test/origin-headers.test.ts test/config.test.ts
pnpm --filter @ap-town/discovery-indexer exec vitest run test/watcher.test.ts test/incomplete-run.test.ts
~~~

Eight configuration checks, 15 gateway checks and 12 indexer checks covered
synthetic Access policy and secret metadata, gateway behavior, watcher
progress and preservation of the last complete file snapshot. Separate
Core evidence at `6781b4eba` covers four simulated governance procedures.

**Pending before launch.** Demonstrate delivery and acknowledgement of a
test page, real provider backup restoration into isolation, token replacement
and refusal, and an authorized testnet response with the intended signer
topology. Record UTC milestones, incident lead, signers, reviewer, town and
estates, chain and block range, release IDs, actual delay, data gap, elapsed
recovery time, redacted proof references, open exceptions and owners.
Do not count synthetic tests as provider or human response evidence.
