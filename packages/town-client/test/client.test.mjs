import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as client from '@ap-town/town-client';
import { canonical, DESCRIPTOR_PATH, DESCRIPTOR_TYPE } from '@ap-town/town-client/descriptor';
import { verifiedBlockReader } from '@ap-town/town-client/finality';

const point = { height: 17, hash: '0x' + 'ab'.repeat(32), stateRoot: '0x' + 'cd'.repeat(32), timestamp: 100, epoch: 'ep_a' };
const block = { number: 17n, hash: point.hash, stateRoot: point.stateRoot, timestamp: 100n };
const finality = { verifiedHead: async () => point };

test('the entry points expose the same client and descriptor format', () => {
  assert.equal(client.verifiedBlockReader, verifiedBlockReader);
  assert.equal(client.canonical, canonical);
  assert.equal(DESCRIPTOR_PATH, '/.well-known/ap-town.json');
  assert.equal(DESCRIPTOR_TYPE, 'ap.town-descriptor.v1');
});

test('canonical matches the Studio and Home signing bytes including extensions', () => {
  const d = { type: DESCRIPTOR_TYPE, names: { roots: ['org', 'me'] }, extra: [{ z: null, a: 'α' }, true, 4], missing: undefined };
  assert.equal(canonical(d), '{"extra":[{"a":"α","z":null},true,4],"names":{"roots":["org","me"]},"type":"ap.town-descriptor.v1"}');
  assert.equal(canonical({ extra: d.extra, names: d.names, type: d.type }), canonical(d));
  assert.notEqual(canonical({ ...d, names: { roots: ['me', 'org'] } }), canonical(d));
});

test('both block tags read the verified height and explicit block numbers pass through', async () => {
  let calls = 0;
  const requested = [];
  const reader = { async getBlock(input) { requested.push(input); return block; } };
  const port = verifiedBlockReader({ async verifiedHead() { calls++; return point; } }, reader, point.epoch);
  for (const blockTag of ['latest', 'finalized']) assert.deepEqual(await port.getBlock({ blockTag }), block);
  assert.equal(await port.getBlock({ blockNumber: 8n }), block);
  assert.equal(calls, 2);
  assert.deepEqual(requested, [{ blockNumber: 17n }, { blockNumber: 17n }, { blockNumber: 8n }]);
});

test('no unverified or cross-epoch head reaches the reader', async () => {
  const reader = { async getBlock() { assert.fail('unexpected block read'); } };
  for (const head of [null, { ...point, height: 0 }, { ...point, height: 1.5 }, { ...point, epoch: 'ep_b' }]) {
    const port = verifiedBlockReader({ verifiedHead: async () => head }, reader, point.epoch);
    await assert.rejects(port.getBlock({ blockTag: 'latest' }), /no_verified_head/);
  }
});

test('conflicting local number, hash, time or state root refuses the read', async () => {
  for (const patch of [{ number: 16n }, { hash: null }, { timestamp: 99n }, { stateRoot: point.hash }]) {
    const port = verifiedBlockReader(finality, { getBlock: async () => ({ ...block, ...patch }) }, point.epoch);
    await assert.rejects(port.getBlock({ blockTag: 'finalized' }), /reader_disagrees/);
  }
});
