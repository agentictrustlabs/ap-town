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
export interface Finality {
  verifiedHead(): Promise<Checkpoint | null>;
}

export interface TownFinality extends Finality {
  /** Is `point` still the verified head? The live check never advances the head. */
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
 * Pin subsequent reads to the returned `hash` with EIP-1898.
 */
export declare function verifiedBlockReader<R extends NumberedBlockReader>(
  finality: Finality,
  reader: R,
  expectedEpoch?: string,
): VerifiedBlockReader<R>;

export interface VerifiedBlockReader<R extends NumberedBlockReader> {
  getBlock(input: { blockTag: 'finalized' | 'latest' } | { blockNumber: bigint }): Promise<FinalBlock | Awaited<ReturnType<R['getBlock']>>>;
}
