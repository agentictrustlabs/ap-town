// Fix-up 2 — the registry's public read-only pass-through to the reader's two public KB reads, and the custody
// route's status. The binding is the REAL reader app (demo-discovery-mcp), so the guard exercised is the one that
// runs in production; GraphDB and the vector index are stubs that record what reached them.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import registry from '../src/index';
import reader from '../../discovery-mcp/src/index';

let graphdb: string[] = [];
let vectorTopK: number[] = [];
let bindingCalls: string[] = [];
const readerEnv = {
  KB_STORE: 'graphdb',
  GRAPHDB_QUERY_URL: 'https://graphdb.invalid/repositories/x',
  AI: { async run() { return { data: [[0.1, 0.2, 0.3]] }; } },
  KB_VECTORS: { async query(_v: number[], o: { topK: number }) { vectorTopK.push(o.topK); return { matches: [] }; } },
};
const binding = { fetch: async (input: RequestInfo | URL, init?: RequestInit) => { bindingCalls.push(new URL(String(input)).pathname); return reader.fetch(new Request(input, init), readerEnv as never); } };
const env = { MCP: binding } as never;
const post = (path: string, body: unknown, e: unknown = env) =>
  registry.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }, e as never);

beforeEach(() => {
  graphdb = []; vectorTopK = []; bindingCalls = [];
  vi.stubGlobal('fetch', async (_u: unknown, init?: RequestInit) => {
    graphdb.push(String(init?.body));
    return Response.json({ head: { vars: ['s'] }, results: { bindings: [{ s: { type: 'uri', value: 'urn:x' } }] } });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('the registry passes the two public KB reads through to the private reader (fix-up 2)', () => {
  it('/kb/query answers a read, with the reader\'s cap applied to the caller\'s LIMIT', async () => {
    const res = await post('/kb/query', { query: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1000000', ignored: 'x' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ok: boolean; rows: unknown[] }).rows).toHaveLength(1);
    expect(graphdb).toHaveLength(1);
    expect(graphdb[0]).toMatch(/LIMIT 2000/);
    expect(bindingCalls).toEqual(['/kb/query']);
  });

  it.each([
    ['an update', 'DELETE WHERE { ?s ?p ?o }'],
    ['an INSERT DATA', 'INSERT DATA { <urn:a> <urn:b> <urn:c> }'],
    ['federation', 'SELECT * WHERE { SERVICE <https://evil.example/sparql> { ?s ?p ?o } }'],
    ['the custody graph', 'SELECT * WHERE { GRAPH <urn:ap:custody> { ?s ?p ?o } }'],
  ])('/kb/query refuses %s and nothing reaches GraphDB', async (_l, query) => {
    const res = await post('/kb/query', { query });
    expect(res.status).toBe(400);
    expect(graphdb).toEqual([]);
  });

  it('/kb/retrieve answers, with topK clamped by the reader', async () => {
    const res = await post('/kb/retrieve', { query: 'grief', topK: 999 });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
    expect(vectorTopK).toEqual([10]);
  });

  it('refuses an oversize body or a missing query before calling the reader', async () => {
    const big = await post('/kb/query', { query: 'SELECT * WHERE { ?s ?p ?o } #' + 'x'.repeat(300_000) });
    expect(big.status).toBe(413);
    // The cap is a deliberate bound (R8-3, accepted): the refusal names it.
    const refusal = (await big.json()) as { error: string; maxBodyBytes: number };
    expect(refusal.maxBodyBytes).toBe(262_144);
    expect(refusal.error).toMatch(/cap of 262144 bytes \(256 KiB\)/);
    expect((await post('/kb/query', { query: '' })).status).toBe(400);
    expect((await post('/kb/retrieve', 'not json')).status).toBe(400);
    expect(bindingCalls).toEqual([]);
  });

  it('a valid aggregate query over 32 KiB (500 VALUES IRIs) is answered, not refused (fix-up 7, regression R7-4)', async () => {
    // At 392d304 the reader answered this query; fix-up 2's 32 KiB request cap answered 413.
    const values = Array.from({ length: 500 }, (_, i) => `<urn:ap:agent:eip155:34348:0x${i.toString(16).padStart(40, '0')}>`).join(' ');
    const query = `PREFIX ap: <https://agenticprimitives.dev/ns/core#> SELECT (COUNT(?a) AS ?n) WHERE { VALUES ?a { ${values} } ?a ap:smartAgent ?sa ; ap:name ?name ; ap:blockNumber ?b . FILTER(?b > 0) } LIMIT 1`;
    expect(new TextEncoder().encode(JSON.stringify({ query })).byteLength).toBeGreaterThan(32 * 1024);
    const res = await post('/kb/query', { query });
    expect(res.status).toBe(200);
    expect(graphdb).toHaveLength(1);
  });

  it('reaches the reader only through the binding: none bound ⇒ 503, no network fetch', async () => {
    const res = await post('/kb/query', { query: 'SELECT * WHERE { ?s ?p ?o }' }, { MCP_URL: 'https://reader.example' });
    expect(res.status).toBe(503);
    expect(graphdb).toEqual([]);
  });

  it('a reader that does not answer in time is a 504, and the forwarded call carries a deadline', async () => {
    let signal: AbortSignal | undefined;
    const slow = { fetch: async (_i: unknown, init?: RequestInit) => { signal = init?.signal ?? undefined; throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); } };
    const res = await post('/kb/query', { query: 'SELECT * WHERE { ?s ?p ?o }' }, { MCP: slow });
    expect(res.status).toBe(504);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('exposes no other reader route: construct, schema, lookup and the mutating verbs are not passed through', async () => {
    for (const path of ['/kb/construct', '/kb/update', '/project', '/shelf', '/watch']) {
      const res = await post(path, { query: 'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }', agents: ['0x' + '11'.repeat(20)] });
      expect(res.status, path).toBe(404);
    }
    expect(bindingCalls).toEqual([]);
  });
});

describe('the pass-through bounds the upload while reading it (fix-up 3)', () => {
  /** A request body with no declared length, served in 64 KiB chunks; counts what the registry pulled. */
  function stream(total: number, opts: { stallAfter?: number; chunk?: number } = {}) {
    const chunk = new Uint8Array(opts.chunk ?? 64 * 1024).fill(0x20);
    const seen = { bytes: 0 };
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (opts.stallAfter !== undefined && seen.bytes >= opts.stallAfter) return new Promise(() => undefined); // never sends more
        if (seen.bytes >= total) { ctl.close(); return; }
        seen.bytes += chunk.byteLength;
        ctl.enqueue(chunk);
      },
    }, { highWaterMark: 0 });
    return { body, seen };
  }
  const postStream = (path: string, body: ReadableStream<Uint8Array>) =>
    registry.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body, duplex: 'half' } as RequestInit, env);

  it('a body with no declared length stops being read at the cap: 413, and the rest is never consumed', async () => {
    const { body, seen } = stream(10 * 1024 * 1024);
    const res = await postStream('/kb/query', body);
    expect(res.status).toBe(413);
    expect(seen.bytes).toBeLessThanOrEqual(256 * 1024 + 64 * 1024); // the cap, plus at most the chunk that crossed it
    expect(bindingCalls).toEqual([]);
  });

  it('the deadline runs from the start of the upload: a body that stalls is answered 504, not waited on', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { body } = stream(1024 * 1024, { stallAfter: 1024, chunk: 1024 }); // 1 KiB, then nothing more
      const p = postStream('/kb/retrieve', body);
      await vi.advanceTimersByTimeAsync(16_001);
      const out = await Promise.race([p, new Promise<'pending'>((r) => setImmediate(() => r('pending')))]);
      expect(out).not.toBe('pending');
      expect((out as Response).status).toBe(504);
      expect(bindingCalls).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('only the two reads, and only the fields a read takes, cross the binding — no caller credential or cookie', async () => {
    const seen: Array<{ path: string; headers: Record<string, string>; body: string }> = [];
    const spy = { fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      seen.push({ path: new URL(r.url).pathname, headers: Object.fromEntries(r.headers), body: await r.text() });
      return Response.json({ ok: true });
    } };
    const headers = { 'content-type': 'application/json', authorization: 'Bearer caller-secret', cookie: 'sid=caller-cookie', 'x-api-key': 'k' };
    await registry.request('/kb/query', { method: 'POST', headers, body: JSON.stringify({ query: 'SELECT * WHERE { ?s ?p ?o }', credential: 'c', auth: 'a' }) }, { MCP: spy } as never);
    await registry.request('/kb/retrieve', { method: 'POST', headers, body: JSON.stringify({ query: 'q', topK: 3, topics: ['t'], token: 'x' }) }, { MCP: spy } as never);
    expect(seen.map((x) => x.path)).toEqual(['/kb/query', '/kb/retrieve']);
    for (const x of seen) expect(Object.keys(x.headers).sort()).toEqual(['content-type']);
    expect(JSON.parse(seen[0]!.body)).toEqual({ query: 'SELECT * WHERE { ?s ?p ?o }' });
    expect(JSON.parse(seen[1]!.body)).toEqual({ query: 'q', topK: 3, topics: ['t'] });
  });
});

describe('the registry surfaces the custody reader\'s refusal (fix-up 2)', () => {
  it('more than 500 subjects is a 400, distinguishable from "custodies none"', async () => {
    const res = await post('/custody', { credential: '0x' + '22'.repeat(20), subjectAgents: Array.from({ length: 501 }, (_, i) => '0x' + i.toString(16).padStart(40, '0')) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(false);
  });
  it('a reader failure is a 502; a real answer is a 200', async () => {
    const down = { fetch: async () => { throw new Error('connect ECONNREFUSED'); } };
    expect((await post('/custody', { credential: '0x' + '22'.repeat(20), subjectAgents: ['0x' + '33'.repeat(20)] }, { MCP: down })).status).toBe(502);
    vi.stubGlobal('fetch', async () => Response.json({ results: { bindings: [] } }));
    const ok = await post('/custody', { credential: '0x' + '22'.repeat(20), subjectAgents: ['0x' + '33'.repeat(20)] });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { results: Record<string, boolean> }).results).toEqual({ ['0x' + '33'.repeat(20)]: false });
  });
});
