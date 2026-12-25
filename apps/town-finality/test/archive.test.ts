// The offline replay of an operator archive (ported from ap-federation `commons-archive.test.ts`). The archive is
// every public header from genesis, one JSON object per line, as `pnpm replay -- --save <file>` writes it. It is not
// in the repository; set AP_TOWN_ARCHIVE (and the profile in AP_TOWN_PROFILE, as JSON) to run this.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { numberToHex } from 'viem';
import { qbftVerifier, type QbftProfile, type RawHeader } from '../src/qbft';

const archive = process.env.AP_TOWN_ARCHIVE;
const pinned = process.env.AP_TOWN_PROFILE;

it.skipIf(!archive || !pinned)('every archived block is the sealed child of the one before it, up to the pinned checkpoint', async () => {
  const profile = JSON.parse(pinned!) as QbftProfile;
  const headers = readFileSync(archive!, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as RawHeader);
  const v = qbftVerifier(profile);
  expect(headers.length).toBe(profile.checkpoint.height + 1);
  const out = await v.replay({ chainId: async () => numberToHex(profile.chainId), header: async (n) => headers[n]! }, profile.checkpoint.height, () => profile.checkpoint.timestamp);
  expect(out.point).toEqual(v.checkpoint);
  expect(out.seals).toBeGreaterThanOrEqual(Math.ceil((2 * profile.validatorCount) / 3) * profile.checkpoint.height);
}, 600_000);
