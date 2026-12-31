// ANCHORS, NOT MEMBERS. The operator pins the root ACCOUNT; a root document and every accreditor's status signer are
// found and proven, not listed. One chain that is accredited with nothing pinned but the anchor, and a negative twin
// for each thing discovery could get wrong. A source can withhold; it can never make something trusted.
import { describe, expect, it } from 'vitest';
import { rootAuthorizationDigest } from '@agenticprimitives/verifiable-credentials';
import { DOCS, STATUS, TOWN_CHAIN, agent, fourLinkChain } from './world';
import { parseSettings, statusHostAllowed } from '../src/settings';
import { UNKNOWN_ROOT_SECONDS } from '../src/walk';

type Chain = Awaited<ReturnType<typeof fourLinkChain>>;
const hosted = async () => { const c = await fourLinkChain({ hosted: true }); c.world.publishAnchored([c.rootDoc]); return c; };
const run = (c: Chain, over: Parameters<Chain['world']['anchored']>[1] = {}, accounts = [c.accounts.root]) =>
  c.world.port(c.world.anchored(accounts, over)).walk(c.question, c.heads(), c.world.now);

describe('anchors: the root account is pinned, members are found', () => {
  it('accredited with no root document and no accreditor in the settings', async () => {
    const c = await hosted();
    const out = await run(c);
    expect(out.result.decision).toBe('accredited');
    expect(out.result.root?.digest).toBe(c.rootDigest);
    expect(out.result.path.map((l) => l.uid)).toEqual([c.issuerUid, c.estateUid, c.townUid]);
    // Everything read is under the operator's document host or an origin a signed link named.
    expect(c.world.fetched.every((u) => u.startsWith(DOCS + '/') || u.startsWith(STATUS + '/a/'))).toBe(true);
    expect(c.world.fetched).toContain(`${DOCS}/roots/${c.rootDigest}.json`);
    // Each accreditor's signer was proven on chain, as a pinned one is.
    expect(c.townChain.calls).toContain('verifyHash');
  });

  it('a second estate under the same root needs no setting: only its documents', async () => {
    const c = await hosted();
    const settings = c.world.anchored([c.accounts.root]);
    const other = await c.world.root(c.root, TOWN_CHAIN, c.world.now + 400 * 86400);
    expect(rootAuthorizationDigest(other)).not.toBe(c.rootDigest);
    c.world.publishAnchored([other]);
    // The same settings find the new root and walk under it (chain reads happen, which an unknown root never
    // reaches). This path ends in the first root, so the walk itself refuses it.
    const out = await c.world.port(settings).walk({ ...c.question, rootDigest: rootAuthorizationDigest(other) }, c.heads(), c.world.now);
    expect(c.world.fetched).toContain(`${DOCS}/roots/${rootAuthorizationDigest(other)}.json`);
    expect(out.blocks.length).toBeGreaterThan(0);
    expect(out.result.decision).toBe('not_accredited');
  });

  it('a root document from an account that is not pinned is not a root', async () => {
    const c = await hosted();
    const stranger = `eip155:${TOWN_CHAIN}:${agent().address.toLowerCase()}`;
    const out = await run(c, {}, [stranger]);
    expect(out.result).toMatchObject({ decision: 'not_accredited', reason: 'untrusted_root' });
    expect(out.blocks).toEqual([]);
    // Asked again soon: a new estate's root may be published a moment after its first question.
    expect(out.ends).toEqual([c.world.now + UNKNOWN_ROOT_SECONDS]);
  });

  it('a source that answers with another document has nothing for that digest', async () => {
    const c = await hosted();
    const other = await c.world.root(c.root, TOWN_CHAIN, c.world.now + 400 * 86400);
    c.world.served.set(`${DOCS}/roots/${c.rootDigest}.json`, JSON.stringify(other));
    expect((await run(c)).result).toMatchObject({ decision: 'not_accredited', reason: 'untrusted_root' });
  });

  it('a denied root is never used, and a denied accreditor is never found', async () => {
    const c = await hosted();
    expect((await run(c, { denied: { roots: [c.rootDigest] } })).result).toMatchObject({ decision: 'not_accredited', reason: 'untrusted_root' });
    const out = await run(c, { denied: { accreditors: [c.accounts.estate.toLowerCase()] } });
    expect(out.result.decision).not.toBe('accredited');
    expect(c.world.fetched.filter((u) => u.endsWith('/status-signer.json') && u.includes(c.estate.address.toLowerCase()))).toEqual([]);
  });

  it('a root source that cannot be read is unknown, never untrusted', async () => {
    const c = await hosted();
    c.world.served.set(`${DOCS}/roots/${c.rootDigest}.json`, () => new Response('down', { status: 503 }));
    await expect(run(c)).rejects.toThrow();
  });

  it('an accreditor that publishes no signer, or a forged one, is not accredited', async () => {
    const c = await hosted();
    const url = `${STATUS}/a/${c.estate.address.toLowerCase()}/status-signer.json`;
    const real = c.world.served.get(url) as string;
    c.world.served.delete(url);
    const missing = await run(c).then((o) => o.result.decision, () => 'indeterminate');
    expect(missing).not.toBe('accredited');
    // Another accreditor's signed facet, renamed to this one: the hash no longer matches what was signed and anchored.
    const town = JSON.parse(c.world.served.get(`${STATUS}/a/${c.town.address.toLowerCase()}/status-signer.json`) as string);
    c.world.served.set(url, JSON.stringify({ ...town, facet: { ...town.facet, subjectAgent: JSON.parse(real).facet.subjectAgent } }));
    c.world.fetched.length = 0;
    expect((await run(c)).result.decision).not.toBe('accredited');
  });

  it('a status origin outside the hosts the operator allows is not used', async () => {
    const c = await hosted();
    expect((await run(c, { statusHosts: ['*.example.org'] })).result.decision).not.toBe('accredited');
    expect((await run(c, { statusHosts: ['status.example'] })).result.decision).toBe('accredited');
    expect(statusHostAllowed('https://a.town.example', ['*.town.example'])).toBe(true);
    expect(statusHostAllowed('https://town.example', ['*.town.example'])).toBe(false);
    expect(statusHostAllowed('https://eviltown.example', ['*.town.example'])).toBe(false);
  });

  it('lists that are not under the issuer\'s own path name no origin', async () => {
    // The default fixture serves lists at /<address>/<purpose>/0, not /a/<address>/status/: nothing is discovered.
    const c = await fourLinkChain();
    c.world.publishAnchored([c.rootDoc]);
    expect((await run(c)).result.decision).not.toBe('accredited');
  });

  it('a pinned root and pinned accreditors still work beside anchors', async () => {
    const c = await hosted();
    const out = await run(c, { pinnedRoots: [c.rootDoc] }, [`eip155:${TOWN_CHAIN}:${agent().address.toLowerCase()}`]);
    expect(out.result.decision).toBe('accredited');
    expect(c.world.fetched).not.toContain(`${DOCS}/roots/${c.rootDigest}.json`);
  });
});

describe('anchors: the setting', () => {
  const base = { ACCREDITATION_CHAINS: JSON.stringify([{ chainId: 1, deploymentEpoch: 'ep_0123456789abcdef', rpc: 'RPC_URL', finality: 'TOWN_FINALITY', attestationRegistry: '0x' + '1'.repeat(40), agentProfileResolver: '0x' + '2'.repeat(40), maxFinalizedAgeSeconds: 60 }]), ACCREDITATION_DOCUMENTS: JSON.stringify(['https://town.example/l/{chainId}/{uid}.json']) };
  const account = 'eip155:1:0x' + 'a'.repeat(40);
  const anchors = (o: object) => ({ ...base, ACCREDITATION_ANCHORS: JSON.stringify({ rootAccounts: [account], rootDocuments: ['https://town.example/roots/{digest}.json'], ...o }) });
  it('without anchors a root and an accreditor list are required, as before', () => {
    expect(() => parseSettings(base)).toThrow(/ACCREDITATION_ROOTS is not set/);
  });
  it('with anchors nothing else is required', () => {
    const s = parseSettings(anchors({}));
    expect(s.roots.size).toBe(0);
    expect(s.accreditors.size).toBe(0);
    expect([...s.anchors!.rootAccounts]).toEqual([account]);
  });
  it('refuses what it cannot hold to', () => {
    expect(() => parseSettings(anchors({ rootAccounts: [] }))).toThrow(/at least one root account/);
    expect(() => parseSettings(anchors({ rootAccounts: [account.toUpperCase()] }))).toThrow(/lowercase/);
    expect(() => parseSettings(anchors({ rootDocuments: ['https://town.example/roots.json'] }))).toThrow(/\{digest\}/);
    expect(() => parseSettings(anchors({ rootDocuments: ['http://town.example/{digest}'] }))).toThrow(/https/);
    expect(() => parseSettings(anchors({ rootDocuments: ['https://{digest}.example/x'] }))).toThrow();
    expect(() => parseSettings(anchors({ statusHosts: ['*'] }))).toThrow(/DNS name/);
    expect(() => parseSettings(anchors({ extra: 1 }))).toThrow(/unknown member/);
  });
});
