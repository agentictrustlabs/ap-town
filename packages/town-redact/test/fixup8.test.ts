// Fix-up 8 (regressions R8-4, R8-5).
// R8-4: a credential name is matched as a WHOLE name or word, never as a substring. At 392d304 a public card URL ending
// `?author=alice-smith` was published as configured; fix-ups 5–7 matched `AUTH` inside `author` and published
// `?author=[redacted]`.
// R8-5: a text body streams through the redactor. At 392d304 the naming Worker returned its JavaScript bundle as the
// first chunk arrived; fix-up 7 read a text body with a declared length whole before returning any of it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSecretName, isSecretParam, redactResponse, redactorFor } from '../src/index.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const LOOK_ALIKES = ['author', 'authority', 'keyword', 'tokenizer', 'passport', 'signal', 'secretary'];
const VALUE = 'alice-smith-0042';

describe('credential names are whole names, never substrings (fix-up 8, regression R8-4)', () => {
  it.each(LOOK_ALIKES)('query parameter %s is public: its value is kept', (name) => {
    for (const n of [name, name.toUpperCase(), name[0]!.toUpperCase() + name.slice(1)]) {
      const url = `https://cards.example/agent.json?${n}=${VALUE}`;
      expect(redactorFor({ CATALOG_CARDS: url })(url)).toBe(url);
      expect(isSecretParam(n)).toBe(false);
    }
  });

  it.each(LOOK_ALIKES)('configuration name %s (and as a word of a longer name) is public', (name) => {
    for (const n of [name.toUpperCase(), `CARD_${name.toUpperCase()}`, `${name}Url`]) {
      expect(redactorFor({ [n]: VALUE })(`x ${VALUE} y`)).toBe(`x ${VALUE} y`);
      expect(isSecretName(n)).toBe(false);
    }
  });

  const PARAMS = ['key', 'k', 'token', 'access_token', 'api_key', 'apikey', 'secret', 'password', 'pass', 'pwd', 'sig', 'signature', 'auth', 'authorization', 'bearer', 'credential'];
  const forms = (n: string) => {
    const words = n.split('_');
    const camel = words[0] + words.slice(1).map((w) => w[0]!.toUpperCase() + w.slice(1)).join('');
    return [...new Set([n, n.toUpperCase(), words.join('-'), words.join('-').toUpperCase(), camel])];
  };
  it.each(PARAMS)('query parameter %s is a credential, in its common separators and cases', (name) => {
    for (const n of forms(name)) {
      const url = `https://rpc.example/x?${n}=${VALUE}`;
      expect(redactorFor({ RPC_URL: url })(url)).toBe(`https://rpc.example/x?${n}=[redacted]`);
      expect(isSecretParam(n)).toBe(true);
    }
  });

  it.each(['GRAPHDB_PASSWORD', 'INDEXER_TOKEN', 'ESTATE_HEARTBEAT_TOKENS', 'ANTHROPIC_API_KEY', 'TOWN_SIGNER_KEY', 'HANDLE_SECRET',
    'AP_TOWN_SECRETS', 'CONTEXT_AGENT_CREDENTIALS_2', 'GATEWAY_SESSION_WIRE_0xabc', 'GATEWAY_PRIVATE_KEY', 'AUTH_HEADER',
    'AUTHORIZATION', 'UPSTREAM_BEARER', 'apiKey', 'accessToken', 'token', 'MY_APIKEY'])('configuration name %s is a secret', (name) => {
    expect(isSecretName(name)).toBe(true);
    expect(redactorFor({ [name]: VALUE })(`x ${VALUE} y`)).toBe('x [redacted] y');
  });

  it.each(['GATEWAY_PUBLIC_KEY', 'PWD', 'TOP_K', 'UNIVERSAL_SIGNATURE_VALIDATOR', 'OAUTH_ISSUER_URL'])('configuration name %s is not a secret', (name) => {
    expect(isSecretName(name)).toBe(false);
  });

  it('the registry catalog publishes a declared card URL ending ?author=alice-smith as configured', async () => {
    const cardUrl = 'https://cards.example/agents/helper.json?author=alice-smith';
    vi.stubGlobal('fetch', async (u: unknown) => {
      if (String(u) === cardUrl) return Response.json({ name: 'Helper', description: 'a public card' });
      throw new Error('unexpected fetch ' + String(u));
    });
    const registry = (await import(new URL('../../../apps/registry/src/index.ts', import.meta.url).pathname)).default as { request(p: string, i: RequestInit, e: unknown): Promise<Response> };
    const env = { CATALOG_CARDS: cardUrl, MCP: { fetch: async () => Response.json({ ok: true, results: [] }) } };
    const res = await registry.request('/.well-known/ai-catalog.json', {}, env);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(cardUrl);
    expect(body).not.toContain('[redacted]');
  });
});

describe('a text body streams through the redactor (fix-up 8, regression R8-5)', () => {
  const env = { RPC_URL: 'https://rpc.town.example/?k=GATEWAYtoken0042xyz' };
  const enc = new TextEncoder();
  /** A body whose last chunk is held until `release()` is called. */
  function gated(chunks: string[]) {
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(ctl) {
        if (i === chunks.length - 1) await gate;
        if (i < chunks.length) ctl.enqueue(enc.encode(chunks[i++]!));
        else ctl.close();
      },
    });
    return { body, release };
  }

  it('the first chunk of a declared-length JavaScript bundle leaves before the last one arrives', async () => {
    const head = 'console.log("public bundle");\n'.repeat(10_000);
    const tail = 'export {};\n';
    const { body, release } = gated([head, tail]);
    const length = enc.encode(head + tail).byteLength;
    const pending = redactResponse(new Response(body, { headers: { 'content-type': 'text/javascript', 'content-length': String(length) } }), redactorFor(env));
    // Both the response and its first chunk must arrive while the last chunk is still held upstream.
    const firstOf = pending.then(async (res) => ({ res, reader: res.body!.getReader(), }))
      .then(async (x) => ({ ...x, first: await x.reader.read() }));
    const early = await Promise.race([firstOf, new Promise<'blocked'>((r) => setTimeout(() => r('blocked'), 500))]);
    release();
    expect(early).not.toBe('blocked');
    const { res, reader, first } = early as Awaited<typeof firstOf>;
    const got = [new TextDecoder().decode(first.value)];
    for (;;) { const n = await reader.read(); if (n.done) break; got.push(new TextDecoder().decode(n.value)); }
    expect(got.join('')).toBe(head + tail);
    expect(res.headers.get('content-length')).toBeNull();
  });

  it('a secret split across two chunks is still removed', async () => {
    const { body, release } = gated(['before https://rpc.town.example/?k=GATEWAYto', 'ken0042xyz after']);
    release();
    const res = await redactResponse(new Response(body, { headers: { 'content-type': 'text/plain', 'content-length': '60' } }), redactorFor(env));
    expect(await res.text()).toBe('before https://rpc.town.example/?k=[redacted] after');
  });
});
