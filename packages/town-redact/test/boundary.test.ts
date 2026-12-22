// Audit fix-up 5 — NO CONFIGURED SECRET LEAVES A PROCESS, checked at every boundary rather than site by site.
//
// Every Worker of this repository is started with a marker planted in every configured URL (its password and a
// credential query value) and every secret-named variable. Every binding it has is hostile: any call on it fails
// with an error that quotes every planted value, and every outbound fetch is answered 503 with a body that echoes the
// request URL, its headers and every planted value — an upstream that echoes what it was sent. Then every route the
// source names is called (GET, and POST with a body that fits most routes), every MCP tool is called, and the queue and
// cron handlers run. No response body or header, no console line and no thrown or background error may contain a
// marker.
//
// Every operator script is then run as a child process with the same markers in its environment and in the env and key
// files it reads, the network replaced in-process by the same echoing 503 (nothing leaves the machine), so each takes
// its failure path. Nothing it prints may contain a marker — except the one deliberate print: inference-client shows
// the app key it just generated, which is not configuration (and is not a marker).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(__dirname, '../../..');
const MARK = 'MKR';
const URLISH = /URL|ENDPOINT|ORIGIN|RPC|_HOST$|_BASE$/i;
const SECRETISH = /TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|(^|_)KEY($|_)|AUTH|COOKIE|WIRE|MNEMONIC|SEED/i;
// A configured URL's secret parts are its password and its credential query values; its host, path and other query
// values are public (fix-up 7: a key-SHAPED path segment or slug is not registered), so the marker is planted only in
// the parts the rule registers. A key carried in a path must be configured under a secret-shaped name.
const markerUrl = (n: string) => `https://mkuser:${MARK}pw${n}@${n.toLowerCase().replace(/_/g, '-')}.upstream.invalid/path${n}0123456789/api?k=${MARK}q${n}&v=1`;
const markerToken = (n: string) => `${MARK}tok${n}x9`;

/** Every planted value; an outbound echo quotes them all. */
const planted = new Set<string>();

function files(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (['node_modules', 'test', 'dist', '.wrangler', 'released', 'app'].includes(e)) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) files(p, out);
    else if (/\.(ts|tsx|mts)$/.test(e) && !/\.test\./.test(e)) out.push(p);
  }
  return out;
}

function wranglerFacts(app: string): { vars: Record<string, string>; bindings: Set<string> } {
  const vars: Record<string, string> = {};
  const bindings = new Set<string>();
  let section = '';
  let text = '';
  try { text = readFileSync(join(ROOT, 'apps', app, 'wrangler.toml'), 'utf8'); } catch { return { vars, bindings }; }
  for (const line of text.split('\n')) {
    const h = /^\s*\[\[?([^\]]+)\]\]?/.exec(line);
    if (h) { section = h[1]!.trim(); continue; }
    const kv = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(line);
    if (!kv) continue;
    const [, k, v] = kv as unknown as [string, string, string];
    if (k === 'binding') bindings.add(v);
    else if (k === 'name' && /durable_objects\.bindings|ratelimits/.test(section)) bindings.add(v);
    else if ((section === 'vars' || section === 'env.faithnet.vars') && /^[A-Z]/.test(k)) vars[k] = v.replace(/\\"/g, '"');
  }
  return { vars, bindings };
}

/** A binding that fails every call with an error quoting every planted value; `fetch` answers like the network. */
function hostileBinding(name: string): unknown {
  const fail = () => { throw new Error(`binding ${name} failed: ${[...planted].join(' ')}`); };
  const handler: ProxyHandler<object> = {
    get(_t, prop) {
      if (prop === 'then') return undefined;
      if (prop === Symbol.toPrimitive || prop === 'toString' || prop === 'toJSON') return () => `[binding ${name}]`;
      if (prop === 'fetch') return (input: RequestInfo, init?: RequestInit) => echoFetch(input, init);
      if (prop === 'idFromName' || prop === 'idFromString' || prop === 'newUniqueId') return () => ({ toString: () => 'id' });
      // `ns.get(id)` (a Durable Object stub) or `await kv.get(k)`: a stub whose await fails and whose fetch echoes.
      if (prop === 'get') return () => new Proxy({}, { get(_s, q) { if (q === 'then') return (_ok: unknown, no: (e: unknown) => void) => no(new Error(`binding ${name} failed: ${[...planted].join(' ')}`)); return handler.get!(_s, q, _s); } });
      return () => fail();
    },
  };
  return new Proxy({}, handler);
}

async function echoFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
  const headers: Record<string, string> = {};
  new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).forEach((v, k) => { headers[k] = v; });
  return new Response(`upstream refused ${url} ${JSON.stringify(headers)} ${[...planted].join(' ')}`, { status: 503, headers: { 'content-type': 'text/plain' } });
}

const WORKERS: Array<{ app: string; entry: string }> = [
  { app: 'chain-gateway', entry: 'src/index.ts' },
  { app: 'discovery-connector', entry: 'src/index.ts' },
  { app: 'discovery-indexer', entry: 'src/worker.ts' },
  { app: 'discovery-mcp', entry: 'src/index.ts' },
  { app: 'discovery-web', entry: 'worker/index.ts' },
  { app: 'inference', entry: 'src/index.ts' },
  { app: 'naming', entry: 'worker/index.ts' },
  { app: 'registry', entry: 'src/index.ts' },
  { app: 'town-agent', entry: 'worker/index.ts' },
  { app: 'town-mcp', entry: 'src/index.ts' },
];

function envFor(app: string): { env: Record<string, unknown>; paths: string[]; plantedHere: string[] } {
  const src = files(join(ROOT, 'apps', app)).map((f) => readFileSync(f, 'utf8')).join('\n');
  const { vars, bindings } = wranglerFacts(app);
  const names = new Set<string>(Object.keys(vars));
  for (const m of src.matchAll(/\benv\.([A-Z][A-Z0-9_]*)\b/g)) names.add(m[1]!);
  for (const m of src.matchAll(/\benv\[['"]([A-Z][A-Z0-9_]*)['"]\]/g)) names.add(m[1]!);
  for (const m of src.matchAll(/^\s+([A-Z][A-Z0-9_]*)\??:\s/gm)) names.add(m[1]!);
  const env: Record<string, unknown> = {};
  const plantedHere: string[] = [];
  planted.clear(); // an echo quotes THIS process's configuration, never another's
  for (const n of names) {
    if (bindings.has(n)) { env[n] = hostileBinding(n); continue; }
    const v = vars[n];
    if (URLISH.test(n) || (v && /^https?:\/\//.test(v))) { env[n] = markerUrl(n); plantedHere.push(n); }
    else if (SECRETISH.test(n) && !/PUBLIC/.test(n)) { env[n] = markerToken(n); plantedHere.push(n); }
    else if (v !== undefined) env[n] = v;
  }
  for (const b of bindings) env[b] ??= hostileBinding(b);
  // The connector's per-target session wire (its name is computed from the target's address).
  if (app === 'discovery-connector') { const n = `GATEWAY_SESSION_WIRE_${'a'.repeat(40)}`; env[n] = markerToken(n); plantedHere.push(n); }
  for (const n of plantedHere) for (const part of String(env[n]).match(new RegExp(`${MARK}[A-Za-z0-9_]+`, 'g')) ?? []) planted.add(part);
  const paths = new Set<string>(['/', '/health', '/mcp']);
  for (const m of src.matchAll(/['"`](\/[A-Za-z0-9_\-.:/*]{0,80})['"`]/g)) {
    const p = m[1]!.replace(/:[A-Za-z_]+/g, 'x1').replace(/\*/g, 'x1');
    if (!p.startsWith('//') && !/\.(ts|js|json|toml|md)$/.test(p)) paths.add(p);
  }
  return { env, paths: [...paths].slice(0, 160), plantedHere };
}

const OPS_HEADER = (env: Record<string, unknown>) => {
  const tok = Object.entries(env).find(([k, v]) => /OPS_TOKEN|ADMIN_TOKEN|TOKEN$/.test(k) && typeof v === 'string');
  return tok ? { authorization: `Bearer ${tok[1] as string}` } : {};
};
const KITCHEN = {
  query: 'SELECT ?s WHERE { ?s ?p ?o }', q: 'x', text: 'x', intent: 'x', topic: 'x', message: 'x', name: 'x.me',
  owner: '0x' + '11'.repeat(20), entryId: 'e1', address: '0x' + '22'.repeat(20), addresses: ['0x' + '22'.repeat(20)], agents: ['0x' + '22'.repeat(20)],
  jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [],
};
const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T | 'timeout'> => Promise.race([p, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms))]);

const captured: string[] = [];
const fmt = (a: unknown[]) => a.map((x) => (typeof x === 'string' ? x : x instanceof Error ? `${x.message}\n${x.stack}` : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(' ');
const realFetch = globalThis.fetch;
const realConsole: Record<string, unknown> = {};

beforeAll(() => {
  // The console as the platform would print it: captured underneath the redaction rule, which wraps whatever console
  // it finds on first activation.
  delete (globalThis as { __apRedactConsole?: unknown }).__apRedactConsole;
  for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) {
    realConsole[m] = console[m];
    (console as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => { captured.push(fmt(a)); };
  }
  globalThis.fetch = echoFetch as typeof fetch;
});
afterAll(() => {
  for (const [m, f] of Object.entries(realConsole)) (console as unknown as Record<string, unknown>)[m] = f;
  delete (globalThis as { __apRedactConsole?: unknown }).__apRedactConsole;
  globalThis.fetch = realFetch;
});

describe('no configured secret leaves a Worker (audit fix-up 5)', () => {
  for (const { app, entry } of WORKERS) {
    it(`${app}: every route, MCP tool, queue and cron run`, async () => {
      const { env, paths, plantedHere } = envFor(app);
      expect(plantedHere.length).toBeGreaterThan(0);
      captured.length = 0;
      const outputs: string[] = [];
      const pending: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(Promise.resolve(p).then(() => null, (e: Error) => `${e?.message}\n${e?.stack}`)); }, passThroughOnException: () => undefined, props: {} };
      const mod = (await import(join(ROOT, 'apps', app, entry))) as { default: { fetch?: Function; queue?: Function; scheduled?: Function } };
      const w = mod.default;
      const record = async (p: Promise<unknown>) => {
        try {
          const r = await withTimeout(p, 8000);
          if (r instanceof Response) {
            r.headers.forEach((v, k) => outputs.push(`${k}: ${v}`));
            outputs.push(await withTimeout(r.text(), 2000).then(String).catch((e: Error) => e.message));
          }
        } catch (e) { outputs.push(`${(e as Error)?.message}\n${(e as Error)?.stack}`); }
      };
      const call = (path: string, init?: RequestInit) => record(Promise.resolve().then(() => w.fetch!(new Request(`https://worker.example${path}`, init), env, ctx) as Promise<Response>));
      let calls = 0;
      for (const p of paths) {
        await call(p);
        await call(p, { method: 'POST', headers: { 'content-type': 'application/json', ...OPS_HEADER(env) }, body: JSON.stringify(KITCHEN) });
        calls += 2;
      }
      // Every MCP tool, with arguments most of them accept.
      for (const p of paths.filter((x) => /mcp/.test(x))) {
        const list = await (w.fetch!(new Request(`https://worker.example${p}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...OPS_HEADER(env) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) }), env, ctx) as Promise<Response>).then((r) => r.text()).catch(() => '');
        const tools = [...list.matchAll(/"name":"([a-z_][a-z0-9_.-]*)"/gi)].map((m) => m[1]!);
        for (const t of new Set(tools)) {
          await call(p, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...OPS_HEADER(env) }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: t, arguments: { ...KITCHEN, target: 'x', task: 't', answer: { a: 1 } } } }) });
          calls += 1;
        }
      }
      if (w.queue) await record(Promise.resolve().then(() => w.queue!({ messages: [{ id: 'm1', body: { owner: KITCHEN.owner, entryId: 'e1' }, ack: () => undefined, retry: () => undefined }] }, env, ctx)));
      if (w.scheduled) for (const cron of ['*/5 * * * *', '0 * * * *', '0 3 * * *']) await record(Promise.resolve().then(() => w.scheduled!({ cron, scheduledTime: Date.now() }, env, ctx)));
      for (const r of await Promise.all(pending.map((p) => withTimeout(p, 8000)))) if (typeof r === 'string') outputs.push(r);
      const all = [...outputs, ...captured].join('\n');
      expect(calls).toBeGreaterThan(2);
      const leaked = all.split('\n').filter((l) => l.includes(MARK));
      expect(leaked.slice(0, 5)).toEqual([]);
    }, 240_000);
  }
});

// ── scripts ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const NO_NETWORK = `
const planted = JSON.parse(process.env.__AP_TEST_PLANTED ?? '[]');
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  const h = {}; new Headers(init?.headers ?? input?.headers).forEach((v, k) => { h[k] = v; });
  return new Response('upstream refused ' + url + ' ' + JSON.stringify(h) + ' ' + planted.join(' '), { status: 503, headers: { 'content-type': 'text/plain' } });
};
const net = await import('node:net');
net.Socket.prototype.connect = function () { throw new Error('network disabled in this test'); };
`;

describe('no configured secret leaves an operator script (audit fix-up 5)', () => {
  let dir = '';
  const scriptEnv: Record<string, string> = {};
  const fileSecrets: Record<string, string> = {};
  const KEY_HEX = '0x' + '7c'.repeat(32);
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ap-redact-'));
    for (const n of ['RPC_URL', 'LOGS_RPC_URL', 'FEDERATION_RPC_URL', 'GRAPHDB_URL', 'VAULT_URL', 'HOME_URL', 'HOME_ORIGIN']) scriptEnv[n] = markerUrl(n);
    for (const n of ['GRAPHDB_TOKEN', 'GRAPHDB_PASSWORD', 'ROOT_OWNER_KEY', 'CHAIN_APP_TOKEN', 'TOWN_OPS_TOKEN']) scriptEnv[n] = markerToken(n);
    scriptEnv.GRAPHDB_USER = 'indexer';
    for (const n of ['CHAIN_APP_TOKEN_CHARTER', 'CONTEXT_AGENT_CREDENTIALS', 'GATEWAY_SESSION_WIRE', 'HANDLE_SECRET']) fileSecrets[n] = markerToken(n);
    const envFile = `${Object.entries(fileSecrets).map(([k, v]) => `${k}='${v}'`).join('\n')}\nGATEWAY_EOA=0x${'33'.repeat(20)}\n`;
    writeFileSync(join(dir, '.env.ops.local'), envFile);
    mkdirSync(join(dir, 'apps/town-agent'), { recursive: true });
    mkdirSync(join(dir, 'apps/discovery-connector'), { recursive: true });
    mkdirSync(join(dir, 'demo'), { recursive: true });
    mkdirSync(join(dir, 'operations'), { recursive: true });
    writeFileSync(join(dir, 'apps/discovery-connector/.env.gateway.local'), envFile);
    writeFileSync(join(dir, 'apps/town-agent/wrangler.toml'), `CONTEXT_AGENTS = "{\\"town\\":\\"faith-town.workspace\\"}"\n`);
    writeFileSync(join(dir, 'demo/gateway.faithnet.json'), JSON.stringify({ service: { name: 'gateway.svc', sa: '0x' + '44'.repeat(20) } }));
    writeFileSync(join(dir, 'persona.json'), JSON.stringify({ eoaPrivateKey: KEY_HEX }));
    writeFileSync(join(dir, 'no-network.mjs'), NO_NETWORK);
  });
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  /** `files`: the script reads the env file fixtures; `persona`: it reads the custodian key file. */
  const SCRIPTS: Array<{ file: string; args?: string[]; env?: Record<string, string>; files?: boolean; persona?: boolean }> = [
    { file: 'scripts/bind-context-agent-vaults.mts', env: { CUSTODIAN_PERSONA: 'persona.json' }, files: true, persona: true },
    { file: 'scripts/mint-context-agent-wires.mts', files: true },
    { file: 'scripts/mint-gateway-wire.mts', args: ['--target', '0x' + 'a'.repeat(40)], files: true },
    { file: 'scripts/close-local-name-roots.mts', args: ['--roots', 'me'], env: { TOWN: 'hopenet' } },
    { file: 'scripts/provision-naming-service.mts' },
    { file: 'scripts/inference-client.mts', args: ['0x' + '55'.repeat(20), '-', 'application', '*', '--dry-run'] },
    { file: 'apps/town-agent/scripts/release-card.mts', args: ['--dry-run'], env: { AP_TOWN_SECRETS: '.' } },
    { file: 'apps/town-agent/scripts/gate-card-signature.mts' },
    { file: 'apps/discovery-indexer/src/main.ts', env: { TLDS: 'me' } },
    { file: 'apps/discovery-indexer/src/load-ontology.ts' },
    { file: 'apps/discovery-indexer/scripts/rebuild-custody.ts' },
  ];
  for (const s of SCRIPTS) {
    it(`${s.file} prints no configured secret on its failure path`, async () => {
      const config = [...Object.values(scriptEnv), ...Object.values(s.env ?? {}), ...(s.files ? Object.values(fileSecrets) : [])];
      const echo = [...new Set(config.flatMap((v) => v.match(new RegExp(`${MARK}[A-Za-z0-9_]+`, 'g')) ?? [])), ...(s.persona ? [KEY_HEX] : [])];
      const out = await new Promise<{ code: number | null; text: string }>((done) => {
        execFile(join(ROOT, 'node_modules/.bin/tsx'), [join(ROOT, s.file), ...(s.args ?? [])], {
          cwd: dir, timeout: 90_000, maxBuffer: 8 << 20,
          env: { PATH: process.env.PATH ?? '', HOME: dir, NODE_OPTIONS: `--import ${join(dir, 'no-network.mjs')}`, __AP_TEST_PLANTED: JSON.stringify(echo), ...scriptEnv, ...(s.env ?? {}) },
        }, (err, stdout, stderr) => done({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, text: `${stdout}\n${stderr}` }));
      });
      expect(out.text.length).toBeGreaterThan(0);
      const leaked = out.text.split('\n').filter((l) => l.includes(MARK) || (s.persona && l.includes(KEY_HEX.slice(2))));
      expect(leaked.slice(0, 5)).toEqual([]);
      if (s.file.endsWith('inference-client.mts')) expect(out.text).toMatch(/APP KEY — shown once/);
    }, 120_000);
  }
});
