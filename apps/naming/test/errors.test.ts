// Audit P8-5 — negative twin of poc/P8-town-value/rpc-token-in-error.mjs: a failed chain read never carries the
// gateway token, the RPC URL, or any URL, in what an anonymous caller (or the log) receives.
import { describe, expect, it } from 'vitest';
import { createPublicClient, http } from 'viem';
import { publicError } from '../worker/errors';

const TOKEN = 'POC-TOKEN-NOT-REAL-0123456789abcdefghijklmn';
const RPC_URL = `https://rpc.example.town/?k=${TOKEN}`;

describe('publicError (audit P8-5)', () => {
  const modes: Record<string, () => Promise<Response>> = {
    'origin 502 html relayed': async () => new Response('<html><title>502 Bad Gateway</title></html>', { status: 502, headers: { 'content-type': 'application/json' } }),
    'fetch throws': async () => { throw new TypeError('Network connection lost.'); },
  };
  for (const [name, fetchFn] of Object.entries(modes)) {
    it(`never returns the token: ${name}`, async () => {
      const url = `${RPC_URL}&b=${crypto.randomUUID()}`;
      const client = createPublicClient({ transport: http(url, { retryCount: 0, fetchFn }) });
      let raw = '';
      try { await client.getBlockNumber(); } catch (e) { raw = e instanceof Error ? e.message : String(e); }
      expect(raw, 'the client library does carry it — that is the hazard').toContain(TOKEN);
      const said = publicError(new Error(raw), { RPC_URL });
      expect(said).not.toContain(TOKEN);
      expect(said).not.toContain('rpc.example.town');
      expect(said).not.toMatch(/https?:\/\//);
      expect(said.length).toBeLessThanOrEqual(160);
    });
  }
  it('redacts the token even when it is split across no URL, and Bearer values', () => {
    expect(publicError(`boom ${TOKEN} Bearer abc.def`, { RPC_URL })).not.toMatch(/POC-TOKEN|abc\.def/);
  });
  it('keeps an ordinary reason readable', () => {
    expect(publicError(new Error('The contract reverted: NameTaken'), { RPC_URL })).toBe('The contract reverted: NameTaken');
  });
});
