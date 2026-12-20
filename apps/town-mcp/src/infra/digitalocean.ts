// DIGITALOCEAN — spec 437 §4, for a town whose chain runs on a server of its own there (AP Studio's towns). Every five
// minutes each declared droplet's status; daily, each droplet's cost for the rolling window, DERIVED from its size's
// hourly price (a droplet bills by the hour up to its monthly cap), and the account's month-to-date as DigitalOcean
// itself reports it. Read-only token (I7): scopes droplet:read and billing:read are all it needs.
import type { CostMonthV1, CostSampleV1, InfraSampleV1 } from '@ap-town/town-model';
import { type FetchLike, failedCost, failedInfra, infraSample, microUsd, readJson } from './common';

export interface DigitalOceanCfg { token: string }
export const DO_API = 'https://api.digitalocean.com';

interface Droplet { id: number; name?: string; status?: string; created_at?: string; size?: { slug?: string; price_hourly?: number; price_monthly?: number; vcpus?: number; memory?: number; disk?: number } }
const statusOf = (s: string | undefined): InfraSampleV1['status'] => (s === 'active' ? 'up' : s === 'off' || s === 'archive' ? 'down' : s ? 'degraded' : 'unknown');
const auth = (cfg: DigitalOceanCfg) => ({ headers: { authorization: `Bearer ${cfg.token}` } });

async function droplet(cfg: DigitalOceanCfg, id: number, fetchImpl: FetchLike) {
  return readJson<{ droplet?: Droplet }>(fetchImpl, `${DO_API}/v2/droplets/${id}`, auth(cfg));
}

/** One sample per droplet: is it running, and how big it is. */
export async function collectDropletStatus(cfg: DigitalOceanCfg, droplets: Array<{ id: number; label: string }>, fetchImpl: FetchLike, at: string): Promise<InfraSampleV1[]> {
  return Promise.all(droplets.map(async (d) => {
    const r = await droplet(cfg, d.id, fetchImpl);
    if (!r.ok || !r.data.droplet) return failedInfra('digitalocean', 'digitalocean', d.label, 'vm', 'live', r.ok ? 'no such droplet' : r.error, at);
    const x = r.data.droplet;
    return infraSample({ platform: 'digitalocean', account: 'digitalocean', resource: d.label, kind: 'vm', at, asOf: at, lagClass: 'live', status: statusOf(x.status),
      metrics: { vcpus: x.size?.vcpus ?? null, memoryMb: x.size?.memory ?? null, diskGb: x.size?.disk ?? null, priceMonthlyUsd: x.size?.price_monthly ?? null } });
  }));
}

/** A droplet's cost for one day: its hourly price for the hours it existed that day, the month's cap shared out by day. */
export function dropletDayMicroUsd(d: Droplet, day: string): number {
  const hourly = d.size?.price_hourly ?? 0; const monthly = d.size?.price_monthly ?? Infinity;
  const start = Date.parse(`${day}T00:00:00Z`); const end = start + 86_400_000;
  const created = d.created_at ? Date.parse(d.created_at) : start;
  const hours = Math.max(0, Math.ceil((end - Math.max(start, created)) / 3_600_000));
  const dim = new Date(Date.UTC(new Date(start).getUTCFullYear(), new Date(start).getUTCMonth() + 1, 0)).getUTCDate();
  return microUsd(Math.min(hours * hourly, monthly / dim));
}

/** Daily: each droplet's derived cost per day of the window, and the month-to-date DigitalOcean bills. */
export async function collectDigitalOceanCost(cfg: DigitalOceanCfg, droplets: Array<{ id: number; label: string }>, days: string[], fetchImpl: FetchLike, at: string): Promise<{ costs: CostSampleV1[]; months: CostMonthV1[] }> {
  const costs: CostSampleV1[] = [];
  for (const d of droplets) {
    const r = await droplet(cfg, d.id, fetchImpl);
    if (!r.ok || !r.data.droplet) { costs.push(failedCost('digitalocean', 'digitalocean', days.at(-1)!, d.label, 'derived', r.ok ? 'no such droplet' : r.error, at)); continue; }
    for (const day of days) costs.push({ type: 'ap.cost-sample.v1', platform: 'digitalocean', account: 'digitalocean', day, resource: d.label, amountMicroUsd: dropletDayMicroUsd(r.data.droplet, day), basis: 'derived', asOf: at, complete: true, ok: true });
  }
  const months: CostMonthV1[] = [];
  const b = await readJson<{ month_to_date_usage?: string; generated_at?: string }>(fetchImpl, `${DO_API}/v2/customers/my/balance`, auth(cfg));
  const month = at.slice(0, 7);
  // The account's whole month so far, as DigitalOcean bills it (every droplet on the account, not only the town's).
  const base = { type: 'ap.cost-month.v1' as const, platform: 'digitalocean' as const, account: 'digitalocean', month, basis: 'billed' as const, byService: [], byScope: [], toDate: true, throughDay: at.slice(0, 10) };
  if (b.ok && b.data.month_to_date_usage !== undefined) months.push({ ...base, amountMicroUsd: microUsd(Number(b.data.month_to_date_usage)), asOf: b.data.generated_at ?? at, ok: true });
  else months.push({ ...base, amountMicroUsd: 0, asOf: at, ok: false, error: b.ok ? 'no month_to_date_usage' : b.error });
  return { costs, months };
}
