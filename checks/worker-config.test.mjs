import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkWorker, checkReleaseWorkers, checkSecrets } from '../scripts/check-worker.mjs';
import { planDeploy } from '../scripts/wrangler-deploy.mjs';

const base = '[env.candidate.vars]\nPUBLIC_ID = "sample"\n';
const args = ['--env', 'candidate'];

test('only a single declared environment is allowed, with no config or variable override', () => {
  assert.deepEqual(planDeploy(['--', ...args], base), { env: 'candidate', args });
  assert.equal(planDeploy(['--env=candidate', '--dry-run'], base).env, 'candidate');
  for (const argv of [[], ['-e', ''], ['-e', 'unknown'], [...args, '-e', 'candidate'],
    ...['--config', '--var', '--define', '--env-file', '--keep-vars', '--cwd', '--name'].map((flag) => [...args, flag, 'example'])]) {
    assert.ok(planDeploy(argv, base).error);
  }
  assert.ok(planDeploy(args, '# [env.candidate]\n').error);
});

test('rejects demo settings and inline signing data without reporting the source or values', () => {
  for (const field of [
    '"DEMO_CONNECT" = "sentinel"', 'DEMO_PERSONAS_ENABLED = true', "DEMO_PERSONA_SYSTEM_SIGNING = 'true'",
    'keys = { eoaPrivateKey = "sentinel" }', 'DEMO_PERSONA_KEYS = ["sentinel"]', 'TOWN_SIGNER_KEY = "sentinel"',
    'secrets.required = ["DEMO_PERSONA_KEYS"]',
    'private_key = "sentinel"', 'bad = "sentinel', 'extra.binding = "DEMO_PERSONA_KEYS"',
  ]) {
    const { error } = planDeploy(args, base + field);
    assert.ok(error);
    assert.doesNotMatch(error, /sentinel/);
  }
  assert.ok(planDeploy(args, 'keep_vars=true\n' + base).error);
  checkWorker(base + '# DEMO_CONNECT = "example"\nDEMO_PERSONAS_ENABLED = false\nDEMO_PERSONA_SYSTEM_SIGNING = "false"');
});

test('checks all secret names before upload and refuses deployment overrides in secret files', () => {
  const withFile = [...args, '--secrets-file', 'fixture'];
  for (const text of ['TOKEN=sample\nDEMO_PERSONA_KEYS=sentinel', '{"DEMO_CONNECT":"sentinel"}', 'TOWN_DEPLOYMENT=development',
    'bad line', 'DEMO_PERSONA_SYSTEM_SIGNING=true', 'PERSONA_SIGN=sentinel']) {
    assert.throws(() => checkSecrets(text), /invalid secret file/);
    const { error } = planDeploy(withFile, base, 'worker', () => text);
    assert.ok(error);
    assert.doesNotMatch(error, /sentinel/);
  }
  for (const text of ['# note\nRPC_TOKEN=sample=\n', '{"RPC_TOKEN":"sample"}']) {
    assert.equal(planDeploy(withFile, base, 'worker', () => text).env, 'candidate');
  }
});

test('every named chain gateway requires an HTTPS origin protected by Access', () => {
  const app = 'chain-gateway';
  const gateway = base + 'ORIGIN = "https://node.invalid/"\nORIGIN_AUTH = "cloudflare-access"\n';
  assert.equal(planDeploy(args, gateway, app).env, 'candidate');
  for (const config of [base, gateway.replace('cloudflare-access', 'loopback'), gateway.replace('https:', 'http:'),
    gateway.replace('node.invalid', 'localhost'), gateway.replace('node.invalid', 'descriptor@node.invalid'),
    gateway + 'ORIGIN_CLIENT_ID = "sentinel"',
    '[vars]\nORIGIN_CLIENT_SECRET = "sentinel"\n' + gateway]) {
    const { error } = planDeploy(args, config, app);
    assert.ok(error);
    assert.doesNotMatch(error, /sentinel|descriptor|node.invalid/);
  }
  assert.throws(() => checkWorker(gateway + '[env.other.vars]\n', undefined, app));
  for (const text of ['ORIGIN=sentinel', '{"ORIGIN_AUTH":"loopback"}']) {
    assert.ok(planDeploy([...args, '--secrets-file', 'fixture'], gateway, app, () => text).error);
  }
  checkSecrets('ORIGIN_CLIENT_ID=test-id\nORIGIN_CLIENT_SECRET=test-secret', true, app);
});

test('the release template, all present TOMLs and all deploy aliases use the same checks', () => {
  checkReleaseWorkers();
  for (const app of readdirSync('apps', { withFileTypes: true })) {
    if (!app.isDirectory()) continue;
    const scripts = JSON.parse(readFileSync('apps/' + app.name + '/package.json')).scripts;
    for (const [name, command] of Object.entries(scripts)) {
      if (!/^deploy(:|$)/.test(name)) continue;
      assert.match(command, /node \.\.\/\.\.\/scripts\/wrangler-deploy\.mjs/);
      assert.doesNotMatch(command, /wrangler deploy/);
    }
  }
});

test('only the selected isolated development town-agent may explicitly offer a visitor handle', () => {
  const config = base + 'TOWN_DEPLOYMENT = "development"\nDEMO_CONNECT = "visitor"';
  assert.equal(planDeploy(args, config, 'town-agent').env, 'candidate');
  assert.ok(planDeploy(args, base + 'TOWN_DEPLOYMENT = "development"', 'town-agent').error);
  assert.ok(planDeploy(args, config.replace('development', 'production'), 'town-agent').error);
  assert.ok(planDeploy(args, config, 'another-worker').error);
  assert.ok(planDeploy(['-e', 'production'], config.replace('candidate', 'production'), 'town-agent').error);
  assert.throws(() => checkWorker(config));
});

test('a rejected upload cannot partially write the first secret', (t) => {
  // The only executable tool on this isolated PATH besides Node and Python is a local sentinel.
  const dir = mkdtempSync(resolve('.worker-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dir + '/scripts');
  mkdirSync(dir + '/apps/example', { recursive: true });
  copyFileSync('scripts/check-worker.mjs', dir + '/scripts/check-worker.mjs');
  symlinkSync(process.execPath, dir + '/node');
  const python = spawnSync('python3', ['-I', '-S', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
  symlinkSync(python.stdout.trim(), dir + '/python3');
  writeFileSync(dir + '/pnpm', '#!/bin/sh\necho unexpected-upload >&2\nexit 1\n', { mode: 0o700 });
  writeFileSync(dir + '/apps/example/wrangler.toml', base);
  writeFileSync(dir + '/apps/example/.secrets.candidate', 'RPC_TOKEN=sample\nDEMO_PERSONA_KEYS=sentinel\n');
  const run = spawnSync('/bin/bash', [resolve('scripts/set-cloudflare-secrets.sh'), 'candidate', 'apps/example'], {
    cwd: dir, env: { PATH: dir }, encoding: 'utf8',
  });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /forbidden demo/);
  assert.doesNotMatch(run.stdout + run.stderr, /sentinel|unexpected-upload/);
});

test('gateway deployment requires both Worker secrets and one reviewed Service Auth policy', async () => {
  const { checkOriginAccess } = await import('../scripts/check-origin-access.mjs');
  const id = '11111111-1111-1111-1111-111111111111';
  const env = { CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), ORIGIN_ACCESS_READ_TOKEN: 'mock', ORIGIN_SERVICE_TOKEN_ID: id };
  const worker = { name: 'example', vars: { ORIGIN_AUTH: 'cloudflare-access', ORIGIN: 'https://origin.example' } };
  const bindings = ['ORIGIN_CLIENT_SECRET','ORIGIN_CLIENT_ID'].map(name => ({ name, type: 'secret_text' }));
  const app = { domain: 'origin.example', type: 'self_hosted', id };
  const policy = { decision: 'non_identity', include: [{ service_token: { token_id: id } }] };
  const run = (rows, page) => checkOriginAccess(worker, env, async (url, opts) => {
    assert.equal(new URL(url).hostname, 'api.cloudflare.com');
    assert.equal(opts.redirect, 'error');
    return { ok: true, json: async () => ({ success: true, result: rows.shift(), result_info: page }) };
  });
  await run([bindings, [app], [policy]]);
  for (const rows of [[bindings.slice(1)], [bindings, []], [bindings, [app, app]],
    [bindings, [{ ...app, domain: 'origin.example/private' }]], [bindings, [app], [policy, {decision:'bypass'}]],
    [bindings, [app], [{ ...policy, decision:'allow' }]],
    [bindings, [app], [{ ...policy, include:[{ everyone:{} }] }]],
    [bindings, [app], [{ ...policy, include:[{service_token:{token_id:'other'}}] }]]]) {
    await assert.rejects(run(rows), /gateway not ready/);
  }
  await assert.rejects(run([bindings], { total_count: 1000 }), /gateway not ready/);
  await assert.rejects(checkOriginAccess(worker, {}, () => assert.fail()), /gateway not ready/);
});
