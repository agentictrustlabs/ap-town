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
};

vi.mock('../src/indexer.js', () => ({
  DiscoveryIndexer: class {
    private n = world.instances++;
    async head() { return world.heads[Math.min(this.n, world.heads.length - 1)]!; }
    async scanEvents(from: bigint, to: bigint) { return world.events.filter((e) => e.block >= from && e.block <= to).map((e) => e.sa); }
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

const { default: worker } = await import('../src/worker.js');

function kv(initial: Record<string, string>, putDelay: (key: string, value: string) => number = () => 0) {
  const m = new Map(Object.entries(initial));
  return {
    map: m,
    async get(k: string) { return m.get(k) ?? null; },
    async put(k: string, v: string) { const d = putDelay(k, v); if (d) await new Promise((r) => setTimeout(r, d)); m.set(k, v); },
  };
}
const envWith = (store: ReturnType<typeof kv>) => ({ RPC_URL: 'https://rpc.invalid', LOGS_RPC_URL: 'https://logs.invalid', GRAPHDB_URL: 'https://g.invalid', INDEXER_STATE: store }) as never;

async function tick(env: unknown): Promise<unknown> {
  let p: Promise<unknown> = Promise.resolve();
  await worker.scheduled({}, env as never, { waitUntil: (q) => { p = q; } });
  return p;
}
const sa = (i: number) => '0x' + i.toString(16).padStart(40, '0');

beforeEach(() => {
  Object.assign(world, { heads: [], events: [], failing: () => false, projected: [], projectDelay: [], instances: 0 });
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
