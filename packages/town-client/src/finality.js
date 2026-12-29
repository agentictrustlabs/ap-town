/**
 * @template {import('../finality.js').NumberedBlockReader} R
 * @param {import('../finality.js').Finality} finality
 * @param {R} reader
 * @param {string} [expectedEpoch]
 * @returns {import('../finality.js').VerifiedBlockReader<R>}
 */
export function verifiedBlockReader(finality, reader, expectedEpoch) {
  async function head() {
    const point = await finality.verifiedHead();
    if (!point || !Number.isSafeInteger(point.height) || point.height < 1 || (expectedEpoch !== undefined && point.epoch !== expectedEpoch)) throw Error('no_verified_head');
    const number = BigInt(point.height);
    const own = await reader.getBlock({ blockNumber: number });
    if (own.number !== number || own.hash !== point.hash || own.timestamp !== BigInt(point.timestamp) ||
        (own.stateRoot !== undefined && own.stateRoot !== point.stateRoot)) throw Error('reader_disagrees');
    return { number, hash: point.hash, stateRoot: point.stateRoot, timestamp: BigInt(point.timestamp) };
  }
  return {
    getBlock(input) {
      if (!('blockNumber' in input)) return head();
      return /** @type {Promise<Awaited<ReturnType<R['getBlock']>>>} */ (reader.getBlock(input));
    },
  };
}
