// The one redaction rule (audit fix-up 5): what a configured value contributes, and what it leaves alone.
import { describe, expect, it } from 'vitest';
import { envFileEntries, redactResponse, redactorFor, withRedaction } from '../../src/index.js';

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
  it('a configured URL with a secret part is reported as scheme and host; the part is removed on its own too', () => {
    expect(r('HTTP request failed. URL: https://rpc.town.example/?k=QUERYKEY987654 body')).toBe('HTTP request failed. URL: https://rpc.town.example body');
    expect(r('k=QUERYKEY987654')).toBe('k=[redacted]');
    expect(r('POST https://eth.provider.example/v2/pathKey0123456789abcdef failed')).toBe('POST https://eth.provider.example failed');
    expect(r('/v2/pathKey0123456789abcdef')).toBe('/v2/[redacted]');
    expect(r('to https://indexer:PASSWORD55@graphdb.example/repositories/kb/statements')).toBe('to https://graphdb.example');
    expect(r(`Basic ${btoa('indexer:PASSWORD55')}`)).toBe('Basic [redacted]');
  });
  it('public configuration is left alone: a URL with no secret part, an address, a PUBLIC name, a binding', () => {
    expect(r('see https://town.example/find and 0x' + 'ab'.repeat(20) + ' pk_0123456789')).toBe('see https://town.example/find and 0x' + 'ab'.repeat(20) + ' pk_0123456789');
  });
  it('no configuration, no change', () => {
    expect(redactorFor({})('anything https://x.example/?k=123456789')).toBe('anything https://x.example/?k=123456789');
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
    expect(body).toBe(JSON.stringify({ error: 'GraphDB 400: https://up.example [redacted]' }));
    expect(res.headers.get('location')).toBe('https://up.example');
    await expect(w.fetch(new Request('https://w/throw'), env)).rejects.toThrow('upstream https://up.example said no');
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

describe('a secret cut short is still removed', () => {
  it('a truncated token or query value at the end of a sliced text', () => {
    const r = redactorFor({ API_TOKEN: 'tok_ABCDEF123456', RPC_URL: 'https://rpc.example/?k=QUERYKEY987654' });
    expect(r('body: tok_ABCDEF12')).toBe('body: [redacted]');
    expect(r('"https://rpc.example/?k=QUERYKEY9"')).toBe('"https://rpc.example/?k=[redacted]"');
    expect(r('tok_ABC is too short to be identified')).toBe('tok_ABC is too short to be identified');
  });
});
