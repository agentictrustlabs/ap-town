import { describe, expect, it } from 'vitest';
import { upstream } from '../src/index';

describe('upstream', () => {
  it('goes through the VPC service binding when one is bound', async () => {
    const seen: string[] = [];
    const CHAIN = { fetch: (async (u: RequestInfo | URL) => { seen.push(String(u)); return new Response('{}'); }) as typeof fetch };
    await upstream({ CHAIN })('http://grace-town-chain-rpc/', { method: 'POST' });
    expect(seen).toEqual(['http://grace-town-chain-rpc/']);
  });
  it('fetches ORIGIN directly when no binding is bound', () => {
    expect(upstream({})).toBe(fetch);
  });
});
