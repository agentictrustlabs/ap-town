// Audit P9-11 (fix-up round) — the connector reads a card a registry named, and a reply from the endpoint the card
// named, the way every other outbound call does: https only, no redirect followed, a byte cap.
import { describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { fetchCard, sendMessage } from '../src/gateway/a2a-client.js';

const CARD = { name: 'x', protocolVersion: '1.0', supportedInterfaces: [{ url: 'https://edge.example/api/a2a/x', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] };
const asFetch = (f: (u: string, i?: RequestInit) => Promise<Response>) => f as unknown as typeof fetch;

describe('the connector\'s outbound reads are bounded (audit P9-11, fix-up)', () => {
  it('control: a well-formed card is read', async () => {
    expect((await fetchCard('https://a.example/.well-known/agent-card.json', asFetch(async () => Response.json(CARD)))).ok).toBe(true);
  });
  it('a valid card over the byte cap is refused', async () => {
    const big = JSON.stringify({ ...CARD, pad: 'p'.repeat(400 * 1024) });
    expect((await fetchCard('https://a.example/.well-known/agent-card.json', asFetch(async () => new Response(big)))).ok).toBe(false);
  });
  it('a card URL that redirects is refused, not followed', async () => {
    const r = await fetchCard('https://a.example/.well-known/agent-card.json', asFetch(async (_u, i) => {
      if (i?.redirect === 'manual') return new Response(null, { status: 302, headers: { location: 'https://10.0.0.1/' } });
      const res = Response.json(CARD); Object.defineProperty(res, 'redirected', { value: true }); return res;
    }));
    expect(r.ok).toBe(false);
  });
  it('a card URL over http or at a private literal is never fetched', async () => {
    let called = false;
    const f = asFetch(async () => { called = true; return Response.json(CARD); });
    expect((await fetchCard('http://a.example/card', f)).ok).toBe(false);
    expect((await fetchCard('https://169.254.169.254/card', f)).ok).toBe(false);
    expect(called).toBe(false);
  });
  it('a reply over the byte cap is refused', async () => {
    const pk = generatePrivateKey();
    const id = { agent: privateKeyToAccount(pk).address, privateKey: pk, wire: { delegator: '0x' + '1'.repeat(40), delegate: privateKeyToAccount(pk).address, authority: '0x' + '0'.repeat(64), caveats: [], salt: '1', signature: '0xabcd' } } as never;
    const task = { id: 't', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ artifactId: 'a', parts: [{ text: 'x'.repeat(5 * 1024 * 1024) }] }] };
    const r = await sendMessage(id, 'https://edge.example/api/a2a/x', 'hi', { fetch: asFetch(async () => Response.json({ jsonrpc: '2.0', id: 1, result: { task } })) });
    expect(r.ok).toBe(false);
  });
});

describe('a refusal names an outbound URL by host and path only (fix-up 4 sweep)', () => {
  it('a card that cannot be read, or answers non-200: no userinfo or query string in the refusal', async () => {
    const { fetchCard } = await import('../src/gateway/a2a-client.js');
    const url = 'https://who:PASSsecret5@card.example/.well-known/agent-card.json?k=TOKENsecret6';
    const thrown = await fetchCard(url, (async () => { throw new Error(`fetch ${url} failed`); }) as never);
    const non200 = await fetchCard(url, (async () => new Response('no', { status: 404 })) as never);
    for (const r of [thrown, non200]) {
      expect(r.ok).toBe(false);
      const refused = (r as { refused: string }).refused;
      expect(refused).toContain('card.example/.well-known/agent-card.json');
      expect(refused).not.toMatch(/PASSsecret5|TOKENsecret6/);
    }
  });
});
