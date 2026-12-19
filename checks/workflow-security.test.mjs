// Private maintainer checkout. No dependency install, provider calls or deployment needed.
import '../scripts/check-evaluation-install.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

function checkWorkflow(text) {
  const body = text.replace(/ *#.*$/gm, '').replace(/[ \t]+$/gm, '');
  assert.match(body, /^permissions:\n  contents: read$/m);
  assert.doesNotMatch(body, /:\s*write\b|\bwrite-all\b/);
  for (const [, ref] of body.matchAll(/\buses:\s*(\S+)/g)) {
    assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  }
  assert.match(body, /actions\/checkout@[0-9a-f]{40}\n +with:\n +persist-credentials: false/);
  const guard = body.indexOf('run: node --test checks/workflow-security.test.mjs');
  for (const line of body.split('\n')) {
    if (!/\bpnpm\s+(?:install|i)\b/.test(line)) continue;
    assert.match(line, /^\s*- run: pnpm install --frozen-lockfile --ignore-scripts$/);
    assert(guard >= 0 && guard < body.indexOf(line), 'check policy before dependency installation');
  }
  if (body.includes('| tee ')) assert.match(body, /set -o pipefail\n +[^\n]+\| tee /);
}

test('the maintainer checkout has a tracked dependency lock and protected workflow installs', {
  skip: !existsSync('.github/workflows'),
}, () => {
  assert.equal(execFileSync('git', ['ls-files', '--error-unmatch', 'pnpm-lock.yaml'], {encoding:'utf8'}).trim(), 'pnpm-lock.yaml');
  for (const f of readdirSync('.github/workflows').filter(name => /\.ya?ml$/.test(name))) {
    checkWorkflow(readFileSync('.github/workflows/' + f, 'utf8'));
  }
});

test('mutable actions, missing install flags and hidden failures are refused', () => {
  const example = ['permissions:', '  contents: read', '  - uses: actions/checkout@' + 'a'.repeat(40),
    '    with:', '      persist-credentials: false', '  - run: node --test checks/workflow-security.test.mjs',
    '  - run: pnpm install --frozen-lockfile --ignore-scripts', '  - run: |', '      set -o pipefail', '      check | tee report'].join('\n');
  checkWorkflow(example);
  for (const [old, value] of [['a'.repeat(40), 'v4'], ['--ignore-scripts', ''], ['--frozen-lockfile', ''],
    ['contents: read', 'contents: write'], ['credentials: false', 'credentials: true'], ['set -o pipefail', '']]) {
    assert.throws(() => checkWorkflow(example.replace(old,value)));
  }
});
