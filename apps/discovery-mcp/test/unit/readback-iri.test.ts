// Audit P9-1 read side (fix-up round) — a value READ from the graph never becomes query syntax in a second query.
// The graph may hold what an older indexer or another writer put there.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAgent } from '../../src/graphdb.js';
import { kbSchema } from '../../src/kb-schema.js';

const env = { GRAPHDB_QUERY_URL: 'https://graphdb.invalid/repositories/x' } as never;
const POISON = 'urn:x> ?p ?o } UNION { GRAPH <urn:ap:custody> { ?s ?p ?o';
afterEach(() => vi.unstubAllGlobals());

describe('read-back IRIs are checked before reuse (audit P9-1, fix-up)', () => {
  it('getAgent does not place a non-IRI subject read from the graph into its second query', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_u: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return Response.json({ results: { bindings: [{ a: { type: 'uri', value: POISON } }] } });
    });
    await getAgent(env, 'alice.me').catch(() => null);
    expect(bodies.slice(1).some((b) => b.includes('urn:ap:custody'))).toBe(false);
  });
  it('a well-formed urn: subject is still read', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_u: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return Response.json({ results: { bindings: bodies.length === 1 ? [{ a: { type: 'uri', value: 'urn:ap:agent:eip155:1:0xabc' } }] : [] } });
    });
    expect(await getAgent(env, 'alice.me')).toMatchObject({ agent: 'urn:ap:agent:eip155:1:0xabc' });
    expect(bodies[1]).toContain('<urn:ap:agent:eip155:1:0xabc>');
  });
  it('kbSchema does not place a non-IRI class read from the graph into its label query', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_u: unknown, init?: RequestInit) => {
      const b = String(init?.body); bodies.push(b);
      const ns = 'https://agenticprimitives.dev/ns/';
      if (/COUNT\(\?s\)/.test(b)) return Response.json({ results: { bindings: [{ c: { type: 'uri', value: `${ns}core#Agent` }, n: { value: '3' } }, { c: { type: 'uri', value: `${ns}x> } } UNION { SELECT ?t WHERE { ?t <urn:evil:p> ?o` }, n: { value: '1' } }] } });
      return Response.json({ results: { bindings: [] } });
    });
    await kbSchema(env, { fresh: true }).catch(() => null);
    const labelQueries = bodies.filter((b) => b.includes('VALUES ?t'));
    expect(labelQueries.length).toBeGreaterThan(0);
    expect(labelQueries.some((b) => b.includes('urn:evil:p'))).toBe(false);
  });
});
