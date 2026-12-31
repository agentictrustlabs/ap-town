// THE OPERATOR'S PINS. Everything the walk trusts is a setting on this service and nothing is taken from a request:
// the chains and their contracts, the root documents and their digests, where link documents are fetched, and each
// accreditor's status origin and status signer. A setting that does not parse, or a root document that does not hash
// to its pinned digest, stops the service: it answers nothing rather than something weaker.
//
// ANCHORS, NOT MEMBERS (`ACCREDITATION_ANCHORS`). A town signs one root authorization per estate, and every estate's
// accreditor has a status signer of its own. Pinning each of them here made this service's settings grow with the
// town (one Cloudflare setting holds about three estates) and meant a deploy of a shared service for every estate.
// With anchors the operator pins the ROOT ACCOUNTS instead: a root document is fetched by the digest asked about and
// used only when it hashes to that digest and its issuer is a pinned root account (the walk then checks its
// signature at that account, as for any root); an accreditor's status origin is the one in the links it signed, and
// its status signer is fetched from that origin and proven on chain exactly as a pinned one is. A pinned root or
// accreditor still wins, and a denied one is never used. See README, "Anchors".
import { rootAuthorizationDigest, validateRootAuthorization, type RootAuthorizationV1 } from '@agenticprimitives/verifiable-credentials';
import type { Address } from 'viem';
import type { Hex32 } from './question.js';

export interface ChainSetting {
  chainId: number;
  /** The chain deployment the pins are for (the town descriptor's `chain.deploymentEpoch`). A verified head of
   *  another epoch is refused. */
  deploymentEpoch: string;
  /** The NAME of the secret that holds this chain's reader address (for the town: `RPC_URL`). */
  rpc: string;
  /** The NAME of the service binding to this chain's finality reader (`town-finality`: `verifiedHead()`). */
  finality: string;
  attestationRegistry: Address;
  agentProfileResolver: Address;
  /** A decision read at a final block is not used once the block is older than this. */
  maxFinalizedAgeSeconds: number;
}

/** The status signer of one accreditor: its signed key facet (spec 304), as the accreditor published it. */
export interface SignedStatusFacet {
  facet: { type: 'IssuerKeyFacetV1'; subjectAgent: Address; keyId: string; suite: string; publicKeyJwk?: Record<string, unknown>; validFrom: string; validUntil?: string; [member: string]: unknown };
  facetHash: string;
  signature: `0x${string}`;
}
export interface AccreditorSetting {
  /** `https://<host>`: every status list of this accreditor is under it, and its issuer DID is `did:web:<host>:a:<address>`. */
  origin: string;
  signer: SignedStatusFacet;
}

export interface Settings {
  chains: ReadonlyMap<number, ChainSetting>;
  roots: ReadonlyMap<Hex32, RootAuthorizationV1>;
  /** URL templates with `{chainId}` and `{uid}`, tried in order. */
  documents: readonly string[];
  /** By lowercase CAIP-10 account. */
  accreditors: ReadonlyMap<string, AccreditorSetting>;
  /** Absent: only what is pinned above is trusted. */
  anchors?: Anchors;
}

export interface Anchors {
  /** Lowercase CAIP-10 accounts. A root document issued by one of them is a trusted root. */
  rootAccounts: ReadonlySet<string>;
  /** URL templates with `{digest}`, tried in order: where a root document is fetched by its digest. */
  rootDocuments: readonly string[];
  /** Host patterns an accreditor's status origin must match (`host` or `*.suffix`). Empty: any public https host. */
  statusHosts: readonly string[];
  deniedRoots: ReadonlySet<string>;
  /** Lowercase CAIP-10 accounts whose status signer is never discovered: with no pin, their links cannot be judged. */
  deniedAccreditors: ReadonlySet<string>;
}

export interface SettingsEnv {
  ACCREDITATION_CHAINS?: string;
  ACCREDITATION_ROOTS?: string;
  ACCREDITATION_DOCUMENTS?: string;
  ACCREDITOR_STATUS?: string;
  ACCREDITATION_ANCHORS?: string;
}

export class SettingsError extends Error {
  constructor(what: string) { super('town-accreditation settings: ' + what); this.name = 'SettingsError'; }
}

const ADDRESS = /^0x(?!0{40}$)[0-9a-f]{40}$/;
const HEX32 = /^0x(?!0{64}$)[0-9a-f]{64}$/;
const NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
const ACCOUNT = /^eip155:[1-9][0-9]{0,17}:0x(?!0{40}$)[0-9a-f]{40}$/;
const keys = (o: object, ...allowed: string[]) => Object.keys(o).every((k) => allowed.includes(k));
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function json(text: string | undefined, name: string): unknown {
  if (typeof text !== 'string' || !text.trim()) throw new SettingsError(name + ' is not set');
  try { return JSON.parse(text); } catch { throw new SettingsError(name + ' is not JSON'); }
}

/** A public HTTPS origin: no credentials, no port, no path, a DNS name (never an address literal or a local name). */
export function pinnedOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname;
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.origin !== value) return null;
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) return null;
  if (/(^|\.)(localhost|local|internal|invalid|test)$/.test(host)) return null;
  return url.origin;
}

function rootTemplate(value: unknown): string {
  if (typeof value !== 'string' || !value.includes('{digest}')) throw new SettingsError('a root document source needs {digest}');
  const probe = value.replaceAll('{digest}', '0x' + '1'.repeat(64));
  let url: URL;
  try { url = new URL(probe); } catch { throw new SettingsError('a root document source is not a URL'); }
  if (url.href !== probe || url.search || url.hash || pinnedOrigin(url.origin) === null) throw new SettingsError('a root document source must be a plain https URL');
  if (new URL(value.replaceAll('{digest}', 'x')).origin !== url.origin || /[{}]/.test(url.origin)) throw new SettingsError('a root document source may vary only in its path');
  return value;
}

const HOST_PATTERN = /^(\*\.)?(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** Does `origin` (already a `pinnedOrigin`) match one of the patterns? No patterns: every public origin does. */
export function statusHostAllowed(origin: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return true;
  const host = new URL(origin).hostname;
  return patterns.some((p) => (p.startsWith('*.') ? host.endsWith(p.slice(1)) && host.length > p.length - 1 : host === p));
}

function parseAnchors(text: string | undefined): Anchors | undefined {
  if (text === undefined || !text.trim()) return undefined;
  const a = json(text, 'ACCREDITATION_ANCHORS');
  if (!record(a) || !keys(a, 'rootAccounts', 'rootDocuments', 'statusHosts', 'denied')) throw new SettingsError('ACCREDITATION_ANCHORS has an unknown member');
  const list = (v: unknown, max: number, what: string): unknown[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > max) throw new SettingsError(what + ' is a list of at most ' + max);
    return v;
  };
  const accounts = (v: unknown, max: number, what: string) => new Set(list(v, max, what).map((x) => {
    if (typeof x !== 'string' || !ACCOUNT.test(x)) throw new SettingsError(what + ' holds eip155 accounts in lowercase');
    return x;
  }));
  const rootAccounts = accounts(a.rootAccounts, 8, 'rootAccounts');
  if (rootAccounts.size < 1) throw new SettingsError('ACCREDITATION_ANCHORS names at least one root account');
  const rootDocuments = list(a.rootDocuments, 8, 'rootDocuments').map(rootTemplate);
  if (rootDocuments.length < 1) throw new SettingsError('ACCREDITATION_ANCHORS names at least one root document source');
  const statusHosts = list(a.statusHosts, 16, 'statusHosts').map((x) => {
    if (typeof x !== 'string' || !HOST_PATTERN.test(x)) throw new SettingsError('a status host is a DNS name or *.suffix');
    return x;
  });
  const denied = a.denied === undefined ? {} : a.denied;
  if (!record(denied) || !keys(denied, 'roots', 'accreditors')) throw new SettingsError('denied is { roots, accreditors }');
  const deniedRoots = new Set(list(denied.roots, 64, 'denied.roots').map((x) => {
    if (typeof x !== 'string' || !HEX32.test(x)) throw new SettingsError('denied.roots holds digests');
    return x;
  }));
  return { rootAccounts, rootDocuments, statusHosts, deniedRoots, deniedAccreditors: accounts(denied.accreditors, 64, 'denied.accreditors') };
}

function documentTemplate(value: unknown): string {
  if (typeof value !== 'string' || !value.includes('{uid}') || !value.includes('{chainId}')) throw new SettingsError('a document source needs {chainId} and {uid}');
  const probe = value.replaceAll('{chainId}', '1').replaceAll('{uid}', '0x' + '1'.repeat(64));
  let url: URL;
  try { url = new URL(probe); } catch { throw new SettingsError('a document source is not a URL'); }
  if (url.href !== probe || url.search || url.hash || pinnedOrigin(url.origin) === null) throw new SettingsError('a document source must be a plain https URL');
  if (new URL(value.replaceAll('{chainId}', '1').replaceAll('{uid}', 'x')).origin !== url.origin || /[{}]/.test(url.origin)) throw new SettingsError('a document source may vary only in its path');
  return value;
}

/** The shape of a signed status key facet for the agent at `address` (lowercase). Proves nothing: the chain does. */
export function signedStatusFacet(signer: unknown, address: string): signer is SignedStatusFacet {
  return record(signer) && keys(signer, 'facet', 'facetHash', 'signature') && record(signer.facet) &&
    signer.facet.type === 'IssuerKeyFacetV1' && signer.facet.subjectAgent === address &&
    typeof signer.facet.keyId === 'string' && !!signer.facet.keyId && typeof signer.facet.suite === 'string' &&
    typeof signer.facetHash === 'string' && /^sha256:[0-9a-f]{64}$/.test(signer.facetHash) &&
    typeof signer.signature === 'string' && /^0x([0-9a-f]{2})+$/.test(signer.signature);
}

export function parseSettings(env: SettingsEnv): Settings {
  const chains = new Map<number, ChainSetting>();
  const rawChains = json(env.ACCREDITATION_CHAINS, 'ACCREDITATION_CHAINS');
  if (!Array.isArray(rawChains) || rawChains.length < 1 || rawChains.length > 4) throw new SettingsError('ACCREDITATION_CHAINS is a list of one to four chains');
  for (const c of rawChains) {
    if (!record(c) || !keys(c, 'chainId', 'deploymentEpoch', 'rpc', 'finality', 'attestationRegistry', 'agentProfileResolver', 'maxFinalizedAgeSeconds')) throw new SettingsError('a chain has an unknown member');
    const ok = typeof c.chainId === 'number' && Number.isSafeInteger(c.chainId) && c.chainId > 0 && !chains.has(c.chainId) &&
      typeof c.deploymentEpoch === 'string' && /^ep_[0-9a-f]{16}$/.test(c.deploymentEpoch) &&
      typeof c.rpc === 'string' && NAME.test(c.rpc) && typeof c.finality === 'string' && NAME.test(c.finality) &&
      typeof c.attestationRegistry === 'string' && ADDRESS.test(c.attestationRegistry) &&
      typeof c.agentProfileResolver === 'string' && ADDRESS.test(c.agentProfileResolver) &&
      typeof c.maxFinalizedAgeSeconds === 'number' && Number.isSafeInteger(c.maxFinalizedAgeSeconds) && c.maxFinalizedAgeSeconds >= 30 && c.maxFinalizedAgeSeconds <= 3600;
    if (!ok) throw new SettingsError('a chain is not valid');
    chains.set(c.chainId as number, c as unknown as ChainSetting);
  }

  const anchors = parseAnchors(env.ACCREDITATION_ANCHORS);
  const optional = (text: string | undefined, name: string, empty: unknown) => (anchors && (text === undefined || !text.trim()) ? empty : json(text, name));

  const roots = new Map<Hex32, RootAuthorizationV1>();
  const rawRoots = optional(env.ACCREDITATION_ROOTS, 'ACCREDITATION_ROOTS', []);
  if (!Array.isArray(rawRoots) || rawRoots.length < (anchors ? 0 : 1) || rawRoots.length > 8) throw new SettingsError('ACCREDITATION_ROOTS is a list of one to eight roots');
  for (const r of rawRoots) {
    if (!record(r) || !keys(r, 'digest', 'document') || typeof r.digest !== 'string' || !HEX32.test(r.digest) || !record(r.document)) throw new SettingsError('a root is { digest, document }');
    const document = r.document as unknown as RootAuthorizationV1;
    const shape = validateRootAuthorization(document);
    if (!shape.ok) throw new SettingsError('a root document is not a root authorization');
    let digest: string;
    try { digest = rootAuthorizationDigest(document).toLowerCase(); } catch { throw new SettingsError('a root document has no digest'); }
    if (digest !== r.digest) throw new SettingsError('a root document does not hash to its pinned digest');
    if (roots.has(r.digest as Hex32)) throw new SettingsError('a root is pinned twice');
    roots.set(r.digest as Hex32, document);
  }

  const rawDocuments = json(env.ACCREDITATION_DOCUMENTS, 'ACCREDITATION_DOCUMENTS');
  if (!Array.isArray(rawDocuments) || rawDocuments.length < 1 || rawDocuments.length > 8) throw new SettingsError('ACCREDITATION_DOCUMENTS is a list of one to eight sources');
  const documents = rawDocuments.map(documentTemplate);

  const accreditors = new Map<string, AccreditorSetting>();
  const rawStatus = optional(env.ACCREDITOR_STATUS, 'ACCREDITOR_STATUS', {});
  if (!record(rawStatus) || Object.keys(rawStatus).length > 64) throw new SettingsError('ACCREDITOR_STATUS is a map by accreditor account');
  for (const [account, value] of Object.entries(rawStatus)) {
    if (!ACCOUNT.test(account) || !record(value) || !keys(value, 'origin', 'signer')) throw new SettingsError('an accreditor is { origin, signer } under its eip155 account');
    const origin = pinnedOrigin(value.origin);
    const signer = value.signer as SignedStatusFacet;
    const address = account.slice(account.lastIndexOf(':') + 1);
    if (!origin || !signedStatusFacet(signer, address)) throw new SettingsError('an accreditor status signer is not valid');
    accreditors.set(account, { origin, signer });
  }
  if (anchors) {
    for (const digest of roots.keys()) if (anchors.deniedRoots.has(digest)) throw new SettingsError('a root is both pinned and denied');
    for (const account of accreditors.keys()) if (anchors.deniedAccreditors.has(account)) throw new SettingsError('an accreditor is both pinned and denied');
  }
  return { chains, roots, documents, accreditors, ...(anchors ? { anchors } : {}) };
}
