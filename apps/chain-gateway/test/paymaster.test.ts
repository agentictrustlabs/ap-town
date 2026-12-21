import { describe, expect, it } from 'vitest';
import { concat, encodeAbiParameters, hashMessage, keccak256, recoverAddress, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { answerPaymaster, isPaymasterMethod, MAX_PM_VERIFICATION_GAS, MAX_VALIDITY_S, MIN_VALIDITY_S, paymasterConfig, paymasterHash, RefusedError, VALIDITY_S, validityOf, type UserOpV07 } from '../src/paymaster';

const PAYMASTER = '0x5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d' as Hex;
const ENTRY_POINT = '0x7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e' as Hex;
const CHAIN = 777001;
const signer = privateKeyToAccount(generatePrivateKey());
const cfg = { paymaster: PAYMASTER, entryPoint: ENTRY_POINT, chainId: CHAIN, akcs: { baseUrl: 'https://kms.example', tenantId: 't', keyId: 'k', token: 'x' } };
const op: UserOpV07 = {
  sender: '0x1111111111111111111111111111111111111111', nonce: '0x5', factory: '0x2222222222222222222222222222222222222222', factoryData: '0xabcd',
  callData: '0x1234', callGasLimit: '0x30d40', verificationGasLimit: '0x61a80', preVerificationGas: '0xc350', maxFeePerGas: '0x0', maxPriorityFeePerGas: '0x0',
};
const NOW = 1_800_000_000;

describe('the town paymaster signer (ERC-7677)', () => {
  it('is configured only with every setting, and says which are missing', () => {
    expect(paymasterConfig({})).toMatch(/unset: PAYMASTER, ENTRY_POINT, CHAIN_ID, AKCS_BASE_URL, AKCS_TENANT_ID, AKCS_PAYMASTER_KEY_ID, AKCS_TOKEN/);
    const full = { PAYMASTER, ENTRY_POINT, CHAIN_ID: String(CHAIN), AKCS_BASE_URL: 'https://kms.example', AKCS_TENANT_ID: 't', AKCS_PAYMASTER_KEY_ID: 'k', AKCS_TOKEN: 'x' };
    expect(paymasterConfig(full)).toMatchObject({ paymaster: PAYMASTER, chainId: CHAIN });
    expect(paymasterConfig({ ...full, AKCS_BASE_URL: 'http://kms.example' })).toMatch(/https/);
    expect(isPaymasterMethod('pm_getPaymasterData')).toBe(true);
    expect(isPaymasterMethod('eth_call')).toBe(false);
  });

  it('mirrors SmartAgentPaymaster.getHash (generation 5: the paymaster gas limits are signed)', () => {
    const h = paymasterHash({ op, pmVerificationGas: 50_000n, pmPostOpGas: 0n, chainId: CHAIN, paymaster: PAYMASTER, entryPoint: ENTRY_POINT, validUntil: 10, validAfter: 0 });
    const word = (hi: bigint, lo: bigint) => ('0x' + ((hi << 128n) | lo).toString(16).padStart(64, '0')) as Hex;
    const expected = keccak256(encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' }, { type: 'uint48' }, { type: 'uint48' }],
      [op.sender, 5n, keccak256(concat([op.factory!, op.factoryData!])), keccak256(op.callData), word(400_000n, 200_000n), word(50_000n, 0n), 50_000n, word(0n, 0n), BigInt(CHAIN), PAYMASTER, ENTRY_POINT, 10, 0],
    ));
    expect(h).toBe(expected);
    // No factory: an empty initCode.
    const deployed = paymasterHash({ op: { ...op, factory: null, factoryData: null }, pmVerificationGas: 50_000n, pmPostOpGas: 0n, chainId: CHAIN, paymaster: PAYMASTER, entryPoint: ENTRY_POINT, validUntil: 10, validAfter: 0 });
    expect(deployed).not.toBe(h);
  });

  it('signs the EIP-191 wrap of that hash, which recovers to the verifying signer', async () => {
    const r = await answerPaymaster('pm_getPaymasterData', [op, ENTRY_POINT, '0x' + CHAIN.toString(16), {}], cfg, signer, NOW);
    expect(r.paymaster).toBe(PAYMASTER);
    expect(r.paymasterVerificationGasLimit).toBe('0xc350');
    expect(r.paymasterPostOpGasLimit).toBe('0x0');
    const data = r.paymasterData as string;
    expect(data.length).toBe(2 + 2 * (6 + 6 + 65));
    const validUntil = Number.parseInt(data.slice(2, 14), 16);
    const validAfter = Number.parseInt(data.slice(14, 26), 16);
    expect(validUntil).toBe(NOW + VALIDITY_S);
    expect(validAfter).toBe(0);
    const hash = paymasterHash({ op, pmVerificationGas: 50_000n, pmPostOpGas: 0n, chainId: CHAIN, paymaster: PAYMASTER, entryPoint: ENTRY_POINT, validUntil, validAfter });
    const recovered = await recoverAddress({ hash: hashMessage({ raw: hash }), signature: ('0x' + data.slice(26)) as Hex });
    expect(recovered).toBe(signer.address);
  });

  it('a stub signs nothing and says it is not final', async () => {
    let signed = 0;
    const counting = { signMessage: async (a: { message: { raw: Hex } }) => { signed++; return signer.signMessage(a); } };
    const r = await answerPaymaster('pm_getPaymasterStubData', [op, ENTRY_POINT, CHAIN], cfg, counting, NOW);
    expect(r.isFinal).toBe(false);
    expect(signed).toBe(0);
  });

  it('refuses another chain, another EntryPoint, gas limits out of bounds and malformed operations, before signing', async () => {
    let signed = 0;
    const counting = { signMessage: async (a: { message: { raw: Hex } }) => { signed++; return signer.signMessage(a); } };
    const refused = (params: unknown) => expect(answerPaymaster('pm_getPaymasterData', params, cfg, counting, NOW)).rejects.toBeInstanceOf(RefusedError);
    await refused([op, ENTRY_POINT, 1]);
    await refused([op, '0x0000000000000000000000000000000000000001', CHAIN]);
    await refused([{ ...op, paymasterVerificationGasLimit: '0x' + (MAX_PM_VERIFICATION_GAS + 1n).toString(16) }, ENTRY_POINT, CHAIN]);
    await refused([{ ...op, paymasterPostOpGasLimit: '0xffffff' }, ENTRY_POINT, CHAIN]);
    await refused([{ ...op, sender: 'nobody' }, ENTRY_POINT, CHAIN]);
    await refused([{ ...op, callData: 'zz' }, ENTRY_POINT, CHAIN]);
    await refused([op]);
    expect(signed).toBe(0);
  });

  it('signs for ten minutes by default, and for up to an hour when the context asks', async () => {
    expect(VALIDITY_S).toBe(600);
    expect(MIN_VALIDITY_S).toBe(60);
    expect(MAX_VALIDITY_S).toBe(3600);
    expect(validityOf(undefined)).toBe(600);
    expect(validityOf(null)).toBe(600);
    expect(validityOf({})).toBe(600);
    expect(validityOf({ sponsor: 'x' })).toBe(600);
    expect(validityOf({ validitySeconds: 3600 })).toBe(3600);
    expect(validityOf({ validitySeconds: 60 })).toBe(60);
    const validUntilOf = (r: Record<string, unknown>) => Number.parseInt((r.paymasterData as string).slice(2, 14), 16);
    const asked = await answerPaymaster('pm_getPaymasterData', [op, ENTRY_POINT, CHAIN, { validitySeconds: 1800 }], cfg, signer, NOW);
    const validUntil = validUntilOf(asked);
    expect(validUntil).toBe(NOW + 1800);
    // The signature covers the asked-for validUntil.
    const hash = paymasterHash({ op, pmVerificationGas: 50_000n, pmPostOpGas: 0n, chainId: CHAIN, paymaster: PAYMASTER, entryPoint: ENTRY_POINT, validUntil, validAfter: 0 });
    const recovered = await recoverAddress({ hash: hashMessage({ raw: hash }), signature: ('0x' + (asked.paymasterData as string).slice(26)) as Hex });
    expect(recovered).toBe(signer.address);
    // A stub carries the same validUntil, so the estimate matches what is signed.
    const stub = await answerPaymaster('pm_getPaymasterStubData', [op, ENTRY_POINT, CHAIN, { validitySeconds: 1800 }], cfg, signer, NOW);
    expect(validUntilOf(stub)).toBe(NOW + 1800);
    expect(validUntilOf(await answerPaymaster('pm_getPaymasterData', [op, ENTRY_POINT, CHAIN], cfg, signer, NOW))).toBe(NOW + 600);
  });

  it('refuses a lifetime out of range or malformed, clearly and before signing', async () => {
    let signed = 0;
    const counting = { signMessage: async (a: { message: { raw: Hex } }) => { signed++; return signer.signMessage(a); } };
    const refusal = (context: unknown) => answerPaymaster('pm_getPaymasterData', [op, ENTRY_POINT, CHAIN, context], cfg, counting, NOW);
    await expect(refusal({ validitySeconds: 3601 })).rejects.toThrow('context.validitySeconds must be between 60 and 3600 (asked: 3601)');
    await expect(refusal({ validitySeconds: 59 })).rejects.toThrow(/between 60 and 3600/);
    await expect(refusal({ validitySeconds: 0 })).rejects.toThrow(/between 60 and 3600/);
    await expect(refusal({ validitySeconds: -600 })).rejects.toThrow(/between 60 and 3600/);
    await expect(refusal({ validitySeconds: 600.5 })).rejects.toThrow(/whole number of seconds/);
    await expect(refusal({ validitySeconds: '600' })).rejects.toThrow(/whole number of seconds/);
    await expect(refusal({ validitySeconds: Number.POSITIVE_INFINITY })).rejects.toThrow(/whole number of seconds/);
    await expect(refusal('long')).rejects.toThrow(/context must be an object/);
    await expect(refusal([3600])).rejects.toBeInstanceOf(RefusedError);
    expect(signed).toBe(0);
  });
});
