// A small fake chain + card host for the indexer, block-aware, with failure points. Used by the round-9 twins and the
// property test: every value a projection reads is a function of the block it was read at, so a test can say exactly
// what a complete observation at block b produces and compare the stored artifacts against it.
import { namehash } from '@agenticprimitives/agent-naming';
import { ContractFunctionExecutionError, ContractFunctionRevertedError, HttpRequestError, keccak256, toBytes, type Hex } from 'viem';
import { custodyToken } from '../../src/custody.js';

export const CHAIN = 34348;
export const A = '0x' + 'aa'.repeat(20);
export const B = '0x' + 'bb'.repeat(20);
export const NAMES: Record<string, string> = { [A]: 'aaaa.me', [B]: 'bbbb.me' };
/** B is named from this block on (case 1: a newer block knows an agent an older one does not). */
export const B_NAMED_AT = 101;
export const ZERO = '0x0000000000000000000000000000000000000000';
const ZERO32 = `0x${'00'.repeat(32)}`;
const pred = (k: string) => keccak256(toBytes(`atl:${k}`));
const lh = (sa: string) => keccak256(toBytes(NAMES[sa]!.split('.')[0]!));

/** One attestation about A, issued by another agent (the full run's sweep finds it). */
export const ATTESTATION_UID = `0x${'5a'.repeat(32)}`;
const ISSUER = '0x' + 'c1'.repeat(20);
export const named = (b: number): string[] => [A, ...(b >= B_NAMED_AT ? [B] : [])];
export const description = (sa: string, b: number) => `${NAMES[sa]} describes itself @${b}`;
export const a2aOf = (sa: string, b: number) => `https://${NAMES[sa]!.split('.')[0]}.example/b${b}/a2a`;
export const ownerOf = (sa: string) => '0x' + sa.slice(2, 4).repeat(19) + 'ee';
export const tokenOf = (sa: string) => custodyToken(ownerOf(sa), sa);
export const offeringDescription = (sa: string, skill: string, b: number) => `${skill} of ${NAMES[sa]} @${b}`;

export const cfg = {
  rpcUrl: 'https://rpc.invalid', logsRpcUrl: 'https://logs.invalid', chainId: CHAIN,
  nameRegistry: '0x' + '01'.repeat(20), resolver: '0x' + '02'.repeat(20), nameResolver: '0x' + '03'.repeat(20),
  registry: '0x' + '07'.repeat(20), profileResolver: '0x' + '04'.repeat(20), relationship: '0x' + '05'.repeat(20), attestationRegistry: '0x' + '06'.repeat(20),
  discoveryRegistryId: 'urn:x', tlds: ['me'], maxDepth: 1, concurrency: 1, attestLookback: 0, attestChunk: 1999, custodyWindow: 0,
};

/** An RPC outage (not an answer from the chain). */
export const outage = (what: string) => new HttpRequestError({ url: 'https://rpc.invalid', status: 503, body: { method: 'eth_call', what } });
/** The chain's answer "this call reverts". */
export const revert = (fn: string) => new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: [], functionName: fn, message: 'reverted' }), { abi: [], functionName: fn, contractAddress: ('0x' + '09'.repeat(20)) as Hex });

export interface ChainOpts {
  /** The head this client reports; every read is answered as of the block it names. */
  head: number;
  /** An outage for this read (after the pinned-read probe). */
  fail?: (functionName: string, args: readonly unknown[]) => boolean;
  /** An outage for this log read (custody or the attestation sweep). */
  failLogs?: (a: { address?: string; event: { name: string } }) => boolean;
  /** Awaited before the first name enumeration (or, on the targeted path, the first reverse resolution) — a paused run. */
  gate?: Promise<void>;
  /** Called when the run reaches the gate. */
  onPause?: () => void;
}

export function chainClient(o: ChainOpts) {
  let gated = false;
  const pause = async () => { if (o.gate && !gated) { gated = true; o.onPause?.(); await o.gate; } };
  return {
    getBlockNumber: async () => BigInt(o.head),
    getCode: async () => '0x6001',
    getLogs: async (a: { address?: string; event: { name: string } }) => {
      if (o.failLogs?.(a)) throw outage('getLogs');
      const sa = a.address?.toLowerCase();
      if (a.event.name === 'Attested') return [{ args: { subject: A, issuer: ISSUER, credentialType: ZERO32, uid: ATTESTATION_UID } }];
      return sa && NAMES[sa] && a.event.name === 'CustodianAdded' ? [{ args: { owner: ownerOf(sa) } }] : [];
    },
    readContract: async (a: { functionName: string; args: readonly unknown[]; blockNumber?: bigint }) => {
      const b = Number(a.blockNumber ?? BigInt(o.head));
      const probe = a.functionName === 'reverseResolveString' && a.args[0] === ZERO;
      if (!probe && (a.functionName === 'childLabelhashes' || a.functionName === 'reverseResolveString')) await pause();
      if (!probe && o.fail?.(a.functionName, a.args)) throw outage(a.functionName);
      const nodeOf = (sa: string) => namehash(NAMES[sa]!);
      const agentOfNode = (n: unknown) => named(b).find((sa) => nodeOf(sa) === n);
      switch (a.functionName) {
        case 'childLabelhashes': return a.args[0] === namehash('me') ? named(b).map(lh) : [];
        case 'childNode': return nodeOf(named(b).find((sa) => lh(sa) === a.args[1])!);
        case 'resolveName': return agentOfNode(a.args[0]) ?? ZERO;
        case 'reverseResolveString': { const sa = String(a.args[0]).toLowerCase(); return named(b).includes(sa) ? NAMES[sa] : ''; }
        case 'registeredAt': case 'expiry': return 0n;
        case 'getStringProperty': {
          const sa = String(a.args[0]).toLowerCase();
          return a.args[1] === pred('description') && named(b).includes(sa) ? description(sa, b) : '';
        }
        case 'getString': {
          const sa = agentOfNode(a.args[0]);
          return sa && a.args[1] === pred('a2aEndpoint') ? a2aOf(sa, b) : '';
        }
        case 'getBytes32': case 'getBytes32Property': return ZERO32;
        case 'getEdgesBySubject': case 'getEdgesByObject': return [];
        // A holds a registry entry; B holds none (the registry reverts for an unknown entry).
        case 'getEntry': if (a.args[1] === keccak256(toBytes(`urn:ap:registry-entry:${NAMES[A]}`))) return { cardHash: `0x${'01'.repeat(32)}`, bindingProofHash: `0x${'02'.repeat(32)}`, claimsRoot: ZERO32, status: 1, expiresAt: 0n }; throw revert('getEntry');
        case 'isActive': return true;
        case 'getAttestation': return { schemaId: ZERO32, epochBucket: 7n, revocationEpochBucket: 0n };
        default: throw revert(a.functionName);
      }
    },
  };
}

export type Card = (sa: string, block: number) => unknown;
/** Two offerings, both described as of the block the a2a record was read at. */
/** With `refuseS2`, s2 carries 257 required capabilities (one past the bound) and a description no complete observation
 *  produces, so a test sees at once if a refused offering was ever written. */
export const twoOfferings = (refuseS2 = false): Card => (sa, b) => ({
  agentId: sa,
  offerings: [
    { skillId: 's1', description: offeringDescription(sa, 's1', b) },
    { skillId: 's2', description: refuseS2 ? `${offeringDescription(sa, 's2', b)} (refused)` : offeringDescription(sa, 's2', b), requiredCapabilities: Array.from({ length: refuseS2 ? 257 : 1 }, (_, i) => `c${i}`) },
  ],
});

/** Route `fetch`: the graph store's endpoint to `db`, a card URL (`https://<x>.example/b<block>/a2a/offerings…`) to `card`. */
export function routedFetch(card: () => Card, db?: (u: unknown, init?: RequestInit) => Promise<Response>) {
  return async (u: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(u instanceof Request ? u.url : u);
    if (url.startsWith('https://graphdb.invalid')) return db!(u, init);
    const m = /^https:\/\/(\w+)\.example\/b(\d+)\/a2a\/offerings/.exec(url);
    if (!m) throw new Error('unexpected fetch ' + url);
    const sa = Object.keys(NAMES).find((k) => NAMES[k]!.startsWith(m[1]! + '.'))!;
    const c = card()(sa, Number(m[2]));
    return c instanceof Response ? c : new Response(JSON.stringify(c), { status: 200 });
  };
}

export async function indexerOn(store: unknown, o: ChainOpts) {
  const { DiscoveryIndexer } = await import('../../src/indexer.js');
  const idx = new DiscoveryIndexer(cfg as never, store as never);
  const client = chainClient(o);
  Object.assign(idx as object, { client, logsClient: client });
  return idx;
}

/** A deferred promise: a paused run waits on `promise` until `open()`. */
export function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => { open = r; });
  return { promise, open };
}

/** Captures what is written to the vector index; embeddings are constant vectors. */
export function vectorSink() {
  const rows = new Map<string, { text: string; subject: string }>();
  const ai = { run: async (_m: string, i: Record<string, unknown>) => ({ data: (i.text as string[]).map(() => [0.1, 0.2]) }) };
  const index = {
    upsert: async (vs: Array<{ id: string; metadata: Record<string, string | number> }>) => { for (const v of vs) rows.set(v.id, { text: String(v.metadata.text), subject: String(v.metadata.subject) }); },
    deleteByIds: async (ids: string[]) => { for (const id of ids) rows.delete(id); },
  };
  return { ai, index, rows, textOf: (sa: string) => [...rows.values()].find((r) => r.subject === sa.toLowerCase())?.text ?? null };
}
