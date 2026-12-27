// The one holder of the verified head. One verification in flight at a time; everyone asking meanwhile gets its answer.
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

/**
 * How long one verified head answers the question again (Ring 0 spec 466): one block period of the chain. The answer
 * is always a head this holder has itself verified, and is still held to the profile's freshness rule when it is
 * given. A caller can see a head at most this much older than a new verification would show, which is less than the
 * time a block takes to be sealed. Memory only: nothing is stored, a restart verifies again, a refusal is never kept.
 */
export const HEAD_KEPT_MS = 2_000;
/**
 * READY BEFORE IT IS ASKED FOR (Ring 0 spec 466 L47; ap-federation's Commons reader does the same). One issuance asks
 * for the head about eight times in a row, and each new verification is 0.3 to 1.2 s its caller waits for. So while
 * someone is asking, the next verification starts by itself this long after the last one began, and goes on until
 * nobody has asked for `HEAD_ASKED_MS`. With nobody asking nothing runs. Every head given is still one this holder
 * verified itself, no older than `HEAD_KEPT_MS`, and held to the profile's freshness rule as it is given.
 */
export const HEAD_AHEAD_MS = 800;
export const HEAD_ASKED_MS = 15_000;
/** How long one question may go on catching up. An object that blocks for thirty seconds is reset by the platform. */
export const CATCH_UP_MS = 15_000;

/** The serialized checkpoint logic, apart from the runtime so it can be tested. */
export class CheckpointHolder {
  #tail: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly verifier: QbftVerifier,
    private readonly read: () => HeaderReader,
    private readonly storage: { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> },
    private readonly clock: () => number = () => Math.floor(Date.now() / 1000),
    private readonly ms: () => number = () => Date.now(),
  ) {}
  #asking: Promise<Checkpoint | null> | null = null;
  #kept: { point: Checkpoint; at: number } | null = null;
  #alone<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(work, work);
    this.#tail = run.catch(() => undefined);
    return run;
  }
  #asked = -Infinity;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** For a decision. Keeps the head current for the next one. */
  async wanted(): Promise<Checkpoint | null> {
    this.#asked = this.ms();
    const head = await this.verifiedHead();
    this.#ahead();
    return head;
  }
  #ahead(): void {
    if (this.#timer !== undefined || this.ms() - this.#asked >= HEAD_ASKED_MS) return;
    const wait = Math.max(0, (this.#kept?.at ?? this.ms()) + HEAD_AHEAD_MS - this.ms());
    this.#timer = setTimeout(() => {
      void this.#fresh().catch(() => null).finally(() => { this.#timer = undefined; this.#ahead(); });
    }, wait);
  }
  /** One verification, shared by everyone who asks while it runs. */
  #fresh(): Promise<Checkpoint | null> {
    return (this.#asking ??= this.#verify().finally(() => { this.#asking = null; }));
  }
  /** One answer. Starts nothing for later. */
  verifiedHead(): Promise<Checkpoint | null> {
    const kept = this.#kept;
    const age = kept ? this.ms() - kept.at : -1;
    if (kept && age >= 0 && age < HEAD_KEPT_MS) {
      try { this.verifier.requireFresh(kept.point, this.clock()); return Promise.resolve(kept.point); } catch { this.#kept = null; }
    }
    return this.#fresh();
  }
  /** The age of a kept head counts from the START of its verification: that is when the chain was asked. */
  async #verify(): Promise<Checkpoint | null> {
    let at = 0;
    const point = await this.#advance(() => { at = this.ms(); });
    this.#kept = point ? { point, at } : null;
    return point;
  }
  #advance(begun: () => void): Promise<Checkpoint | null> {
    return this.#alone(async () => {
      begun();
      try {
        // A pass that is still behind gives no head. The next pass follows at once, instead of the caller coming back.
        for (const until = this.ms() + CATCH_UP_MS; ;) {
          const head = await this.verifier.advance(this.read(), {
            load: () => this.storage.get<Checkpoint>('head'),
            save: (p) => this.storage.put('head', p),
          }, this.clock);
          if (head || this.ms() >= until) return head;
        }
      } catch (e) {
        // Keep only a fixed word: an error's text may describe the request or carry the reader address.
        const word = e instanceof Error && /^[a-z][a-z0-9_]{2,47}$/.test(e.message) ? e.message : 'error';
        await this.storage.put('last-refusal', { word, at: this.clock() }).catch(() => undefined);
        return null;
      }
    });
  }
  /** For operators: the stored point's height and the last refusal word. Public values only. */
  async status(): Promise<{ height: number | null; refusal: { word: string; at: number } | null }> {
    const head = await this.storage.get<Checkpoint>('head');
    return { height: head?.height ?? null, refusal: (await this.storage.get<{ word: string; at: number }>('last-refusal')) ?? null };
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
      if (path === '/verified-head') return Response.json(await this.#get().wanted());
      if (path === '/current-head') return Response.json(await this.#get().verifiedHead());
      if (path === '/status') return Response.json(await this.#get().status());
      if (path === '/same-live-head') return Response.json(await this.#get().sameLiveHead((await request.json()) as Checkpoint));
      return new Response(null, { status: 404 });
    } catch {
      return Response.json(null);
    }
  }
}
