// A private review pin. Update only with a reviewed replacement archive and new notices.
// Optional peer ranges may mention the historical version. Only actual resolutions count.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const name = '@agenticprimitives/evaluation';
const approved = '0.0.0-alpha.13.review.ha7afcca64c169d1a';
const integrity = 'sha512-3N3EIUY375/FQXOYvF3DAqojgSYEIouxp9GW8sspyTifY8n0VmOOXEd+B3n0Pzm++v6zYmjdg/yMgKh7uQO2lg==';
const manifest = file => JSON.parse(readFileSync(file, 'utf8'));
assert.equal(manifest('agentic.lock.json').packages[name], approved, 'Review the evaluator pin');
assert.equal(manifest('package.json').devDependencies[name], approved, 'Review the devkit runner');

const lock = readFileSync('pnpm-lock.yaml', 'utf8').replaceAll('\r\n', '\n');
const records = [...lock.matchAll(/^  ['"]?@agenticprimitives\/evaluation@([^'":\n]+)['"]?:/gm)];
assert(records.length >= 2, 'Missing evaluator resolution or snapshot');
for (const row of records) assert.equal(row[1], approved, 'Unreviewed evaluation dependency');
const pkg = lock.slice(records[0].index).split('\n')[1].trim();
assert.equal(pkg, 'resolution: {integrity: ' + integrity + '}', 'Private evaluation archive changed');
