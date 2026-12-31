import { describe, expect, it } from 'vitest';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { publicRefusal, publicTargets, rawTxTo } from '../src/public';

const NAMING = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const me = privateKeyToAccount(generatePrivateKey());

describe('without a token, writes go only to the contracts the town opened', () => {
  it('reads the `to` of every kind of signed transaction', async () => {
    const legacy = await me.signTransaction({ chainId: 7, nonce: 1, gasPrice: 0n, gas: 100000n, to: NAMING, data: '0x1234', type: 'legacy' });
    const eip2930 = await me.signTransaction({ chainId: 7, nonce: 1, gasPrice: 0n, gas: 100000n, to: NAMING, accessList: [], type: 'eip2930' });
    const eip1559 = await me.signTransaction({ chainId: 7, nonce: 300, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, gas: 100000n, to: OTHER, data: ('0x' + 'ab'.repeat(300)) as `0x${string}`, type: 'eip1559' });
    expect(rawTxTo(legacy)).toBe(NAMING);
    expect(rawTxTo(eip2930)).toBe(NAMING);
    expect(rawTxTo(eip1559)).toBe(OTHER);
    const create = await me.signTransaction({ chainId: 7, nonce: 1, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, gas: 100000n, data: '0x60', type: 'eip1559' });
    expect(rawTxTo(create)).toBeNull();
    expect(rawTxTo('0xzz')).toBeNull();
  });
  it('refuses a token-less write to anything else, and lets reads through', async () => {
    const t = publicTargets(` ${NAMING.toUpperCase().replace('0X', '0x')}, junk `);
    const to = (addr: `0x${string}`) => me.signTransaction({ chainId: 7, nonce: 1, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, gas: 100000n, to: addr, type: 'eip1559' });
    expect(publicRefusal([{ method: 'eth_sendRawTransaction', params: [await to(NAMING)] }], t)).toBeNull();
    expect(publicRefusal([{ method: 'eth_sendRawTransaction', params: [await to(OTHER)] }], t)).toMatch(/only to/);
    // The send that answers with its receipt is the same write: the same targets, the same refusal.
    expect(publicRefusal([{ method: 'eth_sendRawTransactionSync', params: [await to(NAMING)] }], t)).toBeNull();
    expect(publicRefusal([{ method: 'eth_sendRawTransactionSync', params: [await to(OTHER)] }], t)).toMatch(/only to/);
    expect(publicRefusal([{ method: 'eth_call', params: [] }, { method: 'eth_blockNumber' }], t)).toBeNull();
    expect(publicTargets(undefined).size).toBe(0);
  });
});
