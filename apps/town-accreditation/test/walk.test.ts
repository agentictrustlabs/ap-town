// The walk over fakes: Ring 0's `resolveAccreditation` behind this service's ports. One full chain that is
// accredited, and a negative twin for each thing the answer rests on. A refusal is `not_accredited`; anything that
// could not be read is `indeterminate`; neither is ever `accredited`.
import { describe, expect, it } from 'vitest';
import { rootAuthorizationDigest } from '@agenticprimitives/verifiable-credentials';
import { AT, COMMONS, DOCS, MAX_AGE, STATUS, T0, TOWN_CHAIN, agent, fourLinkChain } from './world';

const run = async (c: Awaited<ReturnType<typeof fourLinkChain>>, over: Parameters<typeof c.world.settings>[1] = {}, question = c.question) =>
  c.world.port(c.world.settings([c.rootDoc], over)).walk(question, c.heads(), c.world.now);

describe('the accreditation walk', () => {
  it('root → town → estate → issuer: accredited, on storage reads and pinned origins only', async () => {
    const c = await fourLinkChain();
    const out = await run(c);
    expect(out.result.decision).toBe('accredited');
    expect(out.result.path.map((l) => l.uid)).toEqual([c.issuerUid, c.estateUid, c.townUid]);
    expect(out.result.root?.digest).toBe(c.rootDigest);
    expect(out.judgedAt).toBe(AT);
    expect(out.blocks).toEqual([c.world.heads.get(TOWN_CHAIN)]);
    // The earliest end here is the block's age limit; the lists end a day after T0, the links in 300 days.
    expect(Math.min(...out.ends)).toBe(AT - 10 + MAX_AGE);
    expect(out.ends).toContain(T0 + 86400);
    expect(out.ends).toContain(T0 + 300 * 86400);
    expect(new Set(c.townChain.calls)).toEqual(new Set(['getAttestation', 'isContentRevoked', 'isValid', 'getBytes32Property', 'verifyHash']));
    expect(c.world.fetched.every((u) => u.startsWith(DOCS + '/') || u.startsWith(STATUS + '/'))).toBe(true);
    // One fetch per list in a walk, however many entries name it.
    expect(new Set(c.world.fetched).size).toBe(c.world.fetched.length);
  });

  it('the root on a second configured chain is checked on that chain', async () => {
    const c = await fourLinkChain({ rootChain: COMMONS });
    const out = await run(c, { chains: [TOWN_CHAIN, COMMONS] });
    expect(out.result.decision).toBe('accredited');
    expect(out.blocks.map((b) => b.chainId).sort()).toEqual([COMMONS, TOWN_CHAIN]);
    expect(c.upperChain.calls).toContain('verifyHash');
    // The same chain with the second chain not configured: unknown, never skipped.
    const alone = await run(c);
    expect(alone.result).toMatchObject({ decision: 'indeterminate', reason: 'chain_unavailable' });
  });

  it('a link revoked on its accreditor\'s list: not accredited', async () => {
    const c = await fourLinkChain();
    await c.world.setStatus(c.estateLink, 'revocation');
    expect((await run(c)).result).toMatchObject({ decision: 'not_accredited', reason: 'revoked', failedAt: { uid: c.estateUid } });
  });

  it('a link suspended on its accreditor\'s list: not accredited', async () => {
    const c = await fourLinkChain();
    await c.world.setStatus(c.issuerLink, 'suspension');
    expect((await run(c)).result).toMatchObject({ decision: 'not_accredited', reason: 'suspended', failedAt: { uid: c.issuerUid } });
  });

  it('an anchor revoked on chain: not accredited', async () => {
    const c = await fourLinkChain();
    c.townChain.revoke(c.estateUid);
    expect((await run(c)).result).toMatchObject({ decision: 'not_accredited', reason: 'content_revoked' });
  });

  it('an expired link: not accredited', async () => {
    const c = await fourLinkChain({ leafValidUntil: AT - 1 });
    expect((await run(c)).result).toMatchObject({ decision: 'not_accredited', reason: 'link_expired', failedAt: { uid: c.issuerUid } });
  });

  it('an expired root: not accredited', async () => {
    const c = await fourLinkChain({ rootValidUntil: AT - 1 });
    expect((await run(c)).result).toMatchObject({ decision: 'not_accredited', reason: 'root_expired' });
  });

  it('a wrong root: a path that ends at a root this town has not pinned is not accredited', async () => {
    const c = await fourLinkChain();
    const stranger = c.world.register(agent(), 'service');
    const other = await c.world.root(stranger, TOWN_CHAIN);
    const port = c.world.port(c.world.settings([other]));
    // Asked about the pinned root: the path ends at another one.
    const asked = await port.walk({ ...c.question, rootDigest: rootAuthorizationDigest(other) }, c.heads(), AT);
    expect(asked.result).toMatchObject({ decision: 'not_accredited', reason: 'untrusted_root' });
    // Asked about the path's real root, which is not pinned: no root is trusted at all.
    const unpinned = await port.walk(c.question, c.heads(), AT);
    expect(unpinned.result).toMatchObject({ decision: 'not_accredited', reason: 'untrusted_root' });
  });

  it('a root document signed by another account: not accredited', async () => {
    const c = await fourLinkChain();
    c.world.owners.set(c.root.address.toLowerCase(), agent().owner.address);
    expect((await run(c)).result.decision).toBe('not_accredited');
  });

  it('a document that does not hash to its anchor: not accredited, and never kept', async () => {
    const c = await fourLinkChain();
    const kept = new Map<string, unknown>();
    const cache = { get: async (d: string) => kept.get(d) as never, put: async (d: string, doc: unknown) => { kept.set(d, doc); } };
    c.world.serve(c.estateUid, TOWN_CHAIN, { ...c.estateLink, validUntil: new Date((T0 + 900 * 86400) * 1000).toISOString() });
    const out = await c.world.port(c.world.settings([c.rootDoc]), cache).walk(c.question, c.heads(), AT);
    expect(out.result).toMatchObject({ decision: 'not_accredited', reason: 'anchor_mismatch', failedAt: { uid: c.estateUid } });
    expect(kept.size).toBe(1); // the issuer's own link, which did hash to its anchor
  });

  it('a document no pinned source holds: not accredited', async () => {
    const c = await fourLinkChain();
    c.world.served.delete(`${DOCS}/accreditations/${TOWN_CHAIN}/${c.estateUid}.json`);
    expect((await run(c)).result).toMatchObject({ decision: 'not_accredited', reason: 'link_document_missing' });
  });

  it('a document source that fails, redirects or is too large: indeterminate', async () => {
    for (const reply of [
      () => new Response('down', { status: 503 }),
      () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/doc.json' } }),
      () => new Response('x'.repeat(70_000), { status: 200 }),
      () => new Response('not json', { status: 200 }),
      () => { throw new Error('connect failed'); },
    ]) {
      const c = await fourLinkChain();
      c.world.served.set(`${DOCS}/accreditations/${TOWN_CHAIN}/${c.estateUid}.json`, reply as () => Response);
      expect((await run(c)).result).toMatchObject({ decision: 'indeterminate', reason: 'document_unavailable' });
      expect(c.world.fetched.some((u) => u.includes('elsewhere'))).toBe(false);
    }
  });

  it('a status list that cannot be read: indeterminate', async () => {
    const c = await fourLinkChain();
    c.world.served.set(c.world.listUrl(c.town, 'revocation'), () => new Response('down', { status: 503 }));
    expect((await run(c)).result).toMatchObject({ decision: 'indeterminate', reason: 'status_unavailable', failedAt: { uid: c.estateUid } });
    c.world.served.delete(c.world.listUrl(c.town, 'revocation'));
    expect((await run(c)).result).toMatchObject({ decision: 'indeterminate', reason: 'status_unavailable' });
  });

  it('a status list that is expired, or signed by another key: indeterminate', async () => {
    const expired = await fourLinkChain();
    await expired.world.publish(expired.accounts.estate, { validFrom: T0 - 86400, validUntil: AT - 1 });
    expect((await run(expired)).result).toMatchObject({ decision: 'indeterminate', reason: 'status_unavailable', failedAt: { uid: expired.issuerUid } });
    const forged = await fourLinkChain();
    await forged.world.publish(forged.accounts.estate, { signWith: forged.world.keys.get(forged.accounts.town)! });
    expect((await run(forged)).result).toMatchObject({ decision: 'indeterminate', reason: 'status_unavailable' });
  });

  it('an accreditor with no pinned status signer, or one whose facet is not live on chain: indeterminate', async () => {
    const unpinned = await fourLinkChain();
    expect((await run(unpinned, { accreditors: [unpinned.accounts.root, unpinned.accounts.town] })).result).toMatchObject({ decision: 'indeterminate', reason: 'status_unavailable', failedAt: { uid: unpinned.issuerUid } });
    const revoked = await fourLinkChain();
    revoked.townChain.revoke(revoked.world.keys.get(revoked.accounts.estate)!.anchor);
    expect((await run(revoked)).result).toMatchObject({ decision: 'indeterminate', reason: 'status_unavailable' });
    const unsigned = await fourLinkChain();
    unsigned.world.keys.get(unsigned.accounts.estate)!.signed.signature = await agent().owner.sign({ hash: ('0x' + '11'.repeat(32)) as `0x${string}` });
    expect((await run(unsigned)).result).toMatchObject({ decision: 'indeterminate', reason: 'status_unavailable' });
  });

  it('a chain that cannot be read, or has no verified final block: indeterminate', async () => {
    const down = await fourLinkChain();
    down.townChain.down = true;
    expect((await run(down)).result).toMatchObject({ decision: 'indeterminate', reason: 'chain_unreadable' });
    const headless = await fourLinkChain();
    headless.world.heads.set(TOWN_CHAIN, new Error('no_verified_head'));
    const out = await run(headless);
    expect(out.result).toMatchObject({ decision: 'indeterminate', reason: 'chain_unavailable' });
    expect(headless.townChain.calls).toEqual([]);
  });

  it('a final block past its age limit is not read at all', async () => {
    const c = await fourLinkChain();
    c.world.heads.set(TOWN_CHAIN, c.world.block(TOWN_CHAIN, 7, AT - MAX_AGE - 1));
    expect((await run(c)).result).toMatchObject({ decision: 'indeterminate', reason: 'chain_unavailable' });
    expect(c.townChain.calls).toEqual([]);
  });

  it('a block that is no longer canonical at exit, or aged out during the walk, decides nothing', async () => {
    const moved = await fourLinkChain();
    moved.world.canonical = false;
    await expect(run(moved)).rejects.toThrow('no longer canonical');
    const slow = await fourLinkChain();
    const port = slow.world.port(slow.world.settings([slow.rootDoc]));
    const walking = port.walk(slow.question, slow.heads(), AT);
    slow.world.now = AT + MAX_AGE;
    await expect(walking).rejects.toThrow('age limit');
  });

  it('an issuer that is a person, the wrong type, or the wrong definition: not accredited', async () => {
    const person = await fourLinkChain({ issuerType: 'person' });
    expect((await run(person)).result).toMatchObject({ decision: 'not_accredited', reason: 'agent_type_not_issuer' });
    const c = await fourLinkChain();
    expect((await run(c, {}, { ...c.question, credentialType: 'urn:ap:Other' })).result).toMatchObject({ decision: 'not_accredited', reason: 'type_not_in_scope' });
    expect((await run(c, {}, { ...c.question, typeDefinition: ('0x' + '77'.repeat(32)) as `0x${string}` })).result).toMatchObject({ decision: 'not_accredited', reason: 'type_definition_not_in_scope' });
    expect((await run(c, {}, { ...c.question, issuer: c.accounts.estate })).result).toMatchObject({ decision: 'not_accredited', reason: 'issuer_mismatch' });
  });

  it('a public answer never carries an address a failed read printed', async () => {
    const c = await fourLinkChain();
    c.world.served.set(c.world.listUrl(c.town, 'revocation'), () => { throw new Error('fetch failed: https://reader.example/?k=secret-token'); });
    const out = await run(c);
    expect(JSON.stringify(out)).not.toContain('secret-token');
  });
});
