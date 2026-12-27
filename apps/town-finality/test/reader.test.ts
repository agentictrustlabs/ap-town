import { expect, it, vi } from 'vitest';
import { numberToHex } from 'viem';
import { CheckpointHolder, HEAD_AHEAD_MS, HEAD_ASKED_MS, HEAD_KEPT_MS } from '../src/checkpoint-do';
import { verifiedBlockReader, type Checkpoint } from '../src/adapter';
import { qbftVerifier, type HeaderReader } from '../src/qbft';
import { headerReader } from '../src/reader';
import headers from './town-headers.json';

const ADDRESS = 'https://reader.example/?k=test-only';
type Sent = { id: number; method: string; params: unknown[] };

it('uses only the configured reader and explicit heights, and never follows a redirect', async () => {
  expect(() => headerReader(undefined)).toThrow('missing_read_binding');
  expect(() => headerReader('http://reader.example')).toThrow('missing_read_binding');
  const calls: string[] = [];
  const read = headerReader(ADDRESS, async (url, init) => {
    expect(url).toBe(ADDRESS);
    expect(init.redirect).toBe('manual');
    const batch = JSON.parse(init.body as string) as Sent[];
    for (const q of batch) { calls.push(q.method); expect(q.params).toEqual([headers.next.number, false]); }
    if (calls.length > 1) return new Response(null, { status: 302, headers: { location: 'https://outside.invalid' } });
    return Response.json(batch.map(({ id }) => ({ jsonrpc: '2.0', id, result: headers.next })));
  });
  expect(await read.header(Number(headers.next.number))).toEqual(headers.next);
  await expect(read.header(Number(headers.next.number))).rejects.toThrow('chain_unavailable');
  expect(calls).toEqual(['eth_getBlockByNumber', 'eth_getBlockByNumber']);
});

it('sends calls made together as one batch and maps answers by id, whatever their order', async () => {
  let requests = 0;
  const read = headerReader(ADDRESS, async (_url, init) => {
    requests++;
    const batch = JSON.parse(init.body as string) as Sent[];
    expect(batch.map((q) => q.method).sort()).toEqual(['eth_blockNumber', 'eth_chainId']);
    return Response.json(batch.map(({ id, method }) => ({ jsonrpc: '2.0', id, result: method === 'eth_chainId' ? '0x345e89' : '0x7' })).reverse());
  });
  expect(await Promise.all([read.chainId(), read.height()])).toEqual(['0x345e89', '0x7']);
  expect(requests).toBe(1);
});

it('refuses repeated, missing or unrelated response ids, an error row, and a reply that is not a batch', async () => {
  for (const reply of [
    (b: Sent[]) => [{ jsonrpc: '2.0', id: b[0]!.id, result: '0x1' }, { jsonrpc: '2.0', id: b[0]!.id, result: '0x1' }],
    (b: Sent[]) => [{ jsonrpc: '2.0', id: b[0]!.id, result: '0x1' }],
    (b: Sent[]) => b.map((q, i) => ({ jsonrpc: '2.0', id: i === 0 ? 999999 : q.id, result: '0x1' })),
    (b: Sent[]) => b.map((q, i) => (i === 0 ? { jsonrpc: '2.0', id: q.id, error: { code: -39001, message: 'Unknown block' } } : { jsonrpc: '2.0', id: q.id, result: '0x1' })),
    () => ({ jsonrpc: '2.0', id: 1, result: '0x1' }),
  ]) {
    const read = headerReader(ADDRESS, async (_url, init) => Response.json(reply(JSON.parse(init.body as string) as Sent[])));
    const results = await Promise.allSettled([read.chainId(), read.height()]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
  }
});

it('an error from the reader never carries its address', async () => {
  const read = headerReader(ADDRESS, async () => { throw new Error('fetch failed for ' + ADDRESS); });
  await expect(read.chainId()).rejects.toThrow(/^chain_unavailable$/);
});

const { genesis, checkpoint: first, next } = headers;
const point = (h: typeof first): Checkpoint => ({ height: Number(h.number), hash: h.hash as `0x${string}`, stateRoot: h.stateRoot as `0x${string}`, timestamp: Number(h.timestamp), epoch: 'ep_c7b8e40c8ce63342' });
const verifier = qbftVerifier({
  finality: 'besu-qbft-v1', chainId: Number(headers.chainId), genesisHash: genesis.hash as `0x${string}`, deploymentEpoch: 'ep_c7b8e40c8ce63342',
  validatorSetDigest: '0xd2f33e4db7ea4ce2c4b0b93096d364b4787fc72614772938b48c7ac774d2c281', validatorCount: 2, firstExcludedHeight: 30000, maxAgeMs: 300000,
  checkpoint: { height: Number(first.number), hash: first.hash as `0x${string}`, stateRoot: first.stateRoot as `0x${string}`, timestamp: Number(first.timestamp) },
});

it('the holder runs one verification at a time and answers null, never an older head, when a read fails', async () => {
  const store = new Map<string, unknown>();
  const storage = { get: async <T>(k: string) => store.get(k) as T | undefined, put: async (k: string, v: unknown) => { store.set(k, v); } };
  let running = 0, most = 0, down = false;
  const read: HeaderReader = {
    chainId: async () => numberToHex(Number(headers.chainId)),
    height: async () => { running++; most = Math.max(most, running); await new Promise((r) => setTimeout(r, 5)); running--; if (down) throw Error('chain_unavailable'); return next.number; },
    header: async (n) => (n === 0 ? genesis : n === Number(first.number) ? first : next),
  };
  let ms = 1_000;
  const holder = new CheckpointHolder(verifier, () => read, storage, () => Number(next.timestamp), () => ms);
  const heads = await Promise.all([holder.verifiedHead(), holder.verifiedHead(), holder.verifiedHead()]);
  expect(heads).toEqual([point(next), point(next), point(next)]);
  expect(most).toBe(1);
  expect(await holder.sameLiveHead(point(next))).toBe(true);
  expect(await holder.sameLiveHead(point(first))).toBe(false);
  down = true;
  ms += HEAD_KEPT_MS;
  expect(await holder.verifiedHead()).toBeNull();
  expect(store.get('head')).toEqual(point(next));
});

it('one verification answers everyone who asks while it runs and for one block period after it began, and no longer', async () => {
  const store = new Map<string, unknown>();
  const storage = { get: async <T>(k: string) => store.get(k) as T | undefined, put: async (k: string, v: unknown) => { store.set(k, v); } };
  let ms = 1_000, seconds = Number(next.timestamp), runs = 0, down = false;
  const read: HeaderReader = {
    chainId: async () => { runs++; if (down) throw Error('chain_unavailable'); return numberToHex(Number(headers.chainId)); },
    height: async () => next.number,
    header: async (n) => (n === 0 ? genesis : n === Number(first.number) ? first : next),
  };
  const holder = new CheckpointHolder(verifier, () => read, storage, () => seconds, () => ms);
  expect(await Promise.all(Array.from({ length: 12 }, () => holder.verifiedHead()))).toEqual(Array(12).fill(point(next)));
  expect(runs).toBe(1);
  ms += HEAD_KEPT_MS - 1;
  expect(await holder.verifiedHead()).toEqual(point(next));
  expect(runs).toBe(1);
  // The kept head is still held to the profile's freshness rule when it is given.
  seconds = Number(next.timestamp) + 300;
  expect(await holder.verifiedHead()).toBeNull();
  expect(runs).toBe(2);
  // A refusal is not kept: the next question is a new verification.
  seconds = Number(next.timestamp);
  expect(await holder.verifiedHead()).toEqual(point(next));
  expect(runs).toBe(3);
  // After the period the chain is asked again, and a failed read is null, never the kept head.
  ms += HEAD_KEPT_MS; down = true;
  expect(await holder.verifiedHead()).toBeNull();
  down = false; ms -= 10_000;
  expect(await holder.verifiedHead()).toEqual(point(next));
  // A clock that went backwards keeps nothing.
  const before = runs; ms -= 10_000;
  await holder.verifiedHead();
  expect(runs).toBe(before + 1);
});

it('while someone asks, the next head is verified before it is needed; with nobody asking nothing runs', async () => {
  vi.useFakeTimers();
  try {
    const store = new Map<string, unknown>();
    const storage = { get: async <T>(k: string) => store.get(k) as T | undefined, put: async (k: string, v: unknown) => { store.set(k, v); } };
    let runs = 0, down = false;
    const read: HeaderReader = {
      chainId: async () => { runs++; if (down) throw Error('chain_unavailable'); return numberToHex(Number(headers.chainId)); },
      height: async () => next.number,
      header: async (n) => (n === 0 ? genesis : n === Number(first.number) ? first : next),
    };
    const holder = new CheckpointHolder(verifier, () => read, storage, () => Number(next.timestamp));
    // One answer alone starts nothing.
    expect(await holder.verifiedHead()).toEqual(point(next));
    await vi.advanceTimersByTimeAsync(HEAD_ASKED_MS * 2);
    expect(runs).toBe(1);
    // A decision keeps it current: long after the kept period, the answer is there without a new verification.
    expect(await holder.wanted()).toEqual(point(next));
    await vi.advanceTimersByTimeAsync(HEAD_KEPT_MS * 3);
    const before = runs;
    expect(before).toBeGreaterThan(3);
    expect(await holder.wanted()).toEqual(point(next));
    expect(runs).toBe(before);
    // A read that fails ends the kept head too: nobody is given an older one.
    down = true;
    await vi.advanceTimersByTimeAsync(HEAD_AHEAD_MS + 10);
    expect(await holder.verifiedHead()).toBeNull();
    down = false;
    // Nobody asks for a while: it stops.
    await vi.advanceTimersByTimeAsync(HEAD_ASKED_MS + HEAD_AHEAD_MS);
    const stopped = runs;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runs).toBe(stopped);
  } finally { vi.useRealTimers(); }
});

it('the adapter answers the finalized and latest tags from the verified head and requires the caller\'s reader to agree', async () => {
  const head = point(next);
  const block = { number: BigInt(head.height), hash: head.hash, stateRoot: head.stateRoot, timestamp: BigInt(head.timestamp) };
  const reader = { getBlock: async (_: { blockNumber: bigint }) => block };
  const port = verifiedBlockReader({ verifiedHead: async () => head }, reader, head.epoch);
  expect(await port.getBlock({ blockTag: 'finalized' })).toEqual(block);
  expect(await port.getBlock({ blockTag: 'latest' })).toEqual(block);
  expect(await port.getBlock({ blockNumber: 5n })).toBe(block);
  await expect(verifiedBlockReader({ verifiedHead: async () => null }, reader).getBlock({ blockTag: 'finalized' })).rejects.toThrow('no_verified_head');
  await expect(verifiedBlockReader({ verifiedHead: async () => head }, reader, 'ep_0000000000000000').getBlock({ blockTag: 'finalized' })).rejects.toThrow('no_verified_head');
  for (const other of [{ ...block, hash: first.hash as `0x${string}` }, { ...block, stateRoot: ('0x' + '33'.repeat(32)) as `0x${string}` }, { ...block, timestamp: 1n }, { ...block, number: 1n }])
    await expect(verifiedBlockReader({ verifiedHead: async () => head }, { getBlock: async () => other }).getBlock({ blockTag: 'latest' })).rejects.toThrow('reader_disagrees');
});
