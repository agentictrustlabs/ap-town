// Ported from ap-federation `apps/federated-email/test/commons-qbft.test.ts`, over public headers of a town chain
// (fr-town-2, chain 3432073: genesis, block 1 sealed in round 1, and three consecutive blocks). The profile is built
// here from those headers, as an operator builds it from a replay: nothing about the chain is in the module.
import { expect, it } from 'vitest';
import { fromRlp, keccak256, numberToHex, toRlp, zeroHash, type Hex } from 'viem';
import { parseProfile, qbftVerifier, type Checkpoint, type HeaderReader, type QbftProfile } from '../src/qbft';
import headers from './town-headers.json';
import faithchain from './faithchain-headers.json';

const { genesis, roundOne, checkpoint: first, next, after } = headers;
const EPOCH = 'ep_c7b8e40c8ce63342';
const HEIGHT = Number(first.number);
const listed = (fromRlp(genesis.extraData as Hex, 'hex') as unknown[])[1] as Hex[];
const profile: QbftProfile = {
  finality: 'besu-qbft-v1', chainId: Number(headers.chainId), genesisHash: genesis.hash as Hex, deploymentEpoch: EPOCH,
  validatorSetDigest: keccak256(toRlp([...listed].sort())), validatorCount: 2, firstExcludedHeight: 30000, maxAgeMs: 300000,
  checkpoint: { height: HEIGHT, hash: first.hash as Hex, stateRoot: first.stateRoot as Hex, timestamp: Number(first.timestamp) },
};
const v = qbftVerifier(profile);
const checkpoint = v.checkpoint;
const validators = v.checkGenesis(genesis);
const now = Number(next.timestamp);

it('checks the pinned roster, actual round and two distinct signatures', async () => {
  expect(validators.length).toBe(2);
  expect((await v.checkBlock(roundOne, 1, validators, now)).hash).toBe(roundOne.hash);
  expect(await v.checkBlock(first, HEIGHT, validators, now)).toEqual(checkpoint);
  expect((await v.successor(checkpoint, next, validators, now)).hash).toBe(next.hash);
  const [pad, roster, , round, seals] = fromRlp(roundOne.extraData as Hex, 'hex') as [Hex, Hex[], Hex[], Hex, Hex[]];
  expect(round).toBe('0x01');
  for (const fields of [
    [pad, roster, [], round, seals.slice(1)],
    [pad, roster, [], round, [seals[0]!, seals[0]!]],
    [pad, roster, [], '0x' as Hex, seals],
    [pad, [...roster].reverse(), [], round, seals],
    [pad, roster, [roster[1]!], round, seals],
  ]) await expect(v.checkBlock({ ...roundOne, extraData: toRlp(fields) }, 1, validators, now)).rejects.toThrow();
  for (const patch of [{ slotNumber: '0x1' }, { gasUsed: '0x00' }, { number: '0x2' }, { stateRoot: zeroHash }])
    await expect(v.checkBlock({ ...roundOne, ...patch }, 1, validators, now)).rejects.toThrow();
  await expect(v.successor(checkpoint, roundOne, validators, now)).rejects.toThrow('parent');
  await expect(v.successor(checkpoint, next, validators, now - 1)).rejects.toThrow('future');
  expect(() => v.requireFresh(checkpoint, checkpoint.timestamp + 299)).not.toThrow();
  expect(() => v.requireFresh(checkpoint, checkpoint.timestamp + 300)).toThrow();
});

it('holds the genesis to the pinned validator set and every block to that set in ascending order', async () => {
  // This genesis lists its validators in another order than its blocks do. The set is the same and is pinned.
  expect(listed).not.toEqual([...listed].sort());
  expect(validators).toEqual([...listed].sort());
  const [, roster] = fromRlp(roundOne.extraData as Hex, 'hex') as [Hex, Hex[]];
  expect(roster).toEqual(validators);
  // A profile pinned to another set refuses this genesis; one pinned to the genesis ORDER refuses every block.
  const other = qbftVerifier({ ...profile, validatorSetDigest: keccak256(toRlp([validators[0]!, ('0x' + '22'.repeat(20)) as Hex])) });
  expect(() => other.checkGenesis(genesis)).toThrow('validator_roster_changed');
  const unsorted = qbftVerifier({ ...profile, validatorSetDigest: keccak256(toRlp(listed)) });
  expect(() => unsorted.checkGenesis(genesis)).toThrow('validator_roster_changed');
  expect(() => qbftVerifier({ ...profile, genesisHash: zeroHash })).toThrow('invalid_profile');
  expect(() => qbftVerifier({ ...profile, genesisHash: first.hash as Hex }).checkGenesis(genesis)).toThrow('genesis_pin_mismatch');
  expect(() => qbftVerifier({ ...profile, validatorCount: 3 }).checkGenesis(genesis)).toThrow('validator_roster_changed');
});

it('stops at the first excluded height', async () => {
  const capped = qbftVerifier({ ...profile, firstExcludedHeight: HEIGHT + 1 });
  await expect(capped.checkBlock(next, HEIGHT + 1, validators, now)).rejects.toThrow('unapproved_epoch');
  const read: HeaderReader = { chainId: async () => numberToHex(profile.chainId), height: async () => next.number, header: async (n) => (n === 0 ? genesis : n === HEIGHT ? first : next) };
  await expect(capped.advance(read, { load: async () => undefined, save: async () => undefined }, () => now)).rejects.toThrow('rollback_or_epoch_change');
});

it('refuses a profile that is not exactly the pinned shape', () => {
  for (const bad of [
    { ...profile, finality: 'rpc-finalized' }, { ...profile, extra: 1 }, { ...profile, chainId: 0 }, { ...profile, deploymentEpoch: 'ep_1' },
    { ...profile, maxAgeMs: 0 }, { ...profile, firstExcludedHeight: HEIGHT }, { ...profile, checkpoint: { ...profile.checkpoint, hash: zeroHash } },
    { ...profile, checkpoint: { ...profile.checkpoint, height: 0 } }, { ...profile, validatorSetDigest: '0xABC' }, null, [],
  ]) expect(() => parseProfile(bad)).toThrow('invalid_profile');
  expect(parseProfile(JSON.parse(JSON.stringify(profile)))).toEqual(profile);
});

it('advances only from durable, canonical progress, gives the block it checked when another lands meanwhile, and withholds a stale head', async () => {
  let saved: Checkpoint | undefined;
  const store = { async load() { return saved; }, async save(p: Checkpoint) { saved = p; } };
  const read: HeaderReader = { chainId: async () => numberToHex(profile.chainId), height: async () => next.number,
    header: async (n) => (n === 0 ? genesis : n === HEIGHT ? first : next) };
  const run = (override: Partial<HeaderReader> = {}, at = now) => v.advance({ ...read, ...override }, store, () => at);
  for (const patch of [{ chainId: async () => '0x1' }, { height: async () => '0x7530' },
    { header: async (n: number) => (n === 0 ? genesis : first) }, { header: async (n: number) => (n === HEIGHT ? next : genesis) }])
    await expect(run(patch)).rejects.toThrow();
  expect(saved).toBeUndefined();
  let count = 0;
  expect(await run({ height: async () => (count++ === 0 ? next.number : numberToHex(HEIGHT + 2)) })).toEqual(saved);
  expect(saved?.hash).toBe(next.hash);
  expect(await run()).toEqual(saved);
  await expect(run({ height: async () => first.number })).rejects.toThrow('rollback');
  await expect(run({}, now + 300)).rejects.toThrow('expired');
  saved = { ...saved!, stateRoot: checkpoint.hash };
  await expect(run()).rejects.toThrow('replaced');
  saved = { ...saved!, epoch: 'other' };
  await expect(run()).rejects.toThrow('invalid_checkpoint');
});

it('fills every block between the stored point and the head, twelve at most in one run', async () => {
  let saved: Checkpoint | undefined;
  const store = { async load() { return saved; }, async save(p: Checkpoint) { saved = p; } };
  const chain = new Map<number, typeof first>([[HEIGHT, first], [HEIGHT + 1, next], [HEIGHT + 2, after]]);
  const read: HeaderReader = { chainId: async () => numberToHex(profile.chainId), height: async () => after.number,
    header: async (n) => (n === 0 ? genesis : chain.get(n)!) };
  const head = await v.advance(read, store, () => Number(after.timestamp));
  expect(head).toEqual({ height: HEIGHT + 2, hash: after.hash, stateRoot: after.stateRoot, timestamp: Number(after.timestamp), epoch: EPOCH });
  // A header that is not the child of the one before it stops the run before anything is saved.
  saved = undefined;
  await expect(v.advance({ ...read, header: async (n) => (n === 0 ? genesis : n === HEIGHT + 1 ? after : chain.get(n)!) }, store, () => Number(after.timestamp))).rejects.toThrow();
  expect(saved).toBeUndefined();
});

it('re-observes a durable point only with a matching freshly sealed tip and live chain', async () => {
  const read: HeaderReader = { chainId: async () => numberToHex(profile.chainId), height: async () => first.number,
    header: async (n) => (n === 0 ? genesis : first) };
  const at = Number(first.timestamp) + 10;
  const test = (patch: Partial<HeaderReader> = {}, clock = () => at) => v.sameLiveHead({ ...read, ...patch }, checkpoint, checkpoint, clock);
  expect(await test()).toBe(true);
  expect(await v.sameLiveHead(read, undefined, checkpoint, () => at)).toBe(false);
  expect(await v.sameLiveHead(read, checkpoint, { ...checkpoint, stateRoot: zeroHash }, () => at)).toBe(false);
  for (const patch of [{ chainId: async () => '0x1' }, { height: async () => next.number },
    { header: async (n: number) => (n === 0 ? genesis : next) }, { header: async () => first },
    { header: async (n: number) => (n === 0 ? genesis : { ...first, extraData: '0x' }) }, { height: async () => { throw Error('offline'); } }])
    expect(await test(patch)).toBe(false);
  expect(await test({}, () => checkpoint.timestamp + 300)).toBe(false);
});

it('replays from genesis only over consecutive sealed blocks', async () => {
  const read = { chainId: async () => numberToHex(profile.chainId), header: async (n: number) => (n === 0 ? genesis : roundOne) };
  const out = await v.replay(read, 1, () => now);
  expect(out.point.hash).toBe(roundOne.hash);
  expect(out.seals).toBe(2);
  await expect(v.replay(read, 2, () => now)).rejects.toThrow();
  await expect(v.replay({ ...read, chainId: async () => '0x1' }, 1, () => now)).rejects.toThrow('wrong_chain');
});

// faithchain (34348): its first blocks are from before the fork that added `requestsHash`, and it is long past its
// first validator epoch (30000).
it('checks a chain whose first blocks have the older header, and heights past an epoch boundary', async () => {
  const p: QbftProfile = { finality: 'besu-qbft-v1', chainId: faithchain.chainId, genesisHash: faithchain.genesis.hash as Hex, deploymentEpoch: 'ep_63aeacc145f88b42',
    validatorSetDigest: '0xa08fe877adccb574c42bd761eb135ef8f3aef06c8ac32a30a39b1bcf2107f700', validatorCount: 4, firstExcludedHeight: 2_000_000, maxAgeMs: 300_000,
    checkpoint: { height: 1, hash: faithchain.one.hash as Hex, stateRoot: faithchain.one.stateRoot as Hex, timestamp: Number(faithchain.one.timestamp) } };
  const q = qbftVerifier(p), set = q.checkGenesis(faithchain.genesis), at = Number(faithchain.recent.timestamp);
  expect(faithchain.one).not.toHaveProperty('requestsHash');
  const one = await q.checkBlock(faithchain.one, 1, set, at);
  expect((await q.successor(one, faithchain.two, set, at)).height).toBe(2);
  expect((await q.checkBlock(faithchain.recent, 226_700, set, at)).height).toBe(226_700);
  // The hash covers which fields a block has: one added to an old block, or taken from a new one, is refused.
  await expect(q.checkBlock({ ...faithchain.one, requestsHash: faithchain.recent.requestsHash }, 1, set, at)).rejects.toThrow('block_hash_mismatch');
  const { requestsHash: _, ...without } = faithchain.recent;
  await expect(q.checkBlock(without, 226_700, set, at)).rejects.toThrow('block_hash_mismatch');
});
