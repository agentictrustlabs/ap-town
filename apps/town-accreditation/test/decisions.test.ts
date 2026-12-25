// The cache rules (spec 465 §6.2.2): one decision per question per final block, used until the earliest end,
// refreshed only while callers ask, one read in flight, a wait after a failed read.
import { describe, expect, it } from 'vitest';
import { Decisions, KEEP_WHILE_ASKED, READ_AHEAD, STOP_BEFORE_END, WAIT_AFTER_FAILURE, type DecisionStorage, type Heads, type Walked, type WalkPort } from '../src/decisions';
import type { AccreditationQuestion, BlockRef } from '../src/question';

const T = 1_800_000_000_000; // ms
const question: AccreditationQuestion = { issuer: 'eip155:200:0x00000000000000000000000000000000000000a1', accreditation: { uid: ('0x' + '11'.repeat(32)) as `0x${string}`, chainId: 200 }, credentialType: 'urn:ap:EstateMembership', typeDefinition: ('0x' + '22'.repeat(32)) as `0x${string}`, at: T / 1000, rootDigest: ('0x' + '33'.repeat(32)) as `0x${string}` };
const block = (n: number, timestamp: number): BlockRef => ({ chainId: 200, number: String(n), hash: ('0x' + n.toString(16).padStart(64, '0')) as `0x${string}`, stateRoot: ('0x' + 'ab'.repeat(32)) as `0x${string}`, timestamp, epoch: 'ep_00000000000000aa' });

function harness() {
  const kept = new Map<string, unknown>();
  const h = {
    now: T,
    head: block(1, T / 1000 - 5) as BlockRef | Error,
    walks: 0, headReads: 0, running: 0, most: 0,
    alarmAt: null as number | null,
    wiped: 0,
    /** What the next walk returns. */
    outcome: ((head: BlockRef, at: number): Walked => ({ result: { decision: 'accredited', path: [], root: { digest: question.rootDigest, issuer: 'eip155:200:0x0', governanceFramework: { uri: 'https://f.example', digest: question.rootDigest } } }, judgedAt: at, blocks: [head], ends: [head.timestamp + 300] })) as (head: BlockRef, at: number) => Walked,
    delay: 0,
    kept,
  };
  const storage: DecisionStorage = {
    get: async <V>(k: string) => structuredClone(kept.get(k)) as V | undefined,
    put: async (k, v) => { kept.set(k, structuredClone(v)); },
    deleteAll: async () => { kept.clear(); h.wiped++; },
    getAlarm: async () => h.alarmAt,
    setAlarm: async (at) => { h.alarmAt = at; },
  };
  const port: WalkPort = {
    heads: async (): Promise<Heads> => { h.headReads++; return new Map([[200, h.head]]); },
    walk: async (_q, heads, at) => {
      h.walks++; h.running++; h.most = Math.max(h.most, h.running);
      if (h.delay) await new Promise((r) => setTimeout(r, h.delay));
      h.running--;
      const head = heads.get(200);
      if (!head || head instanceof Error) return { result: { decision: 'indeterminate', path: [], reason: 'chain_unavailable' }, judgedAt: at, blocks: [], ends: [] };
      return h.outcome(head, at);
    },
  };
  const make = () => new Decisions(storage, port, () => h.now);
  /** A caller asks shortly before the alarm, then the alarm fires as the runtime fires it: at its time, once. */
  const fire = async (d: Decisions, asked = true) => {
    if (asked && h.alarmAt! - 1000 > h.now) { h.now = h.alarmAt! - 1000; await d.resolve(question); }
    h.now = Math.max(h.now, h.alarmAt!); h.alarmAt = null; await d.alarm();
  };
  return { h, make, fire, d: make() };
}

describe('one decision per question per final block', () => {
  it('reads once and answers every caller from the kept decision', async () => {
    const { h, d } = harness();
    const first = await d.resolve(question);
    expect(first.decision).toBe('accredited');
    expect(first.blocks).toEqual([h.head]);
    expect(first.freshUntil).toBe((h.head as BlockRef).timestamp + 300 - STOP_BEFORE_END / 1000);
    h.now += 60_000;
    expect(await d.resolve({ ...question, at: question.at + 60 })).toEqual(first);
    expect(h.walks).toBe(1);
    expect(h.headReads).toBe(1);
  });

  it('a refresh that finds the same final block does not walk again; a new block is one new walk', async () => {
    const { h, d, fire } = harness();
    await d.resolve(question);
    expect(h.alarmAt).toBe(((h.head as BlockRef).timestamp + 300) * 1000 - STOP_BEFORE_END - READ_AHEAD);
    await fire(d);
    expect(h.walks).toBe(1); // same block: the decision stands
    expect(h.headReads).toBe(2);
    h.head = block(2, h.now / 1000 - 2);
    await fire(d);
    expect(h.walks).toBe(2);
    const answer = await d.resolve(question);
    expect(answer.blocks).toEqual([h.head]);
    expect(h.walks).toBe(2);
  });

  it('is used until the earliest end: the block\'s age limit, a link\'s end or a list\'s end', async () => {
    for (const [name, ends] of [['block', (t: number) => [t + 300, t + 5000, t + 9000]], ['link', (t: number) => [t + 300, t + 100, t + 9000]], ['list', (t: number) => [t + 300, t + 5000, t + 40]]] as const) {
      const { h, d } = harness();
      const t = (h.head as BlockRef).timestamp;
      h.outcome = (head, at) => ({ result: { decision: 'accredited', path: [] }, judgedAt: at, blocks: [head], ends: ends(t) });
      const until = Math.min(...ends(t)) * 1000 - STOP_BEFORE_END;
      expect((await d.resolve(question)).freshUntil, name).toBe(until / 1000);
      h.now = until - 1;
      await d.resolve(question);
      expect(h.walks, name).toBe(1);
      h.now = until;
      await d.resolve(question);
      expect(h.walks, name).toBe(2);
    }
  });

  it('a decision already at its end answers this read and is not kept', async () => {
    const { h, d } = harness();
    h.outcome = (head, at) => ({ result: { decision: 'accredited', path: [] }, judgedAt: at, blocks: [head], ends: [h.now / 1000 + 10] });
    expect((await d.resolve(question)).decision).toBe('accredited');
    await d.resolve(question);
    expect(h.walks).toBe(2);
  });

  it('one read in flight: callers that need a read wait for the same one', async () => {
    const { h, d } = harness();
    h.delay = 15;
    const answers = await Promise.all([d.resolve(question), d.resolve(question), d.resolve(question), d.resolve(question)]);
    expect(h.walks).toBe(1);
    expect(h.most).toBe(1);
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
  });

  it('after a failed read, waits before reading again and repeats the failure to callers meanwhile', async () => {
    const { h, d, fire } = harness();
    h.head = new Error('no_verified_head');
    const failed = await d.resolve(question);
    expect(failed).toMatchObject({ decision: 'indeterminate', reason: 'chain_unavailable' });
    expect(h.walks).toBe(1);
    expect(h.alarmAt).toBe(h.now + WAIT_AFTER_FAILURE);
    h.head = block(3, h.now / 1000);
    h.now += WAIT_AFTER_FAILURE - 1;
    expect((await d.resolve(question)).decision).toBe('indeterminate');
    expect(h.walks).toBe(1);
    expect(h.kept.get('state')).not.toHaveProperty('kept');
    await fire(d); // the wait is over
    expect(h.walks).toBe(2);
    expect((await d.resolve(question)).decision).toBe('accredited');
    expect(h.walks).toBe(2);
  });

  it('a walk that throws is a failed read, never an answer', async () => {
    const { h, d } = harness();
    h.outcome = () => { throw new Error('the final block is no longer canonical'); };
    expect(await d.resolve(question)).toMatchObject({ decision: 'indeterminate', reason: 'chain_unreadable' });
    expect(h.kept.get('state')).not.toHaveProperty('kept');
  });

  it('a failed refresh does not end a decision still inside what it rests on, and does not outlive it', async () => {
    const { h, d, fire } = harness();
    const good = await d.resolve(question);
    const until = good.freshUntil! * 1000;
    h.now = h.alarmAt! - 1000;
    await d.resolve(question);
    h.head = new Error('no_verified_head');
    await fire(d); // read-ahead fails
    expect(h.walks).toBe(2);
    expect(h.alarmAt).toBe(h.now + WAIT_AFTER_FAILURE);
    expect((await d.resolve(question)).decision).toBe('accredited');
    h.now = until;
    expect((await d.resolve(question)).decision).toBe('indeterminate');
  });

  it('a refusal is a decision for its block, and the next block replaces it at once', async () => {
    const { h, d, fire } = harness();
    await d.resolve(question);
    h.now = h.alarmAt! - 1000;
    await d.resolve(question);
    h.head = block(2, h.now / 1000);
    h.outcome = (head, at) => ({ result: { decision: 'not_accredited', path: [], reason: 'revoked' }, judgedAt: at, blocks: [head], ends: [head.timestamp + 300] });
    await fire(d);
    expect(await d.resolve(question)).toMatchObject({ decision: 'not_accredited', reason: 'revoked' });
    expect(h.walks).toBe(2);
    await d.resolve(question);
    expect(h.walks).toBe(2);
  });

  it('stops when nobody has asked for 180 seconds, and the next question starts it again', async () => {
    const { h, d, fire } = harness();
    await d.resolve(question);
    // The read-ahead alarm falls later than 180 s after the one question: nobody is waiting.
    expect(h.alarmAt! - h.now).toBeGreaterThan(KEEP_WHILE_ASKED);
    await fire(d, false);
    expect(h.walks).toBe(1);
    expect(h.wiped).toBe(1);
    expect(h.alarmAt).toBeNull(); // no further alarm: nothing runs with nobody waiting
    expect(h.kept.size).toBe(0);
    h.head = block(9, h.now / 1000);
    expect((await d.resolve(question)).decision).toBe('accredited');
    expect(h.walks).toBe(2);
    expect(h.alarmAt).not.toBeNull();
  });

  it('keeps refreshing while callers ask', async () => {
    const { h, d, fire } = harness();
    await d.resolve(question);
    for (let i = 2; i < 6; i++) {
      h.now = h.alarmAt! - 1000;
      await d.resolve(question);
      h.head = block(i, h.alarmAt! / 1000 - 3);
      await fire(d);
      await d.resolve(question);
      expect(h.alarmAt).not.toBeNull();
    }
    expect(h.walks).toBe(5);
  });

  it('the storage is a cache: a restart reuses it, a wipe is one new read', async () => {
    const { h, make } = harness();
    await make().resolve(question);
    expect((await make().resolve(question)).decision).toBe('accredited');
    expect(h.walks).toBe(1);
    h.kept.clear();
    expect((await make().resolve(question)).decision).toBe('accredited');
    expect(h.walks).toBe(2);
  });

  it('never signs and stores nothing but the question, the decision and its blocks', async () => {
    const { h, d } = harness();
    await d.resolve(question);
    expect([...h.kept.keys()]).toEqual(['state']);
    expect(Object.keys(h.kept.get('state') as object).sort()).toEqual(['asked', 'kept', 'question']);
    expect((h.kept.get('state') as { question: AccreditationQuestion }).question.at).toBe(0);
  });
});
