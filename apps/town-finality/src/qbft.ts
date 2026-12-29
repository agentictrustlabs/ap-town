// BESU QBFT FINALITY, CHECKED HERE. A town's Besu 26.8 QBFT node does not serve the `finalized` block tag, so a
// reader that needs a final block must check the consensus itself: every block's commit seals, by the validators the
// genesis names, each block the child of the one before it, from a checkpoint the operator pinned.
//
// Ported from ap-federation `apps/federated-email/src/commons-qbft.ts` (the AP Commons reader). Every check that
// verifier makes is made here. The one difference: the profile is DATA. Nothing about any chain is compiled into
// this module; the operator pins the profile (chain id, genesis hash, deployment epoch, validator-set digest and
// count, the first excluded height, the age limit and a replayed checkpoint).
//
// What is NOT followed: a validator vote, a roster change, a header of another fork, or a height at or past
// `firstExcludedHeight`. Each stops the reader. The operator reassesses the chain and renews the pins.
// Only viem handles RLP, Keccak and ECDSA.
import { fromRlp, toRlp, toHex, keccak256, recoverAddress, numberToHex, zeroHash, type Hex } from 'viem';

export type RawHeader = Record<string, unknown>;
export type Checkpoint = { height: number; hash: Hex; stateRoot: Hex; timestamp: number; epoch: string };

/** What the operator pins for one chain. */
export interface QbftProfile {
  /** The header and consensus profile this verifier implements. */
  finality: 'besu-qbft-v1';
  chainId: number;
  genesisHash: Hex;
  /** The chain deployment this profile is for (the town descriptor's `chain.deploymentEpoch`). */
  deploymentEpoch: string;
  /** `keccak256(rlp(validators))`, the validators in ascending address order (the order Besu writes in every block). */
  validatorSetDigest: Hex;
  validatorCount: number;
  /** The reader stops before this height. Roster changes are not followed: a block that carries a validator vote or
   *  another roster stops the reader wherever it is, so an epoch boundary passed without one changes nothing. This is
   *  the operator's date to look again: the QBFT epoch length for a new chain, later once a full replay has crossed
   *  boundaries (README "The height cap"). */
  firstExcludedHeight: number;
  /** A header is not a head once its block time is this old. */
  maxAgeMs: number;
  /** The last header of a full replay from genesis. The reader never starts from the node's own head. */
  checkpoint: { height: number; hash: Hex; stateRoot: Hex; timestamp: number };
}

/** The QBFT mix hash (Besu `BftHelpers.EXPECTED_MIX_HASH`): the same on every IBFT/QBFT chain. */
const MIX = '0x63746963616c2062797a616e74696e65206661756c7420746f6c6572616e6365';
/** The base fee of this header profile: a zero-base-fee chain whose genesis header carries the 1 gwei default. */
const GENESIS_BASE_FEE = '0x3b9aca00';
const BASE_FEE = '0x0';
const zero = (n: number) => '0x' + '00'.repeat(n);
const HASH = /^0x[0-9a-f]{64}$/;

export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}
const uint = (value: unknown) => {
  check(typeof value === 'string' && /^0x(0|[1-9a-f][0-9a-f]{0,15})$/.test(value), 'malformed_quantity');
  return BigInt(value);
};
const scalar = (value: unknown) => {
  const n = uint(value);
  return n === 0n ? '0x' : toHex(n, { size: Math.ceil(n.toString(16).length / 2) });
};
function bytes(value: unknown, n: number): Hex {
  check(typeof value === 'string' && value.length === 2 + 2 * n && /^0x[0-9a-f]+$/.test(value), 'bad_header_bytes');
  return value as Hex;
}

/** Strict: exact members, lowercase hex, sane bounds. Throws `invalid_profile`. */
export function parseProfile(raw: unknown): QbftProfile {
  const p = raw as QbftProfile;
  const c = p?.checkpoint;
  const int = (v: unknown, min: number) => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
  check(p && typeof p === 'object' && !Array.isArray(p) &&
    Object.keys(p).sort().join() === 'chainId,checkpoint,deploymentEpoch,finality,firstExcludedHeight,genesisHash,maxAgeMs,validatorCount,validatorSetDigest' &&
    p.finality === 'besu-qbft-v1' && int(p.chainId, 1) &&
    typeof p.genesisHash === 'string' && HASH.test(p.genesisHash) && p.genesisHash !== zeroHash &&
    typeof p.deploymentEpoch === 'string' && /^ep_[0-9a-f]{16}$/.test(p.deploymentEpoch) &&
    typeof p.validatorSetDigest === 'string' && HASH.test(p.validatorSetDigest) &&
    int(p.validatorCount, 1) && p.validatorCount <= 64 &&
    int(p.maxAgeMs, 1000) && p.maxAgeMs <= 3_600_000 &&
    c && typeof c === 'object' && Object.keys(c).sort().join() === 'hash,height,stateRoot,timestamp' &&
    int(c.height, 1) && int(c.timestamp, 1) &&
    typeof c.hash === 'string' && HASH.test(c.hash) && c.hash !== zeroHash &&
    typeof c.stateRoot === 'string' && HASH.test(c.stateRoot) && c.stateRoot !== zeroHash &&
    int(p.firstExcludedHeight, 2) && c.height < p.firstExcludedHeight, 'invalid_profile');
  return Object.freeze({ ...p, checkpoint: Object.freeze({ ...c }) });
}

export interface HeaderReader {
  header(n: number): Promise<RawHeader>;
  chainId(): Promise<unknown>;
  height(): Promise<unknown>;
}
export interface Progress {
  load(): Promise<Checkpoint | undefined>;
  save(p: Checkpoint): Promise<void>;
}

export function samePoint(a: Checkpoint, b: Checkpoint) {
  return a.height === b.height && a.hash === b.hash && a.stateRoot === b.stateRoot && a.timestamp === b.timestamp && a.epoch === b.epoch;
}

/** The verifier for one pinned profile. */
export function qbftVerifier(pinned: QbftProfile) {
  const profile = parseProfile(pinned);
  const checkpoint: Readonly<Checkpoint> = Object.freeze({ ...profile.checkpoint, epoch: profile.deploymentEpoch });

  // This profile supports the 21-field header through requestsHash, and the 20-field header of the same chain's blocks
  // from before the fork that added it (faithchain's first weeks). Which of the two a block is needs no height pinned:
  // the block's hash and every commit seal are over the fields it has, so a field dropped or added fails the hash.
  // Besu 26.8.0 BlockHeader.writeTo, BftBlockHashing.serializeHeader and QbftExtraDataCodec.encode.
  function headerHash(h: RawHeader, extra: Hex) {
    check(!Object.hasOwn(h, 'blockAccessListHash') && !Object.hasOwn(h, 'slotNumber'), 'unsupported_header_fork');
    return keccak256(toRlp([
      bytes(h.parentHash, 32), bytes(h.sha3Uncles, 32), bytes(h.miner, 20), bytes(h.stateRoot, 32),
      bytes(h.transactionsRoot, 32), bytes(h.receiptsRoot, 32), bytes(h.logsBloom, 256),
      ...[h.difficulty, h.number, h.gasLimit, h.gasUsed, h.timestamp].map(scalar), extra,
      bytes(h.mixHash, 32), bytes(h.nonce, 8), scalar(h.baseFeePerGas), bytes(h.withdrawalsRoot, 32),
      scalar(h.blobGasUsed), scalar(h.excessBlobGas), bytes(h.parentBeaconBlockRoot, 32),
      ...(Object.hasOwn(h, 'requestsHash') ? [bytes(h.requestsHash, 32)] : []),
    ]));
  }
  function decode(h: RawHeader, height: number) {
    check(uint(h.number) === BigInt(height), 'unexpected_height');
    check(height >= 0 && height < profile.firstExcludedHeight, 'unapproved_epoch');
    check(h.mixHash === MIX && h.nonce === zero(8) && h.difficulty === '0x1' && h.baseFeePerGas === (height === 0 ? GENESIS_BASE_FEE : BASE_FEE)
      && h.sha3Uncles === keccak256(toRlp([])) && uint(h.gasUsed) <= uint(h.gasLimit), 'unexpected_header_profile');
    check(typeof h.extraData === 'string' && h.extraData.length <= Math.max(2048, 2 + 2 * (64 + 96 * profile.validatorCount)) && /^0x(?:[0-9a-f]{2})+$/.test(h.extraData),
      'malformed_extra_data');
    const raw = h.extraData as Hex;
    const extra = fromRlp(raw, 'hex');
    check(Array.isArray(extra) && extra.length === 5 && toRlp(extra) === h.extraData, 'not_canonical_qbft');
    const [pad, validators, vote, round, seals] = extra;
    const vanity = bytes(pad, 32);
    check(Array.isArray(validators) && validators.length === profile.validatorCount &&
      new Set(validators).size === validators.length &&
      validators.every((v) => bytes(v, 20) && v !== zero(20)) &&
      // Besu writes a block's roster in ascending address order. A genesis file may list the same validators in
      // any order (fr-town-2's does not list them ascending), so the genesis is held to the pinned SET and every
      // later block to the pinned set in Besu's order, which is what the digest is taken over.
      keccak256(toRlp(height === 0 ? [...(validators as Hex[])].sort() : (validators as Hex[]))) === profile.validatorSetDigest, 'validator_roster_changed');
    check(Array.isArray(vote) && vote.length === 0, 'validator_vote');
    check(typeof round === 'string' && /^0x(?:[0-9a-f]{2}){0,4}$/.test(round) && !round.startsWith('0x00') &&
      (round === '0x' || Number(round) <= 2147483647), 'bad_round');
    check(Array.isArray(seals), 'bad_seal_list');
    const onchain = headerHash(h, height === 0 ? raw : toRlp([vanity, validators as Hex[], [], '0x', []]));
    check(bytes(h.hash, 32) === onchain, 'block_hash_mismatch');
    const seconds = Number(uint(h.timestamp));
    check(Number.isSafeInteger(seconds * 1000 + profile.maxAgeMs), 'bad_time');
    return { validators: validators as Hex[], seals: seals as unknown[], round, seconds, signingHash: headerHash(h, toRlp([vanity, validators as Hex[], [], round as Hex, []])) };
  }

  function checkGenesis(g: RawHeader) {
    const d = decode(g, 0);
    check(g.hash === profile.genesisHash && g.parentHash === zero(32) && d.seals.length === 0 &&
      d.round === '0x' && d.seconds === 0, 'genesis_pin_mismatch');
    return [...d.validators].sort();
  }
  async function checkBlock(h: RawHeader, n: number, validators: Hex[], now: number): Promise<Checkpoint> {
    check(Number.isSafeInteger(n) && n > 0, 'bad_height');
    const d = decode(h, n);
    check(d.validators.every((v, i) => v === validators[i]), 'roster_mismatch');
    const quorum = Math.ceil(2 * validators.length / 3);
    check(d.seals.length >= quorum && d.seals.length <= validators.length, 'insufficient_or_excess_seals');
    const signers = new Set<string>();
    for (const seal of d.seals) {
      check(/^0[01]$/.test(bytes(seal, 65).slice(-2)), 'bad_seal_recovery_id');
      const address = (await recoverAddress({ hash: d.signingHash, signature: bytes(seal, 65) })).toLowerCase();
      check(validators.some((v) => v === address) && !signers.has(address), 'unknown_or_duplicate_committer');
      signers.add(address);
    }
    check(signers.size >= quorum, 'insufficient_distinct_signers');
    check(Number.isSafeInteger(now) && d.seconds <= now, 'future_block');
    return { height: n, hash: bytes(h.hash, 32), stateRoot: bytes(h.stateRoot, 32), timestamp: d.seconds, epoch: profile.deploymentEpoch };
  }

  function requirePoint(p: Checkpoint) {
    check(Number.isSafeInteger(p.height) && p.height >= checkpoint.height && p.height < profile.firstExcludedHeight &&
      p.epoch === profile.deploymentEpoch && Number.isSafeInteger(p.timestamp) && p.timestamp >= checkpoint.timestamp &&
      bytes(p.hash, 32) !== zeroHash && bytes(p.stateRoot, 32) !== zeroHash &&
      (p.height !== checkpoint.height || samePoint(p, checkpoint)), 'invalid_checkpoint');
  }
  function requireFresh(p: Checkpoint, now: number) {
    requirePoint(p);
    check(Number.isSafeInteger(now) && now >= p.timestamp && now < p.timestamp + profile.maxAgeMs / 1000, 'expired_or_future');
  }
  async function successor(previous: Checkpoint, h: RawHeader, validators: Hex[], now: number) {
    check(h.parentHash === previous.hash, 'parent_mismatch');
    const next = await checkBlock(h, previous.height + 1, validators, now);
    check(next.timestamp > previous.timestamp, 'nonincreasing_time');
    return next;
  }

  // Serial execution by the deployment's one Durable Object. Block number is only an upper bound for fetching
  // numbered headers. Every skipped observation is filled with an actual successor. A partial catch-up never
  // serves a head.
  async function advance(read: HeaderReader, store: Progress, clock: () => number): Promise<Checkpoint | null> {
    const prior = (await store.load()) ?? checkpoint;
    requirePoint(prior);
    // These four observations are independent. Verify all of them before using any successor, then confirm the
    // final header and height afresh.
    const [chain, genesis, previous, height] = await Promise.all([
      read.chainId(), read.header(0), read.header(prior.height), read.height(),
    ]);
    check(chain === numberToHex(profile.chainId), 'wrong_chain');
    const validators = checkGenesis(genesis);
    const confirm = async (p: Checkpoint, header: RawHeader) => {
      const observed = await checkBlock(header, p.height, validators, clock());
      check(samePoint(p, observed), 'checkpoint_replaced');
    };
    await confirm(prior, previous);
    const target = Number(uint(height));
    check(target >= prior.height && target < profile.firstExcludedHeight, 'rollback_or_epoch_change');
    const end = Math.min(target, prior.height + 12);
    const headers = await Promise.all(Array.from({ length: end - prior.height }, (_, i) => read.header(prior.height + i + 1)));
    let point = prior;
    for (const h of headers) point = await successor(point, h, validators, clock());
    // Asked together, so they travel as one batch: both are read after every seal above was checked.
    const [again, latest] = await Promise.all([read.header(point.height), read.height()]);
    await confirm(point, again);
    const after = Number(uint(latest));
    check(after >= target && after < profile.firstExcludedHeight, 'rollback_or_epoch_change');
    if (end > prior.height) await store.save(point);
    // Still behind the height this pass set out for: no head, the next pass goes on from here. A block that landed
    // WHILE the pass ran is not that (Ring 0 spec 466 L47): this point was sealed, checked and confirmed a moment ago
    // and is as final as it was. Refusing it made every caller ask again, and at one block a second that is most of
    // the time. A caller sees a head at most as old as the one kept below.
    if (end !== target) return null;
    requireFresh(point, clock());
    return point;
  }

  // A repeat observation cannot advance the chain. It must agree with both the durable high-water mark and the
  // newly authenticated live header. A forward step goes through advance(), including every intermediate seal.
  async function sameLiveHead(read: HeaderReader, stored: Checkpoint | undefined, expected: Checkpoint, clock: () => number) {
    try {
      if (!stored || !samePoint(stored, expected)) return false;
      const start = clock();
      requireFresh(stored, start);
      const [chain, genesis, header, height] = await Promise.all([
        read.chainId(), read.header(0), read.header(stored.height), read.height(),
      ]);
      if (chain !== numberToHex(profile.chainId) || height !== numberToHex(stored.height)) return false;
      const observed = await checkBlock(header, stored.height, checkGenesis(genesis), clock());
      const end = clock();
      requireFresh(observed, end);
      return end >= start && samePoint(stored, observed);
    } catch { return false; }
  }

  /**
   * The operator's replay: every header from genesis to `to`, each one the sealed child of the one before. It is
   * how a checkpoint is made (and why the profile's own checkpoint is not needed to run it). No head is served.
   */
  async function replay(read: Pick<HeaderReader, 'header' | 'chainId'>, to: number, clock: () => number, batch = 24): Promise<{ validators: Hex[]; point: Checkpoint; seals: number }> {
    check(Number.isSafeInteger(to) && to > 0 && to < profile.firstExcludedHeight, 'bad_height');
    check((await read.chainId()) === numberToHex(profile.chainId), 'wrong_chain');
    const genesis = await read.header(0);
    const validators = checkGenesis(genesis);
    let point: Checkpoint = { height: 0, hash: profile.genesisHash, stateRoot: bytes(genesis.stateRoot, 32), timestamp: 0, epoch: profile.deploymentEpoch };
    let seals = 0;
    while (point.height < to) {
      const end = Math.min(to, point.height + batch);
      const headers = await Promise.all(Array.from({ length: end - point.height }, (_, i) => read.header(point.height + i + 1)));
      for (const h of headers) {
        point = await successor(point, h, validators, clock());
        seals += (fromRlp(h.extraData as Hex, 'hex') as unknown[][])[4]!.length;
      }
    }
    return { validators, point, seals };
  }

  return { profile, checkpoint, checkGenesis, checkBlock, requirePoint, requireFresh, successor, advance, sameLiveHead, replay };
}
export type QbftVerifier = ReturnType<typeof qbftVerifier>;
