// THE TOWN'S REGISTRY — estates, their status, their heartbeat tokens and the town's descriptor, WRITTEN at runtime
// into the town's own store (TOWN_DATA) instead of committed to towns/<town>/town.yaml and redeployed.
//
// Reads are public: an estate's row is what the portal already shows. Writes need a bearer token: the town ops token,
// or a registry writer's token whose sha256 the operator registered (the create-estate site, the estate builder, AP
// Studio). Every estate write is checked against the town it would make, with the same rules a town.yaml meets.
// A heartbeat token is written and never read back out.
import { checkEstateWrite, estateNow, forgetTown, storedEstates, TOWN_KEYS, townErrors, validateTown, type TownDataKv, type TownEstate } from '@ap-town/town-model';
import { operatorAuthorized } from './pulse-perf';

export interface RegistryEnv { TOWN: string; TOWN_DATA?: TownDataKv; TOWN_OPS_TOKEN?: string }

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Who is writing: `ops` (the town ops token), a registered writer's label, or null. */
export async function writerOf(env: RegistryEnv, authorization: string | null): Promise<string | null> {
  if (operatorAuthorized(env.TOWN_OPS_TOKEN, authorization)) return 'ops';
  const token = (authorization ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token || !env.TOWN_DATA) return null;
  const row = await env.TOWN_DATA.get(TOWN_KEYS.writer(await sha256Hex(token)));
  if (!row) return null;
  try { return (JSON.parse(row) as { label?: string }).label ?? 'writer'; } catch { return 'writer'; }
}

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The signed town descriptor, as stored: what /.well-known/ap-town.json serves byte for byte. */
export async function descriptorResponse(env: RegistryEnv): Promise<Response> {
  const d = env.TOWN_DATA ? await env.TOWN_DATA.get(TOWN_KEYS.descriptor) : null;
  if (!d) return json({ error: 'no_descriptor', detail: 'this town has not published a descriptor yet' }, 404);
  return new Response(d, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=60', 'access-control-allow-origin': '*' } });
}

/** `/api/registry/…` — `path` is what follows `/api/registry`. */
export async function registry(path: string, req: Request, env: RegistryEnv): Promise<Response> {
  const kv = env.TOWN_DATA;
  if (req.method === 'OPTIONS') return new Response(null, { headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, PUT, POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type' } });
  if (!kv) return json({ error: 'no_store', detail: 'this town has no store (TOWN_DATA): its estates are the compiled manifest' }, 501);
  const tokenless = { TOWN: env.TOWN, TOWN_DATA: kv };

  if (req.method === 'GET' && (path === '' || path === '/')) {
    return json({ town: env.TOWN, estates: await storedEstates(kv), ignored: townErrors(env.TOWN) });
  }
  if (req.method === 'GET' && path === '/estates') return json({ town: env.TOWN, estates: await storedEstates(kv) });
  const one = /^\/estates\/([^/]+)(\/status|\/heartbeat)?$/.exec(path);
  const oneId = one?.[1] ?? '';
  if (req.method === 'GET' && one && !one[2]) {
    const e = await estateNow(tokenless, oneId);
    return e ? json(e) : json({ error: 'not_found' }, 404);
  }

  const who = await writerOf(env, req.headers.get('authorization'));
  if (!who) return json({ error: 'unauthorized', detail: 'writing the registry needs the town ops token or a registered writer token' }, 401);
  let body: Record<string, unknown>;
  try { body = (await req.json()) as Record<string, unknown>; } catch { return json({ error: 'bad_request', detail: 'a JSON body' }, 400); }

  // An estate's row, whole. The id in the path is the id in the row.
  if (req.method === 'PUT' && one && !one[2]) {
    const id = oneId;
    if (!ID.test(id) || body.id !== id) return json({ error: 'bad_request', detail: 'the body is the estate row, and its id is the one in the path' }, 400);
    const row = body as unknown as TownEstate;
    const errors = await checkEstateWrite(tokenless, row);
    if (errors.length) return json({ error: 'invalid', errors }, 422);
    await kv.put(TOWN_KEYS.estate(id), JSON.stringify(row));
    forgetTown(env.TOWN);
    return json({ ok: true, estate: row, by: who });
  }
  // Stop or start: the row as the town has it now, with its status changed.
  if (req.method === 'POST' && one && one[2] === '/status') {
    const status = body.status;
    if (status !== 'stopped' && status !== 'running') return json({ error: 'bad_request', detail: 'status: stopped | running' }, 400);
    const now = await estateNow(tokenless, oneId);
    if (!now) return json({ error: 'not_found' }, 404);
    const { status: _old, ...rest } = now;
    const row: TownEstate = status === 'stopped' ? { ...rest, status: 'stopped' } : rest;
    await kv.put(TOWN_KEYS.estate(row.id), JSON.stringify(row));
    forgetTown(env.TOWN);
    return json({ ok: true, estate: row, by: who });
  }
  // The token the town presents at the estate's /ops/heartbeat. Write-only.
  if (req.method === 'PUT' && one && one[2] === '/heartbeat') {
    if (typeof body.token !== 'string' || body.token.length < 16) return json({ error: 'bad_request', detail: 'token: at least 16 characters' }, 400);
    if (!(await estateNow(tokenless, oneId))) return json({ error: 'not_found' }, 404);
    await kv.put(TOWN_KEYS.heartbeat(oneId), body.token);
    return json({ ok: true, by: who });
  }

  // The rest is the operator's alone.
  if (who !== 'ops') return json({ error: 'forbidden', detail: 'only the town ops token writes the manifest, the descriptor and the writers' }, 403);
  if (req.method === 'PUT' && path === '/descriptor') {
    // Stored and served as given. Readers check its signature and its deployment record against the chain;
    // this Worker holds no key and vouches for nothing.
    if (typeof body.descriptor !== 'object' || typeof body.signature !== 'string' || typeof body.signer !== 'string') return json({ error: 'bad_request', detail: '{ descriptor, signature, signer }' }, 400);
    const d = body.descriptor as { town?: string };
    if (d.town !== env.TOWN) return json({ error: 'bad_request', detail: `the descriptor is for town "${d.town}", not "${env.TOWN}"` }, 400);
    await kv.put(TOWN_KEYS.descriptor, JSON.stringify(body));
    return json({ ok: true });
  }
  if (req.method === 'PUT' && path === '/manifest') {
    if (body.town !== env.TOWN) return json({ error: 'bad_request', detail: `the manifest is for town "${String(body.town)}", not "${env.TOWN}"` }, 400);
    const v = validateTown({ ...body, estates: [...((body.estates as TownEstate[]) ?? []), ...(await storedEstates(kv)).filter((e) => !((body.estates as TownEstate[]) ?? []).some((x) => x.id === e.id))] });
    if (v.errors.length) return json({ error: 'invalid', errors: v.errors }, 422);
    await kv.put(TOWN_KEYS.manifest, JSON.stringify(body));
    forgetTown(env.TOWN);
    return json({ ok: true });
  }
  if (req.method === 'PUT' && path === '/writers') {
    if (typeof body.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(body.sha256) || typeof body.label !== 'string') return json({ error: 'bad_request', detail: '{ sha256: hex, label }' }, 400);
    await kv.put(TOWN_KEYS.writer(body.sha256), JSON.stringify({ label: body.label }));
    return json({ ok: true });
  }
  return json({ error: 'not_found' }, 404);
}
