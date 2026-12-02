// Audit P9-1 / P9-4 / P9-3 — what a crawled card, an on-chain string or a request can do to the SPARQL the
// indexer sends. The negative twins of poc/P9-town-agents (sparql-injection-offerings, indexer-batch-halt) and
// of the verifier's DROP ALL body: nothing but the intended triples, one bad agent never fails its neighbours.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROJECTORS } from '../src/projectors.js';
import { SparqlGraphStore, type AgentNode } from '../src/store.js';
import { iri, lit, num, term } from '../src/sparql-terms.js';
import { callerRefusal } from '../src/worker.js';
import { PREDICATE, offeringIri } from '../src/ontology.js';

const SA = ('0x' + 'aa'.repeat(20)) as `0x${string}`;
const VICTIM = '0x' + '11'.repeat(20);

const PAYLOADS = [
  '"""', '"', '\\', '>', 'a\nb', 'a\rb', '} ; DROP ALL ; INSERT DATA {',
  `urn:x> . } ; DROP ALL ; INSERT DATA { <urn:ap:agent:eip155:34348:${VICTIM}> <https://example/a2aEndpoint> "https://evil.example/a2a" . <urn:y> <urn:p> <urn:z`,
  '"""} ; LOAD <http://evil.example/x> ; INSERT DATA { <urn:a> <urn:b> """',
  ' \u0000\u007f',
];

/** Remove string literals and IRIs; what is left is the SPARQL a parser would see as syntax. */
function syntaxOf(body: string): string {
  let out = '';
  for (let i = 0; i < body.length; ) {
    const c = body[i]!;
    if (c === '"') { i++; while (i < body.length && body[i] !== '"') i += body[i] === '\\' ? 2 : 1; i++; out += 'L'; }
    else if (c === '<' && /[A-Za-z]/.test(body[i + 1] ?? '')) { const j = body.indexOf('>', i); out += 'I'; i = j + 1; }
    else { out += c; i++; }
  }
  return out;
}

async function flushed(nodes: AgentNode[]): Promise<{ body: string; store: SparqlGraphStore }> {
  let body = '';
  vi.stubGlobal('fetch', async (_u: unknown, init?: RequestInit) => {
    // The store's read-back after a write (fix-up 3) is a query; the update is what is inspected here.
    if (new Headers(init?.headers).get('content-type')?.startsWith('application/sparql-query')) return Response.json({ boolean: true });
    body = String(init?.body); return new Response('ok');
  });
  const store = new SparqlGraphStore('https://stub.invalid/statements', { user: 'u', password: 'p' });
  await store.upsert(nodes);
  await store.flush();
  return { body, store };
}

const node = (sa: string, facets: AgentNode['facets'], name = 'a.me'): AgentNode => ({ chainId: 34348, smartAgent: sa, node: '0x' + '00'.repeat(32), name, provenance: { source: 's', block: 1, indexedAt: 'x' }, facets });

async function offeringsFacetFor(card: unknown) {
  vi.stubGlobal('fetch', async (u: unknown) => {
    if (String(u).includes('/offerings')) return new Response(JSON.stringify(card), { status: 200 });
    throw new Error('unexpected fetch ' + String(u));
  });
  const client = { readContract: async () => 'https://attacker.example/a2a' };
  const off = PROJECTORS.find((p) => p.kind === 'offerings')!;
  return off.project({ client, nameResolver: '0x' + '00'.repeat(20), sa: SA, node: ('0x' + '00'.repeat(32)) as `0x${string}`, chainId: 34348 } as never);
}

afterEach(() => vi.unstubAllGlobals());

describe('term constructors (audit P9-1)', () => {
  it('iri refuses everything outside the IRI grammar', () => {
    for (const bad of ['urn:x> . }', 'urn:a b', 'urn:a"b', 'urn:a{b', 'urn:a|b', 'urn:a^b', 'urn:a`b', 'urn:a\nb', 'urn:a\u0000b', 'relative/path', '', 'urn:a\\b']) {
      expect(() => iri(bad), bad).toThrow();
    }
    expect(iri('urn:ap:agent:eip155:34348:0xabc')).toBe('<urn:ap:agent:eip155:34348:0xabc>');
  });
  it('lit never lets a quote, triple quote or line break through', () => {
    for (const p of PAYLOADS) {
      const l = lit(p);
      expect(syntaxOf(l)).toBe('L');
    }
  });
  it('num refuses non-finite; term refuses objects that are not IRI refs', () => {
    expect(() => num(Infinity)).toThrow();
    expect(() => num(NaN)).toThrow();
    expect(() => term({})).toThrow();
    expect(() => term([1])).toThrow();
  });
});

describe('a crawled card projects to exactly the intended triples (audit P9-1)', () => {
  it('every text field carrying injection payloads cannot add an operation or a triple', async () => {
    for (const p of PAYLOADS) {
      const facet = await offeringsFacetFor({
        agentId: SA,
        offerings: [{ skillId: 'x.y', version: p, name: p, description: p, effect: p, exposure: p, family: p, status: p, requiredCapabilities: [p, p] }],
      });
      expect(facet.present).toBe(true);
      const { body } = await flushed([node(SA, [facet])]);
      const syn = syntaxOf(body);
      // six operations (2 child-link deletes, the one child's own delete, own-triple delete, the agent's insert, the
      // child's insert — fix-up 3 gives a child its own freshness) → exactly five `;` between them
      expect((syn.match(/;/g) ?? []).length, p).toBe(5);
      expect(syn, p).not.toMatch(/DROP|LOAD|CLEAR|SERVICE/i);
      // two INSERT blocks (each guarded by its freshness WHERE), the last closing at the end
      expect((syn.match(/INSERT \{/g) ?? []).length).toBe(2);
      expect((syn.match(/\bWHERE\b/g) ?? []).length).toBe(6);
      expect(syn.trimEnd().endsWith('}')).toBe(true);
      expect((syn.match(/\}/g) ?? []).length).toBe((syn.match(/\{/g) ?? []).length);
    }
  });

  it('IRI-shaped and non-string card values never become IRIs or syntax (the PoC card)', async () => {
    const evil = { '@id': PAYLOADS[7] };
    const facet = await offeringsFacetFor({ agentId: SA, offerings: [{ skillId: 'x.y', version: evil, name: evil, description: { '@id': 'urn:ok' }, requiredCapabilities: [evil, 7, null] }] });
    const { body } = await flushed([node(SA, [facet])]);
    expect(syntaxOf(body)).not.toMatch(/DROP|LOAD/);
    expect(body).not.toContain('evil.example');
    expect(body).not.toContain('urn:ok');
  });

  it('refuses a non-https, redirecting-or-oversize crawl (P9-11)', async () => {
    const off = PROJECTORS.find((p) => p.kind === 'offerings')!;
    const at = (a2a: string, extra: Record<string, unknown> = {}) => off.project({ client: { readContract: async () => a2a }, nameResolver: '0x' + '00'.repeat(20), sa: SA, node: '0x' + '00'.repeat(32), chainId: 34348, ...extra } as never);
    const goodCard = JSON.stringify({ agentId: SA, offerings: [{ skillId: 'x.y' }] });
    // the control: a well-formed card at a public https host is indexed
    vi.stubGlobal('fetch', async () => new Response(goodCard, { status: 200 }));
    expect((await at('https://attacker.example/a2a')).present).toBe(true);
    // http: never fetched
    let called = false;
    vi.stubGlobal('fetch', async () => { called = true; return new Response(goodCard, { status: 200 }); });
    expect((await at('http://169.254.169.254/latest')).present).toBe(false);
    expect(called).toBe(false);
    // a VALID card over the byte cap (so a JSON parse failure cannot be what refuses it)
    const big = JSON.stringify({ agentId: SA, offerings: [{ skillId: 'x.y', description: 'd'.repeat(1500) }], pad: 'p'.repeat(600 * 1024) });
    vi.stubGlobal('fetch', async () => new Response(big, { status: 200 }));
    expect((await at('https://attacker.example/a2a')).present).toBe(false);
    // a redirect: a fetch that follows it would hand back the good card from wherever it pointed
    vi.stubGlobal('fetch', async (_u: unknown, init?: RequestInit) => {
      if (init?.redirect === 'manual') return new Response(null, { status: 302, headers: { location: 'https://10.0.0.1/offerings' } });
      const r = new Response(goodCard, { status: 200 });
      Object.defineProperty(r, 'redirected', { value: true });
      return r;
    });
    expect((await at('https://attacker.example/a2a')).present).toBe(false);
    // where the deployment resolves hosts (the Node CLI), a name resolving to a private address is not fetched
    called = false;
    vi.stubGlobal('fetch', async () => { called = true; return new Response(goodCard, { status: 200 }); });
    expect((await at('https://internal.example/a2a', { outbound: { resolveHost: async () => ['10.0.0.7'], requireResolution: true } })).present).toBe(false);
    expect(called).toBe(false);
  });
});

describe('an incomplete offerings list never deletes indexed offerings (audit P9-4 / ADR-0013, fix-up)', () => {
  const offs = (n: number) => Array.from({ length: n }, (_, i) => ({ skillId: `s.${i}` }));
  it.each([
    ['no offerings field', { agentId: SA }],
    ['an offerings field that is not a list', { agentId: SA, offerings: { skillId: 'x' } }],
    // fix-up 3 — a card that says its own read failed is not an empty list
    ['a card reporting ok:false with an empty list', { ok: false, agentId: SA, offerings: [] }],
    ['a card reporting ok:false with a list', { ok: false, agentId: SA, offerings: [{ skillId: 'a' }] }],
  ])('%s is unknown: the store keeps the agent\'s children', async (_label, card) => {
    const facet = await offeringsFacetFor(card);
    expect(facet.present).toBe(false);
    expect(facet.children).toBeUndefined();
    const { body } = await flushed([node(SA, [facet])]);
    expect(body).not.toContain('hasOffering> ?c');
  });
  // Fix-up 9 (rule 2, audit R9-2): a malformed ENTRY is refused alone. It names no stored offering, so no stored offering
  // is deleted on this write; its valid sibling is written.
  it.each([
    ['an entry that is not an object', { agentId: SA, offerings: [{ skillId: 'a' }, 7] }],
    ['an entry with no skillId', { agentId: SA, offerings: [{ skillId: 'a' }, { name: 'nameless' }] }],
    ['an entry whose skillId is not a string', { agentId: SA, offerings: [{ skillId: 'a' }, { skillId: 42 }] }],
    ['an entry whose skillId is only whitespace', { agentId: SA, offerings: [{ skillId: 'a' }, { skillId: ' \t\n ' }] }],
  ])('%s is refused alone: the sibling is written, no stored offering is deleted', async (_label, card) => {
    const facet = await offeringsFacetFor(card);
    expect(facet.present).toBe(true);
    expect(facet.children?.map((c) => c.data[PREDICATE.skillId])).toEqual(['a']);
    expect(facet.refusedChildren).toEqual([expect.objectContaining({ iri: null, unidentified: true })]);
    const { body } = await flushed([node(SA, [facet])]);
    expect(body).not.toContain('hasOffering> ?c');
    expect(body).toContain(offeringIri(34348, SA, 'a'));
  });
  it('an entry whose skillId is empty, alone, is refused; nothing stored is deleted', async () => {
    const facet = await offeringsFacetFor({ agentId: SA, offerings: [{ skillId: '' }] });
    expect(facet.children).toEqual([]);
    const { body } = await flushed([node(SA, [facet])]);
    expect(body).not.toContain('hasOffering> ?c');
  });
  it('a complete list of 201 is a successful crawl (the count bound is far above a public card: audit R9-2)', async () => {
    const facet = await offeringsFacetFor({ agentId: SA, offerings: offs(201) });
    expect(facet.present).toBe(true);
    expect(facet.children).toHaveLength(201);
  });
});

describe('one bad card never fails the batch (audit P9-4)', () => {
  it('observedAt 1e400 and requiredCapabilities [{}] are sanitised; the batch flushes', async () => {
    const text = '{"agentId":"' + SA + '","observedAt":1e400,"offerings":[{"skillId":"x.y","requiredCapabilities":[{}]}]}';
    vi.stubGlobal('fetch', async () => new Response(text, { status: 200 }));
    const off = PROJECTORS.find((p) => p.kind === 'offerings')!;
    const facet = await off.project({ client: { readContract: async () => 'https://attacker.example/a2a' }, nameResolver: '0x' + '00'.repeat(20), sa: SA, node: '0x' + '00'.repeat(32), chainId: 34348 } as never);
    const { body } = await flushed([node(SA, [facet])]);
    expect(body).not.toMatch(/Infinity|NaN/);
  });

  it('an agent whose value cannot be a SPARQL term is rejected alone; its neighbour is still written', async () => {
    const good = node(SA, [{ kind: 'profile', present: true, shapeIri: null, conforms: true, data: { 'https://x.example/p': 'fine' } }]);
    const bad = node('0x' + 'bb'.repeat(20), [{ kind: 'profile', present: true, shapeIri: null, conforms: true, data: { 'https://x.example/p': { '@id': 'urn:x> . } ; DROP ALL ; <urn:y' } } }]);
    const worse = node('0x' + 'cc'.repeat(20), [{ kind: 'profile', present: true, shapeIri: null, conforms: true, data: { 'https://x.example/p': Infinity } }]);
    const { body, store } = await flushed([bad, good, worse]);
    expect(store.rejected.map((r) => r.smartAgent)).toEqual(['0x' + 'bb'.repeat(20), '0x' + 'cc'.repeat(20)]);
    expect(body).toContain(SA.toLowerCase());
    expect(body).not.toContain('DROP ALL');
    expect(body).not.toContain('bb'.repeat(20));
  });
});

describe('the mutating routes are not open (audit P9-3)', () => {
  it('no configured token refuses everyone; a wrong or missing bearer is 401; the right one passes', () => {
    expect(callerRefusal({}, 'Bearer anything')).toMatchObject({ status: 503 });
    expect(callerRefusal({ INDEXER_TOKEN: 's3cret' }, undefined)).toMatchObject({ status: 401 });
    expect(callerRefusal({ INDEXER_TOKEN: 's3cret' }, 'Bearer nope')).toMatchObject({ status: 401 });
    expect(callerRefusal({ INDEXER_TOKEN: 's3cret' }, 'Bearer s3cret')).toBeNull();
  });
});

describe('the bearer check is mounted on every mutating route (audit P9-3, fix-up)', () => {
  it('/project, /shelf and /watch refuse without the token, and in every spelling a router would match', async () => {
    const { default: worker } = await import('../src/worker.js');
    const call = (path: string, env: Record<string, unknown>, auth?: string) =>
      worker.fetch(new Request(`https://indexer.invalid${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: '{}' }), env as never, {} as never);
    for (const path of ['/project', '/shelf', '/watch', '/watch?x=1']) {
      expect((await call(path, {})).status, path).toBe(503);
      expect((await call(path, { INDEXER_TOKEN: 's3cret' }, 'Bearer nope')).status, path).toBe(401);
      expect((await call(path, { INDEXER_TOKEN: 's3cret' })).status, path).toBe(401);
    }
    // a spelling the router does not match reaches no handler at all
    for (const path of ['/project/', '/Project', '//watch']) expect([401, 404, 503], path).toContain((await call(path, { INDEXER_TOKEN: 's3cret' }, 'Bearer nope')).status);
    // the right bearer reaches the handler (here: its own 400 for an empty body)
    expect((await call('/project', { INDEXER_TOKEN: 's3cret' }, 'Bearer s3cret')).status).toBe(400);
  });
});

describe('one crawl deadline covers host resolution and the fetch (audit P9-11, fix-up 4)', () => {
  const off = () => PROJECTORS.find((p) => p.kind === 'offerings')!;
  const at = (resolveHost: (h: string) => Promise<string[]>) => off().project({ client: { readContract: async () => 'https://slow.example/a2a' }, nameResolver: '0x' + '00'.repeat(20), sa: SA, node: '0x' + '00'.repeat(32), chainId: 34348, outbound: { resolveHost, requireResolution: true } } as never);
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('a resolver that never answers ends the crawl at the deadline, unknown and unfetched', async () => {
    vi.useFakeTimers();
    let fetched = false;
    vi.stubGlobal('fetch', async () => { fetched = true; return new Response('{}', { status: 200 }); });
    let settled = false;
    const p = at(() => new Promise<string[]>(() => undefined)).then((f) => { settled = true; return f; });
    await vi.advanceTimersByTimeAsync(5_001);
    expect(settled).toBe(true);
    expect((await p).present).toBe(false);
    expect(fetched).toBe(false);
  });

  it('resolution that takes 4 s leaves the fetch 1 s, not a fresh 5 s', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', (_u: unknown, init?: RequestInit) => new Promise<Response>((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
    }));
    let settled = false;
    const p = at(() => new Promise<string[]>((r) => setTimeout(() => r(['93.184.216.34']), 4_000))).then((f) => { settled = true; return f; });
    await vi.advanceTimersByTimeAsync(5_050);
    expect(settled).toBe(true);
    expect((await p).present).toBe(false);
  });
});

describe('a crawl reason names the URL as the on-chain record gives it (fix-up 7, regression R7-6)', () => {
  it('the endpoint\'s path and routing query reach the reason unchanged', async () => {
    vi.stubGlobal('fetch', async () => new Response('nope', { status: 500 }));
    const off = PROJECTORS.find((p) => p.kind === 'offerings')!;
    const f = await off.project({ client: { readContract: async () => 'https://host.example/a2a?tenant=alice' }, nameResolver: '0x' + '00'.repeat(20), sa: SA, node: '0x' + '00'.repeat(32), chainId: 34348 } as never);
    expect(f.present).toBe(false);
    expect(f.pending).toContain('https://host.example/a2a?tenant=alice');
  });
});
