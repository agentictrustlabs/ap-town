// Fix-up 4 — `scripts/rebuild-custody.ts` on a SUCCESSFUL run printed the configured RPC URL whole, gateway token and
// all (`https://rpc.<town>/?k=<token>`, wrangler.toml). The script is run here end to end against a stubbed network;
// nothing it prints may carry the token, the GraphDB credentials or any query string.
import { afterEach, describe, expect, it, vi } from 'vitest';

const TOKEN = 'GATEWAYTOKENsecret123';
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.resetModules(); });

describe('rebuild-custody prints no configured credential (fix-up 4)', () => {
  it('a successful run names the RPC by origin only', async () => {
    vi.stubEnv('RPC_URL', `https://rpc.hopenet.example/?k=${TOKEN}`);
    vi.stubEnv('LOGS_RPC_URL', `https://rpc.hopenet.example/?k=${TOKEN}`);
    vi.stubEnv('GRAPHDB_URL', 'https://graphdb.example/repositories/kb/statements?auth=QUERYSECRET9');
    vi.stubEnv('GRAPHDB_USER', 'indexer');
    vi.stubEnv('GRAPHDB_PASSWORD', 'PASSWORDsecret77');
    vi.stubEnv('CHAIN_ID', '34349');
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (u: unknown, init?: RequestInit) => {
      urls.push(String(u));
      const type = new Headers(init?.headers).get('content-type') ?? '';
      if (type.startsWith('application/sparql-query')) return String(init?.body).startsWith('ASK') ? Response.json({ boolean: false }) : Response.json({ head: { vars: ['sa'] }, results: { bindings: [] } });
      if (type.startsWith('application/sparql-update')) return new Response(null, { status: 204 });
      const rpc = JSON.parse(String(init?.body)) as { id: number; method: string };
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: rpc.method === 'eth_blockNumber' ? '0x64' : '0x' });
    });
    const printed: string[] = [];
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { printed.push(a.map(String).join(' ')); });
    await ((await import('../scripts/rebuild-custody.ts')) as { done: Promise<void> }).done;
    const out = printed.join('\n');
    expect(out).toContain('custody graph replaced');
    expect(out).toContain('rpc.hopenet.example');
    expect(out).not.toMatch(new RegExp(`${TOKEN}|QUERYSECRET9|PASSWORDsecret77|\\?k=`));
    // the KB is asked at the repository, beside its statements URL, with the URL's query string kept
    expect(urls[0]).toBe('https://graphdb.example/repositories/kb?auth=QUERYSECRET9');
  });

  it('a failed RPC read is printed without the URL or its token', async () => {
    vi.stubEnv('RPC_URL', `https://rpc.hopenet.example/?k=${TOKEN}`);
    vi.stubEnv('GRAPHDB_URL', 'https://graphdb.example/repositories/kb/statements');
    vi.stubGlobal('fetch', async (_u: unknown, init?: RequestInit) => {
      const type = new Headers(init?.headers).get('content-type') ?? '';
      if (type.startsWith('application/sparql-query')) return Response.json({ head: { vars: ['sa'] }, results: { bindings: [] } });
      return new Response('upstream down', { status: 503 });
    });
    const printed: string[] = [];
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { printed.push(a.map(String).join(' ')); });
    await ((await import('../scripts/rebuild-custody.ts')) as { done: Promise<void> }).done;
    const out = printed.join('\n');
    expect(out).toContain('[rebuild-custody] failed:');
    expect(out).not.toContain(TOKEN);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  it('one configured URL serving queries and updates works with GRAPHDB_QUERY_URL unset (fix-up 7, regression R7-2)', async () => {
    // At 392d304 the script listed the KB at the configured URL when it was not a `…/statements` URL; fix-up 6 exited
    // before the first request unless GRAPHDB_QUERY_URL was also set.
    vi.stubEnv('RPC_URL', 'https://rpc.example/');
    vi.stubEnv('GRAPHDB_URL', 'https://kb.example/sparql');
    vi.stubEnv('GRAPHDB_QUERY_URL', '');
    const asked: Array<{ url: string; type: string }> = [];
    vi.stubGlobal('fetch', async (u: unknown, init?: RequestInit) => {
      const type = new Headers(init?.headers).get('content-type') ?? '';
      if (type.startsWith('application/sparql')) asked.push({ url: String(u), type });
      if (type.startsWith('application/sparql-query')) return String(init?.body).startsWith('ASK') ? Response.json({ boolean: false }) : Response.json({ head: { vars: ['sa'] }, results: { bindings: [] } });
      if (type.startsWith('application/sparql-update')) return new Response(null, { status: 204 });
      const rpc = JSON.parse(String(init?.body)) as { id: number; method: string };
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: rpc.method === 'eth_blockNumber' ? '0x64' : '0x' });
    });
    const printed: string[] = [];
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { printed.push(a.map(String).join(' ')); });
    await ((await import('../scripts/rebuild-custody.ts')) as { done: Promise<void> }).done;
    expect(printed.join('\n')).toContain('custody graph replaced');
    expect(process.exitCode ?? 0).toBe(0);
    expect(asked.length).toBeGreaterThan(1);
    expect(new Set(asked.map((a) => a.url))).toEqual(new Set(['https://kb.example/sparql']));
  });

  it('ALLOW_PARTIAL=1 over an incomplete scan ADDS what it read and deletes nothing (fix-up 9, rule 1)', async () => {
    // At 5c65c2b the operator override REPLACED the custody graph with the incomplete scan: one agent whose deploy block
    // could not be located took every indexed member with it (a DELETE of the whole graph and an empty insert).
    vi.stubEnv('RPC_URL', 'https://rpc.example/');
    vi.stubEnv('GRAPHDB_URL', 'https://kb.example/repositories/kb/statements');
    vi.stubEnv('ALLOW_PARTIAL', '1');
    const updates: string[] = [];
    vi.stubGlobal('fetch', async (_u: unknown, init?: RequestInit) => {
      const type = new Headers(init?.headers).get('content-type') ?? '';
      if (type.startsWith('application/sparql-query')) return String(init?.body).startsWith('ASK') ? Response.json({ boolean: false }) : Response.json({ head: { vars: ['sa'] }, results: { bindings: [{ sa: { value: '0x' + 'aa'.repeat(20) } }] } });
      if (type.startsWith('application/sparql-update')) { updates.push(String(init?.body)); return new Response(null, { status: 204 }); }
      const rpc = JSON.parse(String(init?.body)) as { id: number; method: string };
      if (rpc.method === 'eth_getCode') return Response.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32602, message: 'historical state unavailable' } });
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: '0x64' });
    });
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
    await ((await import('../scripts/rebuild-custody.ts')) as { done: Promise<void> }).done;
    expect(updates.some((u) => /DELETE/.test(u))).toBe(false);
    process.exitCode = 0;
  }, 30_000);
});
