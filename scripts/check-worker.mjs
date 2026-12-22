// Offline policy shared by the build, release, deploy and secret-upload paths.
// Parse TOML structurally: dotted/quoted keys, inline tables and comments matter.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const normalized = (key) => key.replace(/[^a-z0-9]/gi, '').toUpperCase();
const demo = (key) => /DEMO|PERSONASIGN/.test(normalized(key));
const signing = /PRIVATEKEY|CUSTODIANKEY|SIGNERKEY$|SIGNINGKEY$|MNEMONIC|SEEDPHRASE/;
const unsafe = 'remove demo access, signing material or retained variables from Worker configuration';

function inspect(table, visitorVars) {
  if (typeof table === 'string') {
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(table)) throw new Error(unsafe);
    return;
  }
  if (!table || typeof table !== 'object') return;
  for (const [name, value] of Object.entries(table)) {
    const key = normalized(name);
    if (table === visitorVars && name === 'TOWN_DEPLOYMENT') continue;
    if (table === visitorVars && name === 'DEMO_CONNECT' && typeof value === 'string' &&
        !/-----BEGIN|(?:0x)?[A-Fa-f0-9]{64}/.test(value)) continue;
    if (key === 'TOWNDEPLOYMENT' && value !== 'production') throw new Error(unsafe);
    if (demo(name) && !(/ENABLED$|SYSTEMSIGNING$/.test(key) && (value === false || value === 'false'))) throw new Error(unsafe);
    if (signing.test(key) || (key === 'KEEPVARS' && value !== false)) throw new Error(unsafe);
    if (key === 'BINDING' && typeof value === 'string' && (demo(value) || normalized(value) === 'TOWNDEPLOYMENT')) throw new Error(unsafe);
    if (key === 'REQUIRED' && Array.isArray(value) && value.some((id) => typeof id === 'string' && demo(id))) throw new Error(unsafe);
    inspect(value, visitorVars);
  }
}

// A named gateway is always remote. No named Worker may select the local test mode.
function checkGateway(defaults, workers) {
  for (const { vars } of [defaults, ...workers]) {
    if (Object.keys(vars ?? {}).some(name => ['ORIGINCLIENTID', 'ORIGINCLIENTSECRET'].includes(normalized(name)))) {
      throw new Error('gateway credentials belong in Worker secrets');
    }
  }
  for (const { vars } of workers) {
    let url;
    try { url = new URL(vars?.ORIGIN); } catch { throw new Error('gateway needs an HTTPS origin'); }
    if (vars.ORIGIN_AUTH !== 'cloudflare-access' || url.protocol !== 'https:' ||
        /^(?:127\.|\[::1\]$)|(?:^|\.)localhost\.?$/.test(url.hostname) ||
        (vars.ORIGIN !== url.origin && vars.ORIGIN !== url.origin + '/')) {
      throw new Error('gateway requires cloudflare-access and a bare HTTPS origin');
    }
  }
}

export function checkWorker(toml, env, app) {
  const parse = spawnSync('python3', ['-I', '-S', '-c',
    'import json,sys,tomllib; print(json.dumps(tomllib.loads(sys.stdin.read()), default=str, allow_nan=False))'],
  { input: toml, encoding: 'utf8' });
  // Parser diagnostics may quote operator data. Never forward them to CI.
  if (parse.status !== 0) throw new Error('cannot parse Worker TOML (requires Python 3.11+ with tomllib)');
  const { env: environments = {}, ...defaults } = JSON.parse(parse.stdout);
  if (!environments || typeof environments !== 'object' || Array.isArray(environments)) {
    throw new Error('invalid Worker environment declarations');
  }
  if (env !== undefined && (!/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(env) ||
      !Object.hasOwn(environments, env) || typeof environments[env] !== 'object' || Array.isArray(environments[env]))) {
    throw new Error('environment is not declared in this app’s wrangler.toml');
  }
  // The release check supplies no target, so it never permits a demo door.
  const target = environments[env]?.vars;
  const visitor = env && app === 'town-agent' && target?.TOWN_DEPLOYMENT === 'development'
    && typeof target.DEMO_CONNECT === 'string' && target.DEMO_CONNECT.trim().length > 0
    && !/(^|[-_])(prod|production|live)($|[-_])/i.test(env);
  inspect(defaults);
  if (app === 'chain-gateway') checkGateway(defaults, env ? [environments[env]] : Object.values(environments));
  if (env) inspect(environments[env], visitor ? target : undefined);
  else for (const worker of Object.values(environments)) inspect(worker);
  return env ? environments[env] : undefined;
}

// The uploader reads literal NAME=value lines. Wrangler also supports a JSON string map.
// Check the entire input before the first put, including names after valid ones.
export function checkSecrets(text, linesOnly = false, app) {
  const invalid = new Error('invalid secret file or forbidden demo/deployment binding');
  let names;
  if (!linesOnly && text.trimStart().startsWith('{')) {
    let fields;
    try { fields = JSON.parse(text); } catch { throw invalid; }
    if (Object.values(fields).some((value) => typeof value !== 'string')) throw invalid;
    names = Object.keys(fields);
  } else {
    names = text.split(/\r?\n/).filter((line) => line && !line.startsWith('#'))
      .map((line) => /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1] ?? '');
  }
  for (const name of names) {
    if (app === 'chain-gateway' && ['ORIGIN', 'ORIGINAUTH'].includes(normalized(name))) throw invalid;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || demo(name) || normalized(name) === 'TOWNDEPLOYMENT') throw invalid;
  }
}

export function checkReleaseWorkers(root = '.') {
  const files = [join(root, 'wrangler.example.toml')];
  for (const app of readdirSync(join(root, 'apps'))) {
    const dir = join(root, 'apps', app);
    if (['wrangler.json', 'wrangler.jsonc'].some((file) => existsSync(join(dir, file)))) {
      throw new Error('use only wrangler.toml in ' + dir);
    }
    const file = join(dir, 'wrangler.toml');
    if (existsSync(file)) files.push(file);
  }
  for (const file of files) {
    try { checkWorker(readFileSync(file, 'utf8'), undefined, basename(dirname(file))); }
    catch (error) { throw new Error(file + ': ' + error.message); }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const [, , mode, env] = process.argv;
    if (!mode) checkReleaseWorkers();
    else {
      if (!['--secrets', '--target'].includes(mode) || !env) throw new Error('explicit environment required');
      checkWorker(readFileSync('wrangler.toml', 'utf8'), env, basename(process.cwd()));
      if (mode === '--secrets') checkSecrets(readFileSync('.secrets.' + env, 'utf8'), true, basename(process.cwd()));
    }
  } catch (error) {
    console.error('Worker check failed: ' + error.message);
    process.exitCode = 2;
  }
}
