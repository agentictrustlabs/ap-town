// THE OPERATOR'S REPLAY (read-only). Reads every header from genesis to a height through the town's reader, checks
// each one as the sealed child of the one before it, and prints the profile to pin. It sends nothing to the chain.
//
//   RPC_URL=<reader address with a read token> pnpm --filter @ap-town/town-finality replay -- \
//     --chain <id> --epoch <ep_…> [--to <height>] [--first-excluded 30000] [--max-age-ms 300000] [--save <file>] [--batch 20] [--pace-ms 1200]
//
// The validators are taken from the genesis header's extra data and printed: compare them with the addresses in the
// chain's `network-summary.json` (town-builder `generate-network.py`) before pinning the digest. The reader address
// is read from the environment and never printed.
import { writeFileSync } from 'node:fs';
import { fromRlp, keccak256, toRlp, type Hex } from 'viem';
import { qbftVerifier, type QbftProfile, type RawHeader } from '../src/qbft.ts';
import { headerReader } from '../src/reader.ts';

const arg = (name: string) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : undefined; };
const chainId = Number(arg('chain'));
const epoch = arg('epoch');
if (!Number.isSafeInteger(chainId) || chainId < 1 || !epoch) { console.error('usage: --chain <id> --epoch <ep_…> [--to <height>] [--first-excluded <n>] [--max-age-ms <n>] [--save <file>]'); process.exit(2); }
const read = headerReader(process.env.RPC_URL);
const genesis = await read.header(0);
const validators = [...((fromRlp(genesis.extraData as Hex, 'hex') as unknown[])[1] as Hex[])].sort();
const to = arg('to') ? Number(arg('to')) : Number(BigInt((await read.height()) as string)) - 1;
const base: Omit<QbftProfile, 'checkpoint'> = {
  finality: 'besu-qbft-v1', chainId, genesisHash: genesis.hash as Hex, deploymentEpoch: epoch,
  validatorSetDigest: keccak256(toRlp(validators)), validatorCount: validators.length,
  firstExcludedHeight: Number(arg('first-excluded') ?? 30000), maxAgeMs: Number(arg('max-age-ms') ?? 300000),
};
// The replay does not use the profile's checkpoint; a placeholder satisfies the shape until the real one is known.
const placeholder = { height: 1, hash: ('0x' + '11'.repeat(32)) as Hex, stateRoot: ('0x' + '11'.repeat(32)) as Hex, timestamp: 1 };
const saved: RawHeader[] = [genesis];
// Paced: the gateway counts every header as one read against the token's rate limit.
const batch = Number(arg('batch') ?? 20);
const paceMs = Number(arg('pace-ms') ?? 1200);
const started = Date.now();
let asked = 0;
const recording = {
  chainId: read.chainId,
  header: async (n: number) => {
    if (n === 0) return genesis;
    const wait = started + Math.floor(asked++ / batch) * paceMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const h = await read.header(n);
    if (arg('save')) saved[n] = h;
    return h;
  },
};
const { point, seals } = await qbftVerifier({ ...base, checkpoint: placeholder }).replay(recording, to, () => Math.floor(Date.now() / 1000), batch);
const profile: QbftProfile = { ...base, checkpoint: { height: point.height, hash: point.hash, stateRoot: point.stateRoot, timestamp: point.timestamp } };
qbftVerifier(profile);
if (arg('save')) writeFileSync(arg('save')!, saved.map((h) => JSON.stringify(h)).join('\n') + '\n');
console.log(JSON.stringify({ validators, blocks: point.height, commitSeals: seals, profile }, null, 2));
