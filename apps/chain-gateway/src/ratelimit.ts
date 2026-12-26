// One app's token bucket. Memory only: a full budget refills in two seconds at one call a second or more, and in at
// most 1/rps below that, which is less than the time an idle object stays in memory. So a dropped bucket and a
// refilled one are the same, and a call does not wait for a disk write (Ring 0 spec 466 L19).
export class RateLimiter {
  #kept = new Map<'r' | 'w', { tokens: number; ts: number }>();
  constructor(_state: DurableObjectState) {}
  async fetch(req: Request): Promise<Response> {
    const { reads, writes, readRps, writeRps } = await req.json() as { reads: number; writes: number; readRps: number; writeRps: number };
    const now = Date.now();
    const take = (kind: 'r' | 'w', want: number, rps: number) => {
      if (want <= 0) return { ok: true };
      // A token with no budget for this kind may not use it at all — a refusal, not a wait (there is no retry time).
      if (rps <= 0) return { ok: false, denied: kind === 'w' ? 'writes' : 'reads' };
      const cap = Math.max(rps * 2, 1);
      const s = this.#kept.get(kind) ?? { tokens: cap, ts: now };
      const refilled = Math.min(cap, s.tokens + ((now - s.ts) / 1000) * rps);
      if (refilled < want) return { ok: false, retryAfter: Math.ceil((want - refilled) / rps) };
      this.#kept.set(kind, { tokens: refilled - want, ts: now });
      return { ok: true };
    };
    const r = take('r', reads, readRps); if (!r.ok) return Response.json(r);
    return Response.json(take('w', writes, writeRps));
  }
}

const REGIONS = ['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'oc', 'afr', 'me'] as const;
/**
 * The app's bucket. An object stays where it was first called, so an app whose first call came from Europe had its
 * bucket there, and each of its calls crossed the ocean to it. `CHAIN_REGION` puts the bucket near the chain. The
 * region is in the name, because an object that exists is never moved. Unset: as before.
 */
export function bucketOf<T>(ns: { idFromName(name: string): DurableObjectId; get(id: DurableObjectId, o?: { locationHint?: DurableObjectLocationHint }): T }, app: string, region?: string): T {
  const near = REGIONS.find((r) => r === region);
  if (region && !near) throw new Error('CHAIN_REGION is not a Durable Object location hint');
  return near ? ns.get(ns.idFromName(`${app}@${near}`), { locationHint: near }) : ns.get(ns.idFromName(app));
}

/** A token row, kept in this isolate for ten seconds so a burst of calls looks it up once. An unknown token is never kept. */
export const TOKEN_KEPT_MS = 10_000;
const rows = new Map<string, { row: unknown; at: number }>();
export async function tokenRow<T>(tokens: Pick<KVNamespace, 'get'>, key: string, now = Date.now()): Promise<T | null> {
  const kept = rows.get(key);
  if (kept && now - kept.at < TOKEN_KEPT_MS) return kept.row as T;
  const row = await tokens.get(key, 'json') as T | null;
  if (row === null) { rows.delete(key); return null; }
  if (rows.size >= 500) rows.clear();
  rows.set(key, { row, at: now });
  return row;
}
