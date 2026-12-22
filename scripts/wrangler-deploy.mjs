// A deploy always names ONE environment in the exact file checked here. pnpm can
// pass a literal "--" through, which otherwise makes Wrangler ignore --env.
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { checkOriginAccess } from './check-origin-access.mjs';
import { checkSecrets, checkWorker } from './check-worker.mjs';

export function planDeploy(argv, toml, app, readSecrets) {
  const args = argv.filter((a) => a !== '--');
  let env, secrets;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--env' || a === '-e' || a.startsWith('--env=')) {
      if (env !== undefined) return { error: '--env given more than once' };
      env = a.startsWith('--env=') ? a.slice(6) : (args[++i] ?? '');
    } else if (a === '--secrets-file' && !secrets && args[i + 1] && !args[i + 1].startsWith('-')) {
      secrets = args[++i];
    } else if (a === '--outdir' && args[i + 1] && !args[i + 1].startsWith('-')) {
      i++;
    } else if (!['--dry-run', '--minify', '--upload-source-maps'].includes(a)) {
      return { error: 'unsupported deployment argument (configuration overrides are disabled)' };
    }
  }
  if (env === undefined) return { error: 'no --env <id> specified' };
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(env)) return { error: 'not an environment name' };
  try { checkWorker(toml, env, app); }
  catch (error) { return { error: error.message }; }
  if (secrets) {
    try { checkSecrets(readSecrets(secrets), false, app); }
    catch { return { error: 'unreadable, invalid or unsafe secret file' }; }
  }
  return { env, args };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (!existsSync('wrangler.toml')) { console.error('wrangler-deploy: run from an app folder (no wrangler.toml here)'); process.exit(2); }
  const read = (file) => readFileSync(file, 'utf8');
  const plan = planDeploy(process.argv.slice(2), read('wrangler.toml'), basename(process.cwd()), read);
  if (plan.error) { console.error('refusing to deploy: ' + plan.error); process.exit(2); }
  if (basename(process.cwd()) === 'chain-gateway' && !plan.args.includes('--dry-run')) {
    try { await checkOriginAccess(checkWorker(read('wrangler.toml'), plan.env, 'chain-gateway')); }
    catch { console.error('refusing gateway upload: verify Worker secret names and Access Service Auth policy'); process.exit(2); }
  }
  const { ORIGIN_ACCESS_READ_TOKEN, ...childEnv } = process.env;
  console.log('wrangler deploy --env ' + plan.env);
  const r = spawnSync('pnpm', ['exec', 'wrangler', 'deploy', '--config', 'wrangler.toml', ...plan.args], { stdio: 'inherit', env: childEnv });
  process.exit(r.status ?? 1);
}
