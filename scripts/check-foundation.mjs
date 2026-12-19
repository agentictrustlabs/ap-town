import './check-evaluation-install.mjs';
import { checkReleaseWorkers } from './check-worker.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

checkReleaseWorkers();
const read = (file) => readFileSync(file, 'utf8');
const json = (file) => JSON.parse(read(file));
const steward = 'Agentic Primitives Foundation';
const license = read('LICENSE');
assert.match(license, /^MIT License\s+Copyright/);
assert(license.includes('Permission is hereby granted') && license.includes('AS IS'));
for (const file of ['README.md', 'GOVERNANCE.md']) assert(read(file).includes(steward), file);
for (const file of ['CONTRIBUTING.md', 'SECURITY.md', 'THIRD_PARTY_NOTICES.md']) assert(read(file).trim(), file);

// The roster is optional. A public address, grant digest or service ID is not a signing key.
// Never print an offending line or include raw values in assertion failures.
function checkPublicData(path, roster = false) {
  const source = read(path);
  const privateField = /\b(?:eoa[_-]?private[_-]?key|private[_-]?key|custodian[_-]?(?:private[_-]?)?key|mnemonic|seed[_-]?phrase|demo[_-]?persona[_-]?keys)["']?\s*[:=]/i;
  const containsSecret = privateField.test(source) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(source);
  assert(!containsSecret && !(roster && /\b(?:0x)?[a-f0-9]{64}\b/i.test(source)), 'Remove credential material from ' + path);
}
if (existsSync('demo/personas.json')) checkPublicData('demo/personas.json', true);
for (const id of readdirSync('towns')) {
  const path = 'towns/' + id + '/town.yaml';
  if (existsSync(path)) checkPublicData(path);
}
for (const file of readdirSync('operations')) {
  if (/^naming-service\..+\.json$/.test(file)) checkPublicData('operations/' + file);
}

function checkManifest(dir) {
  const pkg = json(dir + '/package.json');
  assert.equal(pkg.license, 'MIT', dir);
  assert.equal(pkg['x-project-steward'], steward, dir);
  assert.equal(pkg.private, true, dir);
}
checkManifest('.');
for (const parent of ['apps', 'packages']) {
  if (!existsSync(parent)) continue;
  for (const name of readdirSync(parent)) {
    const dir = parent + '/' + name;
    if (existsSync(dir + '/package.json')) checkManifest(dir);
  }
}

assert(read('THIRD_PARTY_NOTICES.md').includes('Copyright Eemeli Aro'));
for (const id of ['faithchain', 'hopenet']) {
  assert.match(read('towns/' + id + '/town.yaml'), /^operators: \[\]$/m, 'Public examples have no operator grants');
}

const appendix = read('apps/town-agent/public/dependency-licenses.txt');
const { createHash } = await import('node:crypto');
const lockDigest = createHash('sha256').update(read('pnpm-lock.yaml')).digest('hex');
assert(appendix.includes(license.trim()), 'Delivered project license is missing');
assert(appendix.includes('Dependency lock SHA-256 ' + lockDigest), 'Refresh dependency-licenses.txt and review upstream terms');

console.log('Foundation release checks passed for ' + json('package.json').name);
