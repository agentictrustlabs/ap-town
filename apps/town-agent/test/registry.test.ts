import { describe, expect, it } from 'vitest';
import { forgetTown, hydrateTown, TOWN_KEYS, type TownDataKv } from '@ap-town/town-model';
import { descriptorResponse, registry, sha256Hex } from '../worker/registry';

const memKv = (): TownDataKv & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return {
    data,
    async get(k) { return data.get(k) ?? null; },
    async put(k, v) { data.set(k, v); },
    async list({ prefix }) { return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
  };
};

const OPS = 'ops-token-for-tests-0123456789';
const row = (id: string) => ({ id, repo: 'agentictrustlabs/ap-home', home: `https://${id}-home.example`, edge: `https://${id}-edge.example`, a2a: `https://${id}-a2a.example`, nameRoots: ['me', 'org'] });
const manifest = { town: 'newtown', status: 'demo', chain: { id: 3432062, generation: '5', rpc: 'https://rpc.example', deployment: 'newtown' }, estates: [], services: [] };
const call = (env: Parameters<typeof registry>[2], method: string, path: string, body?: unknown, token = OPS) =>
  registry(path, new Request(`https://town.example/api/registry${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }), env);

describe('the town registry', () => {
  it('a new town and its first estate are writes, and the town agent then serves them', async () => {
    const kv = memKv();
    const env = { TOWN: 'newtown', TOWN_DATA: kv, TOWN_OPS_TOKEN: OPS };
    expect((await call(env, 'PUT', '/manifest', manifest)).status).toBe(200);
    const put = await call(env, 'PUT', '/estates/first', row('first'));
    expect(put.status).toBe(200);
    forgetTown('newtown');
    const town = await hydrateTown(env, { compiled: {} });
    expect(town.estates.map((e) => e.id)).toEqual(['first']);
  });

  it('a registered writer may write estates but not the manifest; a stranger may write nothing', async () => {
    const kv = memKv();
    const env = { TOWN: 'newtown', TOWN_DATA: kv, TOWN_OPS_TOKEN: OPS };
    await call(env, 'PUT', '/manifest', manifest);
    const site = 'site-writer-token-abcdefghijklmnop';
    expect((await call(env, 'PUT', '/writers', { sha256: await sha256Hex(site), label: 'create-estate site' })).status).toBe(200);
    expect((await call(env, 'PUT', '/estates/second', row('second'), site)).status).toBe(200);
    expect((await call(env, 'PUT', '/manifest', manifest, site)).status).toBe(403);
    expect((await call(env, 'PUT', '/estates/third', row('third'), 'nobody-at-all-0123456789')).status).toBe(401);
  });

  it('an estate row that would make the town invalid is refused with the reasons', async () => {
    const kv = memKv();
    const env = { TOWN: 'newtown', TOWN_DATA: kv, TOWN_OPS_TOKEN: OPS };
    await call(env, 'PUT', '/manifest', manifest);
    const r = await call(env, 'PUT', '/estates/bad', { ...row('bad'), home: 'http://not-https' });
    expect(r.status).toBe(422);
    expect(JSON.stringify(await r.json())).toMatch(/home/);
    expect((await call(env, 'PUT', '/estates/a', row('b'))).status).toBe(400);
  });

  it('stop and start change only the status', async () => {
    const kv = memKv();
    const env = { TOWN: 'newtown', TOWN_DATA: kv, TOWN_OPS_TOKEN: OPS };
    await call(env, 'PUT', '/manifest', manifest);
    await call(env, 'PUT', '/estates/first', row('first'));
    await call(env, 'POST', '/estates/first/status', { status: 'stopped' });
    expect(JSON.parse(kv.data.get(TOWN_KEYS.estate('first'))!).status).toBe('stopped');
    await call(env, 'POST', '/estates/first/status', { status: 'running' });
    expect(JSON.parse(kv.data.get(TOWN_KEYS.estate('first'))!)).toEqual(row('first'));
  });

  it('a heartbeat token is stored and never served back', async () => {
    const kv = memKv();
    const env = { TOWN: 'newtown', TOWN_DATA: kv, TOWN_OPS_TOKEN: OPS };
    await call(env, 'PUT', '/manifest', manifest);
    await call(env, 'PUT', '/estates/first', row('first'));
    expect((await call(env, 'PUT', '/estates/first/heartbeat', { token: 'heartbeat-secret-0123456789' })).status).toBe(200);
    expect(kv.data.get(TOWN_KEYS.heartbeat('first'))).toBe('heartbeat-secret-0123456789');
    const read = await registry('/estates/first', new Request('https://town.example/api/registry/estates/first'), env);
    expect(await read.text()).not.toMatch(/heartbeat-secret/);
  });

  it('the descriptor is stored by the operator and served verbatim; one for another town is refused', async () => {
    const kv = memKv();
    const env = { TOWN: 'newtown', TOWN_DATA: kv, TOWN_OPS_TOKEN: OPS };
    expect((await descriptorResponse(env)).status).toBe(404);
    const signed = { descriptor: { town: 'newtown', chain: { id: 3432062, generation: '5' } }, signature: '0xabc', signer: '0x9AAb0175872f3737Aa8F3e5770929860a5b91f55' };
    expect((await call(env, 'PUT', '/descriptor', { ...signed, descriptor: { town: 'other' } })).status).toBe(400);
    expect((await call(env, 'PUT', '/descriptor', signed)).status).toBe(200);
    expect(await (await descriptorResponse(env)).json()).toEqual(signed);
  });

  it('a town with no store says so rather than pretending to accept writes', async () => {
    expect((await call({ TOWN: 'x', TOWN_OPS_TOKEN: OPS }, 'PUT', '/estates/a', row('a'))).status).toBe(501);
  });
});
