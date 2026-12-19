// Audit P9-4 (fix-up round) — the watcher never advances its cursor past an agent it has not projected or recorded
// as owed: not on overflow past the per-tick bound, not behind a set of agents that keep failing, and not when two
// ticks (the cron and a manual /watch) overlap and write their state in either order.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Event { block: bigint; sa: string }
const world = {
  heads: [] as bigint[],
  events: [] as Event[],
  /** agents whose projection fails while `failing(sa)` says so */
  failing: (_sa: string) => false,
  projected: [] as string[],
  projectDelay: [] as number[],
  instances: 0,
  scanError: null as unknown,
};

vi.mock('../src/indexer.js', () => ({
  DiscoveryIndexer: class {
    private n = world.instances++;
    async head() { return world.heads[Math.min(this.n, world.heads.length - 1)]!; }
    async scanEvents(from: bigint, to: bigint) { if (world.scanError) throw world.scanError; return world.events.filter((e) => e.block >= from && e.block <= to).map((e) => e.sa); }
    async projectAgents(sas: string[]) {
      const d = world.projectDelay[this.n] ?? 0;
      if (d) await new Promise((r) => setTimeout(r, d));
      const fails = new Set(sas.filter((s) => world.failing(s))); // asked once per agent per call
      const failed = sas.filter((s) => fails.has(s));
      const ok = sas.filter((s) => !fails.has(s));
      world.projected.push(...ok);
      return { projected: ok, custodyTokens: 0, nodes: [], failed, rejected: [] };
    }
  },
}));

const { default: worker, watchTick } = await import('../src/worker.js');

function kv(initial: Record<string, string>, putDelay: (key: string, value: string) => number = () => 0) {
  const m = new Map(Object.entries(initial));
  return {
    map: m,
    async get(k: string) { return m.get(k) ?? null; },
    async put(k: string, v: string) { const d = putDelay(k, v); if (d) await new Promise((r) => setTimeout(r, d)); m.set(k, v); },
  };
}
const envWith = (store: ReturnType<typeof kv>) => ({ RPC_URL: 'https://rpc.invalid', LOGS_RPC_URL: 'https://logs.invalid', KB_STORE: 'graphdb', GRAPHDB_URL: 'https://g.invalid', INDEXER_STATE: store }) as never;

async function tick(env: unknown): Promise<unknown> {
  let p: Promise<unknown> = Promise.resolve();
  await worker.scheduled({}, env as never, { waitUntil: (q) => { p = q; } });
  return p;
}
const sa = (i: number) => '0x' + i.toString(16).padStart(40, '0');

beforeEach(() => {
  Object.assign(world, { heads: [], events: [], failing: () => false, projected: [], projectDelay: [], instances: 0, scanError: null });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('the watcher keeps every agent it owes (audit P9-4, fix-up)', () => {
  it('more agents than one tick projects: the overflow is projected on the next tick, not dropped', async () => {
    world.heads = [110n];
    world.events = Array.from({ length: 25 }, (_, i) => ({ block: 105n, sa: sa(i + 1) }));
    const env = envWith(kv({ 'watch:lastBlock': '100' }));
    await tick(env);
    await tick(env); // no new blocks: the tick drains what it owes
    expect(new Set(world.projected)).toEqual(new Set(world.events.map((e) => e.sa)));
  });

  it('agents that keep failing never crowd out new events', async () => {
    const bad = Array.from({ length: 20 }, (_, i) => sa(1000 + i));
    world.failing = (s) => bad.includes(s);
    world.heads = [110n];
    world.events = bad.map((s) => ({ block: 101n, sa: s }));
    const env = envWith(kv({ 'watch:lastBlock': '100' }));
    await tick(env); // all 20 fail → owed
    world.heads = [120n];
    world.instances = 0;
    world.events.push({ block: 115n, sa: sa(7) });
    await tick(env);
    await tick(env);
    expect(world.projected).toContain(sa(7));
  });

  it('two overlapping ticks cannot combine one tick\'s cursor with the other tick\'s owed list', async () => {
    // Tick A sees head 110, tick B sees head 120. X (block 115) is only in B's range and fails on its first try; both
    // ticks have work at block 105.
    const X = sa(0xabc);
    let tries = 0;
    world.failing = (s) => s === X && tries++ === 0;
    world.heads = [110n, 120n];
    world.events = [{ block: 105n, sa: sa(0xdef) }, { block: 115n, sa: X }];
    world.projectDelay = [5, 0]; // A finishes its projection after B
    // B's cursor write lands last, after A has written its own state.
    const store = kv({ 'watch:lastBlock': '100' }, (_k, v) => (v.includes('120') ? 20 : 0));
    const env = envWith(store);
    await Promise.all([tick(env), tick(env)]);
    // Whatever was written, the following ticks (head stays at 120) must still project X.
    world.heads = [120n];
    world.instances = 0;
    world.projectDelay = [];
    for (let i = 0; i < 3; i++) await tick(env);
    expect(world.projected).toContain(X);
  });
});

describe('the watcher state survives upgrades and a failing backlog (audit P9-4, fix-up 2)', () => {
  it('an upgrade from the first-pass format keeps the agents it listed under watch:retry', async () => {
    // 04cc6e6 wrote a bare-integer cursor and its failed agents under a second key.
    const X = sa(0x77);
    world.heads = [100n];
    const env = envWith(kv({ 'watch:lastBlock': '100', 'watch:retry': JSON.stringify([X]) }));
    await tick(env);
    expect(world.projected).toContain(X);
  });

  it('400+ agents that keep failing never suspend scanning: a new event is still projected', async () => {
    const bad = Array.from({ length: 450 }, (_, i) => sa(5000 + i));
    world.failing = (s) => bad.includes(s);
    world.heads = [110n];
    world.events = bad.map((s) => ({ block: 101n, sa: s }));
    const env = envWith(kv({ 'watch:lastBlock': '100' }));
    await tick(env);
    world.heads = [120n];
    world.events.push({ block: 115n, sa: sa(8) });
    for (let i = 0; i < 60 && !world.projected.includes(sa(8)); i++) { world.instances = 0; await tick(env); }
    expect(world.projected).toContain(sa(8));
  });

  it('a full retry list drops no address: the cursor waits until it drains, then the new event is projected (fix-up 3)', async () => {
    const bad = Array.from({ length: 5003 }, (_, i) => sa(20000 + i));
    world.failing = () => true;
    world.heads = [200n];
    world.events = [{ block: 150n, sa: sa(9) }];
    const store = kv({ 'watch:lastBlock': JSON.stringify({ cursor: '100', pending: [], retry: bad }) });
    const r = (await watchTick(envWith(store))) as { ok: boolean; to: string; retry: number; dropped?: number };
    expect(r.ok).toBe(true);
    expect(r.dropped).toBeUndefined();
    expect(r.to).toBe('100'); // not past block 150 while the list it would have to grow is full
    const kept = JSON.parse(store.map.get('watch:lastBlock')!) as { cursor: string; retry: string[] };
    expect(new Set(kept.retry)).toEqual(new Set(bad)); // every address still owed
    // The failures clear: the list drains, scanning resumes, the event is projected.
    world.failing = () => false;
    for (let i = 0; i < 400 && new Set(world.projected).size < bad.length + 1; i++) { world.instances = 0; await watchTick(envWith(store)); }
    expect(new Set(world.projected)).toEqual(new Set([...bad, sa(9)])); // the event, and every address that was owed
  });

  it('an orphan first-pass retry key is carried even when no cursor was ever written (fix-up 3)', async () => {
    const X = sa(0x78);
    world.heads = [100n];
    const env = envWith(kv({ 'watch:retry': JSON.stringify([X]) }));
    await tick(env);
    expect(world.projected).toContain(X);
  });
});

describe('a failed tick never reveals the RPC token (fix-up 2)', () => {
  it('an exhausted log scan with a token-bearing URL is redacted in the /watch answer and the cron log', async () => {
    const { HttpRequestError } = await import('viem');
    const TOKEN = 'gw-secret-token-123456';
    const logsUrl = `https://rpc.example.test/logs?k=${TOKEN}`;
    world.heads = [120n];
    world.scanError = new HttpRequestError({ url: logsUrl, status: 502, body: { method: 'eth_getLogs' } });
    const logged: string[] = [];
    vi.mocked(console.log).mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')); });
    const env = { ...(envWith(kv({ 'watch:lastBlock': '100' })) as object), LOGS_RPC_URL: logsUrl, INDEXER_TOKEN: 'bearer-x' } as never;
    await tick(env);
    const res = await worker.fetch(new Request('https://indexer/watch', { method: 'POST', headers: { authorization: 'Bearer bearer-x' } }), env);
    const body = await res.text();
    expect(String(world.scanError)).toContain(TOKEN); // the library message does carry it
    expect(body).toContain('"ok":false');
    expect(body).not.toContain(TOKEN);
    expect(body).not.toContain('rpc.example.test');
    expect(logged.join('\n')).toContain('[watch]');
    expect(logged.join('\n')).not.toContain(TOKEN);
  });
});
