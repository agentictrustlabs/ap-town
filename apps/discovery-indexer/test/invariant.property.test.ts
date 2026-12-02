// Fix-up 9 — the indexer's write invariant, checked over generated sequences (seeded, so a failure replays).
//
//   After any sequence of runs, every stored artifact either is unchanged by a run, or equals what a COMPLETE observation
//   at a block at least as new as the one it replaced produced.
//
// Rule 1: an artifact is replaced only by a complete observation at least as new. Rule 2: a refused or failed item
// never causes its siblings' or its container's stored data to be rewritten without it.
//
// Each sequence drives the full run (JSON-LD snapshot store, or the graph store) and the per-agent path (graph store +
// the passage writer, as the Worker wires them; and against the snapshot store, which it must never write), at blocks
// 100–102, with failure points drawn per run: one chain read failing once or always, a custody log read failing, the
// card host failing, one offering refused — and two runs at different blocks racing, either one paused until the other
// finishes. The transition made by EACH run's completion is checked on its own (its before-state is whatever the store
// held when it resumed).
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonLdFileStore, SNAPSHOT_BLOCK, SparqlGraphStore } from '../src/store.js';
import { PREDICATE, agentIri, attestationIri, offeringIri } from '../src/ontology.js';
import { CUSTODY_GRAPH, custodyMemberIri } from '../src/custody.js';
import { writeAgentPassages } from '../src/vectors.js';
import { MiniGraph, graphDbFetch } from './helpers/mini-sparql.js';
import { A, ATTESTATION_UID, B, CHAIN, NAMES, a2aOf, description, gate, indexerOn, named, offeringDescription, routedFetch, tokenOf, twoOfferings, vectorSink, type Card, type ChainOpts } from './helpers/world.js';

const SKILLS = ['s1', 's2'] as const;
const READS = ['getEntry', 'isActive', 'childLabelhashes', 'childNode', 'resolveName', 'reverseResolveString', 'registeredAt', 'expiry', 'getStringProperty', 'getString', 'getBytes32', 'getBytes32Property', 'getEdgesBySubject', 'getEdgesByObject'];
const HAS_OFFERINGS = 'https://agenticprimitives.dev/ns/core#hasOfferings';
const HAS_PROFILE = 'https://agenticprimitives.dev/ns/core#hasProfile';
const ATT = attestationIri(CHAIN, ATTESTATION_UID as `0x${string}`);
const member = (sa: string) => custodyMemberIri(tokenOf(sa) as `0x${string}`);

/** mulberry32 — a small seeded PRNG. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!, chance: (p: number) => next() < p };
}

interface Faults { fn: string | null; always: boolean; custody: boolean; attest: boolean; card: boolean; refuseS2: boolean }
function faults(r: ReturnType<typeof rng>): Faults {
  return { fn: r.chance(0.45) ? r.pick(READS) : null, always: r.chance(0.5), custody: r.chance(0.12), attest: r.chance(0.15), card: r.chance(0.2), refuseS2: r.chance(0.35) };
}
const describeFaults = (f: Faults) => JSON.stringify(f);

function chainOpts(head: number, f: Faults, extra: Partial<ChainOpts> = {}): ChainOpts {
  let fired = false;
  return {
    head, ...extra,
    fail: (fn) => { if (fn !== f.fn) return false; if (f.always) return true; if (fired) return false; fired = true; return true; },
    failLogs: (a) => (f.custody && a.event.name === 'CustodianAdded' && a.address?.toLowerCase() === A) || (f.attest && a.event.name === 'Attested'),
  };
}

/** The card host, per block (two racing runs read at different blocks, so each sees its own run's card faults). */
const cards = new Map<number, Faults>();
const card: Card = (sa, b) => (cards.get(b)?.card ? new Response('busy', { status: 503 }) as unknown : twoOfferings(cards.get(b)?.refuseS2)(sa, b));

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); cards.clear(); });

// ── The snapshot store ────────────────────────────────────────────────────────────────────────────────────────────────
type Doc = Record<string, unknown> & { '@graph': Array<Record<string, unknown>> };
type Child = { iri: string; data: Record<string, unknown> };
const nodeOf = (d: Doc, sa: string) => d['@graph'].find((n) => n['@id'] === agentIri(CHAIN, sa));
const childrenOf = (d: Doc | null, sa: string): Child[] => (((d && nodeOf(d, sa)?.[HAS_OFFERINGS]) as Record<string, unknown> | undefined)?.['ap:children'] ?? []) as Child[];
const childOf = (d: Doc | null, sa: string, s: string) => childrenOf(d, sa).find((c) => c.iri === offeringIri(CHAIN, sa, s));

/** One run's completion turned the snapshot `before` into `after`; `f` and `b` are that run's faults and block. */
function checkSnapshot(before: string | null, after: string | null, b: number, f: Faults, ctx: string) {
  if (after === before) return;
  expect(after, ctx).not.toBeNull();
  const prev = before ? (JSON.parse(before) as Doc) : null;
  const d = JSON.parse(after!) as Doc;
  // Rule 1: written only from a complete observation, at least as new as what it replaced.
  expect(d[SNAPSHOT_BLOCK], ctx).toBe(b);
  if (prev) expect(b, ctx).toBeGreaterThanOrEqual(prev[SNAPSHOT_BLOCK] as number);
  expect(d['@graph'].map((n) => n['@id']).sort(), ctx).toEqual(named(b).map((sa) => agentIri(CHAIN, sa)).sort());
  expect(((d[CUSTODY_GRAPH] ?? []) as Array<{ '@id': string }>).map((m) => m['@id']).sort(), ctx).toEqual(named(b).map(member).sort());
  for (const sa of named(b)) {
    expect((nodeOf(d, sa)![HAS_PROFILE] as Record<string, unknown>)[PREDICATE.description], ctx).toBe(description(sa, b));
    expect(!!nodeOf(d, sa)!['https://agenticprimitives.dev/ns/core#hasRegistryEntry'], ctx).toBe(sa === A);
    // The attestation sweep: observed whole, or carried whole from the snapshot it replaced.
    const att = (n: Record<string, unknown> | undefined) => n?.[PREDICATE.hasAttestation];
    if (f.attest) expect(att(nodeOf(d, sa)), ctx).toEqual(prev ? att(nodeOf(prev, sa)) : undefined);
    else if (sa === A) expect(JSON.stringify(att(nodeOf(d, sa))), ctx).toContain(ATT);
    if (f.card) {
      // The crawl was not observed: the facet is carried whole from the snapshot it replaced.
      expect(nodeOf(d, sa)![HAS_OFFERINGS], ctx).toEqual(prev ? nodeOf(prev, sa)?.[HAS_OFFERINGS] : undefined);
      continue;
    }
    for (const s of SKILLS) {
      const c = childOf(d, sa, s);
      if (s === 's2' && f.refuseS2) expect(c, ctx).toEqual(childOf(prev, sa, s)); // rule 2: the stored copy, untouched
      else expect(c?.data[PREDICATE.offeringDescription], ctx).toBe(offeringDescription(sa, s, b));
    }
  }
}

// ── The graph store ───────────────────────────────────────────────────────────────────────────────────────────────────
interface GraphState {
  agents: Record<string, { stamp: number | null; desc: string[]; src: string[]; links: string[]; registry: string[] }>;
  offerings: Record<string, { stamp: number | null; desc: string[] }>;
  custody: string[];
  attestation: string[];
}
function graphState(g: MiniGraph): GraphState {
  const one = (xs: string[]) => (xs.length ? Number(xs[0]) : null);
  const agents: GraphState['agents'] = {};
  const offerings: GraphState['offerings'] = {};
  for (const sa of [A, B]) {
    const s = agentIri(CHAIN, sa);
    agents[sa] = { stamp: one(g.objects(s, PREDICATE.blockNumber)), desc: g.objects(s, PREDICATE.description), src: g.objects(s, PREDICATE.sourceEndpoint), links: g.objects(s, PREDICATE.hasOffering).sort(), registry: g.objects(s, PREDICATE.lifecycleStatus) };
    for (const k of SKILLS) { const o = offeringIri(CHAIN, sa, k); offerings[o] = { stamp: one(g.objects(o, PREDICATE.blockNumber)), desc: g.objects(o, PREDICATE.offeringDescription) }; }
  }
  return { agents, offerings, custody: g.triples(CUSTODY_GRAPH).map(([s]) => s).sort(), attestation: g.objects(agentIri(CHAIN, A), PREDICATE.hasAttestation) };
}
function checkGraph(before: GraphState, after: GraphState, newest: number, ctx: string) {
  for (const sa of [A, B]) {
    const x = before.agents[sa]!, y = after.agents[sa]!;
    if (JSON.stringify(x) === JSON.stringify(y)) continue;
    // Replaced: by a complete observation, at a block at least as new; nothing it held is dropped.
    expect(y.stamp, ctx).not.toBeNull();
    if (x.stamp !== null) expect(y.stamp!, ctx).toBeGreaterThanOrEqual(x.stamp);
    expect(y.desc, ctx).toEqual([description(sa, y.stamp!)]);
    expect(y.registry.length, ctx).toBe(sa === A ? 1 : 0); // A's registry entry is never read as absent
    if (x.src.length) expect(y.src.length, ctx).toBe(1);
    for (const l of x.links) expect(y.links, ctx).toContain(l);
    for (const s of y.src) expect(Array.from({ length: 3 }, (_, i) => a2aOf(sa, 100 + i)), ctx).toContain(s);
  }
  for (const [o, x] of Object.entries(before.offerings)) {
    const y = after.offerings[o]!;
    if (JSON.stringify(x) === JSON.stringify(y)) continue;
    expect(y.stamp, ctx).not.toBeNull();
    if (x.stamp !== null) expect(y.stamp!, ctx).toBeGreaterThanOrEqual(x.stamp);
    const [sa, s] = Object.entries(NAMES).flatMap(([k]) => SKILLS.map((sk) => [k, sk] as const)).find(([k, sk]) => offeringIri(CHAIN, k, sk) === o)!;
    expect(y.desc, ctx).toEqual([offeringDescription(sa, s, y.stamp!)]); // never a refused card's value
  }
  for (const m of before.custody) expect(after.custody, ctx).toContain(m);
  for (const x of before.attestation) expect(after.attestation, ctx).toContain(x);
  for (const m of after.custody) expect(named(newest).map(member), ctx).toContain(m);
}

async function settle<T>(p: Promise<T>): Promise<T | Error> { return p.then((v) => v, (e: unknown) => e as Error); }

describe('the indexer write invariant over generated failure points and orderings (fix-up 9, rules 1 and 2)', () => {
  it('the snapshot store: every snapshot the file holds is one complete observation, never an older one', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const realTimeout = globalThis.setTimeout;
    vi.stubGlobal('setTimeout', ((fn: () => void, ms?: number) => realTimeout(fn, ms && ms >= 150 && ms <= 600 ? 0 : ms)) as typeof setTimeout);
    vi.stubGlobal('fetch', routedFetch(() => card));
    let writes = 0, refusals = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed);
      const path = join(await mkdtemp(join(tmpdir(), 'ap-town-prop-')), 'kb.jsonld');
      const read = () => readFile(path, 'utf8').catch(() => null);
      for (let step = 0; step < 4; step++) {
        const kind = r.pick(['full', 'full', 'agents', 'race'] as const);
        const ctx = `seed ${seed} step ${step} ${kind}`;
        if (kind === 'race') {
          const [b1, b2] = r.chance(0.5) ? [100 + step % 2, 102] : [102, 100 + step % 2];
          const f1 = faults(r), f2 = faults(r);
          cards.set(b1, f1); cards.set(b2, f2);
          const g = gate();
          let reached!: () => void;
          const paused = new Promise<void>((res) => { reached = res; });
          const first = settle((await indexerOn(new JsonLdFileStore(path), chainOpts(b1, f1, { gate: g.promise, onPause: () => reached() }))).run());
          await Promise.race([paused, first]);
          const s0 = await read();
          await settle((await indexerOn(new JsonLdFileStore(path), chainOpts(b2, f2))).run());
          const s1 = await read();
          checkSnapshot(s0, s1, b2, f2, `${ctx} (second, ${describeFaults(f2)})`);
          g.open();
          await first;
          const s2 = await read();
          checkSnapshot(s1, s2, b1, f1, `${ctx} (paused, ${describeFaults(f1)})`);
          writes += Number(s1 !== s0) + Number(s2 !== s1);
          continue;
        }
        const b = 100 + Math.floor(r.next() * 3);
        const f = faults(r);
        cards.set(b, f);
        const s0 = await read();
        const idx = await indexerOn(new JsonLdFileStore(path), chainOpts(b, f));
        const out = await settle(kind === 'full' ? idx.run() : idx.projectAgents([A, B] as never));
        const s1 = await read();
        if (kind === 'agents') { expect(s1, `${ctx}: the per-agent path never writes a snapshot`).toBe(s0); continue; }
        checkSnapshot(s0, s1, b, f, `${ctx} (${describeFaults(f)})`);
        if (s1 !== s0) writes++;
        else if (!(out instanceof Error) && out.snapshotNotWritten) refusals++;
      }
    }
    // The generator exercised both outcomes.
    expect(writes).toBeGreaterThan(20);
    expect(refusals).toBeGreaterThan(10);
  }, 60_000);

  it('the graph store and the passages: every agent, offering, custody member and passage is unchanged or newly complete', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const realTimeout = globalThis.setTimeout;
    vi.stubGlobal('setTimeout', ((fn: () => void, ms?: number) => realTimeout(fn, ms && ms >= 150 && ms <= 600 ? 0 : ms)) as typeof setTimeout);
    let changed = 0, kept = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(1000 + seed);
      const g = new MiniGraph();
      vi.stubGlobal('fetch', routedFetch(() => card, graphDbFetch(g).fetch));
      const store = () => new SparqlGraphStore('https://graphdb.invalid/statements', {}, 'https://graphdb.invalid/repositories/kb');
      const v = vectorSink();
      let newest = 0;
      // One run, the way its caller runs it: the full run (the CLI), or the per-agent path and its passages (the Worker).
      const runOnce = async (kind: 'full' | 'agents', b: number, f: Faults, extra: Partial<ChainOpts> = {}) => {
        const kb = store();
        const idx = await indexerOn(kb, chainOpts(b, f, extra));
        if (kind === 'full') return settle(idx.run());
        const out = await settle(idx.projectAgents([A, B] as never));
        if (!(out instanceof Error)) await writeAgentPassages(v.ai, v.index, out.nodes, undefined, (n) => kb.storedOfferingDescriptions(n));
        return out;
      };
      const check = (before: GraphState, passages: Map<string, string | null>, ctx: string) => {
        const after = graphState(g);
        checkGraph(before, after, newest, ctx);
        if (JSON.stringify(before) === JSON.stringify(after)) kept++; else changed++;
        // A passage that changed restates exactly what the graph now holds for its agent (rule 2: no offering left out).
        for (const sa of [A, B]) {
          const text = v.textOf(sa);
          if (text === passages.get(sa)) continue;
          const a = after.agents[sa]!;
          const offered = SKILLS.map((s) => after.offerings[offeringIri(CHAIN, sa, s)]!.desc).flat();
          expect(new Set(text!.split('\n').slice(1)), ctx).toEqual(new Set([...a.desc, ...offered]));
        }
      };
      const passagesNow = () => new Map([A, B].map((sa) => [sa, v.textOf(sa)] as const));
      for (let step = 0; step < 4; step++) {
        const kind = r.pick(['full', 'agents', 'agents', 'race'] as const);
        const ctx = (f: Faults) => `seed ${1000 + seed} step ${step} ${kind} ${describeFaults(f)}`;
        if (kind === 'race') {
          const [b1, b2] = r.chance(0.5) ? [100 + step % 2, 102] : [102, 100 + step % 2];
          const f1 = faults(r), f2 = faults(r);
          cards.set(b1, f1); cards.set(b2, f2);
          const k1 = r.pick(['full', 'agents'] as const), k2 = r.pick(['full', 'agents'] as const);
          const gt = gate();
          let reached!: () => void;
          const paused = new Promise<void>((res) => { reached = res; });
          newest = Math.max(newest, b1);
          const first = runOnce(k1, b1, f1, { gate: gt.promise, onPause: () => reached() });
          await Promise.race([paused, first]);
          let s = graphState(g), p = passagesNow();
          newest = Math.max(newest, b2);
          await runOnce(k2, b2, f2);
          check(s, p, `${ctx(f2)} (second)`);
          s = graphState(g); p = passagesNow();
          gt.open();
          await first;
          check(s, p, `${ctx(f1)} (paused)`);
          continue;
        }
        const b = 100 + Math.floor(r.next() * 3);
        const f = faults(r);
        cards.set(b, f);
        newest = Math.max(newest, b);
        const s = graphState(g), p = passagesNow();
        await runOnce(kind, b, f);
        check(s, p, ctx(f));
      }
    }
    expect(changed).toBeGreaterThan(40);
    expect(kept).toBeGreaterThan(20);
  }, 60_000);
});
