import { describe, expect, it } from 'vitest';
import { RateLimiter, bucketOf, keepLease, spendLease, tokenRow, LEASE_MS, TOKEN_KEPT_MS } from '../src/ratelimit';

const limiter = () => {
  const m = new Map<string, unknown>();
  const state = { storage: { get: async (k: string) => m.get(k), put: async (k: string, v: unknown) => { m.set(k, v); } } };
  return new RateLimiter(state as never);
};
const take = (rl: RateLimiter, body: object) => rl.fetch(new Request('https://rl/take', { method: 'POST', body: JSON.stringify(body) })).then((r) => r.json());

describe('RateLimiter', () => {
  it('a read-only token is REFUSED a write, with no retry time', async () => {
    expect(await take(limiter(), { reads: 0, writes: 1, readRps: 5, writeRps: 0 })).toEqual({ ok: false, denied: 'writes' });
  });
  it('a budgeted kind waits with a finite retry time', async () => {
    const rl = limiter();
    for (let i = 0; i < 2; i++) expect(await take(rl, { reads: 1, writes: 0, readRps: 1, writeRps: 0 })).toEqual({ ok: true });
    const r = await take(rl, { reads: 1, writes: 0, readRps: 1, writeRps: 0 }) as { ok: boolean; retryAfter: number };
    expect(r.ok).toBe(false);
    expect(Number.isFinite(r.retryAfter)).toBe(true);
  });
});

describe('the bucket near the chain', () => {
  const ns = { idFromName: (n: string) => n as unknown as DurableObjectId, get: (id: DurableObjectId, o?: object) => ({ id, o }) };
  it('has the region in its name, and stays as before without one', () => {
    expect(bucketOf(ns, 'app', 'wnam')).toEqual({ id: 'app@wnam', o: { locationHint: 'wnam' } });
    expect(bucketOf(ns, 'app')).toEqual({ id: 'app', o: undefined });
    expect(() => bucketOf(ns, 'app', 'mars')).toThrow(/location hint/);
  });
});

describe('a kept token row', () => {
  it('is looked up once in ten seconds, and an unknown token every time', async () => {
    const asked: string[] = [];
    const kv = (row: object | null) => ({ get: async (k: string) => { asked.push(k); return row; } }) as never;
    expect(await tokenRow(kv({ app: 'a' }), 't:known', 0)).toEqual({ app: 'a' });
    expect(await tokenRow(kv(null), 't:known', TOKEN_KEPT_MS - 1)).toEqual({ app: 'a' });
    expect(await tokenRow(kv(null), 't:known', TOKEN_KEPT_MS)).toBeNull(); // revoked: refused within ten seconds
    expect(await tokenRow(kv(null), 't:none', 0)).toBeNull();
    expect(await tokenRow(kv(null), 't:none', 1)).toBeNull();
    expect(asked).toEqual(['t:known', 't:known', 't:none', 't:none']);
  });
});

describe('reads paid in advance (Ring 0 spec 466 L37)', () => {
  it('come out of the budget, and one caller never takes more than half of what is left', async () => {
    const rl = new RateLimiter({} as never);
    const body = { reads: 1, writes: 0, readRps: 10, writeRps: 0 }; // a budget of 20
    const first = await take(rl, { ...body, lease: 20 }) as { leased: number };
    expect(first).toEqual({ ok: true, leased: 9 });
    const second = await take(rl, { ...body, lease: 20 }) as { leased: number };
    expect(second.leased).toBeLessThanOrEqual(5);
    let given = 2 + first.leased + second.leased;
    while ((await take(rl, body) as { ok: boolean }).ok) given++;
    expect(given).toBeLessThanOrEqual(21); // 20, and what refilled while this ran
    expect((await take(rl, { ...body, lease: 20 }) as { ok: boolean }).ok).toBe(false);
  });
  it('are spent once, for a moment, by the app that took them', () => {
    keepLease('a', 3, 1_000);
    expect(spendLease('b', 1, 1_000)).toBe(false);
    expect([spendLease('a', 2, 1_000), spendLease('a', 2, 1_000), spendLease('a', 1, 1_000), spendLease('a', 1, 1_000)]).toEqual([true, false, true, false]);
    keepLease('a', 3, 1_000);
    expect(spendLease('a', 1, 1_000 + LEASE_MS)).toBe(false);
    keepLease('a', -1, 1_000); keepLease('a', undefined, 1_000);
    expect(spendLease('a', 1, 1_000)).toBe(false);
  });
});
