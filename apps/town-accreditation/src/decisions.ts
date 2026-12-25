// ONE DECISION PER QUESTION PER FINALIZED BLOCK (spec 465 §6.2.2).
//
// The answer to "is this issuer accredited for this type under this root" is public and the same for every caller,
// so it is read once and kept. What is kept, and for how long:
//
//   key        the question without its time
//   kept       a decision the walk REACHED (accredited or not accredited), with the finalized blocks it read
//   until      the earliest end of anything the decision rests on (each block's age limit, each link's end, the
//              root's end, each status list's end, each status signer's end), less `STOP_BEFORE_END`
//   refresh    only while callers ask: an alarm reads ahead of `until`, and stops once nobody has asked for
//              `KEEP_WHILE_ASKED`. The next question starts it again.
//   one read   in flight; every caller that needs a read waits for the same one
//   a failure  (`indeterminate`) is never kept as a decision. It is repeated to callers for `WAIT_AFTER_FAILURE`
//              without another read, and it never replaces a kept decision that is still inside its `until`.
//
// A refresh that finds the same finalized blocks the kept decision read does not walk again: there is one decision
// per block. Nothing here signs, and nothing here is the record: the storage is a cache and a wipe is a rebuild.
import type { AccreditationResult } from '@agenticprimitives/issuer-trust';
import { questionKey, type AccreditationAnswer, type AccreditationQuestion, type BlockRef } from './question.js';

/** A decision stops answering this long before its end, so an answer is never used after what it rests on. */
export const STOP_BEFORE_END = 15_000;
/** The alarm reads this long before `until`, so a caller does not wait for the read. */
export const READ_AHEAD = 35_000;
/** The shortest time between two reads the alarm starts while the finalized block has not moved. */
export const KEEP_EVERY = 5_000;
/** After a read that reached no decision, wait before reading again (the K36 lesson: a retry every 5 s spends a
 *  rate limit and makes the failure permanent). */
export const WAIT_AFTER_FAILURE = 25_000;
/** A decision is kept current for this long after the last question. */
export const KEEP_WHILE_ASKED = 180_000;
/** `asked` is written to storage at most this often. */
const ASKED_WRITE_EVERY = 30_000;

/** The finalized block of each configured chain, or why it could not be read. */
export type Heads = ReadonlyMap<number, BlockRef | Error>;

export interface Walked {
  result: AccreditationResult;
  /** Unix seconds the path was judged at. */
  judgedAt: number;
  /** The finalized blocks the walk read. */
  blocks: BlockRef[];
  /** Unix seconds: every end the result rests on, the blocks' age limits included. */
  ends: number[];
}

export interface WalkPort {
  /** Never throws: a chain that cannot be read is an `Error` in the map. */
  heads(): Promise<Heads>;
  /** One walk over `heads`. A throw is a failed read. */
  walk(question: AccreditationQuestion, heads: Heads, at: number): Promise<Walked>;
}

export interface DecisionStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  deleteAll(): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}

interface Kept { answer: AccreditationAnswer; until: number; blocks: BlockRef[] }
interface State {
  question: AccreditationQuestion;
  kept?: Kept;
  failed?: { at: number; answer: AccreditationAnswer };
  asked: number;
}

const sameBlock = (a: BlockRef | Error | undefined, b: BlockRef) => !!a && !(a instanceof Error) && a.number === b.number && a.hash === b.hash && a.stateRoot === b.stateRoot && a.timestamp === b.timestamp && a.epoch === b.epoch;
const text = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

export class Decisions {
  #state?: State | null;
  #flight?: Promise<AccreditationAnswer>;
  #askedWritten = 0;

  constructor(private readonly storage: DecisionStorage, private readonly port: WalkPort, private readonly now: () => number = Date.now) {}

  async #load(): Promise<State | null> {
    if (this.#state === undefined) {
      this.#state = (await this.storage.get<State>('state')) ?? null;
      this.#askedWritten = this.#state?.asked ?? 0;
    }
    return this.#state;
  }
  async #save(state: State): Promise<void> {
    this.#state = state;
    this.#askedWritten = state.asked;
    await this.storage.put('state', state);
  }
  #usable(state: State | null): Kept | null {
    return state?.kept && this.now() < state.kept.until ? state.kept : null;
  }

  /** A caller's question. The question's own `at` is not used here: the service's clock judges. */
  async resolve(question: AccreditationQuestion): Promise<AccreditationAnswer> {
    const now = this.now();
    let state = await this.#load();
    if (!state || questionKey(state.question) !== questionKey(question)) {
      state = { question: { ...question, at: 0 }, asked: now };
      await this.#save(state);
    } else {
      state.asked = now;
      if (now - this.#askedWritten > ASKED_WRITE_EVERY) await this.#save(state);
    }
    const kept = this.#usable(state);
    const answer = kept ? kept.answer : await this.#read();
    await this.#arm();
    return answer;
  }

  /** One read in flight. Returns the answer callers get now. */
  #read(): Promise<AccreditationAnswer> {
    return (this.#flight ??= this.#decide().finally(() => { this.#flight = undefined; }));
  }

  async #decide(): Promise<AccreditationAnswer> {
    const state = (await this.#load())!;
    const started = this.now();
    if (state.failed && started - state.failed.at < WAIT_AFTER_FAILURE) return this.#usable(state)?.answer ?? state.failed.answer;
    let walked: Walked | null = null;
    let failure: AccreditationAnswer | null = null;
    try {
      const heads = await this.port.heads();
      const kept = this.#usable(state);
      if (kept && kept.blocks.length > 0 && kept.blocks.every((b) => sameBlock(heads.get(b.chainId), b))) return kept.answer;
      walked = await this.port.walk(state.question, heads, Math.floor(started / 1000));
    } catch (e) {
      failure = { decision: 'indeterminate', path: [], reason: 'chain_unreadable', detail: text(e) };
    }
    if (walked && walked.result.decision === 'indeterminate') failure = { ...walked.result, judgedAt: walked.judgedAt, blocks: walked.blocks };
    const now = this.now();
    if (failure || !walked) {
      state.failed = { at: now, answer: failure! };
      await this.#save(state);
      // A read that failed never ends a decision that is still inside what it rests on.
      return this.#usable(state)?.answer ?? failure!;
    }
    const end = walked.ends.length ? Math.min(...walked.ends) : 0;
    const until = end * 1000 - STOP_BEFORE_END;
    const answer: AccreditationAnswer = { ...walked.result, judgedAt: walked.judgedAt, blocks: walked.blocks, freshUntil: Math.floor(until / 1000) };
    delete state.failed;
    if (!Number.isFinite(until) || walked.blocks.length === 0 || until <= now) {
      // Nothing to keep: the decision is already at its end. It is still the answer to this read.
      delete state.kept;
      await this.#save(state);
      return answer;
    }
    state.kept = { answer, until, blocks: walked.blocks };
    await this.#save(state);
    return answer;
  }

  async #arm(): Promise<void> {
    if ((await this.storage.getAlarm()) === null) await this.storage.setAlarm(this.#next());
  }
  #next(): number {
    const now = this.now();
    const state = this.#state;
    if (state?.failed && now - state.failed.at < WAIT_AFTER_FAILURE) return state.failed.at + WAIT_AFTER_FAILURE;
    const kept = this.#usable(state ?? null);
    return kept ? Math.max(now + KEEP_EVERY, kept.until - READ_AHEAD) : now + KEEP_EVERY;
  }

  /** The read-ahead. It runs only while callers ask. */
  async alarm(): Promise<void> {
    const state = await this.#load();
    if (!state) return;
    const now = this.now();
    if (now - state.asked > KEEP_WHILE_ASKED) {
      // Nobody is asking: stop, and drop the cache. The next question rebuilds it.
      this.#state = null;
      await this.storage.deleteAll();
      return;
    }
    const kept = this.#usable(state);
    if (!kept || now >= kept.until - READ_AHEAD) await this.#read().catch(() => undefined);
    await this.storage.setAlarm(this.#next());
  }
}
