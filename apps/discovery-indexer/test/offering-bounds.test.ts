// Fix-up 7 (regressions R7-3) — a length bound on a crawled offering never silently changes or drops public data.
// At 392d304 a 2,001-character description, a 65th required capability and a 2,000-character skillId were all indexed;
// fix-up rounds 1–6 dropped the first two from a successful replacement and refused the WHOLE agent for the third (its
// IRI passed 2,048 characters). The bounds now sit far above a public card, and an offering past one is refused alone,
// reported, and its indexed node kept; the agent and its other offerings are written.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROJECTORS } from '../src/projectors.js';
import { SparqlGraphStore, type AgentNode, type ProjectedFacet } from '../src/store.js';
import { PREDICATE, agentIri, offeringIri } from '../src/ontology.js';
import { MiniGraph, graphDbFetch } from './helpers/mini-sparql.js';

const CHAIN = 34348;
const SA = '0x' + 'ab'.repeat(20);
const AG = agentIri(CHAIN, SA);

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function project(card: unknown): Promise<ProjectedFacet> {
  vi.stubGlobal('fetch', async (u: unknown) => {
    if (String(u).includes('/offerings')) return new Response(JSON.stringify(card), { status: 200 });
    throw new Error('unexpected fetch ' + String(u));
  });
  const client = { readContract: async () => 'https://host.example/a2a' };
  const off = PROJECTORS.find((p) => p.kind === 'offerings')!;
  const f = await off.project({ client, nameResolver: '0x' + '00'.repeat(20), sa: SA, node: ('0x' + '00'.repeat(32)) as `0x${string}`, chainId: CHAIN } as never);
  vi.unstubAllGlobals();
  return f;
}

async function write(g: MiniGraph, facet: ProjectedFacet) {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.stubGlobal('fetch', graphDbFetch(g).fetch);
  const n: AgentNode = { chainId: CHAIN, smartAgent: SA, name: 'ab.me', node: '0x' + '00'.repeat(32), provenance: { source: 't', block: 5, indexedAt: 'x' }, facets: [facet] };
  const store = new SparqlGraphStore('https://graphdb.invalid/statements', {}, 'https://graphdb.invalid/repositories/kb');
  await store.upsert([n]);
  await store.flush();
  vi.unstubAllGlobals();
  return store;
}

const prior = (g: MiniGraph, skillId: string, description: string) => {
  const o = offeringIri(CHAIN, SA, skillId);
  g.update(`INSERT DATA { <${AG}> <${PREDICATE.hasOffering}> <${o}> . <${o}> <${PREDICATE.ofAgent}> <${AG}> . <${o}> <${PREDICATE.skillId}> "${skillId}" . <${o}> <${PREDICATE.offeringDescription}> "${description}" . <${o}> <${PREDICATE.blockNumber}> 1 }`);
  return o;
};

describe('valid public offerings are indexed whole (fix-up 7, regression R7-3)', () => {
  it('a 2,001-character description and 65 required capabilities are written as served', async () => {
    const description = 'd'.repeat(2001);
    const caps = Array.from({ length: 65 }, (_, i) => `cap.${i}`);
    const g = new MiniGraph();
    const store = await write(g, await project({ agentId: SA, offerings: [{ skillId: 'x.y', description, requiredCapabilities: caps }] }));
    const o = offeringIri(CHAIN, SA, 'x.y');
    expect(store.rejected).toEqual([]);
    expect(g.objects(o, PREDICATE.offeringDescription)).toEqual([description]);
    expect(g.objects(o, PREDICATE.requiredCapability).sort()).toEqual([...caps].sort());
  });

  it('a 2,000-character skillId is written with its agent, not a reason to refuse the agent', async () => {
    const skillId = 'k'.repeat(2000);
    const g = new MiniGraph();
    const store = await write(g, await project({ agentId: SA, offerings: [{ skillId, name: 'long id' }] }));
    expect(store.rejected).toEqual([]);
    expect(g.objects(AG, PREDICATE.blockNumber)).toEqual(['5']);
    expect(g.objects(offeringIri(CHAIN, SA, skillId), PREDICATE.offeringName)).toEqual(['long id']);
  });
});

describe('an offering past a bound is refused alone and reported; its indexed node is kept (fix-up 7)', () => {
  it('a description over the bound: that offering keeps what is indexed, the others are replaced, the agent is written', async () => {
    const g = new MiniGraph();
    const kept = prior(g, 'big', 'old blurb');
    const gone = prior(g, 'withdrawn', 'no longer served');
    const facet = await project({ agentId: SA, offerings: [{ skillId: 'ok', name: 'fine' }, { skillId: 'big', description: 'd'.repeat(16_385) }] });
    expect(facet.refusedChildren).toEqual([{ iri: kept, reason: expect.stringMatching(/^offering big: description is 16385 characters, over 16384/) }]);
    expect(facet.pending).toMatch(/refused 1 offering/);
    const store = await write(g, facet);
    expect(store.rejected).toEqual([]);
    expect(g.objects(AG, PREDICATE.blockNumber)).toEqual(['5']);
    expect(g.objects(AG, PREDICATE.hasOffering).sort()).toEqual([kept, offeringIri(CHAIN, SA, 'ok')].sort());
    expect(g.objects(kept, PREDICATE.offeringDescription)).toEqual(['old blurb']);
    expect(g.objects(gone, PREDICATE.offeringDescription)).toEqual([]);
  });

  it('more required capabilities than the bound: refused the same way, never truncated', async () => {
    const facet = await project({ agentId: SA, offerings: [{ skillId: 'many', requiredCapabilities: Array.from({ length: 257 }, (_, i) => `c${i}`) }] });
    expect(facet.children).toEqual([]);
    expect(facet.refusedChildren?.[0]?.reason).toMatch(/257 entries, over 256/);
  });

  it('a skillId past its bound refuses that offering only; its valid sibling is written and its indexed node kept (fix-up 8, regression R8-2)', async () => {
    // At 392d304 the sibling was indexed; fix-up 7 made the whole list unknown, so the sibling was never published.
    const g = new MiniGraph();
    const longId = 'k'.repeat(4097);
    const kept = prior(g, longId, 'indexed before');
    const gone = prior(g, 'withdrawn', 'no longer served');
    const facet = await project({ agentId: SA, offerings: [{ skillId: 'b', name: 'sibling' }, { skillId: longId }] });
    expect(facet.present).toBe(true);
    expect(facet.refusedChildren).toEqual([{ iri: kept, reason: expect.stringMatching(/skillId is 4097 characters, over 4096/) }]);
    const store = await write(g, facet);
    expect(store.rejected).toEqual([]);
    expect(g.objects(offeringIri(CHAIN, SA, 'b'), PREDICATE.offeringName)).toEqual(['sibling']);
    expect(g.objects(AG, PREDICATE.hasOffering).sort()).toEqual([kept, offeringIri(CHAIN, SA, 'b')].sort());
    expect(g.objects(kept, PREDICATE.offeringDescription)).toEqual(['indexed before']);
    expect(g.objects(gone, PREDICATE.offeringDescription)).toEqual([]);
  });

  it('a skillId whose node cannot even be named: the sibling is written, whatever is stored for it is untouched, it is reported (R8-2)', async () => {
    const g = new MiniGraph();
    const hugeId = 'h'.repeat(9000);
    const stored = prior(g, hugeId, 'written before the bound');
    expect(stored.length).toBeGreaterThan(8192);
    const gone = prior(g, 'withdrawn', 'no longer served');
    const facet = await project({ agentId: SA, offerings: [{ skillId: 'b', name: 'sibling' }, { skillId: hugeId }] });
    expect(facet.refusedChildren).toEqual([{ iri: null, reason: expect.stringMatching(/skillId is 9000 characters, over 4096/) }]);
    const store = await write(g, facet);
    expect(store.rejected).toEqual([]);
    expect(g.objects(offeringIri(CHAIN, SA, 'b'), PREDICATE.offeringName)).toEqual(['sibling']);
    expect(g.objects(AG, PREDICATE.hasOffering).sort()).toEqual([stored, offeringIri(CHAIN, SA, 'b')].sort());
    expect(g.objects(stored, PREDICATE.offeringDescription)).toEqual(['written before the bound']);
    expect(g.objects(gone, PREDICATE.offeringDescription)).toEqual([]);
  });
});
