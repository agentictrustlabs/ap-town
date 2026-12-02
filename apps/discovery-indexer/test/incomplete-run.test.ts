// Fix-up 8 (regression R8-1) — a full run that is incomplete for any reason writes no snapshot. The JSON-LD file store
// replaces the whole file on flush, so it can keep nothing it was not given: a run that could not read a name node,
// could not complete the custody scan, or refused an offering it then could not carry forward would replace the
// previous snapshot with a smaller one. At 392d304 a failed `childNode` read threw before any write and the previous
// file stood; fix-up 7 made the failure "unknown" (correct for the graph store) and the file store then overwrote the
// snapshot without the agent and its custody token.
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { revert } from './helpers/world.js';
import { JsonLdFileStore, SparqlGraphStore } from '../src/store.js';
import { PREDICATE, agentIri } from '../src/ontology.js';
import { MiniGraph, graphDbFetch } from './helpers/mini-sparql.js';

const CHAIN = 34348;
const A = '0x' + 'aa'.repeat(20);
const OWNER = '0x' + 'ee'.repeat(20);
const NODE = '0x' + '77'.repeat(32);
const LH = '0x' + '88'.repeat(32);
const cfg = {
  rpcUrl: 'https://rpc.invalid', logsRpcUrl: 'https://logs.invalid', chainId: CHAIN,
  nameRegistry: '0x' + '01'.repeat(20), resolver: '0x' + '02'.repeat(20), nameResolver: '0x' + '03'.repeat(20),
  registry: null, profileResolver: '0x' + '04'.repeat(20), relationship: '0x' + '05'.repeat(20), attestationRegistry: '0x' + '06'.repeat(20),
  discoveryRegistryId: 'urn:x', tlds: ['me'], maxDepth: 1, concurrency: 1, attestLookback: 0, attestChunk: 1999, custodyWindow: 0,
};

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

type Fail = 'childNode' | 'custodyLogs' | 'none';
async function indexer(store: unknown, fail: Fail) {
  const { DiscoveryIndexer } = await import('../src/indexer.js');
  const idx = new DiscoveryIndexer(cfg as never, store as never);
  const client = {
    getBlockNumber: async () => 100n,
    getCode: async () => '0x6001',
    getLogs: async (a: { address?: string; event: { name: string } }) => {
      if (fail === 'custodyLogs' && a.address && a.address !== cfg.attestationRegistry) throw new Error('logs upstream 503');
      return a.address && a.event.name === 'CustodianAdded' ? [{ args: { owner: OWNER } }] : [];
    },
    readContract: async (a: { functionName: string; args: string[] }) => {
      switch (a.functionName) {
        case 'childLabelhashes': return [LH];
        case 'childNode': if (fail === 'childNode') throw new Error('temporary RPC failure'); return NODE;
        case 'resolveName': return A;
        case 'reverseResolveString': return a.args[0] === A ? 'aaaa.me' : '';
        default: throw revert(a.functionName); // the chain's answer: nothing here
      }
    },
  };
  Object.assign(idx as object, { client, logsClient: client });
  return idx;
}

async function previousSnapshot() {
  const dir = await mkdtemp(join(tmpdir(), 'ap-town-snapshot-'));
  const path = join(dir, 'discovery-graph.jsonld');
  const before = JSON.stringify({ '@graph': [{ '@id': agentIri(CHAIN, A), [PREDICATE.name]: 'aaaa.me' }], custody: ['token-of-aaaa'] }, null, 2);
  await writeFile(path, before);
  return { path, before };
}

describe('an incomplete full run writes no snapshot; the previous one stays (fix-up 8, regression R8-1)', () => {
  it('a failed childNode read: the snapshot file is byte for byte the previous one, and the run says why', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { path, before } = await previousSnapshot();
    const r = await (await indexer(new JsonLdFileStore(path), 'childNode')).run();
    expect(await readFile(path, 'utf8')).toBe(before);
    expect(r.snapshotNotWritten).toMatch(/1 name node\(s\) could not be read at block 100/);
    expect(r.count).toBe(0);
    expect(r.nodes).toEqual([]);
  });

  it('an incomplete custody scan: the snapshot (which carries the custody graph) is not written either', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { path, before } = await previousSnapshot();
    const r = await (await indexer(new JsonLdFileStore(path), 'custodyLogs')).run();
    expect(await readFile(path, 'utf8')).toBe(before);
    expect(r.snapshotNotWritten).toMatch(/custody scan incomplete/);
  });

  it('control: a complete run replaces the snapshot with what it read', async () => {
    const { path, before } = await previousSnapshot();
    const r = await (await indexer(new JsonLdFileStore(path), 'none')).run();
    const after = await readFile(path, 'utf8');
    expect(after).not.toBe(before);
    const doc = JSON.parse(after) as { '@graph': Array<{ '@id': string }> } & Record<string, unknown[]>;
    expect(doc['@graph'].map((n) => n['@id'])).toEqual([agentIri(CHAIN, A)]);
    expect(Object.values(doc).some((v) => Array.isArray(v) && v.length === 1 && JSON.stringify(v).includes('CustodyMember'))).toBe(true);
    expect(r.snapshotNotWritten).toBeNull();
    expect(r.count).toBe(1);
  });

  it('the graph store (per-agent writes) still writes what it fully read, and replaces no custody', async () => {
    // Unchanged by this round: the graph store replaces only the agents it read; the incomplete run is still reported.
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const g = new MiniGraph();
    const db = graphDbFetch(g);
    vi.stubGlobal('fetch', db.fetch);
    const r = await (await indexer(new SparqlGraphStore('https://graphdb.invalid/statements', {}, 'https://graphdb.invalid/repositories/kb'), 'childNode')).run();
    expect(r.custodyNotReplaced).toMatch(/could not be read at block 100/);
    expect(r.snapshotNotWritten).toBeNull();
  });
});
