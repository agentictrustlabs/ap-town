// Fix-up 2 — what the GRAPH holds after the store's per-agent writes, evaluated by a real (small) SPARQL engine over
// the exact updates sent, not by reading the update text:
//  · a relationship edge is one node shared by both endpoints; re-projecting one endpoint must not delete the
//    other endpoint's `ofAgent` link on it;
//  · an older projection (read at an earlier block) landing after a newer one must not overwrite it — two ticks can
//    overlap and their writes arrive in either order (audit P9-4);
//  · an agent's custody tokens are written in the SAME request as the agent, so an agent that is not written leaves
//    no tokens, and no separate custody write can fail after the agents stand.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { revert } from './helpers/world.js';
import { SparqlGraphStore, type AgentNode, type ProjectedFacet } from '../src/store.js';
import { PREDICATE, RELATIONSHIP_EDGE_CLASS, agentIri, relationshipEdgeIri } from '../src/ontology.js';
import { CUSTODY_GRAPH, custodyMemberIri } from '../src/custody.js';
import { MiniGraph, graphDbFetch } from './helpers/mini-sparql.js';

const CHAIN = 34348;
const A = '0x' + 'aa'.repeat(20);
const B = '0x' + 'bb'.repeat(20);
const EDGE = '0x' + '11'.repeat(32);
const edgeIri = relationshipEdgeIri(CHAIN, EDGE);
/** The configured read-back endpoint (GRAPHDB_QUERY_URL). */
const QUERY = 'https://graphdb.invalid/repositories/kb';

function relFacet(status: string): ProjectedFacet {
  return {
    kind: 'relationship', present: true, shapeIri: null, conforms: true,
    data: { [PREDICATE.edgeCount]: 1 },
    children: [{ iri: edgeIri, type: RELATIONSHIP_EDGE_CLASS, linkPredicate: PREDICATE.hasRelationship, data: { [PREDICATE.edgeId]: EDGE, [PREDICATE.edgeSubject]: A, [PREDICATE.edgeObject]: B, [PREDICATE.edgeStatus]: status } }],
    childLink: PREDICATE.hasRelationship,
  };
}
const node = (sa: string, block: number, facets: ProjectedFacet[], extra: Partial<AgentNode> = {}): AgentNode => ({
  chainId: CHAIN, smartAgent: sa, name: `${sa.slice(2, 6)}.me`, node: '0x' + '00'.repeat(32), facets,
  provenance: { source: 'test', block, indexedAt: 'now' }, ...extra,
});

async function write(graph: MiniGraph, nodes: AgentNode[], refuse?: (body: string) => number | null) {
  const db = graphDbFetch(graph, refuse);
  vi.stubGlobal('fetch', db.fetch);
  const store = new SparqlGraphStore('https://graphdb.invalid/statements', {}, QUERY);
  await store.upsert(nodes);
  await store.flush();
  vi.unstubAllGlobals();
  return { store, bodies: db.bodies };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('shared relationship data survives either endpoint\'s re-projection (fix-up 2)', () => {
  it('re-projecting one endpoint keeps the other endpoint\'s ofAgent on the shared edge node', async () => {
    const g = new MiniGraph();
    await write(g, [node(A, 10, [relFacet('active')])]);
    await write(g, [node(B, 10, [relFacet('active')])]);
    await write(g, [node(A, 11, [relFacet('active')])]); // A again (a reindex)
    expect(new Set(g.objects(edgeIri, PREDICATE.ofAgent))).toEqual(new Set([agentIri(CHAIN, A), agentIri(CHAIN, B)]));
    expect(g.objects(agentIri(CHAIN, B), PREDICATE.hasRelationship)).toEqual([edgeIri]);
    expect(g.objects(edgeIri, PREDICATE.edgeStatus)).toEqual(['active']);
  });
});

describe('the shared relationship edge has its own freshness (fix-up 3)', () => {
  it('an older endpoint write landing after a newer one does not regress the edge\'s status', async () => {
    const g = new MiniGraph();
    await write(g, [node(A, 10, [relFacet('active')])]);
    await write(g, [node(A, 12, [relFacet('revoked')])]); // A sees the revocation at block 12
    await write(g, [node(B, 10, [relFacet('active')])]); // B's projection, read at block 10, lands last
    expect(g.objects(edgeIri, PREDICATE.edgeStatus)).toEqual(['revoked']);
    expect(new Set(g.objects(edgeIri, PREDICATE.ofAgent))).toEqual(new Set([agentIri(CHAIN, A), agentIri(CHAIN, B)]));
    expect(g.objects(agentIri(CHAIN, B), PREDICATE.hasRelationship)).toEqual([edgeIri]);
  });

  it('a newer endpoint write replaces the edge whole — never leaves two statuses', async () => {
    const g = new MiniGraph();
    await write(g, [node(A, 12, [relFacet('active')])]);
    await write(g, [node(B, 14, [relFacet('revoked')])]); // B's first write of the shared edge, at a later block
    expect(g.objects(edgeIri, PREDICATE.edgeStatus)).toEqual(['revoked']);
    expect(new Set(g.objects(edgeIri, PREDICATE.ofAgent))).toEqual(new Set([agentIri(CHAIN, A), agentIri(CHAIN, B)]));
  });
});

describe('an older projection never overwrites a newer one (audit P9-4, fix-up 2)', () => {
  it('a write read at block 10 that lands after one read at block 12 changes nothing', async () => {
    const g = new MiniGraph();
    const profile = (v: string): ProjectedFacet => ({ kind: 'profile', present: true, shapeIri: null, conforms: true, data: { 'https://x.example/description': v } });
    await write(g, [node(A, 12, [profile('new')])]);
    await write(g, [node(A, 10, [profile('old')])]);
    expect(g.objects(agentIri(CHAIN, A), 'https://x.example/description')).toEqual(['new']);
    expect(g.objects(agentIri(CHAIN, A), PREDICATE.blockNumber)).toEqual(['12']);
  });

  it('a stale write does not clear the children the newer one wrote', async () => {
    const g = new MiniGraph();
    await write(g, [node(A, 12, [relFacet('active')])]);
    await write(g, [node(A, 10, [{ ...relFacet('active'), children: [] }])]);
    expect(g.objects(agentIri(CHAIN, A), PREDICATE.hasRelationship)).toEqual([edgeIri]);
  });

  it('a stale write that changed nothing is not counted as written (audit P9-4, fix-up 3)', async () => {
    const g = new MiniGraph();
    const profile = (v: string): ProjectedFacet => ({ kind: 'profile', present: true, shapeIri: null, conforms: true, data: { 'https://x.example/description': v } });
    await write(g, [node(A, 12, [profile('new')])]);
    const { store } = await write(g, [node(A, 10, [profile('old')]), node(B, 10, [profile('b')])]);
    expect(store.superseded.map((u) => u.smartAgent)).toEqual([A]);
    expect(store.unwritten).toEqual([]);
    expect(store.rejected).toEqual([]);
  });

  it('a write at the same or a later block replaces the agent', async () => {
    const g = new MiniGraph();
    const profile = (v: string): ProjectedFacet => ({ kind: 'profile', present: true, shapeIri: null, conforms: true, data: { 'https://x.example/description': v } });
    await write(g, [node(A, 10, [profile('one')])]);
    await write(g, [node(A, 10, [profile('two')])]);
    await write(g, [node(A, 11, [profile('three')])]);
    expect(g.objects(agentIri(CHAIN, A), 'https://x.example/description')).toEqual(['three']);
  });
});

describe('an agent\'s custody tokens are written with the agent, or not at all (fix-up 2)', () => {
  const tA = '0x' + 'a1'.repeat(32), tB = '0x' + 'b1'.repeat(32);
  it('an agent whose write fails leaves no tokens; the written agent\'s tokens are in its own request', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const g = new MiniGraph();
    const { store, bodies } = await write(g, [node(A, 10, [], { custodyTokens: [tA] }), node(B, 10, [], { custodyTokens: [tB] })], (body) => (body.includes(B) ? 503 : null));
    const members = g.triples(CUSTODY_GRAPH).map(([s]) => s);
    expect(members).toEqual([custodyMemberIri(tA as `0x${string}`)]);
    expect(store.unwritten.map((u) => u.smartAgent)).toEqual([B]);
    expect(bodies).toHaveLength(2); // one request per agent — no separate custody write after them
    expect(bodies.find((b) => b.includes(A))).toContain(tA);
  });
});

describe('the targeted projection (fix-up 2)', () => {
  const cfg = {
    rpcUrl: 'https://rpc.invalid', logsRpcUrl: 'https://logs.invalid', chainId: CHAIN,
    nameRegistry: '0x' + '01'.repeat(20), resolver: '0x' + '02'.repeat(20), nameResolver: '0x' + '03'.repeat(20),
    registry: null, profileResolver: '0x' + '04'.repeat(20), relationship: '0x' + '05'.repeat(20), attestationRegistry: '0x' + '06'.repeat(20),
    discoveryRegistryId: 'urn:x', tlds: [], maxDepth: 0, concurrency: 1, attestLookback: 0, attestChunk: 1999, custodyWindow: 0,
  };
  const OWNER = (sa: string) => '0x' + sa.slice(2, 4).repeat(19) + 'ee';
  async function indexer(reads: Array<{ functionName: string; blockNumber?: bigint }>) {
    const { DiscoveryIndexer } = await import('../src/indexer.js');
    const { SparqlGraphStore: Store } = await import('../src/store.js');
    const idx = new DiscoveryIndexer(cfg as never, new Store('https://graphdb.invalid/statements', {}, QUERY));
    const client = {
      getBlockNumber: async () => 100n,
      getCode: async () => '0x6001',
      getLogs: async (a: { address: string; event: { name: string } }) => (a.event.name === 'CustodianAdded' ? [{ args: { owner: OWNER(a.address) } }] : []),
      readContract: async (a: { functionName: string; args: string[]; blockNumber?: bigint }) => {
        reads.push({ functionName: a.functionName, blockNumber: a.blockNumber });
        if (a.functionName === 'reverseResolveString') return `${String(a.args[0]).slice(2, 6)}.me`;
        throw revert(a.functionName); // the chain's answer: nothing here
      },
    };
    Object.assign(idx as object, { client, logsClient: client });
    return idx;
  }

  it('an agent whose write fails leaves none of its custody tokens; its neighbour\'s land with it', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { custodyToken } = await import('../src/custody.js');
    const g = new MiniGraph();
    const db = graphDbFetch(g, (body) => (body.includes(B.slice(2)) ? 503 : null));
    vi.stubGlobal('fetch', db.fetch);
    const r = await (await indexer([])).projectAgents([A, B] as never);
    expect(r.failed).toEqual([B]);
    const members = g.triples(CUSTODY_GRAPH).map(([s]) => s);
    expect(members).toEqual([custodyMemberIri(custodyToken(OWNER(A), A))]);
    expect(r.custodyTokens).toBe(1);
    expect(db.bodies).toHaveLength(2); // A's request and B's refused one — no third, separate custody write
  });

  it('a projection the graph already holds from a later block is not written, not owed, and publishes no passage (audit P9-4, fix-up 3)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const g = new MiniGraph();
    // The graph holds A from block 200 (a newer tick); this projection reads at head 100.
    g.update(`INSERT DATA { <${agentIri(CHAIN, A)}> <${PREDICATE.blockNumber}> 200 . <${agentIri(CHAIN, A)}> <${PREDICATE.name}> "newer" }`);
    vi.stubGlobal('fetch', graphDbFetch(g).fetch);
    const r = await (await indexer([])).projectAgents([A, B] as never);
    expect(r.nodes.map((n) => n.smartAgent)).toEqual([B]); // the caller publishes passages from `nodes` only
    expect(r.projected).toHaveLength(1);
    expect(r.failed).toEqual([]); // nothing to retry: a newer projection stands
    expect(g.objects(agentIri(CHAIN, A), PREDICATE.name)).toEqual(['newer']);
  });

  it('every chain read of one projection is made at the block its stamp names', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', graphDbFetch(new MiniGraph()).fetch);
    const reads: Array<{ functionName: string; blockNumber?: bigint }> = [];
    const r = await (await indexer(reads)).projectAgents([A] as never);
    expect(r.nodes[0]?.provenance.block).toBe(100);
    expect(reads.length).toBeGreaterThan(3);
    expect(reads.filter((x) => x.blockNumber !== 100n)).toEqual([]);
  });
});

describe('the full custody replacement never runs past a failed agent write (audit P9-4, fix-up 4)', () => {
  const tOld = '0x' + '0d'.repeat(32), tA = '0x' + 'a1'.repeat(32), tB = '0x' + 'b1'.repeat(32);
  const seeded = () => {
    const g = new MiniGraph();
    g.update(`INSERT DATA { GRAPH <${CUSTODY_GRAPH}> { <${custodyMemberIri(tOld as `0x${string}`)}> a <https://agenticprimitives.dev/ns/core#CustodyMember> } }`);
    return g;
  };
  async function fullRun(g: MiniGraph, refuse?: (body: string) => number | null) {
    const db = graphDbFetch(g, refuse);
    vi.stubGlobal('fetch', db.fetch);
    const store = new SparqlGraphStore('https://graphdb.invalid/statements', {}, QUERY);
    await store.upsert([node(A, 10, []), node(B, 10, [])]);
    await store.setCustodyTokens([tA, tB], 10);
    await store.flush();
    vi.unstubAllGlobals();
    return { store, bodies: db.bodies };
  }
  const members = (g: MiniGraph) => g.triples(CUSTODY_GRAPH).map(([s]) => s).sort();

  it('an agent write answered 503: the custody graph is not dropped or replaced, and the store says so', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const g = seeded();
    const { store, bodies } = await fullRun(g, (body) => (body.includes(B) ? 503 : null));
    expect(store.unwritten.map((u) => u.smartAgent)).toEqual([B]);
    expect(bodies.some((b) => b.includes('DROP'))).toBe(false);
    expect(members(g)).toEqual([custodyMemberIri(tOld as `0x${string}`)]);
    expect(store.custodyNotReplaced).toMatch(/not replaced/);
  });

  it('an agent refused (400): the same — the replacement waits for a run that writes every agent', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const g = seeded();
    const { store, bodies } = await fullRun(g, (body) => (body.includes(B) ? 400 : null));
    expect(store.rejected.map((u) => u.smartAgent)).toEqual([B]);
    expect(bodies.some((b) => b.includes('DROP'))).toBe(false);
    expect(members(g)).toEqual([custodyMemberIri(tOld as `0x${string}`)]);
  });

  it('control: every agent written — the custody graph is replaced whole', async () => {
    const g = seeded();
    const { store } = await fullRun(g);
    expect(members(g)).toEqual([custodyMemberIri(tA as `0x${string}`), custodyMemberIri(tB as `0x${string}`)].sort());
    expect(store.custodyNotReplaced).toBeNull();
  });
});

describe('the custody replacement agrees with the agent state the graph holds (audit P9-4, fix-up 5)', () => {
  const tOld = '0x' + '0d'.repeat(32), tA = '0x' + 'a1'.repeat(32), tB = '0x' + 'b1'.repeat(32);
  const seeded = () => {
    const g = new MiniGraph();
    g.update(`INSERT DATA { GRAPH <${CUSTODY_GRAPH}> { <${custodyMemberIri(tOld as `0x${string}`)}> a <https://agenticprimitives.dev/ns/core#CustodyMember> } }`);
    return g;
  };
  async function fullRun(g: MiniGraph, refuse?: (body: string) => number | null) {
    const db = graphDbFetch(g, refuse);
    vi.stubGlobal('fetch', db.fetch);
    const store = new SparqlGraphStore('https://graphdb.invalid/statements', {}, QUERY);
    await store.upsert([node(A, 10, []), node(B, 10, [])]);
    await store.setCustodyTokens([tA, tB], 10);
    await store.flush();
    vi.unstubAllGlobals();
    return { store, bodies: db.bodies };
  }
  const members = (g: MiniGraph) => g.triples(CUSTODY_GRAPH).map(([s]) => s).sort();
  const replaced = [custodyMemberIri(tA as `0x${string}`), custodyMemberIri(tB as `0x${string}`)].sort();

  it('an agent the graph holds from block 12 (superseded) blocks the block-10 replacement, and the store says so', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const g = seeded();
    await write(g, [node(A, 12, [])]);
    const { store } = await fullRun(g);
    expect(store.superseded.map((u) => u.smartAgent)).toEqual([A]);
    expect(members(g)).toEqual([custodyMemberIri(tOld as `0x${string}`)]);
    expect(store.custodyNotReplaced).toMatch(/not replaced/);
    expect(g.objects(agentIri(CHAIN, A), PREDICATE.blockNumber)).toEqual(['12']);
  });

  it('a node written from a later block by another writer, after this run\'s agents, blocks the replacement too', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const g = seeded();
    const C = '0x' + 'cc'.repeat(20);
    // Another run lands C at block 12 between this run's agent writes and its custody request.
    const { store } = await fullRun(g, (body) => {
      if (body.includes('DELETE { GRAPH') && !g.objects(agentIri(CHAIN, C), PREDICATE.blockNumber).length) {
        g.update(`INSERT DATA { <${agentIri(CHAIN, C)}> <${PREDICATE.blockNumber}> 12 }`);
      }
      return null;
    });
    expect(store.superseded).toEqual([]);
    expect(members(g)).toEqual([custodyMemberIri(tOld as `0x${string}`)]);
    expect(store.custodyNotReplaced).toMatch(/block after 10/);
  });

  it('the custody request answered 503: the agents stand, custody is as before, the flush reports it (no success, no throw)', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const g = seeded();
    const { store } = await fullRun(g, (body) => (body.includes(CUSTODY_GRAPH) && body.includes('DELETE { GRAPH') ? 503 : null));
    expect(g.objects(agentIri(CHAIN, A), PREDICATE.blockNumber)).toEqual(['10']);
    expect(g.objects(agentIri(CHAIN, B), PREDICATE.blockNumber)).toEqual(['10']);
    expect(members(g)).toEqual([custodyMemberIri(tOld as `0x${string}`)]);
    expect(store.custodyNotReplaced).toMatch(/replacement request failed: 503/);
    // the next run completes it
    const next = await fullRun(g);
    expect(next.store.custodyNotReplaced).toBeNull();
    expect(members(g)).toEqual(replaced);
  });

  it('run() returns the unreplaced custody so the CLI does not report success', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { DiscoveryIndexer } = await import('../src/indexer.js');
    const g = seeded();
    vi.stubGlobal('fetch', graphDbFetch(g, (body) => (body.includes('DELETE { GRAPH') ? 503 : null)).fetch);
    const idx = new DiscoveryIndexer({ rpcUrl: 'https://rpc.invalid', logsRpcUrl: 'https://logs.invalid', chainId: CHAIN, tlds: [], attestLookback: 0, attestChunk: 1999, custodyWindow: 0, attestationRegistry: '0x' + '06'.repeat(20) } as never, new SparqlGraphStore('https://graphdb.invalid/statements', {}, QUERY));
    // The pinned-read probe is answered; no TLD is walked, so no other read is made.
    const client = { getBlockNumber: async () => 100n, getLogs: async () => [], readContract: async (a: { functionName: string }) => { if (a.functionName === 'reverseResolveString') return ''; throw revert(a.functionName); } };
    Object.assign(idx as object, { client, logsClient: client });
    const r = await idx.run();
    expect(r.custodyNotReplaced).toMatch(/replacement request failed: 503/);
    expect(members(g)).toEqual([custodyMemberIri(tOld as `0x${string}`)]);
  });

  it('control: nothing later in the graph — replaced whole, confirmed', async () => {
    const g = seeded();
    const { store } = await fullRun(g);
    expect(members(g)).toEqual(replaced);
    expect(store.custodyNotReplaced).toBeNull();
  });
});

describe('the configured update URL is used as given; the read-back endpoint is configured, never derived (fix-up 6)', () => {
  // Regression closed: the store derived its read-back endpoint from a `…/statements`-shaped update URL, so a working
  // custom update endpoint (`/update`) had its successful writes reported unwritten and the custody replacement skipped.
  it('a custom /update endpoint with no query URL: a 204 is a written agent and the custody graph is replaced', async () => {
    const g = new MiniGraph();
    const db = graphDbFetch(g);
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (u: unknown, init?: RequestInit) => { urls.push(String(u)); return db.fetch(u, init); });
    const store = new SparqlGraphStore('https://sparql.example/ds/update?x=/statements');
    await store.upsert([node(A, 10, [])]);
    await store.setCustodyTokens(['0x' + '0c'.repeat(32)], 10);
    await store.flush();
    expect(store.unwritten).toEqual([]);
    expect(store.rejected).toEqual([]);
    expect(store.custodyNotReplaced).toBeNull();
    expect(new Set(urls)).toEqual(new Set(['https://sparql.example/ds/update?x=/statements']));
    expect(g.objects(agentIri(CHAIN, A), PREDICATE.blockNumber).map(String)).toEqual(['10']);
  });
  it('with GRAPHDB_QUERY_URL configured, the read-back is asked there exactly, and the update URL is untouched', async () => {
    const g = new MiniGraph();
    const db = graphDbFetch(g);
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (u: unknown, init?: RequestInit) => { urls.push(String(u)); return db.fetch(u, init); });
    const store = new SparqlGraphStore('https://sparql.example/ds/update', {}, 'https://sparql.example/ds/query?infer=false');
    await store.upsert([node(A, 10, [])]);
    await store.flush();
    expect(store.unwritten).toEqual([]);
    expect(store.superseded).toEqual([]);
    expect(urls).toEqual(['https://sparql.example/ds/update', 'https://sparql.example/ds/query?infer=false']);
  });
  it('a 5xx from a custom update endpoint is still unwritten (the HTTP result decides)', async () => {
    vi.stubGlobal('fetch', graphDbFetch(new MiniGraph(), () => 503).fetch);
    const store = new SparqlGraphStore('https://sparql.example/ds/update');
    await store.upsert([node(A, 10, [])]);
    await store.flush();
    expect(store.unwritten.map((u) => u.smartAgent)).toEqual([A]);
  });
});

describe('the store describes its endpoint without credentials (fix-up 4 sweep)', () => {
  it('no userinfo or query string in describe()', () => {
    const d = new SparqlGraphStore('https://u:PASSsecret1@graphdb.example/repositories/kb/statements?token=TOKENsecret2', { user: 'u', password: 'p' }).describe();
    expect(d).toContain('graphdb.example/repositories/kb/statements');
    expect(d).not.toMatch(/PASSsecret1|TOKENsecret2|token=/);
  });
});

describe('a chain read the RPC could not make is unknown, never "no such agent" (fix-up 7, regression R7-1)', () => {
  // Regression closed: the full run reads every name AT one block; an RPC that refuses `eth_call` with a block number
  // made each read fail, the failure read as "no agent here", the run reported success and replaced the custody graph
  // with an empty set. At 392d304 (latest-state reads) the same RPC kept the agent and its custody.
  const OWNER = '0x' + 'ee'.repeat(20);
  const NODE = '0x' + '77'.repeat(32);
  const cfg = {
    rpcUrl: 'https://rpc.invalid', logsRpcUrl: 'https://logs.invalid', chainId: CHAIN,
    nameRegistry: '0x' + '01'.repeat(20), resolver: '0x' + '02'.repeat(20), nameResolver: '0x' + '03'.repeat(20),
    registry: null, profileResolver: '0x' + '04'.repeat(20), relationship: '0x' + '05'.repeat(20), attestationRegistry: '0x' + '06'.repeat(20),
    discoveryRegistryId: 'urn:x', tlds: ['me'], maxDepth: 1, concurrency: 1, attestLookback: 0, attestChunk: 1999, custodyWindow: 0,
  };
  async function seeded() {
    const { custodyToken } = await import('../src/custody.js');
    const g = new MiniGraph();
    const tok = custodyToken(OWNER, A) as `0x${string}`;
    g.update(`INSERT DATA { <${agentIri(CHAIN, A)}> <${PREDICATE.blockNumber}> 50 . <${agentIri(CHAIN, A)}> <${PREDICATE.name}> "aaaa.me" . GRAPH <${CUSTODY_GRAPH}> { <${custodyMemberIri(tok)}> a <https://agenticprimitives.dev/ns/core#CustodyMember> } }`);
    return { g, member: custodyMemberIri(tok) };
  }
  /** A fake chain with one name under `.me` resolving to A. `pinned` decides whether a read AT a block is served. */
  async function indexer(opts: { pinned: boolean; failResolveOnce?: boolean }) {
    const { DiscoveryIndexer } = await import('../src/indexer.js');
    const idx = new DiscoveryIndexer(cfg as never, new SparqlGraphStore('https://graphdb.invalid/statements', {}, QUERY));
    let failed = false;
    const client = {
      getBlockNumber: async () => 100n,
      getCode: async () => '0x6001',
      getLogs: async (a: { address?: string; event: { name: string } }) => (a.address && a.event.name === 'CustodianAdded' ? [{ args: { owner: OWNER } }] : []),
      readContract: async (a: { functionName: string; args: string[]; blockNumber?: bigint }) => {
        if (a.blockNumber !== undefined && !opts.pinned) throw new Error('eth_call: block number parameter is not supported');
        switch (a.functionName) {
          case 'childLabelhashes': return [NODE];
          case 'childNode': return NODE;
          case 'resolveName':
            if (opts.failResolveOnce && !failed) { failed = true; throw new Error('upstream timeout'); }
            return A;
          case 'reverseResolveString': return a.args[0] === A ? 'aaaa.me' : '';
          default: throw revert(a.functionName); // the chain's answer: nothing here
        }
      },
    };
    Object.assign(idx as object, { client, logsClient: client });
    return idx;
  }

  it('an RPC that refuses reads at a block: the agent and its custody stay, the run fails and says why', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { g, member } = await seeded();
    const db = graphDbFetch(g);
    vi.stubGlobal('fetch', db.fetch);
    const outcome = await (await indexer({ pinned: false })).run().then((r) => r, (e: unknown) => e as Error);
    // The base-behaviour property: nothing that was indexed is lost.
    expect(g.triples(CUSTODY_GRAPH).map(([s]) => s)).toEqual([member]);
    expect(g.objects(agentIri(CHAIN, A), PREDICATE.name)).toEqual(['aaaa.me']);
    // And the run is not a success: it stopped before any write, naming the cause.
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/cannot serve contract reads at a block/);
    expect(db.bodies).toEqual([]);
  });

  it('the targeted projection refuses the same RPC before it reads anything', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', graphDbFetch(new MiniGraph()).fetch);
    await expect((await indexer({ pinned: false })).projectAgents([A] as never)).rejects.toThrow(/cannot serve contract reads at a block/);
  });

  it('one name read that fails mid-run: the custody graph is not replaced and the run reports it', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { g, member } = await seeded();
    vi.stubGlobal('fetch', graphDbFetch(g).fetch);
    const r = await (await indexer({ pinned: true, failResolveOnce: true })).run();
    expect(g.triples(CUSTODY_GRAPH).map(([s]) => s)).toEqual([member]);
    expect(r.custodyNotReplaced).toMatch(/could not be read at block 100/);
  });

  it('control: an RPC that serves reads at a block projects the agent and replaces custody with its token', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { g, member } = await seeded();
    vi.stubGlobal('fetch', graphDbFetch(g).fetch);
    const r = await (await indexer({ pinned: true })).run();
    expect(r.custodyNotReplaced).toBeNull();
    expect(r.count).toBe(1);
    expect(g.triples(CUSTODY_GRAPH).map(([s]) => s)).toEqual([member]);
    expect(g.objects(agentIri(CHAIN, A), PREDICATE.blockNumber)).toEqual(['100']);
  });
});
