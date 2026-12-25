// THE CALL CONTRACT of the finality service, and an adapter for readers written against viem's block tags.
// This file imports nothing, so another repository can copy it as it is.
//
//   service binding   env.<BINDING>.verifiedHead(): Promise<Checkpoint | null>
//                     env.<BINDING>.sameLiveHead(point: Checkpoint): Promise<boolean>
//   HTTP              GET /v1/head → 200 { head: Checkpoint } | 503 { head: null }
//
// A `Checkpoint` is the chain's head block, returned only when this service has itself checked the QBFT commit seals
// of every block from its pinned checkpoint to that block, the node's height is still that block, and the block is
// younger than the profile's age limit. `null` is "no verified head now": the chain is unreachable, still catching
// up, moving, stale, or outside the pinned profile. A caller treats `null` as a failed read and never as an older
// answer. A QBFT block is final when it is sealed, so the verified head is both the latest and the finalized block.
export type Hex = `0x${string}`;
export interface Checkpoint {
  /** The block number. */
  height: number;
  hash: Hex;
  stateRoot: Hex;
  /** The block time, unix seconds. */
  timestamp: number;
  /** The chain deployment the block belongs to (the town descriptor's `chain.deploymentEpoch`). */
  epoch: string;
}
export interface TownFinality {
  verifiedHead(): Promise<Checkpoint | null>;
  /** Is `point` still the verified head? Checked again against the live chain; it never advances the head. */
  sameLiveHead(point: Checkpoint): Promise<boolean>;
}

export interface FinalBlock { number: bigint; hash: Hex; stateRoot: Hex; timestamp: bigint }
/** The part of a viem `PublicClient` the adapter needs from the caller's own reader. */
export interface NumberedBlockReader {
  getBlock(input: { blockNumber: bigint }): Promise<{ number: bigint | null; hash: Hex | null; stateRoot?: Hex; timestamp: bigint }>;
}

/**
 * `getBlock({ blockTag: 'finalized' | 'latest' })` answered from `verifiedHead()`, for a chain whose node does not
 * serve those tags as proof. Both tags give the verified head. The caller's own reader must hold the same block at
 * that height (hash, state root and time), so the caller's contract reads and the verified block are one chain;
 * `{ blockNumber }` goes to the caller's reader unchanged. Throws `no_verified_head` or `reader_disagrees`.
 * Pin the reads that follow to the returned `hash` (EIP-1898), not to the number alone.
 */
export function verifiedBlockReader<R extends NumberedBlockReader>(finality: Pick<TownFinality, 'verifiedHead'>, reader: R, expectedEpoch?: string) {
  async function head(): Promise<FinalBlock> {
    const point = await finality.verifiedHead();
    if (!point || !Number.isSafeInteger(point.height) || point.height < 1 || (expectedEpoch !== undefined && point.epoch !== expectedEpoch)) throw Error('no_verified_head');
    const number = BigInt(point.height);
    const own = await reader.getBlock({ blockNumber: number });
    if (own.number !== number || own.hash !== point.hash || own.timestamp !== BigInt(point.timestamp) ||
        (own.stateRoot !== undefined && own.stateRoot !== point.stateRoot)) throw Error('reader_disagrees');
    return { number, hash: point.hash, stateRoot: point.stateRoot, timestamp: BigInt(point.timestamp) };
  }
  return {
    getBlock(input: { blockTag: 'finalized' | 'latest' } | { blockNumber: bigint }): Promise<FinalBlock | Awaited<ReturnType<R['getBlock']>>> {
      return 'blockNumber' in input ? (reader.getBlock(input) as Promise<Awaited<ReturnType<R['getBlock']>>>) : head();
    },
  };
}
