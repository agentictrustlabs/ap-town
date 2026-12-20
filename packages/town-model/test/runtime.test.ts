import { describe, expect, it } from 'vitest';
import { checkEstateWrite, composeTown, currentTown, estateNow, forgetTown, hydrateTown, TOWN_KEYS, townErrors, type TownDataKv } from '../src/runtime';
import type { TownEstate, TownManifest } from '../src/types';

const memKv = (init: Record<string, unknown> = {}): TownDataKv & { data: Map<string, string> } => {
  const data = new Map(Object.entries(init).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return {
    data,
    async get(k) { return data.get(k) ?? null; },
    async put(k, v) { data.set(k, v); },
    async list({ prefix }) { return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
  };
};

const estate = (id: string, extra: Partial<TownEstate> = {}): TownEstate => ({
  id, repo: 'r', home: `https://${id}-home.example`, edge: `https://${id}-edge.example`, a2a: `https://${id}-a2a.example`, nameRoots: ['me'], ...extra,
});
const town = (id: string, estates: TownEstate[] = [], status: 'live' | 'demo' = 'demo'): TownManifest => ({
  town: id, status, chain: { id: 9, generation: '5', rpc: 'https://rpc.example', deployment: id }, estates, services: [],
});

describe('the town at runtime', () => {
  it('without a store, a Worker serves exactly the compiled town', async () => {
    const compiled = { t1: town('t1', [estate('a')], 'live') };
    forgetTown('t1');
    expect(await hydrateTown({ TOWN: 't1' }, { compiled })).toBe(compiled.t1);
    expect(currentTown({ TOWN: 't1' }, compiled)).toBe(compiled.t1);
  });

  it('a stored estate joins the town, and a stored record replaces the compiled one by id', async () => {
    const compiled = { t2: town('t2', [estate('a')], 'live') };
    const kv = memKv({ [TOWN_KEYS.estate('b')]: estate('b'), [TOWN_KEYS.estate('a')]: estate('a', { status: 'stopped' }) });
    forgetTown('t2');
    const t = await hydrateTown({ TOWN: 't2', TOWN_DATA: kv }, { compiled });
    expect(t.estates.map((e) => [e.id, e.status ?? 'running'])).toEqual([['a', 'stopped'], ['b', 'running']]);
    expect(currentTown({ TOWN: 't2' }, compiled).estates).toHaveLength(2);
  });

  it('a town that is not compiled at all runs from its stored manifest — a new town is data', async () => {
    const kv = memKv({ [TOWN_KEYS.manifest]: town('fresh'), [TOWN_KEYS.estate('first')]: estate('first') });
    forgetTown('fresh');
    const t = await hydrateTown({ TOWN: 'fresh', TOWN_DATA: kv }, { compiled: {} });
    expect(t.town).toBe('fresh');
    expect(t.estates.map((e) => e.id)).toEqual(['first']);
  });

  it('an invalid store is ignored, the last good town stays, and the reason is kept', async () => {
    const compiled = { t3: town('t3', [estate('a')], 'live') };
    const kv = memKv({ [TOWN_KEYS.estate('bad')]: { id: 'bad', repo: 'r', home: 'not a url', edge: 'x', a2a: 'y', nameRoots: [] } });
    forgetTown('t3');
    const t = await hydrateTown({ TOWN: 't3', TOWN_DATA: kv }, { compiled });
    expect(t).toBe(compiled.t3);
    expect(townErrors('t3').join(' ')).toMatch(/bad/);
  });

  it('a stored manifest naming another town is refused', async () => {
    const kv = memKv({ [TOWN_KEYS.manifest]: town('other') });
    forgetTown('t4');
    await expect(hydrateTown({ TOWN: 't4', TOWN_DATA: kv }, { compiled: {} })).rejects.toThrow(/not "t4"/);
  });

  it('reads the store at most once a minute', async () => {
    const compiled = { t5: town('t5', [estate('a')], 'live') };
    const kv = memKv();
    forgetTown('t5');
    await hydrateTown({ TOWN: 't5', TOWN_DATA: kv }, { compiled, now: 0 });
    kv.data.set(TOWN_KEYS.estate('b'), JSON.stringify(estate('b')));
    expect((await hydrateTown({ TOWN: 't5', TOWN_DATA: kv }, { compiled, now: 30_000 })).estates).toHaveLength(1);
    expect((await hydrateTown({ TOWN: 't5', TOWN_DATA: kv }, { compiled, now: 61_000 })).estates).toHaveLength(2);
  });

  it('a write is checked against the town it would make: a duplicate lane owner is refused', async () => {
    const compiled = { t6: town('t6', [estate('a', { lanes: { 'x.example': 'w1' } })], 'live') };
    const kv = memKv();
    const env = { TOWN: 't6', TOWN_DATA: kv };
    expect(await checkEstateWrite(env, estate('b'), compiled)).toEqual([]);
    expect((await checkEstateWrite(env, estate('b', { lanes: { 'x.example': 'w2' } }), compiled)).join(' ')).toMatch(/lane|x\.example/i);
    expect((await estateNow(env, 'a', compiled))?.id).toBe('a');
    expect(await estateNow(env, 'nobody', compiled)).toBeNull();
  });

  it('composeTown needs a town from somewhere', () => {
    expect(() => composeTown(undefined, null, [])).toThrow(/no town/);
  });
});
