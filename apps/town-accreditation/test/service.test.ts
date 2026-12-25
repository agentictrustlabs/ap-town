import { describe, expect, it } from 'vitest';
import { rootAuthorizationDigest } from '@agenticprimitives/verifiable-credentials';
import { chainAt, ChainUnreadable, finalizedBlock, stillCanonical, type RpcClient } from '../src/chain';
import { parseQuestion, questionId, questionKey, type AccreditationAnswer, type AccreditationQuestion } from '../src/question';
import { createService } from '../src/service';
import { parseSettings, pinnedOrigin } from '../src/settings';
import { AT, EPOCH, TOWN_CHAIN, fourLinkChain } from './world';

async function setup() {
  const c = await fourLinkChain();
  const settings = c.world.settings([c.rootDoc]);
  const asked: AccreditationQuestion[] = [];
  const answer: AccreditationAnswer = { decision: 'accredited', path: [], root: { digest: c.rootDigest, issuer: c.accounts.root, governanceFramework: { uri: 'https://f.example', digest: c.rootDigest } }, judgedAt: AT, freshUntil: AT + 200 };
  const service = createService({ settings: () => settings, now: () => AT * 1000, decide: async (q) => { asked.push(q); return answer; } });
  const post = (path: string, body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
    service.fetch(new Request('https://accreditation.example' + path, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }));
  return { c, settings, asked, answer, service, post };
}

describe('the question', () => {
  it('is exactly the estate reader\'s shape, and its key leaves the time out', async () => {
    const { c } = await setup();
    expect(parseQuestion(c.question)).toEqual({ ok: true, question: c.question });
    expect(questionKey({ ...c.question, at: 1 })).toBe(questionKey({ ...c.question, at: 2 }));
    expect(await questionId({ ...c.question, at: 1 })).toBe(await questionId(c.question));
    expect(await questionId({ ...c.question, credentialType: 'urn:ap:Other' })).not.toBe(await questionId(c.question));
    for (const bad of [
      null, [], 'x', { ...c.question, extra: 1 }, { ...c.question, issuer: 'did:web:home.example:a:' + c.issuer.address },
      { ...c.question, issuer: c.question.issuer.toUpperCase() }, { ...c.question, accreditation: { uid: c.issuerUid } },
      { ...c.question, accreditation: { uid: c.issuerUid, chainId: 200, registry: '0x1' } }, { ...c.question, accreditation: { uid: '0x' + '0'.repeat(64), chainId: 200 } },
      { ...c.question, credentialType: '' }, { ...c.question, credentialType: 'a b' }, { ...c.question, typeDefinition: '0x12' },
      { ...c.question, at: '1' }, { ...c.question, at: 1.5 }, { ...c.question, rootDigest: 'root' },
      { ...c.question, trustedRoots: [c.rootDoc] }, { ...c.question, statusOrigins: {} },
    ]) expect(parseQuestion(bad).ok, JSON.stringify(bad)).toBe(false);
  });
});

describe('resolve', () => {
  it('passes a valid question about a pinned root to the kept decision', async () => {
    const { c, service, asked, answer } = await setup();
    expect(await service.resolve(c.question)).toEqual(answer);
    expect(asked).toEqual([c.question]);
  });
  it('refuses without a read: a malformed question, a caller far from this clock, a root that is not pinned', async () => {
    const { c, service, asked } = await setup();
    expect(await service.resolve({ ...c.question, extra: true })).toMatchObject({ decision: 'not_accredited', reason: 'query_invalid' });
    expect(await service.resolve({ ...c.question, at: AT - 121 })).toMatchObject({ decision: 'not_accredited', reason: 'query_invalid' });
    expect(await service.resolve({ ...c.question, at: AT + 121 })).toMatchObject({ decision: 'not_accredited', reason: 'query_invalid' });
    expect(await service.resolve({ ...c.question, rootDigest: '0x' + '99'.repeat(32) })).toMatchObject({ decision: 'not_accredited', reason: 'untrusted_root' });
    expect(await service.resolve({ ...c.question, accreditation: { uid: c.issuerUid, chainId: 999 } })).toMatchObject({ decision: 'indeterminate', reason: 'chain_unavailable' });
    expect(asked).toEqual([]);
  });
  it('is indeterminate when the settings do not parse or the decision cannot be read', async () => {
    const { c } = await setup();
    const broken = createService({ settings: () => { throw new Error('bad'); }, now: () => AT * 1000, decide: async () => { throw new Error('never'); } });
    expect(await broken.resolve(c.question)).toMatchObject({ decision: 'indeterminate' });
    const settings = c.world.settings([c.rootDoc]);
    const failing = createService({ settings: () => settings, now: () => AT * 1000, decide: async () => { throw new Error('https://reader.example/?k=secret'); } });
    const out = await failing.resolve(c.question);
    expect(out).toMatchObject({ decision: 'indeterminate', reason: 'chain_unreadable' });
    expect(JSON.stringify(out)).not.toContain('secret');
  });
});

describe('the HTTP door', () => {
  it('POST /v1/resolve answers the same JSON, never cached', async () => {
    const { c, post, answer } = await setup();
    const r = await post('/v1/resolve', c.question);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.json()).toEqual(answer);
    const refused = await post('/v1/resolve', { ...c.question, rootDigest: '0x' + '99'.repeat(32) });
    expect(refused.status).toBe(200);
    expect(await refused.json()).toMatchObject({ decision: 'not_accredited', reason: 'untrusted_root' });
  });
  it('refuses other methods, paths, content types, oversized and malformed bodies', async () => {
    const { c, service, post } = await setup();
    expect((await service.fetch(new Request('https://a.example/v1/resolve'))).status).toBe(405);
    expect((await service.fetch(new Request('https://a.example/'))).status).toBe(404);
    expect((await post('/v1/resolve?x=1', c.question)).status).toBe(404);
    expect((await post('/v1/resolve', c.question, { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await post('/v1/resolve', '{')).status).toBe(400);
    expect((await post('/v1/resolve', JSON.stringify({ ...c.question, pad: 'x'.repeat(3000) }))).status).toBe(413);
    for (const r of [await post('/v1/resolve', '{'), await service.fetch(new Request('https://a.example/x'))]) expect(r.headers.get('location')).toBeNull();
  });
  it('POST /authorization answers a TRQP v2.0 query from the same decision', async () => {
    const { c, post, asked } = await setup();
    const query = { entity_id: c.question.issuer, authority_id: c.rootDigest, action: 'attest', resource: c.question.credentialType, context: { locator: `eip155:${TOWN_CHAIN}:${c.issuerUid}`, 'ap:typeDefinition': c.question.typeDefinition } };
    const yes = await (await post('/authorization', query)).json() as Record<string, any>;
    expect(yes).toMatchObject({ entity_id: c.question.issuer, authority_id: c.rootDigest, action: 'attest', authorized: true, message: 'accredited' });
    expect(yes.context).toMatchObject({ 'ap:decision': 'accredited', 'ap:root': { digest: c.rootDigest }, 'ap:trqpVersion': 'ToIP TRQP v2.0' });
    expect(asked).toEqual([c.question]);
    for (const bad of [{ ...query, action: 'accredit' }, { ...query, context: {} }, { ...query, context: { ...query.context, time: 'yesterday' } }, { ...query, context: { ...query.context, time: '2020-01-01T00:00:00Z' } }, { ...query, authority_id: 'did:example:root' }]) {
      const no = await (await post('/authorization', bad)).json() as Record<string, any>;
      expect(no.authorized).toBe(false);
      expect(no.context['ap:reason']).toBe('query_invalid');
    }
    expect(asked.length).toBe(1);
  });
  it('GET /v1/pins shows what the service trusts and no reader address', async () => {
    const { c, service } = await setup();
    const pins = await (await service.fetch(new Request('https://a.example/v1/pins'))).json() as Record<string, any>;
    expect(pins.roots).toEqual([{ digest: c.rootDigest, issuer: c.rootDoc.issuer }]);
    expect(pins.chains[0]).toMatchObject({ chainId: TOWN_CHAIN, maxFinalizedAgeSeconds: 300 });
    expect(JSON.stringify(pins)).not.toContain('RPC_URL');
    expect(pins.accreditors.map((a: { account: string }) => a.account).sort()).toEqual(Object.values(c.accounts).sort());
  });
});

describe('the settings', () => {
  it('stop the service when a pin does not hold', async () => {
    const c = await fourLinkChain();
    const env = (over: { [name: string]: string | undefined }) => ({
      ACCREDITATION_CHAINS: JSON.stringify([{ chainId: TOWN_CHAIN, deploymentEpoch: EPOCH, rpc: 'RPC_URL', finality: 'TOWN_FINALITY', attestationRegistry: '0x000000000000000000000000000000000000a77e', agentProfileResolver: '0x000000000000000000000000000000000000f11e', maxFinalizedAgeSeconds: 300 }]),
      ACCREDITATION_ROOTS: JSON.stringify([{ digest: c.rootDigest, document: c.rootDoc }]),
      ACCREDITATION_DOCUMENTS: JSON.stringify(['https://town.example/accreditations/{chainId}/{uid}.json']),
      ACCREDITOR_STATUS: JSON.stringify({ [c.accounts.estate]: { origin: 'https://status.example', signer: c.world.keys.get(c.accounts.estate)!.signed } }),
      ...over,
    });
    expect(parseSettings(env({})).roots.has(c.rootDigest)).toBe(true);
    const chain = JSON.parse(env({}).ACCREDITATION_CHAINS)[0];
    for (const over of [
      { ACCREDITATION_ROOTS: JSON.stringify([{ digest: '0x' + '99'.repeat(32), document: c.rootDoc }]) }, // a document that is not the pinned digest
      { ACCREDITATION_ROOTS: JSON.stringify([{ digest: c.rootDigest, document: { ...c.rootDoc, validFrom: '2020-01-01T00:00:00Z' } }]) },
      { ACCREDITATION_ROOTS: '[]' }, { ACCREDITATION_ROOTS: '' }, { ACCREDITATION_ROOTS: 'not json' },
      { ACCREDITATION_CHAINS: JSON.stringify([{ ...chain, rpc: 'https://reader.example/?k=token' }]) }, // an address where a secret's NAME belongs
      { ACCREDITATION_CHAINS: JSON.stringify([{ ...chain, finality: 'rpc-finalized' }]) },
      { ACCREDITATION_CHAINS: JSON.stringify([{ ...chain, maxFinalizedAgeSeconds: 86400 }]) },
      { ACCREDITATION_CHAINS: JSON.stringify([chain, chain]) },
      { ACCREDITATION_DOCUMENTS: JSON.stringify(['http://town.example/{chainId}/{uid}']) },
      { ACCREDITATION_DOCUMENTS: JSON.stringify(['https://{uid}.example/{chainId}']) },
      { ACCREDITATION_DOCUMENTS: JSON.stringify(['https://town.example/{chainId}?uid={uid}']) },
      { ACCREDITATION_DOCUMENTS: JSON.stringify(['https://town.example/accreditations/{chainId}']) },
      { ACCREDITATION_DOCUMENTS: JSON.stringify(['https://10.0.0.1/{chainId}/{uid}']) },
      { ACCREDITOR_STATUS: JSON.stringify({ [c.accounts.estate]: { origin: 'https://status.example/lists', signer: c.world.keys.get(c.accounts.estate)!.signed } }) },
      { ACCREDITOR_STATUS: JSON.stringify({ [c.accounts.town]: { origin: 'https://status.example', signer: c.world.keys.get(c.accounts.estate)!.signed } }) }, // another agent's key
    ]) expect(() => parseSettings(env(over)), JSON.stringify(over).slice(0, 80)).toThrow('town-accreditation settings');
    expect(rootAuthorizationDigest(c.rootDoc)).toBe(c.rootDigest);
  });
  it('an origin is a public https host and nothing more', () => {
    expect(pinnedOrigin('https://status.example')).toBe('https://status.example');
    for (const bad of ['http://status.example', 'https://status.example/', 'https://status.example:8443', 'https://user@status.example', 'https://localhost', 'https://127.0.0.1', 'https://[::1]', 'https://vault.internal', 'https://STATUS.example', 7])
      expect(pinnedOrigin(bad), String(bad)).toBeNull();
  });
});

describe('chain reads', () => {
  const setting = { chainId: 200, deploymentEpoch: EPOCH, rpc: 'RPC_URL', finality: 'TOWN_FINALITY', attestationRegistry: '0x000000000000000000000000000000000000a77e', agentProfileResolver: '0x000000000000000000000000000000000000f11e', maxFinalizedAgeSeconds: 300 } as const;
  const head = { height: 41, hash: ('0x' + 'aa'.repeat(32)) as `0x${string}`, stateRoot: ('0x' + 'bb'.repeat(32)) as `0x${string}`, timestamp: AT - 4, epoch: EPOCH };
  const own = { number: 41n, hash: head.hash, stateRoot: head.stateRoot, timestamp: BigInt(head.timestamp) };
  const client = (over: Partial<RpcClient> = {}, seen: unknown[] = []): RpcClient => ({
    getChainId: async () => 200,
    getBlock: async (a) => { seen.push(a); return own; },
    readContract: async (a) => { seen.push(a); return true; },
    getCode: async (a) => { seen.push(a); return '0x60'; },
    ...over,
  });

  it('the final block is the finality reader\'s verified head, and this service\'s own reader must hold it', async () => {
    const seen: unknown[] = [];
    const block = await finalizedBlock(setting, client({}, seen), { verifiedHead: async () => head });
    expect(block).toEqual({ chainId: 200, number: '41', hash: head.hash, stateRoot: head.stateRoot, timestamp: head.timestamp, epoch: EPOCH });
    expect(seen).toEqual([{ blockNumber: 41n }]); // by number, never by a tag
    await expect(finalizedBlock(setting, client(), undefined)).rejects.toThrow(ChainUnreadable);
    await expect(finalizedBlock(setting, client(), { verifiedHead: async () => null })).rejects.toThrow('no_verified_head');
    await expect(finalizedBlock(setting, client(), { verifiedHead: async () => ({ ...head, epoch: 'ep_00000000000000bb' }) })).rejects.toThrow('no_verified_head');
    await expect(finalizedBlock(setting, client({ getBlock: async () => ({ ...own, hash: ('0x' + 'cc'.repeat(32)) as `0x${string}` }) }), { verifiedHead: async () => head })).rejects.toThrow('reader_disagrees');
    await expect(finalizedBlock(setting, client({ getBlock: async () => ({ ...own, stateRoot: ('0x' + 'cc'.repeat(32)) as `0x${string}` }) }), { verifiedHead: async () => head })).rejects.toThrow('reader_disagrees');
    await expect(finalizedBlock(setting, client({ getChainId: async () => 1 }), { verifiedHead: async () => head })).rejects.toThrow('another chain');
    const leak = finalizedBlock(setting, client({ getBlock: async () => { throw new Error('HTTP request failed. URL: https://reader.example/?k=secret'); } }), { verifiedHead: async () => head });
    await expect(leak).rejects.toThrow(/^the final block could not be read$/);
  });

  it('every read is pinned to that block\'s hash, canonical required, and nothing else is passed on', async () => {
    const seen: any[] = [];
    const block = await finalizedBlock(setting, client(), { verifiedHead: async () => head });
    const chain = chainAt(setting, client({}, seen), block);
    await chain.client.readContract({ address: setting.attestationRegistry, abi: [], functionName: 'isValid', args: ['0x1'], blockTag: 'latest', blockNumber: 1n, stateOverride: [] } as never);
    expect(seen[0]).toEqual({ address: setting.attestationRegistry, abi: [], functionName: 'isValid', args: ['0x1'], blockHash: head.hash, requireCanonical: true });
    await chain.verifier.verifyHash({ address: setting.attestationRegistry, hash: head.hash, signature: '0x00' });
    expect(seen[1]).toEqual({ address: setting.attestationRegistry, blockHash: head.hash, requireCanonical: true });
    expect(seen[2]).toMatchObject({ functionName: 'isValidSignature', blockHash: head.hash, requireCanonical: true });
  });

  it('a read the chain did not answer is unknown, never "no", and carries no address', async () => {
    const block = await finalizedBlock(setting, client(), { verifiedHead: async () => head });
    const failing = chainAt(setting, client({ readContract: async () => { throw new Error('HTTP request failed. URL: https://reader.example/?k=secret'); } }), block);
    await expect(failing.client.readContract({ address: setting.attestationRegistry, abi: [], functionName: 'isValid', args: [] })).rejects.toThrow(/^a chain read failed$/);
    await expect(failing.verifier.verifyHash({ address: setting.attestationRegistry, hash: head.hash, signature: '0x00' })).rejects.toThrow(/^the signature could not be checked$/);
    const noCode = chainAt(setting, client({ getCode: async () => { throw new Error('timeout'); } }), block);
    await expect(noCode.verifier.verifyHash({ address: setting.attestationRegistry, hash: head.hash, signature: '0x00' })).rejects.toThrow(ChainUnreadable);
    // An account that answers, and says no, is a refusal.
    const says = chainAt(setting, client({ readContract: async () => '0xffffffff' }), block);
    expect(await says.verifier.verifyHash({ address: setting.attestationRegistry, hash: head.hash, signature: '0x00' })).toBe(false);
  });

  it('at exit the block must still be the canonical block at its height', async () => {
    const block = await finalizedBlock(setting, client(), { verifiedHead: async () => head });
    expect(await stillCanonical(client(), block)).toBe(true);
    expect(await stillCanonical(client({ getBlock: async () => ({ ...own, hash: ('0x' + 'cc'.repeat(32)) as `0x${string}` }) }), block)).toBe(false);
    expect(await stillCanonical(client({ getBlock: async () => { throw new Error('down'); } }), block)).toBe(false);
  });
});
