// Only Cloudflare control-plane reads. Never fetch a configured origin or log a provider response.
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { checkWorker } from './check-worker.mjs';

const refused = 'gateway not ready: verify Worker secret bindings and the dedicated Access Service Auth policy';
const id = (s) => typeof s === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(s);
function requireReady(ok) { if (!ok) throw new Error(refused); }

export async function checkOriginAccess(worker, env = process.env, request = fetch) {
  const { CLOUDFLARE_ACCOUNT_ID: account, ORIGIN_ACCESS_READ_TOKEN: token, ORIGIN_SERVICE_TOKEN_ID: reviewed } = env;
  requireReady(/^[a-f0-9]{32}$/i.test(account ?? '') && token?.trim() && id(reviewed));
  requireReady(/^[A-Za-z0-9_-]+$/.test(worker?.name ?? '') && worker.vars.ORIGIN_AUTH === 'cloudflare-access');
  const origin = new URL(worker.vars.ORIGIN);
  requireReady(origin.protocol === 'https:' && !origin.port);
  const get = async path => {
    const res = await request('https://api.cloudflare.com/client/v4/accounts/' + account + path, {
      redirect: 'error', signal: AbortSignal.timeout(12000), headers: { Authorization: 'Bearer ' + token },
    });
    requireReady(res.ok);
    const data = await res.json();
    requireReady(data.success === true && Array.isArray(data.result));
    const page = data.result_info;
    requireReady(!page || (page.total_count === data.result.length && (page.total_pages ?? 1) <= 1));
    return data.result;
  };
  const secrets = await get('/workers/scripts/' + worker.name + '/secrets');
  requireReady(['ORIGIN_CLIENT_ID','ORIGIN_CLIENT_SECRET'].every(name =>
    secrets.some(s => s.name === name && s.type === 'secret_text')));
  const apps = await get('/access/apps?per_page=100');
  const matching = apps.filter(a => a.domain?.split('/')[0].toLowerCase() === origin.hostname);
  requireReady(matching.length === 1 && matching[0].type === 'self_hosted' &&
    matching[0].domain === origin.hostname && id(matching[0].id));
  const policies = await get('/access/apps/' + matching[0].id + '/policies?per_page=100');
  const [p] = policies;
  requireReady(policies.length === 1 && p.decision === 'non_identity' &&
    p.include?.length === 1 && p.include[0]?.service_token?.token_id === reviewed &&
    Object.keys(p.include[0]).length === 1 && !p.exclude?.length && !p.require?.length);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const env = process.argv[2];
    if (!env) throw new Error(refused);
    await checkOriginAccess(checkWorker(readFileSync('wrangler.toml','utf8'), env, 'chain-gateway'));
    console.log('Gateway metadata matched. Check network isolation and credential validity separately.');
  } catch { console.error(refused); process.exitCode = 1; }
}
