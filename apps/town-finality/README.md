# town-finality

The town chain's verified finality reader. A town's Besu 26.8 QBFT node does not serve the `finalized` or `safe` block tag (fr-town-2 answers `-39001 Unknown block`). This Worker checks the QBFT commit seals itself and answers one question: what is the chain's head, proved final? It is ported from ap-federation's Commons reader (`apps/federated-email/src/commons-qbft.ts`) with the profile as data. It signs nothing, holds no key and sends no transaction.

## The call contract

| Caller | Call | Answer |
| --- | --- | --- |
| A Worker in the town's account (service binding) | `env.<BINDING>.verifiedHead()` | `Checkpoint` or `null` |
| The same | `env.<BINDING>.sameLiveHead(point)` | `true` only if `point` is still the verified head on the live chain |
| Anyone | `GET /v1/head` | `200 { "head": Checkpoint }` or `503 { "head": null }` |
| Anyone | `GET /v1/profile` | `200 { "profile": QbftProfile }` |

```ts
type Checkpoint = { height: number; hash: `0x…`; stateRoot: `0x…`; timestamp: number /* unix s */; epoch: string };
```

`null` means there is no verified head now: the chain is unreachable, the reader is still catching up, the head moved during the check, the head is older than `maxAgeMs`, or the chain left the pinned profile. A caller treats `null` as a failed read, never as an older answer.

A consumer does what ap-federation's TRUST does:

1. Call `verifiedHead()`.
2. Require its own reader to hold that block at that height: same hash, state root and time.
3. Pin every contract and code read to the block's hash (EIP-1898, `requireCanonical: true`).
4. After its reads, require the block to still be the canonical block at its height.

The [town client](../../packages/town-client/README.md) exports the types and `verifiedBlockReader(finality, reader, epoch?)` from `@ap-town/town-client/finality`. It answers a viem-style `getBlock({ blockTag: 'finalized' | 'latest' })` from `verifiedHead()` and does step 2. Both tags give the verified head, because a QBFT block is final when it is sealed. The Worker keeps its existing `src/adapter.ts` entry point as a re-export.

## What is checked

One verification answers everyone who asks while it runs, and for 2 seconds (one block period) from its start. The kept
head is in memory only, is still held to `maxAgeMs` when given, and a refusal is never kept (Ring 0 spec 466).

Every check of the federation's verifier is kept:

- the chain id, and the genesis header against the pinned genesis hash
- the header shape of this profile: 21 fields through `requestsHash` (or the 20 before the fork that added it), the QBFT mix hash, zero nonce, difficulty 1, zero base fee after genesis, canonical RLP extra data
- the validator roster in every block against the pinned set
- no validator vote in any block
- the block hash, recomputed without the seals and with round zero
- at least two thirds of the validators' commit seals over the actual round, each from a distinct pinned validator
- each block the child of the one before, with a later time
- progress only from the stored point or the pinned checkpoint, never from the node's head; at most twelve blocks a run, every one checked
- the head confirmed again after the run, and the node's height unchanged

One rule is stated differently from the federation's. Besu writes a block's roster in ascending address order, and a genesis file may list the same validators in any order. fr-town-2's genesis does not list them ascending, so "the block roster equals the genesis roster, in order" would refuse every block of that chain. Here the genesis is held to the pinned set, and every later block to that set in ascending order. `validatorSetDigest` is taken over the ascending list. For a chain whose genesis is already ascending (Commons) the two rules are the same.

The verifier checks the signed block commitment. It does not replay the EVM: a contract read at that block still depends on the node executing the call against that state. Two validators can have one operator.

## The height cap

Roster changes are not followed. A QBFT chain can change its validators by votes, which are tallied at each epoch boundary. The reader stops before `firstExcludedHeight`, and stops at any vote or roster change before that. Set `firstExcludedHeight` no higher than the chain's QBFT `epochlength` (30000 in town-builder's `generate-network.py`). Before the chain reaches it, the operator reassesses the deployment, replays again and renews the pins. A chain already past its first boundary (faithchain) is pinned after a full replay across every boundary so far, which proves no block ever carried a vote or another roster; its cap is then a date to look again, not the next boundary: the reader still refuses any vote or roster change at any height. Past the cap `verifiedHead()` answers `null` and everything that depends on it fails closed.

## What the operator pins (`FINALITY_PROFILE`)

| Field | What it is | Where it is found |
| --- | --- | --- |
| `finality` | `besu-qbft-v1` | fixed |
| `chainId` | the chain id | the signed town descriptor, `descriptor.chain.id` |
| `deploymentEpoch` | the chain deployment | the signed town descriptor, `descriptor.chain.deploymentEpoch` |
| `genesisHash` | the hash of block 0 | the replay prints it; compare with the node's own genesis |
| `validatorSetDigest`, `validatorCount` | `keccak256(rlp(validators))` over the validators in ascending order, and how many | the replay prints the validators it found in the genesis header; compare them with `validators[].address` in the chain's `network-summary.json` (written by town-builder's `generate-network.py`) |
| `firstExcludedHeight` | the cap above | the chain's genesis `config.qbft.epochlength` |
| `maxAgeMs` | how old a head may be | operator's choice; 300000 matches Commons. An idle town makes a block every 60 seconds. |
| `checkpoint` | the last block of a full replay from genesis | the replay prints it |

The signed descriptor does not carry the genesis hash or the validators today.

```sh
RPC_URL=<reader address with a read token> pnpm --filter @ap-town/town-finality replay -- \
  --chain <id> --epoch <ep_…> [--to <height>] [--save <archive.ndjson>]
```

For a long chain, `scripts/replay-parallel.mts` does the same in parts that must join exactly. The replay is read-only. It reads every header from genesis, checks each one as the sealed child of the one before, and prints the profile. `--save` keeps the headers, one JSON object a line; `AP_TOWN_ARCHIVE=<file> AP_TOWN_PROFILE='<json>' pnpm test` replays that file offline.

## Bindings and settings

| Name | Kind | Meaning |
| --- | --- | --- |
| `FINALITY_PROFILE` | var (JSON) | the profile above; public values |
| `RPC_URL` | secret | the town chain's reader with this Worker's own read-only app token (`apps/chain-gateway/README.md`). It is used for `eth_chainId`, `eth_blockNumber` and `eth_getBlockByNumber` only. No redirect is followed and no error carries it. |
| `CONTINUITY` | Durable Object `TownCheckpoint` | the verified head's high-water mark, one instance per deployment epoch, one verification in flight. Progress, not a record: wiped, the reader starts again from the pinned checkpoint. |
| cron `*/2 * * * *` | trigger | keeps the head current before a caller asks |

The reader sends its calls as JSON-RPC batches. One run is at most 17 reads; an app token of 20 reads a second carries it.

## Read-only checks

```sh
curl -s https://<host>/v1/profile   # the pins, to compare with your own replay
curl -s https://<host>/v1/head      # the verified head, or 503 with null
pnpm --filter @ap-town/town-finality typecheck && pnpm --filter @ap-town/town-finality test
```

The Worker has separate profiles in `wrangler.toml` for `fr-town-2` (AP1), `hn-town` (AP3) and `faithchain`.
Each has its own checkpoint, validator digest and deployment epoch. Compare the selected profile with your replay
before a deployment. The operator sets `RPC_URL` separately for each environment.
