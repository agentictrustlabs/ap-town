// Audit P9-8 (fix-up round) — an exact read is answered whole or refused, never for a prefix. `/lookup` promises
// `truncated: false` (a caller — the Home's agent runtime — trusts that flag), so past the bound it must refuse,
// and `/custody` and the MCP `check_custody` tool share one bound enforced in the helper they both call.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/index.js';

const env = { KB_STORE: 'graphdb', GRAPHDB_QUERY_URL: 'https://graphdb.invalid/repositories/x' } as never;
const sa = (i: number) => '0x' + i.toString(16).padStart(40, '0');
let queried: string[] = [];
beforeEach(() => {
  queried = [];
  vi.stubGlobal('fetch', async (_u: unknown, init?: RequestInit) => { queried.push(String(init?.body)); return Response.json({ results: { bindings: [] } }); });
});
afterEach(() => vi.unstubAllGlobals());

const post = (path: string, body: unknown) => app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, env);

describe('exact reads are whole or refused (audit P9-8, fix-up)', () => {
  it('/lookup with 501 agents is refused, not answered for 500 with truncated:false', async () => {
    const res = await post('/lookup', { agents: Array.from({ length: 501 }, (_, i) => sa(i + 1)) });
    const body = (await res.json()) as { ok: boolean; truncated?: boolean };
    expect(res.status).toBe(400);
    expect(body.ok).toBe(false);
    expect(queried).toEqual([]);
  });
  it('/lookup with 500 agents is answered', async () => {
    const res = await post('/lookup', { agents: Array.from({ length: 500 }, (_, i) => sa(i + 1)) });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { truncated: boolean }).truncated).toBe(false);
  });
  it('/lookup counts the raw list: 500 addresses plus a null is refused, not answered for the 500 (audit P9-8, fix-up 4)', async () => {
    const res = await post('/lookup', { agents: [...Array.from({ length: 500 }, (_, i) => sa(i + 1)), null] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(false);
    expect(queried).toEqual([]);
  });
  it('/lookup refuses an entry that is not a string rather than dropping it (audit P9-8, fix-up 4)', async () => {
    for (const bad of [null, 7, { sa: sa(1) }, [sa(1)]]) {
      const res = await post('/lookup', { agents: [sa(1), bad] });
      expect(res.status).toBe(400);
    }
    expect(queried).toEqual([]);
  });
  it('/custody counts the raw list too: 500 subjects plus a null is refused (audit P9-8, fix-up 4)', async () => {
    const res = await post('/custody', { credential: sa(9), subjectAgents: [...Array.from({ length: 500 }, (_, i) => sa(i + 1)), null] });
    expect(res.status).toBe(400);
    expect(queried).toEqual([]);
  });
  it('/custody with 501 agents is refused, not answered for a prefix', async () => {
    const res = await post('/custody', { credential: sa(9), subjectAgents: Array.from({ length: 501 }, (_, i) => sa(i + 1)) });
    expect(res.status).toBe(400);
    expect(queried).toEqual([]);
  });
  it('the MCP check_custody tool has the same bound', async () => {
    const res = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'check_custody', arguments: { credential: sa(9), subjectAgents: Array.from({ length: 5000 }, (_, i) => sa(i + 1)) } } });
    const body = (await res.json()) as { error?: { code: number } };
    expect(body.error?.code).toBe(-32602);
    expect(queried).toEqual([]);
  });

  // fix-up 2 — the credential is hashed once per named agent, so its length is bounded before any hashing
  it('/custody refuses a credential that is not an address or a bytes32 digest, before hashing or querying', async () => {
    const digest = vi.spyOn(crypto.subtle, 'digest');
    const res = await post('/custody', { credential: '0x' + 'a'.repeat(1_000_000), subjectAgents: Array.from({ length: 500 }, (_, i) => sa(i + 1)) });
    expect(res.status).toBe(400);
    expect(digest).not.toHaveBeenCalled();
    expect(queried).toEqual([]);
    digest.mockRestore();
  });
  it('/custody refuses a subject longer than an address', async () => {
    const res = await post('/custody', { credential: sa(9), subjectAgents: ['0x' + 'b'.repeat(100_000)] });
    expect(res.status).toBe(400);
    expect(queried).toEqual([]);
  });
  it('/custody answers an address credential and a bytes32 digest credential', async () => {
    for (const credential of [sa(9), '0x' + 'ab'.repeat(32)]) {
      const res = await post('/custody', { credential, subjectAgents: [sa(1)] });
      expect(res.status, credential).toBe(200);
    }
    expect(queried).toHaveLength(2);
  });
});

describe('/health names the KB without credentials (fix-up 4 sweep)', () => {
  it('no userinfo or query string of GRAPHDB_QUERY_URL in the public answer', async () => {
    const res = await app.request('/health', {}, { KB_STORE: 'graphdb', GRAPHDB_QUERY_URL: 'https://u:PASSsecret7@graphdb.example/repositories/kb?token=TOKENsecret8' } as never);
    const body = JSON.stringify(await res.json());
    expect(body).toContain('"kb":"https://graphdb.example"');
    expect(body).not.toMatch(/PASSsecret7|TOKENsecret8|repositories/);
  });
});

describe('an upstream error body never carries a configured credential out (fix-up 5)', () => {
  it('/kb/query: GraphDB answers 400 echoing its request URL; the configured query token is not in the response', async () => {
    const { vi } = await import('vitest');
    vi.stubGlobal('fetch', async (u: unknown) => new Response(`MALFORMED QUERY at ${String(u)}`, { status: 400 }));
    try {
      const res = await app.request('/kb/query', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 5' }) },
        { KB_STORE: 'graphdb', GRAPHDB_QUERY_URL: 'https://graphdb.example/repositories/kb?token=QTOKENsecret99' } as never);
      const body = await res.text();
      expect(body).toContain('GraphDB 400');
      expect(body).not.toContain('QTOKENsecret99');
    } finally { vi.unstubAllGlobals(); }
  });
});
