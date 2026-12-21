// Audit fix-up 6 — the redaction rule is EXACT, and it covers the four disclosures the sixth review demonstrated.
//
// A. Regressions of fix-up 5 closed: a public value that shares a long prefix with a configured secret is never changed
//    (prefix matching is gone), and a configured URL's public parts — a redirect's path and query — are kept (whole-URL
//    replacement is gone). Both are checked on the real Workers that showed them: discovery-mcp `/kb/query` and the
//    discovery-web redirect.
// B. Disclosures closed, each with the exact-match rule: every value of a repeated env-file name is registered; a
//    secret inside a JSON-valued configuration (`CLOUDFLARE_ACCOUNTS[].token`) is registered by its key's name; a
//    JSON-escaped secret is matched; every response body — whatever its type — a header name, the status text and a
//    failing upstream body are covered.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { clip, envFilePairs, redactResponse, redactorFor } from '../src/index.js';

const ROOT = resolve(__dirname, '../../..');
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} };

describe('A. exact matching: public output that resembles a secret is left alone (fix-up 6)', () => {
  const PASSWORD = 'Pw7secretGraphdb2026';
  const TOKEN = 'tok_ABCDEF1234567890';
  const r = redactorFor({ GRAPHDB_PASSWORD: PASSWORD, API_TOKEN: TOKEN, RPC_URL: 'https://rpc.example/?k=QUERYKEY987654321' });
  it('a value sharing every character but the last with a secret is unchanged; the secret itself is removed', () => {
    for (const pub of [PASSWORD.slice(0, -1), `${PASSWORD.slice(0, -1)}X`, TOKEN.slice(0, 8), `${TOKEN.slice(0, 16)}zz`, 'QUERYKEY98765432', 'QUERYKEY']) expect(r(`v=${pub};`)).toBe(`v=${pub};`);
    expect(r(`v=${PASSWORD};`)).toBe('v=[redacted];');
  });
  it('a secret cut short by a site is not recognised by its head; `clip` cuts after redacting', () => {
    expect(r(TOKEN.slice(0, 12))).toBe(TOKEN.slice(0, 12));
    expect(clip(`err ${TOKEN} tail`, 9, r)).toBe('err [reda');
  });

  it('discovery-mcp /kb/query returns public rows sharing long prefixes with planted secrets byte for byte', async () => {
    const env = { KB_STORE: 'graphdb', GRAPHDB_QUERY_URL: 'https://indexer:Pw7secretGraphdb2026@graphdb.example/repositories/kb?token=KBQUERYTOKEN0123456', GRAPHDB_USER: 'indexer', GRAPHDB_PASSWORD: PASSWORD, GRAPHDB_TOKEN: TOKEN };
    const rows = [PASSWORD.slice(0, -1), `${PASSWORD.slice(0, 12)}-public-label`, `${TOKEN.slice(0, 18)}`, 'KBQUERYTOKEN012345', 'https://graphdb.example/repositories/kb', 'indexer'];
    globalThis.fetch = (async () => Response.json({ head: { vars: ['v'] }, results: { bindings: rows.map((v) => ({ v: { type: 'literal', value: v } })) } })) as typeof fetch;
    const { default: w } = (await import(join(ROOT, 'apps/discovery-mcp/src/index.ts'))) as { default: { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> } };
    const res = await w.fetch(new Request('https://w/kb/query', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'SELECT ?v WHERE { ?s ?p ?v }' }) }), env, ctx);
    const body = (await res.json()) as { ok: boolean; rows: Array<{ v: string }> };
    expect(body.ok).toBe(true);
    expect(body.rows.map((x) => x.v)).toEqual(rows);
  });

  it('discovery-web keeps a configured public redirect whole (path and query)', async () => {
    const env = { PORTAL_FIND: 'https://town.example/find?tab=overview', REGISTRY: { fetch: async () => new Response('x') }, API_TOKEN: TOKEN };
    const { default: w } = (await import(join(ROOT, 'apps/discovery-web/worker/index.ts'))) as { default: { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> } };
    const res = await w.fetch(new Request('https://discovery.example/?q=alice'), env, ctx);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://town.example/find?tab=overview&q=alice');
  });
});

describe('B. the four disclosures of review 6 (fix-up 6)', () => {
  it('B1 (unit): every value of a repeated env-file name is registered, as written and unquoted', () => {
    const r = redactorFor(envFilePairs("CHAIN_APP_TOKEN_CHARTER='firstTOKEN111'\nX=1\nCHAIN_APP_TOKEN_CHARTER=\"secondTOKEN22\"\n"));
    expect(r('a firstTOKEN111 b secondTOKEN22 c')).toBe('a [redacted] b [redacted] c');
  });

  it('B2: a provider echoing the bearer from CLOUDFLARE_ACCOUNTS[].token leaves it in neither town-mcp\'s response nor its log', async () => {
    const { TOWNS } = (await import(join(ROOT, 'packages/town-model/src/index.ts'))) as { TOWNS: Record<string, { accounts?: { cloudflare?: Array<{ id: string; label: string }> } }> };
    const [town, manifest] = Object.entries(TOWNS).find(([, t]) => t.accounts?.cloudflare?.length)!;
    const CF = 'cfANALYTICStoken0123456789';
    const accounts = manifest.accounts!.cloudflare!.map((a) => ({ id: a.id, label: a.label, token: CF }));
    const env = { TOWN: town, TOWN_OPS_TOKEN: 'opsTOKENsecret777', CLOUDFLARE_ACCOUNTS: JSON.stringify(accounts) };
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      return new Response(JSON.stringify({ errors: [{ message: `token rejected: ${auth} (${auth.replace(/^Bearer /, '')})` }] }), { status: 403, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const logged: string[] = [];
    const g = globalThis as { __apRedactConsole?: { originals: Record<string, (...a: unknown[]) => void> } };
    const sink = (...a: unknown[]) => { logged.push(a.map(String).join(' ')); };
    const saved = g.__apRedactConsole ? { ...g.__apRedactConsole.originals } : null;
    if (g.__apRedactConsole) for (const m of Object.keys(g.__apRedactConsole.originals)) g.__apRedactConsole.originals[m] = sink;
    else for (const m of ['log', 'warn', 'error'] as const) (console as unknown as Record<string, unknown>)[m] = sink;
    try {
      const { default: w } = (await import(join(ROOT, 'apps/town-mcp/src/index.ts'))) as { default: { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> } };
      const res = await w.fetch(new Request('https://w/infra/pass', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env.TOWN_OPS_TOKEN}` }, body: JSON.stringify({ which: 'hourly' }) }), env, ctx);
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(JSON.parse(text).unreadable.length).toBeGreaterThan(0); // the echo reached the response path
      expect(text).not.toContain(CF);
      expect(logged.join('\n')).toContain('[town-mcp:hourly]');
      expect(logged.join('\n')).not.toContain(CF);
    } finally {
      if (g.__apRedactConsole && saved) Object.assign(g.__apRedactConsole.originals, saved);
    }
  });

  it('B3: a GraphDB error echoing a password that contains `"` is not returned JSON-escaped by /kb/query', async () => {
    const PASSWORD = 'quo"te\\Pw-2026-secret';
    const env = { KB_STORE: 'graphdb', GRAPHDB_QUERY_URL: 'https://graphdb.example/repositories/kb', GRAPHDB_USER: 'indexer', GRAPHDB_PASSWORD: PASSWORD };
    globalThis.fetch = (async () => new Response(`bad credentials for indexer:${PASSWORD}`, { status: 401 })) as typeof fetch;
    const { default: w } = (await import(join(ROOT, 'apps/discovery-mcp/src/index.ts'))) as { default: { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> } };
    const res = await w.fetch(new Request('https://w/kb/query', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'SELECT ?v WHERE { ?s ?p ?v }' }) }), env, ctx);
    const raw = await res.text();
    const parsed = JSON.parse(raw) as { ok: boolean; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain('GraphDB 401');
    expect(parsed.error).not.toContain(PASSWORD);
    expect(raw).not.toContain(JSON.stringify(PASSWORD).slice(1, -1));
  });

  describe('B4: discovery-web registry pass-through', () => {
    const SECRET = 'regSECRETtoken0123456';
    const env = (registry: (req: Request) => Promise<Response>) => ({ PORTAL_FIND: 'https://town.example/find', REGISTRY: { fetch: registry }, API_TOKEN: SECRET });
    const load = async () => ((await import(join(ROOT, 'apps/discovery-web/worker/index.ts'))) as { default: { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> } }).default;
    const get = async (registry: (req: Request) => Promise<Response>) => (await load()).fetch(new Request('https://discovery.example/.well-known/ard.json'), env(registry), ctx);
    it('a text body, a header name and the status text carry no secret; a public body is byte for byte', async () => {
      // Fix-up 7: a body that is not text by its content type passes through untouched (see redact.test.ts); a text one
      // is matched by its exact bytes, control characters and all.
      const res = await get(async () => new Response(new TextEncoder().encode(`bin\u0000${SECRET}\u0001 ${SECRET.slice(0, -1)}`), { status: 200, statusText: `OK ${SECRET}`, headers: { 'content-type': 'text/plain', [`x-${SECRET.toLowerCase()}`]: '1', 'x-public': 'yes' } }));
      const body = new TextDecoder().decode(await res.arrayBuffer());
      expect(body).toBe(`bin\u0000[redacted]\u0001 ${SECRET.slice(0, -1)}`);
      expect(res.statusText).not.toContain(SECRET);
      const names: string[] = []; res.headers.forEach((_v, k) => names.push(k));
      expect(names.join(' ').toLowerCase()).not.toContain(SECRET.toLowerCase());
      expect(res.headers.get('x-public')).toBe('yes');
      const pub = await get(async () => Response.json({ agents: [{ name: 'a.svc', url: 'https://a.example/x?tab=1' }] }));
      expect(await pub.json()).toEqual({ agents: [{ name: 'a.svc', url: 'https://a.example/x?tab=1' }] });
    });
    it('a secret split across stream chunks is removed', async () => {
      const enc = new TextEncoder();
      const res = await get(async () => new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(`data: ${SECRET.slice(0, 5)}`)); c.enqueue(enc.encode(`${SECRET.slice(5)}\n\n`)); c.close(); } }), { headers: { 'content-type': 'text/event-stream' } }));
      expect(await res.text()).toBe('data: [redacted]\n\n');
    });
    for (const type of ['text/plain', 'text/event-stream', 'application/json']) {
      it(`a ${type} body that fails mid-read surfaces a redacted error`, async () => {
        const res = await get(async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('partial ')); }, pull(c) { c.error(new Error(`upstream reset while sending ${SECRET}`)); } }), { headers: { 'content-type': type } }));
        const err = await res.text().then(() => null, (e: Error) => e);
        expect(err).toBeInstanceOf(Error);
        expect(`${err!.message}\n${err!.stack}`).not.toContain(SECRET);
        expect(err!.message).toContain('upstream reset while sending [redacted]');
      });
    }
  });

  it('redactResponse leaves a response untouched when nothing is configured', async () => {
    const res = new Response('x', { headers: { 'content-length': '1' } });
    expect(await redactResponse(res, redactorFor({}))).toBe(res);
  });
});

// B1 end to end: the vault-binding script reads the FIRST `CHAIN_APP_TOKEN_CHARTER` of its env file; the redaction
// config used to keep the LAST. An RPC failure echoing the request URL must print neither.
describe('B1: a repeated CHAIN_APP_TOKEN_CHARTER in .env.ops.local (fix-up 6)', () => {
  let dir = '';
  const FIRST = 'chartFIRSTtoken0123456';
  const SECOND = 'chartSECONDtoken654321';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ap-redact6-'));
    writeFileSync(join(dir, '.env.ops.local'), `CHAIN_APP_TOKEN_CHARTER=${FIRST}\nOTHER=1\nCHAIN_APP_TOKEN_CHARTER='${SECOND}'\n`);
    mkdirSync(join(dir, 'apps/town-agent'), { recursive: true });
    writeFileSync(join(dir, 'apps/town-agent/wrangler.toml'), `CONTEXT_AGENTS = "{\\"town\\":\\"faith-town.workspace\\"}"\n`);
    writeFileSync(join(dir, 'persona.json'), JSON.stringify({ eoaPrivateKey: '0x' + '7c'.repeat(32) }));
    writeFileSync(join(dir, 'no-network.mjs'), `
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  return new Response('upstream refused ' + url + ' ' + String(init?.body ?? ''), { status: 503, headers: { 'content-type': 'text/plain' } });
};
const net = await import('node:net');
net.Socket.prototype.connect = function () { throw new Error('network disabled in this test'); };
`);
  });
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
  it('scripts/bind-context-agent-vaults.mts prints neither value on an RPC 503', async () => {
    const out = await new Promise<string>((done) => {
      execFile(join(ROOT, 'node_modules/.bin/tsx'), [join(ROOT, 'scripts/bind-context-agent-vaults.mts')], {
        cwd: dir, timeout: 90_000, maxBuffer: 8 << 20,
        env: { PATH: process.env.PATH ?? '', HOME: dir, NODE_OPTIONS: `--import ${join(dir, 'no-network.mjs')}`, CUSTODIAN_PERSONA: 'persona.json' },
      }, (_err, stdout, stderr) => done(`${stdout}\n${stderr}`));
    });
    expect(out).toMatch(/503|refused|failed/i); // the failure path ran
    expect(out).not.toContain(FIRST);
    expect(out).not.toContain(SECOND);
  }, 120_000);
});
