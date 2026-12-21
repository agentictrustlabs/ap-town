// THE TOWN'S PAYMASTER SIGNER — ERC-7677 `pm_getPaymasterStubData` / `pm_getPaymasterData`, answered by the gateway.
//
// A town's SmartAgentPaymaster sponsors a user operation only when its `paymasterAndData` carries a signature from the
// paymaster's `verifyingSigner` (dev mode off). That key is the TOWN's: a secp256k1 SIGNING key in the town's tenant of
// the shared key custody (AKCS), never a raw key in a file or a secret. The gateway is the one service that signs with
// it, as the AKCS caller `<town>-paymaster`, because the gateway already knows who may use the chain: an estate's
// runtime holds a gateway token, and only a token that may send transactions (writeRps > 0) is sponsored.
//
// The gateway does not sign a hash it is handed. It takes the operation (ERC-7677, EntryPoint v0.7 fields), checks the
// chain and EntryPoint are this town's and the paymaster gas limits are within bounds, computes the paymaster's own
// preimage (`SmartAgentPaymaster.getHash`, mirrored below), and signs its EIP-191 wrap — what `_validatePaymasterUserOp`
// recovers. The answer is the v0.7 shape: `paymaster`, `paymasterData` (validUntil ‖ validAfter ‖ signature) and the two
// paymaster gas limits it signed over.
//
// Unconfigured (no PAYMASTER / AKCS settings), the methods answer "no paymaster signer here" and nothing else changes.
import { concat, encodeAbiParameters, keccak256, pad, toHex, type Hex } from 'viem';

export const PAYMASTER_METHODS = new Set(['pm_getPaymasterStubData', 'pm_getPaymasterData']);
export const isPaymasterMethod = (m: unknown): boolean => typeof m === 'string' && PAYMASTER_METHODS.has(m);

/** Behaviour-bearing bounds: change with a test. */
export const DEFAULT_PM_VERIFICATION_GAS = 50_000n; // what @agenticprimitives/agent-account uses when unset
export const MAX_PM_VERIFICATION_GAS = 300_000n;
export const MAX_PM_POST_OP_GAS = 50_000n; // SmartAgentPaymaster._postOp is a no-op
export const VALIDITY_S = 600; // a signature is good for ten minutes, unless the caller asks otherwise
export const MIN_VALIDITY_S = 60; // what a caller may ask for in the ERC-7677 context: `{ validitySeconds }`
export const MAX_VALIDITY_S = 3600; // an hour: an operation a person signs in a browser can wait that long, no longer

export interface PaymasterEnv {
  PAYMASTER?: string;
  ENTRY_POINT?: string;
  CHAIN_ID?: string;
  AKCS_BASE_URL?: string;
  AKCS_TENANT_ID?: string;
  AKCS_PAYMASTER_KEY_ID?: string;
  /** A secret: the bearer token of the AKCS caller `<town>-paymaster`. */
  AKCS_TOKEN?: string;
}
export interface PaymasterConfig { paymaster: Hex; entryPoint: Hex; chainId: number; akcs: { baseUrl: string; tenantId: string; keyId: string; token: string } }

const ADDR = /^0x[0-9a-fA-F]{40}$/;
/** The settings, or why this gateway signs for no paymaster. Pure. */
export function paymasterConfig(env: PaymasterEnv): PaymasterConfig | string {
  const missing = (['PAYMASTER', 'ENTRY_POINT', 'CHAIN_ID', 'AKCS_BASE_URL', 'AKCS_TENANT_ID', 'AKCS_PAYMASTER_KEY_ID', 'AKCS_TOKEN'] as const).filter((k) => !env[k]);
  if (missing.length) return `no paymaster signer on this gateway (unset: ${missing.join(', ')})`;
  if (!ADDR.test(env.PAYMASTER!) || !ADDR.test(env.ENTRY_POINT!)) return 'paymaster signer misconfigured: PAYMASTER and ENTRY_POINT must be addresses';
  const chainId = Number(env.CHAIN_ID);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return 'paymaster signer misconfigured: CHAIN_ID';
  if (!/^https:\/\//.test(env.AKCS_BASE_URL!)) return 'paymaster signer misconfigured: AKCS_BASE_URL must be https';
  return { paymaster: env.PAYMASTER as Hex, entryPoint: env.ENTRY_POINT as Hex, chainId, akcs: { baseUrl: env.AKCS_BASE_URL!, tenantId: env.AKCS_TENANT_ID!, keyId: env.AKCS_PAYMASTER_KEY_ID!, token: env.AKCS_TOKEN! } };
}

/** ERC-7677's user operation, EntryPoint v0.7 fields (hex quantities). */
export interface UserOpV07 {
  sender: Hex; nonce: Hex; factory?: Hex | null; factoryData?: Hex | null; callData: Hex;
  callGasLimit: Hex; verificationGasLimit: Hex; preVerificationGas: Hex; maxFeePerGas: Hex; maxPriorityFeePerGas: Hex;
  paymasterVerificationGasLimit?: Hex | null; paymasterPostOpGasLimit?: Hex | null;
}
/** What the signer signs with: an AKCS-backed viem account in the Worker, any account in a test. */
export interface PaymasterSigner { signMessage(a: { message: { raw: Hex } }): Promise<Hex> }

const qty = (v: unknown, what: string): bigint => {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new RefusedError(`${what} must be a hex quantity`);
  return BigInt(v);
};
const bytes = (v: unknown, what: string): Hex => {
  if (v == null || v === '') return '0x';
  if (typeof v !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(v)) throw new RefusedError(`${what} must be hex bytes`);
  return v as Hex;
};
/**
 * How long the signature is good for: `VALIDITY_S`, or what the ERC-7677 `context` asks for as `{ validitySeconds }`
 * (a whole number of seconds, MIN_VALIDITY_S..MAX_VALIDITY_S). An operation a person signs in the browser can sit longer
 * than ten minutes before it is sent; past `validUntil` the EntryPoint refuses it (AA32). Other context keys are
 * ignored. Pure.
 */
export function validityOf(context: unknown): number {
  if (context == null) return VALIDITY_S;
  if (typeof context !== 'object' || Array.isArray(context)) throw new RefusedError('context must be an object');
  const v = (context as { validitySeconds?: unknown }).validitySeconds;
  if (v === undefined || v === null) return VALIDITY_S;
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new RefusedError('context.validitySeconds must be a whole number of seconds');
  if (v < MIN_VALIDITY_S || v > MAX_VALIDITY_S) throw new RefusedError(`context.validitySeconds must be between ${MIN_VALIDITY_S} and ${MAX_VALIDITY_S} (asked: ${v})`);
  return v;
}

const u128 = (hi: bigint, lo: bigint): Hex => pad(toHex((hi << 128n) | lo), { size: 32 });
export class RefusedError extends Error {}

/**
 * `SmartAgentPaymaster.getHash(userOp, validUntil, validAfter)` for a generation-5 paymaster (spec 445 B1 / DLG-4):
 * the paymaster gas limits it signs are the ones written into `paymasterAndData[20:52]`. Pure.
 */
export function paymasterHash(a: {
  op: UserOpV07; pmVerificationGas: bigint; pmPostOpGas: bigint; chainId: number; paymaster: Hex; entryPoint: Hex; validUntil: number; validAfter: number;
}): Hex {
  const o = a.op;
  if (typeof o?.sender !== 'string' || !ADDR.test(o.sender)) throw new RefusedError('userOp.sender must be an address');
  const factory = bytes(o.factory, 'userOp.factory');
  if (factory !== '0x' && !ADDR.test(factory)) throw new RefusedError('userOp.factory must be an address');
  const initCode = factory === '0x' ? '0x' : concat([factory, bytes(o.factoryData, 'userOp.factoryData')]);
  return keccak256(encodeAbiParameters(
    [
      { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' },
      { type: 'uint256' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' }, { type: 'uint48' }, { type: 'uint48' },
    ],
    [
      o.sender, qty(o.nonce, 'userOp.nonce'), keccak256(initCode), keccak256(bytes(o.callData, 'userOp.callData')),
      u128(qty(o.verificationGasLimit, 'userOp.verificationGasLimit'), qty(o.callGasLimit, 'userOp.callGasLimit')),
      u128(a.pmVerificationGas, a.pmPostOpGas),
      qty(o.preVerificationGas, 'userOp.preVerificationGas'),
      u128(qty(o.maxPriorityFeePerGas, 'userOp.maxPriorityFeePerGas'), qty(o.maxFeePerGas, 'userOp.maxFeePerGas')),
      BigInt(a.chainId), a.paymaster, a.entryPoint, a.validUntil, a.validAfter,
    ],
  ));
}

/** The 65-byte zero-ish signature a stub carries: the right length for gas estimation, recovering to nobody. */
const STUB_SIGNATURE = ('0x' + 'ff'.repeat(32) + '7f'.repeat(32) + '1c') as Hex;

/**
 * Answer one ERC-7677 call. Returns the JSON-RPC `result`, or throws RefusedError (the caller's mistake: answered as
 * -32602, nothing signed). `now` is seconds, passed in for tests.
 */
export async function answerPaymaster(method: string, params: unknown, cfg: PaymasterConfig, signer: PaymasterSigner, now: number): Promise<Record<string, unknown>> {
  if (!Array.isArray(params) || params.length < 3) throw new RefusedError('params: [userOp, entryPoint, chainId, context?]');
  const [op, entryPoint, chainId, context] = params as [UserOpV07, unknown, unknown, unknown];
  if (typeof entryPoint !== 'string' || entryPoint.toLowerCase() !== cfg.entryPoint.toLowerCase()) throw new RefusedError(`this town sponsors through EntryPoint ${cfg.entryPoint} only`);
  const chain = typeof chainId === 'string' && /^0x[0-9a-fA-F]+$/.test(chainId) ? Number(BigInt(chainId)) : Number(chainId);
  if (chain !== cfg.chainId) throw new RefusedError(`this town sponsors on chain ${cfg.chainId} only`);
  if (!op || typeof op !== 'object') throw new RefusedError('userOp must be an object');
  const pmVerificationGas = op.paymasterVerificationGasLimit ? qty(op.paymasterVerificationGasLimit, 'userOp.paymasterVerificationGasLimit') : DEFAULT_PM_VERIFICATION_GAS;
  const pmPostOpGas = op.paymasterPostOpGasLimit ? qty(op.paymasterPostOpGasLimit, 'userOp.paymasterPostOpGasLimit') : 0n;
  if (pmVerificationGas > MAX_PM_VERIFICATION_GAS) throw new RefusedError(`paymasterVerificationGasLimit above ${MAX_PM_VERIFICATION_GAS}`);
  if (pmPostOpGas > MAX_PM_POST_OP_GAS) throw new RefusedError(`paymasterPostOpGasLimit above ${MAX_PM_POST_OP_GAS}`);
  const validUntil = now + validityOf(context);
  const validAfter = 0;
  // Always computed, stub or not: a malformed operation is refused before anything is signed or estimated.
  const hash = paymasterHash({ op, pmVerificationGas, pmPostOpGas, chainId: cfg.chainId, paymaster: cfg.paymaster, entryPoint: cfg.entryPoint, validUntil, validAfter });
  const stub = method === 'pm_getPaymasterStubData';
  const signature = stub ? STUB_SIGNATURE : await signer.signMessage({ message: { raw: hash } });
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new Error('the paymaster signer did not return a 65-byte signature');
  const paymasterData = concat([pad(toHex(validUntil), { size: 6 }), pad(toHex(validAfter), { size: 6 }), signature]);
  return {
    paymaster: cfg.paymaster,
    paymasterData,
    paymasterVerificationGasLimit: toHex(pmVerificationGas),
    paymasterPostOpGasLimit: toHex(pmPostOpGas),
    ...(stub ? { isFinal: false } : {}),
  };
}
