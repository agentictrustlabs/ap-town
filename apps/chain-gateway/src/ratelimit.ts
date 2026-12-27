// One app's token bucket. Memory only: a full budget refills in two seconds at one call a second or more, and in at
// most 1/rps below that, which is less than the time an idle object stays in memory. So a dropped bucket and a
// refilled one are the same, and a call does not wait for a disk write (Ring 0 spec 466 L19).
export class RateLimiter {
  #kept = new Map<'r' | 'w', { tokens: number; ts: number }>();
  constructor(_state: DurableObjectState) {}
  async fetch(req: Request): Promise<Response> {
    const { reads, writes, readRps, writeRps, lease = 0 } = await req.json() as { reads: number; writes: number; readRps: number; writeRps: number; lease?: number };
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
    const w = take('w', writes, writeRps); if (!w.ok || !(lease > 0)) return Response.json(w);
    // Reads paid for now and used in the next moment by the isolate that asked. Never more than half of what is left, so
    // one isolate cannot empty the budget for the others.
    const left = this.#kept.get('r')?.tokens ?? Math.max(readRps * 2, 1);
    const leased = Math.min(Math.floor(lease), Math.floor(left / 2));
    return Response.json(leased > 0 && take('r', leased, readRps).ok ? { ok: true, leased } : { ok: true });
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

/**
 * READS PAID IN ADVANCE. The budget is one object, a trip away, and asking it before every question cost more than the
 * chain did. So an isolate that is reading takes a few more reads with the ones it needs and spends those first. They
 * are debited when taken and lost if unused, so an app is never given more than its budget; they are held for as long
 * as a full budget takes to refill. A write is always asked for.
 */
export const LEASE_READS = 20;
export const LEASE_MS = 2_000;
const leases = new Map<string, { left: number; until: number }>();
export function spendLease(key: string, reads: number, now = Date.now()): boolean {
  const l = leases.get(key);
  if (!l) return false;
  if (l.until <= now) { leases.delete(key); return false; }
  if (l.left < reads) return false;
  l.left -= reads;
  return true;
}
export function keepLease(key: string, leased: unknown, now = Date.now()): void {
  if (typeof leased !== 'number' || !Number.isSafeInteger(leased) || leased <= 0) return;
  if (leases.size >= 500) leases.clear();
  leases.set(key, { left: leased, until: now + LEASE_MS });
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
