// The one redaction rule (audit fix-up 5): what a configured value contributes, and what it leaves alone.
import { describe, expect, it } from 'vitest';
import { clip, envFileEntries, envFilePairs, redactResponse, redactorFor, withRedaction } from '../../src/index.js';

describe('redactorFor — what configuration is secret', () => {
  const r = redactorFor({
    CHAIN_APP_TOKEN_CHARTER: 'tok_ABCDEF123456',
    RPC_URL: 'https://rpc.town.example/?k=QUERYKEY987654',
    PROVIDER_URL: 'https://eth.provider.example/v2/pathKey0123456789abcdef',
    GRAPHDB_URL: 'https://indexer:PASSWORD55@graphdb.example/repositories/kb/statements',
    GRAPHDB_USER: 'indexer', GRAPHDB_PASSWORD: 'PASSWORD55',
    PUBLIC_ORIGIN: 'https://town.example',
    REGISTRY: '0x' + 'ab'.repeat(20),
    GATEWAY_PUBLIC_KEY: 'pk_0123456789',
    KV: { get() { return null; } },
  });
  it('a token is removed wherever it appears, and its URL-encoded form', () => {
    expect(r('calling with tok_ABCDEF123456 and tok_ABCDEF123456')).toBe('calling with [redacted] and [redacted]');
  });
  it('a configured URL\'s secret parts are removed where they stand; its public parts stay (fix-up 6)', () => {
    expect(r('HTTP request failed. URL: https://rpc.town.example/?k=QUERYKEY987654 body')).toBe('HTTP request failed. URL: https://rpc.town.example/?k=[redacted] body');
    expect(r('k=QUERYKEY987654')).toBe('k=[redacted]');
    expect(r('to https://indexer:PASSWORD55@graphdb.example/repositories/kb/statements')).toBe('to https://indexer:[redacted]@graphdb.example/repositories/kb/statements');
    expect(r(`Basic ${btoa('indexer:PASSWORD55')}`)).toBe('Basic [redacted]');
  });
  it('public configuration is left alone: a URL with no secret part, an address, a PUBLIC name, a binding', () => {
    expect(r('see https://town.example/find and 0x' + 'ab'.repeat(20) + ' pk_0123456789')).toBe('see https://town.example/find and 0x' + 'ab'.repeat(20) + ' pk_0123456789');
  });
  it('no configuration, no change', () => {
    expect(redactorFor({})('anything https://x.example/?k=123456789')).toBe('anything https://x.example/?k=123456789');
  });
});

describe('registration is by name and structure, never by how a value looks (fix-up 7, regression R7-6)', () => {
  // At 392d304 a redirect to a public slug kept it; fix-up 5's shape rule registered any long letters-and-digits path
  // segment or query value of any configured URL, so `PORTAL_FIND`'s slug became `[redacted]` in a Location header.
  const slugUrl = 'https://town.example/find/communityevents2026overview?tab=communityevents2026overview';
  it('a public configured URL\'s path and query values are not registered', () => {
    const r = redactorFor({ PORTAL_FIND: slugUrl, PROVIDER_URL: 'https://eth.provider.example/v2/pathKey0123456789abcdef' });
    expect(r.needles).toEqual([]);
    expect(r(`Location: ${slugUrl}`)).toBe(`Location: ${slugUrl}`);
  });
  it('discovery-web: the redirect to the configured portal keeps its slug and query', async () => {
    const web = (await import(new URL('../../../../apps/discovery-web/worker/index.ts', import.meta.url).pathname)).default as { fetch(r: Request, e: unknown): Promise<Response> };
    const res = await web.fetch(new Request('https://discovery.example/?q=grief'), { PORTAL_FIND: slugUrl, REGISTRY: { fetch: async () => new Response('') } });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://town.example/find/communityevents2026overview?tab=communityevents2026overview&q=grief');
  });
  it('a key carried in a URL is registered when its parameter or configuration name says it is one', () => {
    const r = redactorFor({ PROVIDER_URL: 'https://eth.provider.example/rpc?apikey=pathKey0123456789abcdef', PROVIDER_API_KEY: 'otherKey0123456789' });
    expect(r('https://eth.provider.example/rpc?apikey=pathKey0123456789abcdef otherKey0123456789')).toBe('https://eth.provider.example/rpc?apikey=[redacted] [redacted]');
  });
});

describe('the Worker boundary', () => {
  const env = { API_TOKEN: 'SECRETtoken42', UPSTREAM_URL: 'https://up.example/x?key=SECRETkey43' };
  it('a response body, a header and a thrown error carry no configured secret', async () => {
    const w = withRedaction({
      async fetch(req: Request, e: typeof env) {
        if (new URL(req.url).pathname === '/throw') throw new Error(`upstream ${e.UPSTREAM_URL} said no`);
        return new Response(JSON.stringify({ error: `GraphDB 400: ${e.UPSTREAM_URL} ${e.API_TOKEN}` }), { status: 400, headers: { 'content-type': 'application/json', location: e.UPSTREAM_URL } });
      },
    });
    const res = await w.fetch(new Request('https://w/'), env);
    const body = await res.text();
    expect(body).toBe(JSON.stringify({ error: 'GraphDB 400: https://up.example/x?key=[redacted] [redacted]' }));
    expect(res.headers.get('location')).toBe('https://up.example/x?key=[redacted]');
    await expect(w.fetch(new Request('https://w/throw'), env)).rejects.toThrow('upstream https://up.example/x?key=[redacted] said no');
  });
  it('an event stream is redacted event by event', async () => {
    const enc = new TextEncoder();
    const stream = new ReadableStream({ start(c) { c.enqueue(enc.encode('data: SECRET')); c.enqueue(enc.encode('token42\n\ndata: ok\n\n')); c.close(); } });
    const res = await redactResponse(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), redactorFor(env));
    expect(await res.text()).toBe('data: [redacted]\n\ndata: ok\n\n');
  });
});

describe('envFileEntries', () => {
  it('reads KEY=value lines with quotes', () => {
    expect(envFileEntries("A=1\nB='two'\nexport C=\"three\"\n# x\n")).toEqual({ A: '1', B: 'two', C: 'three' });
  });
});

describe('matching is exact: nothing shorter than a configured secret is removed (fix-up 6)', () => {
  it('a truncated secret is NOT matched by its head — a site cuts AFTER redacting (`clip`)', () => {
    const r = redactorFor({ API_TOKEN: 'tok_ABCDEF123456' });
    expect(r('body: tok_ABCDEF12')).toBe('body: tok_ABCDEF12');
    expect(clip('body: tok_ABCDEF123456 and more', 12, r)).toBe('body: [redac');
  });
});

describe('a public asset leaves as it came (fix-up 7, regression R7-7)', () => {
  // At 392d304 the naming Worker served a 4 MiB public asset with its Content-Length; fix-up 6 streamed every body
  // through the byte redactor, dropping the header and copying the bytes even when nothing matched.
  const env = { RPC_URL: 'https://rpc.town.example/?k=GATEWAYtoken0042xyz', ASSETS: undefined as unknown };
  const big = new Uint8Array(4 * 1024 * 1024).map((_, i) => (i * 31) & 0xff);
  const naming = async (asset: () => Response) => {
    const w = (await import(new URL('../../../../apps/naming/worker/index.ts', import.meta.url).pathname)).default as { fetch(r: Request, e: unknown, c: unknown): Promise<Response> };
    return w.fetch(new Request('https://naming.example/assets/app.bin'), { ...env, ASSETS: { fetch: async () => asset() } }, { waitUntil: () => undefined });
  };
  it('a binary asset: the same body object, every header, Content-Length included', async () => {
    const body = new Response(big).body!;
    const res = await naming(() => new Response(body, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(big.byteLength), etag: '"v1"' } }));
    expect(res.headers.get('content-length')).toBe(String(big.byteLength));
    expect(res.headers.get('etag')).toBe('"v1"');
    expect(res.body).toBe(body);
  });
  it('a text asset where nothing matches keeps its Content-Length and bytes', async () => {
    const js = 'console.log("public bundle");\n'.repeat(100_000);
    const res = await naming(() => new Response(js, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'content-length': String(new TextEncoder().encode(js).byteLength) } }));
    expect(res.headers.get('content-length')).toBe(String(new TextEncoder().encode(js).byteLength));
    expect(await res.text()).toBe(js);
  });
  it('a text body that does carry a configured secret is redacted, with its new length', async () => {
    const text = 'see https://rpc.town.example/?k=GATEWAYtoken0042xyz now';
    const res = await redactResponse(new Response(text, { headers: { 'content-type': 'application/json', 'content-length': String(text.length) } }), redactorFor(env));
    const out = await res.text();
    expect(out).toBe('see https://rpc.town.example/?k=[redacted] now');
    expect(res.headers.get('content-length')).toBe(String(out.length));
  });
});

