// Fix-up 9 (codex REVIEW9) — four ways the indexer lost data base 392d304 kept. Each test models the base keeping the
// data and fails on 5c65c2b, where it was lost:
//   1. an older full run overwrote a newer snapshot (an agent and its custody token, 1 → 0);
//   2. a card that grew from 200 to 201 offerings made the full run write a snapshot with no offerings;
//   3. the pinned block became unreadable after name resolution and the full run wrote a snapshot (and the graph store
//      wrote an agent) without the profile description and the offering;
//   4. refusing one offering (257 required capabilities) rewrote the agent's search passage without that offering.
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonLdFileStore, SparqlGraphStore } from '../src/store.js';
import { PREDICATE, agentIri, offeringIri } from '../src/ontology.js';
import { CUSTODY_GRAPH, custodyMemberIri } from '../src/custody.js';
import { writeAgentPassages } from '../src/vectors.js';
import { CARD_OFFERINGS_MAX } from '../src/projectors.js';
import { MiniGraph, graphDbFetch } from './helpers/mini-sparql.js';
import { A, B, CHAIN, cfg, description, gate, indexerOn, outage, offeringDescription, routedFetch, tokenOf, twoOfferings, vectorSink, type Card } from './helpers/world.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const quiet = () => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); vi.spyOn(console, 'log').mockImplementation(() => undefined); };

async function snapshotPath() { return join(await mkdtemp(join(tmpdir(), 'ap-town-r9-')), 'discovery-graph.jsonld'); }
type Doc = { '@graph': Array<Record<string, unknown>> } & Record<string, unknown>;
const readDoc = async (p: string) => JSON.parse(await readFile(p, 'utf8')) as Doc;
const agentOf = (d: Doc, sa: string) => d['@graph'].find((n) => n['@id'] === agentIri(CHAIN, sa));
const custodyOf = (d: Doc) => ((d[CUSTODY_GRAPH] ?? []) as Array<{ '@id': string }>).map((m) => m['@id']);
const offeringsOf = (d: Doc, sa: string) => (((agentOf(d, sa)?.[`https://agenticprimitives.dev/ns/core#hasOfferings`] ?? {}) as Record<string, unknown>)['ap:children'] ?? []) as Array<{ iri: string; data: Record<string, unknown> }>;
const profileOf = (d: Doc, sa: string) => (agentOf(d, sa)?.['https://agenticprimitives.dev/ns/core#hasProfile'] ?? {}) as Record<string, unknown>;

describe('round 9 — an artifact is replaced only by a complete observation at least as new (rule 1)', () => {
  it('case 1: a full run at block 100 that finishes after one at block 101 does not overwrite its snapshot', async () => {
    quiet();
    let card: Card = twoOfferings();
    vi.stubGlobal('fetch', routedFetch(() => card));
    const path = await snapshotPath();
    const g = gate();
    // The block-100 run reads its head, then pauses before it enumerates names (B is named only from block 101).
    const older = (await indexerOn(new JsonLdFileStore(path), { head: 100, gate: g.promise })).run();
    await new Promise((r) => setTimeout(r, 10));
    const newer = await (await indexerOn(new JsonLdFileStore(path), { head: 101 })).run();
    expect(newer.count).toBe(2);
    g.open();
    await older.catch(() => undefined);
    const d = await readDoc(path);
    expect(agentOf(d, B)).toBeDefined();
    expect(custodyOf(d)).toContain(custodyMemberIri(tokenOf(B) as `0x${string}`));
    expect(custodyOf(d)).toHaveLength(2);
  });
});

describe('round 9 — the offerings count limit refuses items, never the list (rule 2)', () => {
  const many = (n: number): Card => (sa, b) => ({ agentId: sa, offerings: Array.from({ length: n }, (_, i) => ({ skillId: `s.${i}`, description: `offering ${i} @${b}` })) });

  it('case 2: a card that grows from 200 to 201 offerings: the snapshot keeps every offering', async () => {
    quiet();
    let card = many(200);
    vi.stubGlobal('fetch', routedFetch(() => card));
    const path = await snapshotPath();
    await (await indexerOn(new JsonLdFileStore(path), { head: 100 })).run();
    expect(offeringsOf(await readDoc(path), A)).toHaveLength(200);
    card = many(201);
    await (await indexerOn(new JsonLdFileStore(path), { head: 101 })).run();
    expect(offeringsOf(await readDoc(path), A)).toHaveLength(201);
  });

  it(`past ${CARD_OFFERINGS_MAX.toLocaleString('en')} offerings each further one is refused alone: it keeps its stored copy, the rest are written`, async () => {
    quiet();
    const last = `s.${CARD_OFFERINGS_MAX}`;
    let card: Card = (sa, b) => ({ agentId: sa, offerings: [{ skillId: last, description: `kept @${b}` }] });
    // The snapshot store here; the graph store keeps a named refused offering's node the same way (offering-bounds.test.ts),
    // and the test SPARQL evaluator is too slow for 10,001 child nodes.
    vi.stubGlobal('fetch', routedFetch(() => card));
    const path = await snapshotPath();
    await (await indexerOn(new JsonLdFileStore(path), { head: 100 })).run();
    // Compact entries: 10,001 described ones would pass the card's 512 KiB byte cap, which leaves the whole facet unobserved.
    card = (sa, b) => ({ agentId: sa, offerings: Array.from({ length: CARD_OFFERINGS_MAX + 1 }, (_, i) => (i === 0 ? { skillId: 's.0', description: `offering 0 @${b}` } : { skillId: `s.${i}` })) });
    const r = await (await indexerOn(new JsonLdFileStore(path), { head: 101 })).run();
    expect(r.refusedChildren.filter((x) => x.smartAgent === A).map((x) => x.reason)).toEqual([expect.stringMatching(/past the 10000 offerings indexed/)]);
    const kept = offeringsOf(await readDoc(path), A);
    expect(kept).toHaveLength(CARD_OFFERINGS_MAX + 1);
    expect(kept.find((c) => c.iri === offeringIri(CHAIN, A, last))?.data[PREDICATE.offeringDescription]).toBe('kept @100');
    expect(kept.find((c) => c.iri === offeringIri(CHAIN, A, 's.0'))?.data[PREDICATE.offeringDescription]).toBe('offering 0 @101');
  }, 60_000);
});

describe('round 9 — an incomplete observation writes nothing (rule 1)', () => {
  // After the names resolve, every other read at the pinned block fails (an outage, not an answer from the chain).
  const unreadableAfterNames = (fn: string) => !['childLabelhashes', 'childNode', 'resolveName', 'reverseResolveString'].includes(fn);

  it('case 3 (snapshot): the previous snapshot stands, with its description and offering, and the run says why', async () => {
    quiet();
    vi.stubGlobal('fetch', routedFetch(() => twoOfferings()));
    const path = await snapshotPath();
    await (await indexerOn(new JsonLdFileStore(path), { head: 100 })).run();
    const before = await readFile(path, 'utf8');
    expect(profileOf(JSON.parse(before) as Doc, A)[PREDICATE.description]).toBe(description(A, 100));
    const r = await (await indexerOn(new JsonLdFileStore(path), { head: 101, fail: unreadableAfterNames })).run();
    expect(await readFile(path, 'utf8')).toBe(before);
    expect(r.snapshotNotWritten).toMatch(/could not be read/);
  });

  it('case 3 (graph store): the agent is not rewritten; its description and offerings stay as indexed', async () => {
    quiet();
    const g = new MiniGraph();
    vi.stubGlobal('fetch', routedFetch(() => twoOfferings(), graphDbFetch(g).fetch));
    const store = () => new SparqlGraphStore('https://graphdb.invalid/statements', {}, 'https://graphdb.invalid/repositories/kb');
    await (await indexerOn(store(), { head: 100 })).run();
    await (await indexerOn(store(), { head: 101, fail: unreadableAfterNames })).run();
    expect(g.objects(agentIri(CHAIN, A), PREDICATE.description)).toEqual([description(A, 100)]);
    expect(g.objects(offeringIri(CHAIN, A, 's1'), PREDICATE.offeringDescription)).toEqual([offeringDescription(A, 's1', 100)]);
  });
});

describe('round 9 — a refused offering does not rewrite the agent\'s passage without it (rule 2)', () => {
  it('case 4: 257 required capabilities on one offering: the passage still carries its (retained) description', async () => {
    quiet();
    const g = new MiniGraph();
    let card = twoOfferings();
    vi.stubGlobal('fetch', routedFetch(() => card, graphDbFetch(g).fetch));
    const store = new SparqlGraphStore('https://graphdb.invalid/statements', {}, 'https://graphdb.invalid/repositories/kb');
    const v = vectorSink();
    const first = await (await indexerOn(store, { head: 100 })).projectAgents([A] as never);
    await writeAgentPassages(v.ai, v.index, first.nodes, undefined, (n) => store.storedOfferingDescriptions(n));
    expect(v.textOf(A)).toContain(offeringDescription(A, 's2', 100));
    card = twoOfferings(true);
    const second = await (await indexerOn(store, { head: 101 })).projectAgents([A] as never);
    expect(second.refusedChildren).toHaveLength(1);
    await writeAgentPassages(v.ai, v.index, second.nodes, undefined, (n) => store.storedOfferingDescriptions(n));
    const text = v.textOf(A)!;
    expect(text).toContain(offeringDescription(A, 's2', 100)); // the refused offering: its stored copy
    expect(text).not.toContain('(refused)');
    expect(text).toContain(offeringDescription(A, 's1', 101)); // the valid sibling: updated
    expect(text).toContain(description(A, 101));
  });
});

describe('round 9 — the watcher cursor does not pass an event whose agent could not be identified (rule 1)', () => {
  it('a getEntry outage fails the scan instead of reading as "no agent"', async () => {
    const { DiscoveryIndexer } = await import('../src/indexer.js');
    const idx = new DiscoveryIndexer({ ...cfg, registry: '0x' + '07'.repeat(20) } as never, {} as never);
    const logs = {
      getLogs: async (a: { event: { name: string } }) => (a.event.name === 'RegistryEntryRenewed' ? [{ args: { registryId: '0x' + '01'.repeat(32), entryId: '0x' + '02'.repeat(32) } }] : []),
    };
    const client = { readContract: async () => { throw outage('getEntry'); } };
    Object.assign(idx as object, { client, logsClient: logs });
    // At 5c65c2b the outage read as `null`: the event's agent was dropped and the tick advanced its cursor past it.
    await expect(idx.scanEvents(100n, 101n)).rejects.toThrow();
  });
});
