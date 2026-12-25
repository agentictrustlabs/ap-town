// The one holder of the verified head. Every call runs alone, in order: one verification in flight.
import type { Checkpoint } from './adapter.js';
import { parseProfile, qbftVerifier, type HeaderReader, type QbftProfile, type QbftVerifier } from './qbft.js';
import { headerReader } from './reader.js';

export interface Env {
  /** JSON: the pinned `QbftProfile`. Public values. */
  FINALITY_PROFILE: string;
  /** SECRET: the chain's reader address, with this Worker's own read-only app token. */
  RPC_URL: string;
  CONTINUITY: DurableObjectNamespace;
}

export function profileOf(env: Pick<Env, 'FINALITY_PROFILE'>): QbftProfile {
  return parseProfile(JSON.parse(env.FINALITY_PROFILE));
}

/** The serialized checkpoint logic, apart from the runtime so it can be tested. */
export class CheckpointHolder {
  #tail: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly verifier: QbftVerifier,
    private readonly read: () => HeaderReader,
    private readonly storage: { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> },
    private readonly clock: () => number = () => Math.floor(Date.now() / 1000),
  ) {}
  #alone<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(work, work);
    this.#tail = run.catch(() => undefined);
    return run;
  }
  verifiedHead(): Promise<Checkpoint | null> {
    return this.#alone(async () => {
      try {
        return await this.verifier.advance(this.read(), {
          load: () => this.storage.get<Checkpoint>('head'),
          save: (p) => this.storage.put('head', p),
        }, this.clock);
      } catch { return null; } // no diagnostics: an error may describe the request
    });
  }
  sameLiveHead(point: Checkpoint): Promise<boolean> {
    return this.#alone(async () => {
      try { return await this.verifier.sameLiveHead(this.read(), await this.storage.get<Checkpoint>('head'), point, this.clock); } catch { return false; }
    });
  }
}

export class TownCheckpoint {
  #holder?: CheckpointHolder;
  constructor(private readonly state: DurableObjectState, private readonly env: Env) {}
  #get(): CheckpointHolder {
    return (this.#holder ??= new CheckpointHolder(qbftVerifier(profileOf(this.env)), () => headerReader(this.env.RPC_URL), this.state.storage));
  }
  async fetch(request: Request): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      if (path === '/verified-head') return Response.json(await this.#get().verifiedHead());
      if (path === '/same-live-head') return Response.json(await this.#get().sameLiveHead((await request.json()) as Checkpoint));
      return new Response(null, { status: 404 });
    } catch {
      return Response.json(null);
    }
  }
}
