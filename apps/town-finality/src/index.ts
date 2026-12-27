// town-finality: the town chain's verified head (see qbft.ts). One Durable Object per pinned deployment epoch holds
// the high-water mark and runs ONE verification at a time. A Worker in the town's account binds this service and
// calls `verifiedHead()`; anyone else reads `GET /v1/head`. The stored head is progress, not a record: wiped, the
// reader starts again from the operator's pinned checkpoint.
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { Checkpoint, TownFinality } from './adapter.js';
import { TownCheckpoint, profileOf, type Env } from './checkpoint-do.js';

export { TownCheckpoint };

const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'access-control-allow-origin': '*' };

export default class TownFinalityReader extends WorkerEntrypoint<Env> implements TownFinality {
  async #ask(path: string, body?: unknown): Promise<unknown> {
    const ns = this.env.CONTINUITY;
    const stub = ns.get(ns.idFromName(profileOf(this.env).deploymentEpoch));
    const response = await stub.fetch('https://checkpoint.internal' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? null) });
    return response.ok ? response.json() : null;
  }
  async verifiedHead(): Promise<Checkpoint | null> {
    try { return ((await this.#ask('/verified-head')) as Checkpoint | null) ?? null; } catch { return null; }
  }
  /** For the timer and the public route: one answer, and nothing kept going for later. */
  async #currentHead(): Promise<Checkpoint | null> {
    try { return ((await this.#ask('/current-head')) as Checkpoint | null) ?? null; } catch { return null; }
  }
  async sameLiveHead(point: Checkpoint): Promise<boolean> {
    try { return (await this.#ask('/same-live-head', point)) === true; } catch { return false; }
  }
  override async scheduled(): Promise<void> { await this.#currentHead(); }
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.search || (url.pathname !== '/v1/head' && url.pathname !== '/v1/profile' && url.pathname !== '/v1/status')) return Response.json({ error: 'not_found' }, { status: 404, headers });
    if (request.method !== 'GET') return Response.json({ error: 'method_not_allowed' }, { status: 405, headers: { ...headers, allow: 'GET' } });
    if (url.pathname === '/v1/profile') {
      // The pins, for anyone to compare with their own replay. All public.
      try { return Response.json({ profile: profileOf(this.env) }, { headers }); } catch { return Response.json({ profile: null }, { status: 503, headers }); }
    }
    if (url.pathname === '/v1/status') {
      // The stored height and the last refusal word, so an operator can tell "catching up" from "refusing".
      try { return Response.json({ status: await this.#ask('/status') }, { headers }); } catch { return Response.json({ status: null }, { status: 503, headers }); }
    }
    const head = await this.#currentHead();
    return Response.json({ head }, { status: head ? 200 : 503, headers: head ? headers : { ...headers, 'retry-after': '10' } });
  }
}
