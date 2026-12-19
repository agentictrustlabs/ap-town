import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { originHeaders } from '../src/index';

const target = { ORIGIN: 'https://node.invalid', ORIGIN_AUTH: 'cloudflare-access' };
const configured = { ...target, ORIGIN_CLIENT_ID: 'id-fixture', ORIGIN_CLIENT_SECRET: 'secret-fixture' };
describe('originHeaders', () => {
  it('sends the Cloudflare Access service-token pair when both secrets are set', () => {
    expect(originHeaders(configured)).toEqual({
      'content-type': 'application/json',
      'CF-Access-Client-Id': 'id-fixture',
      'CF-Access-Client-Secret': 'secret-fixture',
    });
  });

  it('refuses absent, partial or malformed service credentials', () => {
    expect(originHeaders(target)).toBeNull();
    expect(originHeaders({ ...target, ORIGIN_CLIENT_ID: 'id-only' })).toBeNull();
    expect(originHeaders({ ...target, ORIGIN_CLIENT_SECRET: 'only-secret' })).toBeNull();
    for (const value of ['', ' ', 'invalid\nheader']) {
      expect(originHeaders({ ...configured, ORIGIN_CLIENT_ID: value })).toBeNull();
      expect(originHeaders({ ...configured, ORIGIN_CLIENT_SECRET: value })).toBeNull();
    }
  });

  it('requires a bare HTTPS destination and an explicit mode', () => {
    for (const origin of ['', 'http://node.invalid', 'https://user@node.invalid', 'https://node.invalid/?k=x',
      'https://node.invalid/path', 'https://node.invalid/#x', 'https://localhost', 'https://[::1]', 'https://127.0.0.1']) {
      expect(originHeaders({ ...configured, ORIGIN: origin })).toBeNull();
    }
    for (const mode of [undefined, 'loopback', 'unknown']) {
      expect(originHeaders({ ...configured, ORIGIN_AUTH: mode })).toBeNull();
    }
  });

  it('permits only explicit, credential-free loopback development', () => {
    const local = { ORIGIN: 'http://127.0.0.1:8545/', ORIGIN_AUTH: 'loopback' };
    expect(originHeaders(local)).toEqual({ 'content-type': 'application/json' });
    expect(originHeaders({ ...configured, ...local })).toBeNull();
    expect(originHeaders({ ...local, ORIGIN: 'http://node.invalid' })).toBeNull();
    expect(originHeaders({ ...local, ORIGIN_AUTH: undefined })).toBeNull();
  });
});

describe('gateway boundary with a synthetic upstream', () => {
  afterEach(() => vi.unstubAllGlobals());
  const call = { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] };
  function setup(config: Parameters<typeof originHeaders>[0]) {
    const upstream = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', upstream);
    const cache = { match: vi.fn(async () => undefined), put: vi.fn(async () => undefined) };
    vi.stubGlobal('caches', { default: cache });
    const tokens = { get: vi.fn(async () => ({ app: 'test', readRps: 1, writeRps: 0 })) };
    const rate = { idFromName: () => ({}), get: () => ({ fetch: async () => Response.json({ ok: true }) }) };
    const env = { ...config, TOKENS: tokens as unknown as KVNamespace, RATE: rate as unknown as DurableObjectNamespace };
    const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const post = (body: unknown = call, authorization = 'Bearer app-fixture') => worker.fetch(new Request('https://gateway.invalid', {
      method: 'POST', headers: { authorization, 'CF-Access-Client-Id': 'caller-input' },
      body: JSON.stringify(body),
    }), env, ctx);
    const health = () => worker.fetch(new Request('https://gateway.invalid/healthz'), env, ctx);
    return { post, health, upstream, tokens, cache };
  }

  it('fails before the cache, token store or origin when not ready', async () => {
    const s = setup({ ...target, ORIGIN_CLIENT_ID: 'only-id' });
    expect((await s.health()).status).toBe(503);
    expect((await s.post()).status).toBe(503);
    expect(s.tokens.get).not.toHaveBeenCalled();
    expect(s.cache.match).not.toHaveBeenCalled();
    expect(s.upstream).not.toHaveBeenCalled();
  });

  it('still requires caller authorization and a permitted method', async () => {
    const s = setup(configured);
    expect((await s.post(call, '')).status).toBe(401);
    expect((await s.post({ ...call, method: 'unsupported' })).status).toBe(403);
    expect(s.upstream).not.toHaveBeenCalled();
    expect(s.cache.match).not.toHaveBeenCalled();
  });

  it('forwards only gateway credentials for cache misses and batches, and leaves RPC errors uncached', async () => {
    const s = setup(configured);
    s.upstream.mockResolvedValueOnce(Response.json({ result: 'synthetic' }))
      .mockResolvedValueOnce(Response.json([{ result: 'synthetic' }]))
      .mockResolvedValueOnce(Response.json({ error: { code: -32602 } }));
    expect((await s.health()).status).toBe(200);
    expect((await s.post()).status).toBe(200);
    expect((await s.post([call])).status).toBe(200);
    expect((await s.post()).status).toBe(200);
    expect(s.upstream).toHaveBeenCalledTimes(3);
    for (const [url, init] of s.upstream.mock.calls) {
      expect(url).toBe(target.ORIGIN);
      expect(init?.headers).toEqual(originHeaders(configured));
      expect(init?.redirect).toBe('manual');
    }
    expect(s.cache.put).toHaveBeenCalledTimes(1);
  });

  it('does not relay redirects, upstream diagnostics or login pages, and never caches them', async () => {
    const s = setup(configured);
    for (const status of [302, 401, 403, 500, 200]) {
      s.upstream.mockResolvedValueOnce(new Response('private upstream diagnostic', {
        status, headers: { 'content-type': 'text/html', location: 'https://elsewhere.invalid' },
      }));
      const res = await s.post();
      expect(res.status).toBe(502);
      expect(res.headers.has('location')).toBe(false);
      expect(await res.text()).not.toContain('private');
    }
    s.upstream.mockRejectedValueOnce(new Error('private diagnostic'));
    expect((await s.post()).status).toBe(502);
    expect(s.cache.put).not.toHaveBeenCalled();
  });
});
