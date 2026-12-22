// Run before dependencies exist, then again after the frozen install.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const name = '@agenticprimitives/evaluation';
const devkit = '@agenticprimitives/devkit';
const forbidden = /agenticprimitives(?:\/|%2f|\+)evaluation|\.review\./i;
const read = file => readFileSync(file, 'utf8');

export function checkManifest(json) {
  assert.doesNotMatch(JSON.stringify(json), forbidden, 'Remove evaluation packages, aliases and private pins');
}

// Permit only the two inert optional-peer entries in the pnpm-generated devkit record.
// In particular, optionalDependencies in a snapshot would link a real installation.
export function checkLock(lock, version) {
  let section, record, field;
  let peers = 0, optional = 0;
  const lines = lock.split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    if (/^\S/.test(line)) section = line;
    if (/^  \S/.test(line)) record = line;
    if (/^    \S/.test(line)) field = line;
    if (!forbidden.test(line)) continue;
    if (section === 'packages:' && record === "  '" + devkit + '@' + version + "':") {
      if (field === '    peerDependencies:' && line === "      '" + name + "': ^0.0.0-alpha.13") {
        peers++;
        continue;
      }
      if (field === '    peerDependenciesMeta:' && line === "      '" + name + "':"
          && lines[i + 1] === '        optional: true') {
        optional++;
        continue;
      }
    }
    assert.fail('Disallowed evaluator dependency or private pin at lock line ' + (i + 1));
  }
  assert(peers === optional && peers <= 1, 'The devkit evaluator peer must remain optional');
}

export function checkResolution(file) {
  // Test for the package directory even if an ESM-only exports map blocks require.resolve.
  const paths = createRequire(realpathSync(file)).resolve.paths(name);
  for (const path of paths) {
    assert(!existsSync(join(path, name)), 'Evaluator is visible from ' + file + '. Use a clean frozen install.');
  }
}

const pins = JSON.parse(read('agentic.lock.json'));
checkManifest(pins);
checkLock(read('pnpm-lock.yaml'), pins.packages[devkit]);
assert.doesNotMatch(read('pnpm-workspace.yaml'), forbidden);
const manifests = ['package.json'];
for (const base of ['apps', 'packages', 'examples']) {
  if (!existsSync(base)) continue;
  for (const entry of readdirSync(base)) {
    const file = join(base, entry, 'package.json');
    if (existsSync(file)) manifests.push(file);
  }
}
for (const file of manifests) {
  checkManifest(JSON.parse(read(file)));
  checkResolution(file);
}
const kit = join('node_modules', devkit, 'package.json');
if (existsSync(kit)) checkResolution(kit);
