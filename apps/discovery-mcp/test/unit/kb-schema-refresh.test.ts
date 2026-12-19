// Fix-up 7 (regression R7-5) — `/kb/schema?fresh=1` reflects a completed indexing change. At 392d304 a refresh always
// rebuilt; fix-up 1 ignored it, so the old counts could be served for ten minutes. A refresh is now honoured at most
// once a minute per isolate (the P9-8 cost bound stays), and the answer states how stale it may be.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = { KB_STORE: 'graphdb', GRAPHDB_QUERY_URL: 'https://graphdb.invalid/repositories/kb' };
let count = 1;
let selects = 0;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-02T10:00:00Z'));
  count = 1; selects = 0;
  vi.stubGlobal('fetch', async (_u: unknown, init?: RequestInit) => {
    const b = String(init?.body);
    selects++;
    if (/COUNT\(\?s\)/.test(b)) return Response.json({ results: { bindings: [{ c: { type: 'uri', value: 'https://agenticprimitives.dev/ns/core#Agent' }, n: { value: String(count) } }] } });
    return Response.json({ results: { bindings: [] } });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function schema(path: string) {
  const app = (await import('../../src/index')).default;
  const res = await app.request(path, {}, env as never);
  return (await res.json()) as { ok: boolean; classes: Array<{ count: number }>; maxAgeSeconds: number };
}

describe('/kb/schema?fresh=1 (fix-up 7, regression R7-5)', () => {
  it('reflects a completed indexing change once the cached schema is a minute old', async () => {
    expect((await schema('/kb/schema')).classes[0]?.count).toBe(1);
    count = 2; // the indexer ran
    vi.setSystemTime(new Date('2026-12-02T10:01:01Z'));
    const fresh = await schema('/kb/schema?fresh=1');
    expect(fresh.classes[0]?.count).toBe(2);
    expect(fresh.maxAgeSeconds).toBe(60);
  });

  it('is rate-limited: a refresh within the minute is answered from the cache, and says so', async () => {
    await schema('/kb/schema');
    const before = selects;
    count = 2;
    vi.setSystemTime(new Date('2026-12-02T10:00:30Z'));
    const r = await schema('/kb/schema?fresh=1');
    expect(r.classes[0]?.count).toBe(1);
    expect(r.maxAgeSeconds).toBe(60);
    expect(selects).toBe(before); // no GraphDB round trip
  });

  it('without a refresh the cache stands for ten minutes, and the answer says so', async () => {
    await schema('/kb/schema');
    count = 2;
    vi.setSystemTime(new Date('2026-12-02T10:05:00Z'));
    const r = await schema('/kb/schema');
    expect(r.classes[0]?.count).toBe(1);
    expect(r.maxAgeSeconds).toBe(600);
  });
});
