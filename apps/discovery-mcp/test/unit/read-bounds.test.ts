// Audit P9-8 (fix-up round) — an exact read is answered whole or refused, never for a prefix. `/lookup` promises
// `truncated: false` (a caller — the Home's agent runtime — trusts that flag), so past the bound it must refuse,
// and `/custody` and the MCP `check_custody` tool share one bound enforced in the helper they both call.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/index.js';

const env = { GRAPHDB_QUERY_URL: 'https://graphdb.invalid/repositories/x' } as never;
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
});
