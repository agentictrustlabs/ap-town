import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parseProfile } from '../src/qbft';

const config = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');

it.each([
  ['fr-town-2', 3432073, 'ep_c7b8e40c8ce63342', 5940],
  ['hn-town', 3436996, 'ep_dca0781823f96c45', 9010],
  ['faithchain', 34348, 'ep_63aeacc145f88b42', 226700],
])('pins the %s replay in its own environment', (env, chainId, deploymentEpoch, height) => {
  const vars = config.split(`[env.${env}.vars]`)[1]?.split('\n[')[0];
  const json = vars?.match(/^FINALITY_PROFILE = '([^']+)'$/m)?.[1];
  expect(json).toBeDefined();
  expect(parseProfile(JSON.parse(json!))).toMatchObject({ chainId, deploymentEpoch, checkpoint: { height } });
});
