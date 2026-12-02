// Audit P9-4 (fix-up round) — isolation reaches the write boundary: GraphDB refusing ONE agent's update never fails
// its neighbours or the tick; an agent the store did not write is not reported as projected and gets no passage;
// a chain read that FAILS is retried, never taken for "this agent has no name".
import { afterEach, describe, expect, it, vi } from 'vitest';
import { revert } from './helpers/world.js';
import { SparqlGraphStore, type AboxStore, type AgentNode } from '../src/store.js';
import { DiscoveryIndexer, type IndexerConfig } from '../src/indexer.js';

const A = '0x' + 'aa'.repeat(20);
const B = '0x' + 'bb'.repeat(20);
const C = '0x' + 'cc'.repeat(20);
const node = (sa: string): AgentNode => ({ chainId: 34348, smartAgent: sa, node: '0x' + '00'.repeat(32), name: `${sa.slice(2, 6)}.me`, provenance: { source: 's', block: 1, indexedAt: 'x' }, facets: [] });

afterEach(() => vi.restoreAllMocks());

describe('the write boundary isolates one agent (audit P9-4, fix-up)', () => {
  it('a 400 for one agent and a 503 for another do not stop the third, and the flush does not throw', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const written: string[] = [];
    vi.stubGlobal('fetch', async (_u: unknown, init?: RequestInit) => {
      const body = String(init?.body);
      if (new Headers(init?.headers).get('content-type')?.startsWith('application/sparql-query')) return Response.json({ boolean: true });
      if (body.includes(B)) return new Response('MALFORMED QUERY', { status: 400 });
      if (body.includes(C)) return new Response('busy', { status: 503 });
      written.push(body);
      return new Response('ok');
    });
    const store = new SparqlGraphStore('https://stub.invalid/statements');
    await store.upsert([node(A), node(B), node(C)]);
    await expect(store.flush()).resolves.toBeUndefined();
    expect(written.some((b) => b.includes(A))).toBe(true);
    expect(store.rejected.map((r) => r.smartAgent)).toEqual([B]);
    expect((store as unknown as { unwritten: Array<{ smartAgent: string }> }).unwritten.map((r) => r.smartAgent)).toEqual([C]);
    vi.unstubAllGlobals();
  });
});

const cfg: IndexerConfig = {
  rpcUrl: 'https://rpc.invalid', logsRpcUrl: 'https://logs.invalid', chainId: 34348,
  nameRegistry: ('0x' + '01'.repeat(20)) as never, resolver: ('0x' + '02'.repeat(20)) as never, nameResolver: ('0x' + '03'.repeat(20)) as never,
  registry: null, profileResolver: ('0x' + '04'.repeat(20)) as never, relationship: ('0x' + '05'.repeat(20)) as never, attestationRegistry: ('0x' + '06'.repeat(20)) as never,
  discoveryRegistryId: 'urn:x', tlds: [], maxDepth: 0, concurrency: 1, attestLookback: 0, attestChunk: 1999, custodyWindow: 0,
} as IndexerConfig;

/** An indexer over a fake chain: `reverse` answers reverseResolveString; every other read fails (facets go unknown). */
function indexerOver(reverse: (sa: string) => Promise<string>, store: AboxStore): DiscoveryIndexer {
  const idx = new DiscoveryIndexer(cfg, store);
  const client = {
    getBlockNumber: async () => 100n,
    getCode: async () => { throw new Error('no history'); },
    getLogs: async () => [],
    readContract: async (a: { functionName: string; args: string[] }) => {
      if (a.functionName === 'reverseResolveString') return reverse(String(a.args[0]));
      throw revert(a.functionName); // the chain's answer: nothing here
    },
  };
  Object.assign(idx as object, { client, logsClient: client });
  return idx;
}

function memoryStore(refuse: string[]): AboxStore & { rejected: Array<{ smartAgent: string; error: string }> } {
  const s = {
    rejected: [] as Array<{ smartAgent: string; error: string }>,
    pending: [] as AgentNode[],
    async upsert(n: AgentNode[]) { s.pending.push(...n); },
    async setCustodyTokens() {},
    async addCustodyTokens() {},
    async flush() { s.rejected = s.pending.filter((n) => refuse.includes(n.smartAgent)).map((n) => ({ smartAgent: n.smartAgent, error: 'refused' })); s.pending = []; },
    describe: () => 'memory',
  };
  return s;
}

describe('projectAgents reports what the store holds (audit P9-4, fix-up)', () => {
  it('a reverse-resolution read that fails is retried (failed), not skipped as unnamed', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const idx = indexerOver(async (sa) => { if (sa === B) throw new Error('rpc 429'); return `${sa.slice(2, 6)}.me`; }, memoryStore([]));
    const r = await idx.projectAgents([A, B] as never);
    expect(r.failed).toEqual([B]);
    expect(r.nodes.map((n) => n.smartAgent)).toEqual([A]);
  });

  it('an agent the store refused is neither projected nor handed on for passages', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const idx = indexerOver(async (sa) => `${sa.slice(2, 6)}.me`, memoryStore([B]));
    const r = await idx.projectAgents([A, B] as never);
    expect(r.nodes.map((n) => n.smartAgent)).toEqual([A]);
    expect(r.projected).toEqual(['aaaa.me']);
    expect(r.rejected.map((x) => x.smartAgent)).toEqual([B]);
  });
});
