import { describe, expect, it } from 'vitest';
import { SYNC, SYNC_TIMEOUT_CODE, sendAndWait } from '../src/sync';
import type { Rpc } from '../src/config';

const json = (o: unknown) => new Response(JSON.stringify(o));
type Out = { result?: unknown; error: { code: number; message: string; data?: unknown } };
const body: Rpc = { jsonrpc: '2.0', id: 7, method: 'eth_sendRawTransactionSync', params: ['0xf86b'] };
const clock = () => { let t = 0; return { now: () => t, sleep: async (ms: number) => { t += ms; } }; };

describe('eth_sendRawTransactionSync, answered by the gateway', () => {
  it('sends the plain write, asks for the receipt until it is there, and answers with it under the caller\'s id', async () => {
    const seen: Rpc[] = []; let looks = 0;
    const forward = async (b: Rpc) => { seen.push(b); if (b.method === 'eth_sendRawTransaction') return json({ id: 7, result: '0xabc' }); return json({ id: 7, result: ++looks < 3 ? null : { status: '0x1', transactionHash: '0xabc' } }); };
    const r = await (await sendAndWait(body, forward, clock())).json() as Out;
    expect(r).toEqual({ jsonrpc: '2.0', id: 7, result: { status: '0x1', transactionHash: '0xabc' } });
    expect(seen.map((b) => b.method)).toEqual(['eth_sendRawTransaction', 'eth_getTransactionReceipt', 'eth_getTransactionReceipt', 'eth_getTransactionReceipt']);
    expect(seen[0]!.params).toEqual(['0xf86b']);
    expect(seen[1]!.params).toEqual(['0xabc']);
  });
  it('hands back the chain\'s refusal and asks for no receipt', async () => {
    const seen: string[] = [];
    const r = await (await sendAndWait(body, async (b) => { seen.push(b.method); return json({ id: 7, error: { code: -32000, message: 'Nonce too low' } }); }, clock())).json() as Out;
    expect(r.error).toEqual({ code: -32000, message: 'Nonce too low' });
    expect(seen).toEqual(['eth_sendRawTransaction']);
  });
  it('stops at the wait with the hash, so the caller can ask later; never more looks than a Worker may make', async () => {
    let looks = 0;
    const forward = async (b: Rpc) => b.method === 'eth_sendRawTransaction' ? json({ result: '0xabc' }) : (looks++, json({ result: null }));
    const r = await (await sendAndWait(body, forward, clock())).json() as Out;
    expect(r.error.code).toBe(SYNC_TIMEOUT_CODE);
    expect(r.error.data).toBe('0xabc');
    expect(looks).toBeLessThanOrEqual(SYNC.maxLooks);
    looks = 0;
    await sendAndWait({ ...body, params: ['0xf86b', 600] }, forward, clock());
    expect(looks).toBe(5);
    looks = 0;
    await sendAndWait({ ...body, params: ['0xf86b', 9e9] }, forward, clock());
    expect(looks).toBeLessThanOrEqual(SYNC.maxLooks);
  });
  it('refuses a call with no transaction', async () => {
    const r = await (await sendAndWait({ ...body, params: [] }, async () => json({}), clock())).json() as Out;
    expect(r.error.code).toBe(-32602);
  });
});
