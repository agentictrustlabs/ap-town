// Names at any depth, routed to the root; priced roots (spec 459 §4.7 N8). A fake chain shaped like AP Commons: `.me`
// behind an open subregistry, `.org` behind a PricedSubregistry the deployment does not list (a town made as data), and
// a family of names under riverbend.org issued by their owners.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keccak256, toHex, ContractFunctionZeroDataError } from 'viem';
import { TOWNS } from '@ap-town/town-model';
import { nameView, nameViewLocal, nodeOfName, pricingOf, rootPageLocal, searchView, type Ctx } from '../worker/views';
import type { Peer } from '../worker/peers';
import type { Chain } from '../worker/chain';
import type { Address } from '../src/api-types';

const ZERO = '0x0000000000000000000000000000000000000000';
const OPEN = '0x7fd5e2a3a49c321a4ced39be403ecde2fc1cb823';
const PRICED = '0x00000000000000000000000000000000000c0115';
const ODD = '0x0000000000000000000000000000000000000dd5'; // a subregistry that is neither open nor priced
const COIN = '0x0000000000000000000000000000000000a9c014';
const ORG = '0x1111111111111111111111111111111111111111';
const YOUTH = '0x2222222222222222222222222222222222222222';
const CAMP = '0x3333333333333333333333333333333333333333';

interface Entry { owner: string; agent?: string; sub?: string }

function fakeCtx(opts: { names?: Record<string, Entry>; coinReads?: () => void; town?: keyof typeof TOWNS; peers?: Peer[]; root?: Peer | null } = {}): Ctx {
  const table: Record<string, Entry> = {
    me: { owner: ORG, sub: OPEN }, org: { owner: ORG, sub: PRICED },
    'riverbend.org': { owner: ORG, agent: ORG },
    'youth.riverbend.org': { owner: ORG, agent: YOUTH },
    'camp.youth.riverbend.org': { owner: CAMP, agent: CAMP },
    ...(opts.names ?? {}),
  };
  const byNode = new Map(Object.entries(table).map(([n, e]) => [nodeOfName(n), { name: n, ...e }]));
  const childrenOf = (parent: string) => Object.keys(table).filter((n) => n.split('.').slice(1).join('.') === parent);
  const lh = (label: string) => keccak256(toHex(label));
  const reg = async (fn: string, args: readonly unknown[] = []): Promise<unknown> => {
    const e = byNode.get(args[0] as `0x${string}`);
    switch (fn) {
      case 'getRoots': return ['me', 'org'].map(nodeOfName);
      case 'rootByLabel': return table[args[0] as string] ? nodeOfName(args[0] as string) : `0x${'0'.repeat(64)}`;
      case 'label': return e ? e.name.split('.')[0] : '';
      case 'childCount': return BigInt(e ? childrenOf(e.name).length : 0);
      case 'childLabelhashes': return e ? childrenOf(e.name).map((n) => lh(n.split('.')[0]!)) : [];
      case 'subregistry': return e?.sub ?? ZERO;
      case 'recordExists': return !!e;
      case 'owner': return e?.owner ?? ZERO;
      case 'isExpired': return false;
      case 'resolver': return ZERO;
      case 'expiry': case 'registeredAt': return 0n;
      default: throw new Error(`unexpected registry read ${fn}`);
    }
  };
  const ur = async (fn: string, args: readonly unknown[] = []): Promise<unknown> => {
    if (fn === 'resolveName') return byNode.get(args[0] as `0x${string}`)?.agent ?? ZERO;
    if (fn === 'reverseResolveString') return '';
    throw new Error(`unexpected resolver read ${fn}`);
  };
  const readContract = async ({ address, functionName, args }: { address: string; functionName: string; args?: readonly unknown[] }) => {
    const a = address.toLowerCase();
    if (a === PRICED) {
      if (functionName === 'COIN') return COIN;
      if (functionName === 'priceOf') { if (String(args![0]).length < 3) throw new Error('LabelTooShort'); return 10_000_000n; }
      if (functionName === 'paid' || functionName === 'paidAt') return 0n;
    }
    if (a === COIN) { opts.coinReads?.(); if (functionName === 'symbol') return 'APrim'; if (functionName === 'decimals') return 6; }
    if (a === ODD && functionName === 'COIN') throw new ContractFunctionZeroDataError({ functionName: 'COIN' });
    throw new Error(`unexpected contract read ${a}.${functionName}`);
  };
  const naming = { getRecords: async () => ({}), readDerivedType: async () => ({ agentType: 'person', serviceRole: null, agentKind: null, agentSubtype: null }) };
  const chain = { client: { getBlockNumber: async () => 9n, readContract }, reg, ur, naming, profile: async () => '', subregistries: { me: OPEN }, open: new Set([OPEN]), priced: {}, pricedSet: new Set(), coin: null, feeTreasury: null } as unknown as Chain;
  return { town: TOWNS[opts.town ?? 'faithchain']!, chain, listed: async () => null, peers: opts.peers ?? [], root: opts.root ?? null };
}

// The DNS check a priced name makes (spec 431 §3): no `.com`, no `.org` — nothing protects the label.
beforeEach(() => { vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ Status: 3 }), { headers: { 'content-type': 'application/dns-json' } })); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('a name at any depth (spec 459 §4.7 N8)', () => {
  it('a registered subname shows its parents, its owner and how it was issued', async () => {
    const v = await nameViewLocal(fakeCtx(), 'camp.youth.riverbend.org');
    expect(v).toMatchObject({ status: 'registered', form: 'subname', depth: 4, label: 'camp', parent: 'youth.riverbend.org', tld: 'org', names: null, owner: CAMP, agent: CAMP });
    expect(v.lineage).toEqual([
      { name: 'riverbend.org', onChainName: 'riverbend.org', exists: true, owner: ORG },
      { name: 'youth.riverbend.org', onChainName: 'youth.riverbend.org', exists: true, owner: ORG },
    ]);
    expect(v.issuance).toMatchObject({ how: 'parent-owner', parent: 'youth.riverbend.org', by: ORG });
    expect(v.issuance?.sentence).toMatch(/Issued by the owner of youth\.riverbend\.org, free/);
    // Its ending names no type: the kind is the agent's own record, and the type check does not apply.
    expect(v.kind).toBe('person');
    expect(v.typeCheck).toBeNull();
    expect(v.signals?.typed.detail).toMatch(/names no type/);
    expect(v.node).toBe(nodeOfName('camp.youth.riverbend.org'));
  });

  it('a free subname is issued by the owner of its parent — free, no claim, no price', async () => {
    const v = await nameViewLocal(fakeCtx(), 'choir.riverbend.org');
    expect(v).toMatchObject({ status: 'available', form: 'subname', depth: 3, parent: 'riverbend.org', price: null });
    expect(v.availability?.by).toBe('the owner of riverbend.org');
    expect(v.availability?.rule).toMatch(/issued by its owner \(0x1111…?/);
    expect(v.issuance).toMatchObject({ how: 'parent-owner', by: ORG });
    expect(v.lineage.map((a) => a.name)).toEqual(['riverbend.org']);
  });

  it('a subname whose parent hands issuing to a contract says so', async () => {
    const v = await nameViewLocal(fakeCtx({ names: { 'riverbend.org': { owner: ORG, agent: ORG, sub: ODD } } }), 'choir.riverbend.org');
    expect(v.status).toBe('available');
    expect(v.issuance).toMatchObject({ how: 'subregistry', by: ODD });
  });

  it('nothing can be issued under a parent that is not registered', async () => {
    const v = await nameViewLocal(fakeCtx(), 'a.b.nobody-here.org');
    expect(v.status).toBe('not-claimable');
    expect(v.availability?.rule).toMatch(/b\.nobody-here\.org is not registered/);
    expect(v.lineage).toEqual([
      { name: 'nobody-here.org', onChainName: 'nobody-here.org', exists: false, owner: null },
      { name: 'b.nobody-here.org', onChainName: 'b.nobody-here.org', exists: false, owner: null },
    ]);
  });

  it('ten labels is a name; eleven is not', async () => {
    const ten = `${Array.from({ length: 8 }, (_, i) => `l${i}`).join('.')}.riverbend.org`;
    expect(await nameViewLocal(fakeCtx(), ten)).toMatchObject({ form: 'subname', depth: 10, status: 'not-claimable' });
    const v = await nameViewLocal(fakeCtx(), `x.${ten}`);
    expect(v.status).toBe('invalid');
    expect(v.invalid?.rule).toBe('name_depth');
  });

  it('the names under a name, from the registry, at every level', async () => {
    const ctx = fakeCtx();
    const parent = await nameViewLocal(ctx, 'riverbend.org');
    expect(parent.childCount).toBe(1);
    expect(parent.children).toEqual([{ name: 'youth.riverbend.org', label: 'youth', owner: ORG, kind: 'legacy' }]);
    const youth = await nameViewLocal(ctx, 'youth.riverbend.org');
    expect(youth.children.map((c) => [c.name, c.owner])).toEqual([['camp.youth.riverbend.org', CAMP]]);
    expect(youth.lineage.map((a) => a.name)).toEqual(['riverbend.org']);
  });

  it('search takes a subname as a name', async () => {
    expect(await searchView(fakeCtx(), 'Camp.Youth.Riverbend.org')).toMatchObject({ kind: 'name', name: 'camp.youth.riverbend.org' });
  });
});

describe('priced roots: the price is read from the root’s PricedSubregistry (spec 460 §0b)', () => {
  it('a free root name costs what priceOf says, in the coin the contract takes, and the estate may pay', async () => {
    const v = await nameViewLocal(fakeCtx(), 'zzz-free.org');
    expect(v).toMatchObject({ status: 'available', form: 'canonical', depth: 2, lineage: [] });
    expect(v.price).toEqual({ coins: 10, coin: 'APrim', label: 'zzz-free', subregistry: PRICED, estateMayPay: true, protectedBy: null, dnsUnknown: false });
    expect(v.availability?.rule).toMatch(/for 10 APrim, paid by its treasury — or by the person’s estate, which may pay for it/);
    expect(v.issuance).toMatchObject({ how: 'bought', by: PRICED });
  });

  it('the root page says what a name costs, flat', async () => {
    const p = await rootPageLocal(fakeCtx(), 'org', 1);
    expect(p?.root).toMatchObject({ tld: 'org', priced: true, baseCoins: 10, subregistry: PRICED });
    expect(p?.root.issuing).toMatch(/costs 10 APrim a name/);
    expect(p?.root.issuing).toMatch(/person's estate/);
  });

  it('an open root is free and never asked for a price', async () => {
    const v = await nameViewLocal(fakeCtx(), 'zzz-free.me');
    expect(v.price).toBeNull();
    expect(v.issuance?.how).toBe('claimed');
  });

  it('a subregistry with no COIN() is not priced; the probe is made once per chain', async () => {
    const ctx = fakeCtx();
    expect(await pricingOf(ctx, ODD as Address)).toBeNull();
    let reads = 0;
    // Its own chain id: the coin of a contract is kept per chain and contract, and another test read this one.
    const elsewhere = (c: Ctx): Ctx => ({ ...c, town: { ...c.town, chain: { ...c.town.chain, id: 987654 } } });
    const c2 = elsewhere(fakeCtx({ coinReads: () => { reads++; } }));
    await Promise.all([pricingOf(c2, PRICED as Address), pricingOf(c2, PRICED as Address)]);
    expect(reads).toBe(2); // symbol + decimals, once
    // Another request (another chain client) in this isolate does not ask again: they are fixed in the contracts' code.
    expect((await pricingOf(elsewhere(fakeCtx({ coinReads: () => { reads++; } })), PRICED as Address))!.coin.decimals).toBeGreaterThan(0);
    expect(reads).toBe(2);
  });

  it('a read that fails is an error, never "free" (ADR-0013)', async () => {
    const ctx = fakeCtx();
    (ctx.chain.client as unknown as { readContract: () => Promise<never> }).readContract = async () => { throw new Error('gateway 502'); };
    await expect(nameViewLocal(ctx, 'zzz-free.org')).rejects.toThrow(/gateway 502/);
  });
});

describe('a town rooted elsewhere forwards a name at any depth to the root (spec 440 §C)', () => {
  function rooted() {
    const asked: string[] = [];
    const rootCtx = fakeCtx({ town: 'faithchain' });
    const rootPeer: Peer = {
      town: 'faithchain', chainId: 34348, host: 'names.root.test', manifest: TOWNS.faithchain!,
      async get<T>(path: string) {
        asked.push(path);
        const u = new URL(`https://x/api${path}`);
        return { ok: true as const, data: (await nameViewLocal(rootCtx, decodeURIComponent(u.pathname.slice('/api/name/'.length)))) as T };
      },
    };
    // The rooted town's own table holds nothing.
    const hope = fakeCtx({ town: 'hopenet', peers: [rootPeer], root: rootPeer });
    const empty = { recordExists: false, owner: ZERO } as Record<string, unknown>;
    const reg = hope.chain.reg.bind(hope.chain);
    (hope.chain as unknown as { reg: Chain['reg'] }).reg = (async (fn: string, args?: readonly unknown[]) => (fn in empty ? empty[fn] : reg(fn, args))) as Chain['reg'];
    (hope.chain as unknown as { ur: Chain['ur'] }).ur = (async () => ZERO) as Chain['ur'];
    return { hope, asked };
  }

  it('a registered subname answers from the root, stamped with both chains', async () => {
    const { hope, asked } = rooted();
    const v = await nameView(hope, 'camp.youth.riverbend.org');
    expect(asked).toEqual(['/name/camp.youth.riverbend.org']);
    expect(v).toMatchObject({ status: 'registered', form: 'subname', owner: CAMP, town: 'hopenet', rootedAt: { town: 'faithchain' } });
    expect(v.lineage.map((a) => a.name)).toEqual(['riverbend.org', 'youth.riverbend.org']);
    expect(v.local).toMatchObject({ exists: false });
  });

  it('a free subname keeps the root’s answer — issued by its parent’s owner, not “claimed at a Home on the root”', async () => {
    const { hope } = rooted();
    const v = await nameView(hope, 'choir.riverbend.org');
    expect(v.status).toBe('available');
    expect(v.availability?.by).toBe('the owner of riverbend.org');
    const root = await nameView(hope, 'zzz-free.org');
    expect(root.availability?.by).toMatch(/a Home on the faithchain town/);
  });
});
