// CHAIN READS. A town's node does not serve the `finalized` block tag, so "the finalized block" here is the head the
// town's finality reader has verified (`town-finality`: QBFT commit seals checked from an operator-pinned profile).
// This service then requires its OWN reader to hold that exact block (hash, state root and time), pins every
// contract and code read to that block's hash (EIP-1898, canonical required), and after the walk requires the block
// to still be the canonical block at its height. `readContract` and `getCode` only: no log is ever read (ADR-0012).
// No block tag is used anywhere.
//
// A read that fails is a failed read. It is never retried through another mechanism and never answered from an
// earlier block (ADR-0013).
import { createClassifiedHashVerifier, classifyReadFailure } from '@agenticprimitives/chain-state-viem';
import type { IssuerTrustChain } from '@agenticprimitives/issuer-trust';
import { verifiedBlockReader, type TownFinality } from '@ap-town/town-finality/adapter';
import type { Address, Hex } from 'viem';
import type { BlockRef } from './question.js';
import type { ChainSetting } from './settings.js';

/** The part of viem's `PublicClient` this service uses. There is deliberately no log read and no block tag on it. */
export interface RpcClient {
  getChainId(): Promise<number>;
  getBlock(args: { blockNumber: bigint }): Promise<{ number: bigint | null; hash: Hex | null; stateRoot: Hex; timestamp: bigint }>;
  readContract(args: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[]; blockHash: Hex; requireCanonical: true }): Promise<unknown>;
  getCode(args: { address: Address; blockHash: Hex; requireCanonical: true }): Promise<Hex | undefined>;
}

/** The bound finality reader for one chain. */
export type FinalityReader = Pick<TownFinality, 'verifiedHead'>;

/** Thrown for a read the chain did not answer. The text is fixed: a node error can carry the reader's address. */
export class ChainUnreadable extends Error {
  constructor(what: string) { super(what); this.name = 'ChainUnreadable'; }
}

/** The verified final block of one chain, as this service's own reader also holds it. Throws `ChainUnreadable`. */
export async function finalizedBlock(setting: ChainSetting, client: RpcClient, finality: FinalityReader | undefined): Promise<BlockRef> {
  if (!finality || typeof finality.verifiedHead !== 'function') throw new ChainUnreadable('no finality reader is bound');
  try {
    const [chain, block] = await Promise.all([client.getChainId(), verifiedBlockReader(finality, client, setting.deploymentEpoch).getBlock({ blockTag: 'finalized' })]);
    if (chain !== setting.chainId) throw new ChainUnreadable('the reader is for another chain');
    return { chainId: setting.chainId, number: block.number!.toString(), hash: block.hash!, stateRoot: block.stateRoot!, timestamp: Number(block.timestamp), epoch: setting.deploymentEpoch };
  } catch (e) {
    throw e instanceof ChainUnreadable ? e : new ChainUnreadable(e instanceof Error && (e.message === 'no_verified_head' || e.message === 'reader_disagrees') ? e.message : 'the final block could not be read');
  }
}

/** At exit: is `block` still the canonical block at its height? QBFT blocks are final, so the head may have moved on. */
export async function stillCanonical(client: RpcClient, block: BlockRef): Promise<boolean> {
  try {
    const number = BigInt(block.number);
    const b = await client.getBlock({ blockNumber: number });
    return b.number === number && b.hash === block.hash && b.stateRoot === block.stateRoot && Number(b.timestamp) === block.timestamp;
  } catch {
    return false;
  }
}

/**
 * The walk's reader for one chain, bound to one final block by its hash. A contract's own refusal (a revert) passes
 * through, because the registry answers "no such row" that way; a transport failure becomes `ChainUnreadable`.
 */
export function chainAt(setting: ChainSetting, client: RpcClient, block: BlockRef): IssuerTrustChain {
  const selector = { blockHash: block.hash, requireCanonical: true as const };
  let unreadable = false;
  const read = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (e) {
      if (classifyReadFailure(e) !== 'transport') throw e;
      unreadable = true;
      throw new ChainUnreadable('a chain read failed');
    }
  };
  const pinned = {
    // Only the four members are passed on: a caller cannot move the read to another block or override state.
    readContract: (args: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[] }) =>
      read(() => client.readContract({ address: args.address, abi: args.abi, functionName: args.functionName, args: args.args, ...selector })),
  };
  const classified = createClassifiedHashVerifier({
    getCode: ({ address }) => read(() => client.getCode({ address, ...selector })),
    readContract: (args) => pinned.readContract(args as Parameters<typeof pinned.readContract>[0]),
  });
  return {
    chainId: setting.chainId,
    attestationRegistry: setting.attestationRegistry,
    agentProfileResolver: setting.agentProfileResolver,
    client: pinned,
    verifier: {
      // The classified verifier answers `false` when it cannot read. Here "could not read" must stay distinct from
      // "the account says no": the first is unknown, the second is a refusal.
      async verifyHash(args) {
        unreadable = false;
        const ok = await classified.verifyHash(args);
        if (!ok && unreadable) throw new ChainUnreadable('the signature could not be checked');
        return ok;
      },
    },
  };
}
