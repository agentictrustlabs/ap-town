# town-accreditation

The town's accreditation resolver (agenticprimitives spec 465 §6.2.2, spec 461 §4.3). It answers one public question: is this issuer accredited to attest this credential type, under this root, now? The walk is Ring 0's `resolveAccreditation` (`@agenticprimitives/issuer-trust`): root → town → estate → the estate's Connect issuer. This service binds that function's ports to operator pins and keeps one decision per question per final block.

It is evidence, never authority. It signs nothing, holds no key and calls no key service.

## The call contract

**Service binding**, for an estate in the town's account: `env.MEMBERSHIP_ACCREDITATION.resolve(question)`.

**HTTP**, for anyone else: `POST /v1/resolve` with the same question as JSON, and `POST /authorization` with a TRQP v2.0 authorization query (Ring 0's mapping; `context.locator` is `eip155:<chainId>:<accreditation uid>`, `authority_id` is the root digest, and `context["ap:typeDefinition"]` carries the definition digest). `GET /v1/pins` shows what the service trusts.

```ts
// The question: ap-home apps/agent-runtime/src/estate-membership-trust.ts, AccreditationQuestion
{ issuer: 'eip155:<chainId>:<lowercase address>', accreditation: { uid: '0x…64', chainId: number },
  credentialType: string, typeDefinition: '0x…64', at: number /* unix s */, rootDigest: '0x…64' }

// The answer: Ring 0's AccreditationResult, plus where and when it was decided
{ decision: 'accredited' | 'not_accredited' | 'indeterminate', path: [...], root?: { digest, issuer, governanceFramework },
  reason?: string, failedAt?: {...}, detail?: string,
  judgedAt?: number, blocks?: [{ chainId, number, hash, stateRoot, timestamp, epoch }], freshUntil?: number }
```

An estate reads `decision` and `root.digest`. The question is strict: exact members, lowercase hex, no extras. Nothing in it chooses a root document, a chain reader, a document source or a status origin. `rootDigest` names which pinned root is asked about; a digest that is not pinned is answered `untrusted_root` without a read. `at` must be within 120 seconds of this service's clock; the path is judged at this service's clock.

`not_accredited` is a refusal: everything was read and the path does not hold. `indeterminate` means something could not be read. Neither is ever answered with an older or a weaker check.

## How long an answer is used

- **Key:** the question without its time.
- **One decision per final block.** A refresh that finds the same final block does not walk again.
- **Used until** the earliest end of what it rests on: each block's age limit, each link's end, the root's end, each status list's end, each status signer's end. It stops answering 15 seconds before that.
- **Refreshed only while callers ask.** An alarm reads 35 seconds ahead of the end. It stops once nobody has asked for 180 seconds, and the cache is dropped. The next question rebuilds it.
- **One read in flight.** Every caller that needs a read waits for the same one.
- **25 seconds after a failed read** before the next one. The failure is repeated to callers meanwhile. A failed refresh never ends a decision that is still inside what it rests on.

The Durable Object's storage is a cache of public, re-derivable facts. A wipe is a rebuild.

## How the chain is read

The town's node does not serve the `finalized` block tag. The final block is the verified head of the town's finality reader ([`town-finality`](../town-finality/README.md)). This service then:

1. requires its own reader to hold that block (hash, state root, time) and the pinned deployment epoch;
2. pins every `readContract` and `getCode` to the block's hash (EIP-1898, canonical required);
3. after the walk, requires the block to still be canonical at its height and inside its age limit.

No block tag and no log read is used anywhere.

## The trust rule, as published

This service does not change it. In `@agenticprimitives/issuer-trust` 0.0.0-alpha.2:

- a link's anchor is read on the chain its reference names, and that must be the chain of the link's **subject**;
- a link's signature is checked by ERC-1271 at the accreditor's address on the chain named in the accreditor's own CAIP-10 account;
- the top link's accreditor must be the root document's issuer, and the root's own signature is checked at that address on the chain in the root issuer's account.

So with the root account deployed on the town chain, the root document and the top link name `eip155:<town chain>:<root>`, and every read is on the town chain. A root on another chain needs that chain in `ACCREDITATION_CHAINS` with its own reader and its own finality binding; without it the answer is `indeterminate` (`chain_unavailable`).

## What the operator pins

| Name | Kind | Meaning |
| --- | --- | --- |
| `ACCREDITATION_CHAINS` | var (JSON list) | per chain: `chainId`, `deploymentEpoch`, `rpc` (the **name** of the secret with the reader address), `finality` (the **name** of the service binding to that chain's finality reader), `attestationRegistry`, `agentProfileResolver`, `maxFinalizedAgeSeconds` (30 to 3600) |
| `ACCREDITATION_ROOTS` | var (JSON list) | `{ digest, document }` per root. The document must be a valid `RootAuthorizationV1` and hash to the digest, or the service answers nothing. |
| `ACCREDITATION_DOCUMENTS` | var (JSON list) | where link documents are fetched: https URL templates with `{chainId}` and `{uid}` in the path, tried in order |
| `ACCREDITOR_STATUS` | var (JSON map) | per accreditor account (`eip155:<chain>:<address>`): `origin` (`https://<host>`, where its status lists are and the host of its issuer DID) and `signer` (its signed status key facet) |
| `ACCREDITATION_ANCHORS` | var (JSON), optional | `{ rootAccounts, rootDocuments, statusHosts?, denied? }`: see **Anchors**. With it, `ACCREDITATION_ROOTS` and `ACCREDITOR_STATUS` may be left out. |
| `RPC_URL` | secret | the town chain's reader with this Worker's own read-only app token |
| `TOWN_FINALITY` | service binding | the town's `town-finality` Worker |
| `DECISIONS` | Durable Object `AccreditationDecisions` | one instance per question |

### Anchors

A town signs one root authorization per estate, and each estate's accreditor has a status signer of its own. Listing them in `ACCREDITATION_ROOTS` and `ACCREDITOR_STATUS` makes this service's settings grow with the town (one Cloudflare setting holds about three estates) and needs a deploy of this shared service for every new estate. `ACCREDITATION_ANCHORS` pins what does not change instead:

| member | what it pins |
| --- | --- |
| `rootAccounts` | 1–8 lowercase `eip155:<chain>:<address>` accounts. A root authorization issued by one of them is a trusted root. |
| `rootDocuments` | 1–8 https URL templates with `{digest}`: where the root document for the digest a question names is fetched. |
| `statusHosts` | optional host names or `*.suffix` patterns an accreditor's status origin must match. Left out: any public https host. |
| `denied` | optional `{ roots: [digest…], accreditors: [account…] }`: never used, whatever is published. |

Nothing a source returns is trusted:

- **A root** is used only when the document hashes to the digest asked about, its issuer is its subject, and that account is in `rootAccounts`. The walk then checks its signature at that account, its validity and its status, as for a pinned root. No such document: `untrusted_root`, asked again after two minutes.
- **An accreditor's status origin** is the one in the links it issued: every list of a link must be at `<origin>/a/<the issuer's address>/status/…`. The walk checks the link's signature before it uses the origin.
- **An accreditor's status signer** is read from `<origin>/a/<address>/status-signer.json` (`{ facet, facetHash, signature }`) and proven exactly as a pinned one: its hash, the agent's signature at the final block, and its live anchor on the agent's chain.

A source can therefore withhold a document, which answers `untrusted_root` or `indeterminate`, and never make anything trusted. What this changes is who admits an estate: with pinned lists the operator of this service does, one deploy each; with anchors the holder of the root account does, by signing. `denied` is how the operator still says no. A pinned root or accreditor is used as before and is never looked up.

A link document is public and its digest is on chain, so a source is not trusted: a document is used only when it hashes to the anchor's `credentialHash`. A fetch never follows a redirect, is capped at 64 KiB (a status list at 1 MiB) and times out after 8 seconds.

An accreditor's status key is its signed key facet (spec 304), with the anchor fields of the issuer ceremony (`issuer-key-facet`, `ap.issuer-key-facet.v1`, self-attested, salted by the facet digest). At the final block the service checks that the accreditor's Smart Agent signed the facet and that the anchor on the accreditor's chain is live and not revoked. The list must be signed by that key, under `did:web:<origin host>:a:<address>`, and be inside its own validity.

## How an estate binds it

In the estate's membership trust Worker (ap-home `apps/agent-runtime/src/estate-membership-trust-worker.ts`):

```toml
[[services]]
binding = "MEMBERSHIP_ACCREDITATION"
service = "<town>-accreditation"
```

The estate's own pins (`ESTATE_MEMBERSHIP_TRUST_PINS`) carry the Connect link's `uid` and the root digest. The estate build sets `accreditationService` to this Worker's name (`scripts/estate-oneclick/estate-membership.mts`).

## What this service is not

The estate build's `accreditation()` step (ap-home `scripts/estate-oneclick/accredit.mts`) reads a **signed** town receipt from `POST /v1/estate-accreditation`, bound to a nonce and signed with a P-256 key. That is a signature at request time, by a town key. This service makes none, so it does not serve that route. It belongs to the accreditor ceremony (spec 465 §6.2.4 row 7, "accreditor ports and the root ceremony tool").

## Read-only checks

```sh
curl -s https://<host>/v1/pins
curl -s -X POST https://<host>/v1/resolve -H 'content-type: application/json' -d '<question>'
pnpm --filter @ap-town/town-accreditation typecheck && pnpm --filter @ap-town/town-accreditation test
```

Not deployed. `wrangler.toml` declares no town env yet. A rate limit on the HTTP routes is a rule on the zone: each new question costs one walk, and repeated questions cost none.
