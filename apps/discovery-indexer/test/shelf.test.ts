// Spec 413 W2 — the shelf projector reads as a stranger, verifies before it projects, and withdraws on any doubt that
// is a real answer (not public, re-saved since release, unsigned) — but never on a failure to look.
import { describe, it, expect } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { type Hex } from 'viem';
import { canonicalDigest } from '@agenticprimitives/content-storage';
import { projectShelfEntry, workIri, type ShelfDeps, type ShelfFile } from '../src/shelf.js';
import { SparqlGraphStore } from '../src/store.js';

const owner = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const ORIGIN = 'https://carol.faithnet.ai';
const LANE = `${ORIGIN}/a2a`;
const TEXT = '# On grief\n\nGrief is love persevering.\n\n' + 'A long meditation. '.repeat(40);

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return `0x${[...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}
/** Home's `mintRelease` for a page, written out independently of the projector (which goes through content-storage). */
function homeReleaseId(name: string, kind: string, commitment: string, version: string, who: string): Hex {
  const canonicalId = canonicalDigest({ page: name, kind });
  const bundleRoot = canonicalDigest({ root: commitment });
  const risk = { riskTier: 'low', requestedCapabilities: ['read'] };
  return canonicalDigest({ canonicalId, version, bundleRoot, owner: who, publisher: who, lockDigest: canonicalDigest([]), risk });
}

async function releasedFile(opts: { text?: string; commitmentOf?: string; signed?: boolean } = {}): Promise<ShelfFile> {
  const commitment = await sha256Hex(opts.commitmentOf ?? opts.text ?? TEXT);
  const releaseId = homeReleaseId('on-grief.md', 'md', commitment, '1.0.0', owner.address);
  const signature = opts.signed === false ? undefined : await owner.signMessage({ message: { raw: releaseId } });
  return { id: 'art-1', name: 'on-grief.md', kind: 'md', commitment, release: { releaseId, version: '1.0.0', signed: opts.signed !== false, ...(signature ? { signature } : {}), owner: owner.address, publishedAt: new Date().toISOString() } };
}

function harness(opts: { file?: ShelfFile | null; text?: string; laneDown?: boolean; endpoint?: string | null; records?: { cardUri: string | null; a2aEndpoint: string | null } | null; card?: unknown; prev?: string[] }) {
  const log = { upserted: [] as string[], deleted: [] as string[], updates: [] as string[], remembered: new Map<string, string[]>() };
  const text = opts.text ?? TEXT;
  const deps: ShelfDeps = {
    chainId: 34348,
    laneRecordsOf: async () => (opts.records !== undefined ? opts.records : { cardUri: null, a2aEndpoint: opts.endpoint === undefined ? LANE : opts.endpoint }),
    fetchPublic: async (url, init) => {
      if (url.endsWith('/.well-known/agent-card.json')) return opts.card === undefined ? new Response('no', { status: 404 }) : Response.json(opts.card);
      if (opts.laneDown) return new Response('down', { status: 502 });
      const data = JSON.parse(String(init?.body)).params.message.parts[0].data as { offset?: number };
      if (!opts.file) return Response.json({ result: { parts: [{ data: { read: false, refused: 'not on the shelf' } }] } });
      const off = data.offset ?? 0;
      const page = text.slice(off, off + 300);
      return Response.json({ result: { parts: [{ data: { read: true, file: opts.file, text: page, chars: text.length, truncated: off + page.length < text.length } }] } });
    },
    // An EOA owner (no code): the classified verifier answers by ECDSA, recovered locally — the chain is asked for code only.
    client: { readContract: async () => false, getCode: async () => undefined } as never,
    contracts: null,
    ai: { run: async (_m, inputs) => ({ data: (inputs.text as string[]).map(() => [0.1, 0.2]) }) },
    vectors: { upsert: async (v) => { log.upserted.push(...v.map((x) => x.id)); }, deleteByIds: async (ids) => { log.deleted.push(...ids); } },
    // The graph store's own statements, captured where it would send them.
    works: Object.assign(new SparqlGraphStore('https://graphdb.invalid/statements'), { update: async (u: string) => { log.updates.push(u); } }),
    previousIds: async () => opts.prev ?? [],
    rememberIds: async (k, ids) => { log.remembered.set(k, ids); },
  };
  return { deps, log };
}
const hint = { owner: owner.address, entryId: 'art-1' };

describe('projectShelfEntry', () => {
  it('projects a public, released, signed work — read whole across pages — into the graph and the index', async () => {
    const { deps, log } = harness({ file: await releasedFile() });
    const r = await projectShelfEntry(deps, hint);
    expect(r.status).toBe('projected');
    expect(log.upserted.length).toBeGreaterThan(0);
    expect(log.updates[0]).toContain(workIri(34348, owner.address, 'art-1'));
    expect(log.updates[0]).toContain('PublishedWork');
    expect(log.remembered.get(`shelf:${owner.address.toLowerCase()}:art-1`)).toEqual(log.upserted);
  });

  it('WITHDRAWS a document re-saved since its release (the release no longer reproduces)', async () => {
    const edited = TEXT + '\nAn afterthought.';
    const stale = await releasedFile({ commitmentOf: TEXT });
    const file = { ...stale, commitment: await sha256Hex(edited) }; // the served commitment is the NEW text's
    const { deps, log } = harness({ file, text: edited, prev: ['old1'] });
    const r = await projectShelfEntry(deps, hint);
    expect(r).toMatchObject({ status: 'withdrawn' });
    expect((r as { reason: string }).reason).toMatch(/changed since its latest release/);
    expect(log.deleted).toEqual(['old1']);
  });

  it('WITHDRAWS a public page that was never signed, and one no longer on the shelf', async () => {
    const unsigned = harness({ file: await releasedFile({ signed: false }) });
    expect(await projectShelfEntry(unsigned.deps, hint)).toMatchObject({ status: 'withdrawn' });
    const gone = harness({ file: null, prev: ['a', 'b'] });
    const r = await projectShelfEntry(gone.deps, hint);
    expect(r).toMatchObject({ status: 'withdrawn', removed: 2 });
    expect(gone.log.updates[0]).toMatch(/^DELETE WHERE/);
  });

  it('refuses a signature by anyone but the owner', async () => {
    const file = await releasedFile();
    const other = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba');
    file.release!.signature = await other.signMessage({ message: { raw: file.release!.releaseId as Hex } });
    const { deps } = harness({ file });
    expect(await projectShelfEntry(deps, hint)).toMatchObject({ status: 'withdrawn' });
  });

  it('a failure to LOOK is not a withdrawal: an unreachable lane, a non-https or absent endpoint on chain — nothing deleted', async () => {
    for (const opts of [{ laneDown: true }, { records: null }, { endpoint: null }, { records: { cardUri: `${ORIGIN}/.well-known/agent-card.json`, a2aEndpoint: LANE } }]) {
      const { deps, log } = harness({ file: await releasedFile(), prev: ['keep'], ...opts });
      expect(await projectShelfEntry(deps, hint)).toMatchObject({ status: 'skipped' });
      expect(log.deleted).toEqual([]);
      expect(log.updates).toEqual([]);
    }
  });
});

describe('where the lane is — by the record the chain holds', () => {
  it('a published cardUri wins: the lane is the interface the card names, even on another host', async () => {
    const EDGE_LANE = 'https://edge.faithnet.io/api/a2a/carol.me';
    const seen: string[] = [];
    const { deps } = harness({ file: await releasedFile(), records: { cardUri: `${ORIGIN}/.well-known/agent-card.json`, a2aEndpoint: 'https://carol.faithnet.ai/api/a2a' }, card: { supportedInterfaces: [{ url: EDGE_LANE, protocolBinding: 'JSONRPC' }] } });
    const inner = deps.fetchPublic;
    deps.fetchPublic = (url, init) => { seen.push(url); return inner(url, init); };
    expect(await projectShelfEntry(deps, hint)).toMatchObject({ status: 'projected' });
    expect(seen.filter((u) => !u.endsWith('agent-card.json')).every((u) => u === EDGE_LANE)).toBe(true);
  });
  it('an unreadable card is "could not look" — never a quiet switch to the a2aEndpoint', async () => {
    const seen: string[] = [];
    const { deps } = harness({ file: await releasedFile(), records: { cardUri: `${ORIGIN}/.well-known/agent-card.json`, a2aEndpoint: LANE } });
    const inner = deps.fetchPublic;
    deps.fetchPublic = (url, init) => { seen.push(url); return inner(url, init); };
    expect(await projectShelfEntry(deps, hint)).toMatchObject({ status: 'skipped' });
    expect(seen).not.toContain(LANE);
  });
});

import { laneBindingFor } from '../src/worker.js';
describe('laneBindingFor', () => {
  const EDGE = { fetch: async () => new Response('edge') };
  const A2A = { fetch: async () => new Response('a2a') };
  const env = { LANE_ROUTES: 'edge.faithnet.io=LANE_FAITHNET_1,*.faithnet.ai=LANE_FAITHNET_2', LANE_FAITHNET_1: EDGE, LANE_FAITHNET_2: A2A };
  it('routes each estate host to its binding and leaves external hosts to the network', () => {
    expect(laneBindingFor(env, 'edge.faithnet.io')).toBe(EDGE);
    expect(laneBindingFor(env, 'carol.faithnet.ai')).toBe(A2A);
    expect(laneBindingFor(env, 'faithnet.ai.evil.example')).toBeNull();
    expect(laneBindingFor(env, 'example.org')).toBeNull();
  });
  it('a route to an unbound binding is an error, not a silent network fetch', () => {
    expect(() => laneBindingFor({ LANE_ROUTES: 'edge.faithnet.io=EDGE' }, 'edge.faithnet.io')).toThrow(/not bound/);
  });
});

describe('every shelf read is bounded (audit P9-11, fix-up)', () => {
  it('a lane page over the byte cap is not read, and nothing indexed is withdrawn', async () => {
    const { deps, log } = harness({ file: await releasedFile(), prev: ['keep'] });
    deps.fetchPublic = async () => new Response(JSON.stringify({ result: { parts: [{ data: { read: true, text: 'x'.repeat(2 * 1024 * 1024) } }] } }));
    expect(await projectShelfEntry(deps, hint)).toMatchObject({ status: 'skipped' });
    expect(log.deleted).toEqual([]);
    expect(log.updates).toEqual([]);
  });
  it('a card that redirects is refused, not followed', async () => {
    const seen: string[] = [];
    const { deps } = harness({ file: await releasedFile(), records: { cardUri: `${ORIGIN}/.well-known/agent-card.json`, a2aEndpoint: null }, card: { supportedInterfaces: [{ url: LANE, protocolBinding: 'JSONRPC' }] } });
    const inner = deps.fetchPublic;
    deps.fetchPublic = async (url, init) => {
      seen.push(url);
      if (url.endsWith('agent-card.json') && init?.redirect === 'manual') return new Response(null, { status: 302, headers: { location: 'https://10.0.0.1/card' } });
      return inner(url, init);
    };
    expect(await projectShelfEntry(deps, hint)).toMatchObject({ status: 'skipped' });
    expect(seen).not.toContain(LANE);
  });
  it('a lane named over plain http is never fetched', async () => {
    const seen: string[] = [];
    const { deps } = harness({ file: await releasedFile(), endpoint: 'http://169.254.169.254/a2a' });
    const inner = deps.fetchPublic;
    deps.fetchPublic = (url, init) => { seen.push(url); return inner(url, init); };
    expect(await projectShelfEntry(deps, hint)).toMatchObject({ status: 'skipped' });
    expect(seen).toEqual([]);
  });
});

// Fix-up 3 — a verification that could not be MADE is not a verification that failed. The chain gateway's URL carries
// its token, and viem puts the URL into its errors: the reason a caller and the queue log see must not carry it.
import { sign } from 'viem/accounts';
import { HttpRequestError, ContractFunctionExecutionError, ContractFunctionRevertedError } from 'viem';
import { wrapSessionSignature } from '@agenticprimitives/a2a';
import { encodeTimestampTerms } from '@agenticprimitives/delegation';

describe('a verification RPC outage is unknown, never invalid, and never discloses the gateway token (fix-up 3)', () => {
  const TOKEN = 'gw-shelf-token-987654';
  const RPC = `https://rpc.example.test/v1?k=${TOKEN}`;
  const outage = () => new HttpRequestError({ url: RPC, status: 503, body: { method: 'eth_call' } });
  const revert = (fn: string) => new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: [], functionName: fn, message: 'reverted' }), { abi: [], functionName: fn, contractAddress: '0x' + '09'.repeat(20) as Hex });
  const TS = ('0x' + '0e'.repeat(20)) as Hex;
  const session = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba');

  /** A release signed under a session leaf of `owner` (the DEL-001 wrapped form). */
  async function leafSignedFile(): Promise<ShelfFile> {
    const file = await releasedFile();
    const now = Math.floor(Date.now() / 1000);
    const wire = { delegator: owner.address, delegate: session.address, authority: '0x' + '00'.repeat(32), caveats: [{ enforcer: TS, terms: encodeTimestampTerms(now - 60, now + 3600) }], salt: '1', signature: '0x' + '11'.repeat(65) };
    const sig = await sign({ hash: file.release!.releaseId as Hex, privateKey: '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba', to: 'hex' });
    file.release!.signature = wrapSessionSignature(wire as never, sig);
    return file;
  }
  const contracts = { delegationManager: ('0x' + '0d'.repeat(20)) as Hex, universalSignatureValidator: ('0x' + '0f'.repeat(20)) as Hex, timestampEnforcer: TS };

  it('session-leaf release: the chain read fails → skipped (retried), nothing withdrawn, no token or URL in the reason', async () => {
    const { deps, log } = harness({ file: await leafSignedFile(), prev: ['keep'] });
    deps.contracts = contracts;
    deps.client = { readContract: async () => { throw outage(); }, getCode: async () => undefined } as never;
    const r = await projectShelfEntry(deps, hint);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(JSON.stringify(r)).not.toContain('rpc.example.test');
    expect(r.status).toBe('skipped');
    expect((r as { reason: string }).reason).toMatch(/could not be reached/); // the queue's retry rule
    expect(log.deleted).toEqual([]);
    expect(log.updates).toEqual([]);
  });

  it('session-leaf release: a leaf the validator refuses (a revert) is still withdrawn', async () => {
    const { deps, log } = harness({ file: await leafSignedFile(), prev: ['old'] });
    deps.contracts = contracts;
    deps.client = { readContract: async (a: { functionName: string }) => { if (a.functionName === 'isRevoked') return false; throw revert(a.functionName); }, getCode: async () => undefined } as never;
    expect(await projectShelfEntry(deps, hint)).toMatchObject({ status: 'withdrawn' });
    expect(log.deleted).toEqual(['old']);
  });

  it('session-leaf release: a live, unrevoked leaf the validator accepts is projected', async () => {
    const { deps } = harness({ file: await leafSignedFile() });
    deps.contracts = contracts;
    deps.client = { readContract: async (a: { functionName: string }) => a.functionName === 'isValidSig', getCode: async () => undefined } as never;
    expect(await projectShelfEntry(deps, hint)).toMatchObject({ status: 'projected' });
  });

  const CONTRACT_CODE = '0x60806040' as Hex;
  // EIP-7702 delegation designator (0xef0100 ‖ address): an EOA whose code was pointed at someone else's contract.
  const DESIGNATOR = ('0xef0100' + 'ab'.repeat(20)) as Hex;

  it('ERC-1271 release: the owner contract cannot be asked (an outage on the read) — skipped, not withdrawn', async () => {
    const file = await releasedFile();
    const { deps, log } = harness({ file, prev: ['keep'] });
    deps.client = { getCode: async () => CONTRACT_CODE, readContract: async () => { throw outage(); } } as never;
    const r = await projectShelfEntry(deps, hint);
    expect(r.status).toBe('skipped');
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(log.deleted).toEqual([]);
    expect(log.updates).toEqual([]);
  });

  it('ERC-1271 release: an owner that refuses the signature (a revert) is withdrawn', async () => {
    const { deps, log } = harness({ file: await releasedFile(), prev: ['old'] });
    deps.client = { getCode: async () => CONTRACT_CODE, readContract: async () => { throw revert('isValidSignature'); } } as never;
    expect(await projectShelfEntry(deps, hint)).toMatchObject({ status: 'withdrawn' });
    expect(log.deleted).toEqual(['old']);
  });

  it('ERC-1271 release: the code read itself fails — skipped (the class could not be read), nothing withdrawn', async () => {
    const { deps, log } = harness({ file: await releasedFile(), prev: ['keep'] });
    deps.client = { getCode: async () => { throw outage(); }, readContract: async () => true } as never;
    expect((await projectShelfEntry(deps, hint)).status).toBe('skipped');
    expect(log.deleted).toEqual([]);
  });

  it('an EIP-7702 designator owner is judged by ECDSA only: its own signature projects, and ERC-1271 is never asked', async () => {
    const { deps } = harness({ file: await releasedFile() });
    let asked = 0;
    deps.client = { getCode: async () => DESIGNATOR, readContract: async () => { asked += 1; return '0x1626ba7e'; } } as never;
    expect(await projectShelfEntry(deps, hint)).toMatchObject({ status: 'projected' });
    expect(asked).toBe(0);
  });

  it('twin: a release signed by another key is withdrawn although the designator\'s attached code would say yes', async () => {
    const stranger = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba');
    const file = await releasedFile();
    file.release!.signature = await stranger.signMessage({ message: { raw: file.release!.releaseId as Hex } });
    const { deps, log } = harness({ file, prev: ['old'] });
    let asked = 0;
    deps.client = { getCode: async () => DESIGNATOR, readContract: async () => { asked += 1; return '0x1626ba7e'; } } as never;
    expect(await projectShelfEntry(deps, hint)).toMatchObject({ status: 'withdrawn' });
    expect(asked).toBe(0);
    expect(log.deleted).toEqual(['old']);
  });
});

describe('a failed card read names the card as the public record gives it (fix-up 7, regression R7-6)', () => {
  it('the reason /shelf returns keeps the record\'s path and routing query', async () => {
    const cardUri = 'https://card.example/agents/card.json?agent=carol';
    const { deps } = harness({ file: await releasedFile(), records: { cardUri, a2aEndpoint: null } });
    const r = await projectShelfEntry(deps, hint);
    expect(r.status).toBe('skipped');
    expect((r as { reason: string }).reason).toContain(cardUri);
  });
});

describe('a card URL from a public record keeps host and path, never a configured secret (fix-up 5)', () => {
  it('a path that embeds the Worker\'s own gateway token: the reason, as it leaves the Worker, drops the token and keeps the rest', async () => {
    const { redactorFor } = await import('@ap-town/redact');
    const env = { RPC_URL: 'https://rpc.town.example/?k=GATEWAYtoken0042xyz', GRAPHDB_PASSWORD: 'graphPASSWORD77' };
    const cardUri = 'https://card.example/agents/GATEWAYtoken0042xyz/carol.json';
    const { deps } = harness({ file: await releasedFile(), records: { cardUri, a2aEndpoint: null } });
    const r = await projectShelfEntry(deps, hint);
    const shown = redactorFor(env)(JSON.stringify(r));
    expect(shown).toContain('https://card.example/agents/[redacted]/carol.json');
    expect(shown).not.toContain('GATEWAYtoken0042');
  });
});
