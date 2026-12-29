// THE OPERATOR'S REPLAY FOR A LONG CHAIN (read-only). The same checks as replay.mts, made in parts at once: every part
// begins at the block the part before it ended on, checks that block itself, then each block as the sealed child of
// the one before. The parts join only if both name the same hash, so the whole is one chain from genesis.
//
//   RPC_URL=<reader, http://localhost allowed> npx tsx scripts/replay-parallel.mts --chain <id> --epoch <ep_…> --to <height> --first-excluded <n> [--parts 8]
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fromRlp, keccak256, toRlp, type Hex } from 'viem';
import { qbftVerifier, type QbftProfile, type RawHeader, type Checkpoint } from '../src/qbft.ts';

const arg = (n: string) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : undefined; };
const url = new URL(process.env.RPC_URL ?? '');
if (url.protocol !== 'https:' && url.hostname !== 'localhost') throw Error('RPC_URL is https, or a tunnel on localhost');
async function headers(from: number, count: number): Promise<RawHeader[]> {
  const body = Array.from({ length: count }, (_, i) => ({ jsonrpc: '2.0', id: from + i, method: 'eth_getBlockByNumber', params: ['0x' + (from + i).toString(16), false] }));
  const rows = await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) })).json() as { id: number; result?: RawHeader }[];
  return body.map((b) => { const r = rows.find((x) => x.id === b.id)?.result; if (!r) throw Error('missing_header ' + b.id); return r; });
}
const chainId = Number(arg('chain')), epoch = arg('epoch')!, to = Number(arg('to')), parts = Number(arg('parts') ?? 8);
const [genesis] = await headers(0, 1);
const validators = [...((fromRlp(genesis!.extraData as Hex, 'hex') as unknown[])[1] as Hex[])].sort();
const base: Omit<QbftProfile, 'checkpoint'> = { finality: 'besu-qbft-v1', chainId, genesisHash: genesis!.hash as Hex, deploymentEpoch: epoch,
  validatorSetDigest: keccak256(toRlp(validators)), validatorCount: validators.length, firstExcludedHeight: Number(arg('first-excluded')), maxAgeMs: 300_000 };
const v = qbftVerifier({ ...base, checkpoint: { height: 1, hash: ('0x' + '11'.repeat(32)) as Hex, stateRoot: ('0x' + '11'.repeat(32)) as Hex, timestamp: 1 } });
v.checkGenesis(genesis!);
const now = () => Math.floor(Date.now() / 1000);

if (arg('part')) {
  const from = Number(arg('from'));
  let point: Checkpoint = from === 0
    ? { height: 0, hash: base.genesisHash, stateRoot: genesis!.stateRoot as Hex, timestamp: 0, epoch }
    : await v.checkBlock((await headers(from, 1))[0]!, from, validators, now());
  const start = point.hash;
  while (point.height < to) for (const h of await headers(point.height + 1, Math.min(200, to - point.height))) point = await v.successor(point, h, validators, now());
  console.log(JSON.stringify({ from, start, point }));
} else {
  const cut = Array.from({ length: parts + 1 }, (_, i) => Math.floor((to * i) / parts));
  const done = await Promise.all(cut.slice(0, -1).map((from, i) => new Promise<{ from: number; start: Hex; point: Checkpoint }>((res, rej) => {
    const p = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), '--part', '1', '--from', String(from), '--to', String(cut[i + 1]), '--chain', String(chainId), '--epoch', epoch, '--first-excluded', String(base.firstExcludedHeight)], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.on('exit', (c) => (c === 0 ? res(JSON.parse(out)) : rej(Error(`part from ${from} failed`))));
  })));
  done.forEach((d, i) => { if (d.start !== (i ? done[i - 1]!.point.hash : base.genesisHash)) throw Error('the parts do not join at ' + d.from); });
  const { height, hash, stateRoot, timestamp } = done.at(-1)!.point;
  const profile: QbftProfile = { ...base, checkpoint: { height, hash, stateRoot, timestamp } };
  qbftVerifier(profile);
  console.log(JSON.stringify({ validators, blocks: height, profile }, null, 2));
}
