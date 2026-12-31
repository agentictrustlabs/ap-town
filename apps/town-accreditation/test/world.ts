// An in-memory town for the walk, adapted from Ring 0 `packages/issuer-trust/test/unit/world.ts`: chains with an
// AttestationRegistry and an AgentProfileResolver, Smart Agents whose ERC-1271 answer is their owner key's ECDSA
// signature (throwaway keys per run), link documents and REAL signed status lists served from fake origins, and each
// accreditor's status key facet signed by its agent and anchored on its chain. Every chain read and every fetch is
// recorded, so a test can assert what was and was not read.
import { attestationContentId } from '@agenticprimitives/attestations';
import { accreditationAnchorDigest, buildAccreditationAnchorCall, type IssuerTrustChain } from '@agenticprimitives/issuer-trust';
import {
  bitstringStatusEntries, buildAccreditation, buildRootAuthorization, buildStatusListCredential, createStatusBitstring,
  credentialDigestOf, encodeStatusList, issueVcJwt, rootAuthorizationDigest, setStatusBit, signCredential,
  type AccreditationParent, type AccreditationScope, type AccreditationV1, type RootAuthorizationV1, type VcJwtSigner,
} from '@agenticprimitives/verifiable-credentials';
import { keccak256, recoverAddress, toHex, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import type { Heads, WalkPort } from '../src/decisions';
import type { Fetcher } from '../src/net';
import type { AccreditationQuestion, BlockRef } from '../src/question';
import { parseSettings, type Settings, type SignedStatusFacet } from '../src/settings';
import { facetAnchorUid, facetHashOf, KEY_FACET_CREDENTIAL_TYPE, KEY_FACET_SCHEMA_ID } from '../src/status';
import { createWalk } from '../src/walk';

type Hex32 = `0x${string}`;
export const COMMONS = 100;
export const TOWN_CHAIN = 200;
export const EPOCH = 'ep_00000000000000aa';
export const T0 = Date.parse('2026-12-21T00:00:00Z') / 1000;
export const AT = T0 + 3600;
export const MAX_AGE = 300;
export const GF = { uri: 'https://framework.example/foundation/v1', digest: keccak256(toHex('framework v1')) as Hex32 };
export const MEMBERSHIP = 'urn:ap:EstateMembership';
export const DEFINITION = keccak256(toHex('definition v1')) as Hex32;
export const DOCS = 'https://town.example';
export const STATUS = 'https://status.example';
const REGISTRY = '0x000000000000000000000000000000000000a77e' as Address;
const PROFILE = '0x000000000000000000000000000000000000f11e' as Address;
const AGENT_TYPE = keccak256(toHex('atl:agentType'));
const iso = (s: number) => new Date(s * 1000).toISOString();

export interface Agent { address: Address; owner: PrivateKeyAccount }
let next = 0xa0;
export function agent(): Agent {
  next += 1;
  return { address: `0x${next.toString(16).padStart(40, '0')}` as Address, owner: privateKeyToAccount(generatePrivateKey()) };
}
export const caip = (chainId: number, a: Agent) => `eip155:${chainId}:${a.address}`;

interface Row { uid: Hex32; schemaId: Hex32; credentialType: Hex32; credentialHash: Hex32; refUID: Hex32; bilateralConsentRef: Hex32; offchainCredentialStatusList: Hex32; epochBucket: bigint; revocationEpochBucket: bigint; subject: Address; party2: Address; issuer: Address }
const contentOf = (r: Row) => attestationContentId({ subject: r.subject, party2: r.party2, issuer: r.issuer, schemaId: r.schemaId, credentialType: r.credentialType, credentialHash: r.credentialHash, refUID: r.refUID }).toLowerCase();

export class Chain {
  rows = new Map<string, Row>();
  revokedContent = new Set<string>();
  types = new Map<string, string>();
  calls: string[] = [];
  down = false;
  constructor(readonly chainId: number, readonly world: World) {}

  reader(): IssuerTrustChain {
    const self = this;
    return {
      chainId: this.chainId,
      attestationRegistry: REGISTRY,
      agentProfileResolver: PROFILE,
      client: {
        async readContract({ address, functionName, args }) {
          self.calls.push(functionName);
          if (self.down) throw new Error('a chain read failed');
          if (functionName === 'getBytes32Property') {
            if (address !== PROFILE || args[1] !== AGENT_TYPE) throw new Error('wrong profile read');
            const t = self.types.get(String(args[0]).toLowerCase());
            return !t ? zeroHash : keccak256(toHex(t));
          }
          if (address !== REGISTRY) throw new Error('wrong registry');
          const key = String(args[0]).toLowerCase();
          if (functionName === 'getAttestation') {
            const r = self.rows.get(key);
            if (!r) throw new Error('execution reverted: AttestationNotFound()');
            return r;
          }
          if (functionName === 'isContentRevoked') return self.revokedContent.has(key);
          if (functionName === 'isValid') {
            const r = self.rows.get(key);
            return !!r && r.revocationEpochBucket === 0n && !self.revokedContent.has(contentOf(r));
          }
          throw new Error(`unexpected read ${functionName}`);
        },
      },
      verifier: {
        async verifyHash({ address, hash, signature }) {
          self.calls.push('verifyHash');
          if (self.down) throw new Error('the signature could not be checked');
          const owner = self.world.owners.get(address.toLowerCase());
          return !!owner && (await recoverAddress({ hash, signature })).toLowerCase() === owner.toLowerCase();
        },
      },
    };
  }

  put(row: Pick<Row, 'uid' | 'schemaId' | 'credentialType' | 'credentialHash' | 'subject' | 'issuer'> & Partial<Row>): void {
    this.rows.set(row.uid.toLowerCase(), { refUID: zeroHash, bilateralConsentRef: zeroHash, offchainCredentialStatusList: zeroHash, epochBucket: 1n, revocationEpochBucket: 0n, party2: zeroAddress, ...row });
  }
  async anchor(vc: AccreditationV1, accreditor: Agent): Promise<Hex32> {
    const digest = accreditationAnchorDigest({ vc, chainId: this.chainId, registry: REGISTRY });
    const issuerSignature = await accreditor.owner.sign({ hash: digest });
    const { uid, request } = buildAccreditationAnchorCall({ vc, chainId: this.chainId, registry: REGISTRY, issuerSignature, salt: 1n });
    this.put({ uid, schemaId: request.schemaId, credentialType: request.credentialType, credentialHash: request.credentialHash, subject: request.subject, issuer: request.issuer });
    return uid;
  }
  revoke(uid: Hex): void {
    const r = this.rows.get(uid.toLowerCase())!;
    r.revocationEpochBucket = 2n;
    this.revokedContent.add(contentOf(r));
  }
}

interface StatusKey { agent: Agent; chainId: number; signer: VcJwtSigner; signed: SignedStatusFacet; anchor: Hex; bits: Set<number> }

export class World {
  owners = new Map<string, Address>();
  chains = new Map<number, Chain>([[COMMONS, new Chain(COMMONS, this)], [TOWN_CHAIN, new Chain(TOWN_CHAIN, this)]]);
  /** What the fake origins serve: url → body, or a function for a failure. */
  served = new Map<string, string | (() => Response)>();
  fetched: string[] = [];
  keys = new Map<string, StatusKey>();
  nextIndex = 1000;
  now = AT;
  heads = new Map<number, BlockRef | Error>();
  canonical = true;

  constructor() {
    for (const id of this.chains.keys()) this.heads.set(id, this.block(id, 7, AT - 10));
  }
  block(chainId: number, number: number, timestamp: number): BlockRef {
    return { chainId, number: String(number), hash: keccak256(toHex(`block ${chainId} ${number}`)), stateRoot: keccak256(toHex(`state ${chainId} ${number}`)), timestamp, epoch: EPOCH };
  }

  register(a: Agent, type: string | null): Agent {
    this.owners.set(a.address.toLowerCase(), a.owner.address);
    if (type) for (const c of this.chains.values()) c.types.set(a.address.toLowerCase(), type);
    return a;
  }

  /** An accreditor's status key: an ES256 key, its facet signed by the agent, the facet anchored on the agent's chain. */
  async statusKey(a: Agent, chainId: number, over: Partial<SignedStatusFacet['facet']> = {}): Promise<StatusKey> {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
    const facet: SignedStatusFacet['facet'] = { type: 'IssuerKeyFacetV1', subjectAgent: a.address, keyId: 'status-1', suite: 'es256-vc-jose', publicKeyJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, validFrom: iso(T0), ...over };
    const facetHash = await facetHashOf(facet);
    const digest = ('0x' + facetHash.slice(7)) as Hex;
    const anchor = facetAnchorUid(a.address, digest);
    this.chains.get(chainId)!.put({ uid: anchor, schemaId: KEY_FACET_SCHEMA_ID, credentialType: KEY_FACET_CREDENTIAL_TYPE, credentialHash: digest, subject: a.address, issuer: a.address });
    const key: StatusKey = {
      agent: a, chainId, anchor, bits: new Set(),
      signed: { facet, facetHash, signature: await a.owner.sign({ hash: digest }) },
      signer: { alg: 'ES256', publicJwk: () => ({ x: jwk.x!, y: jwk.y! }), sign: async (m) => new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, m as unknown as ArrayBuffer)) },
    };
    this.keys.set(caip(chainId, a), key);
    return key;
  }
  /** True: lists are where a real status host serves them (`/a/<address>/status/<purpose>.jwt`), as discovery needs. */
  hosted = false;
  listUrl = (a: Agent, purpose: 'revocation' | 'suspension') => this.hosted ? `${STATUS}/a/${a.address.toLowerCase()}/status/${purpose}.jwt` : `${STATUS}/${a.address}/${purpose}/0`;
  /** Publish what anchors read: the root document by digest, and each accreditor's signed status key facet. */
  publishAnchored(roots: RootAuthorizationV1[]): void {
    for (const r of roots) this.served.set(`${DOCS}/roots/${rootAuthorizationDigest(r)}.json`, JSON.stringify(r));
    for (const k of this.keys.values()) this.served.set(`${STATUS}/a/${k.agent.address.toLowerCase()}/status-signer.json`, JSON.stringify(k.signed));
  }
  /** Settings with anchors and nothing pinned: the root account, where roots are fetched, and no accreditor. */
  anchored(rootAccounts: string[], over: { chains?: number[]; statusHosts?: string[]; denied?: { roots?: string[]; accreditors?: string[] }; pinnedRoots?: RootAuthorizationV1[] } = {}): Settings {
    return parseSettings({
      ACCREDITATION_CHAINS: JSON.stringify((over.chains ?? [TOWN_CHAIN]).map((chainId) => ({ chainId, deploymentEpoch: EPOCH, rpc: 'RPC_URL', finality: 'TOWN_FINALITY', attestationRegistry: REGISTRY, agentProfileResolver: PROFILE, maxFinalizedAgeSeconds: MAX_AGE }))),
      ACCREDITATION_DOCUMENTS: JSON.stringify([`${DOCS}/accreditations/{chainId}/{uid}.json`]),
      ...(over.pinnedRoots ? { ACCREDITATION_ROOTS: JSON.stringify(over.pinnedRoots.map((document) => ({ digest: rootAuthorizationDigest(document), document }))) } : {}),
      ACCREDITATION_ANCHORS: JSON.stringify({ rootAccounts: rootAccounts.map((a) => a.toLowerCase()), rootDocuments: [`${DOCS}/roots/{digest}.json`], ...(over.statusHosts ? { statusHosts: over.statusHosts } : {}), ...(over.denied ? { denied: over.denied } : {}) }),
    });
  }
  /** Sign and serve both of an accreditor's lists as they stand. */
  async publish(account: string, window: { validFrom?: number; validUntil?: number; signWith?: StatusKey } = {}): Promise<void> {
    const key = this.keys.get(account)!;
    for (const purpose of ['revocation', 'suspension'] as const) {
      const bits = createStatusBitstring();
      for (const b of key.bits) if ((b >= 0) === (purpose === 'revocation')) setStatusBit(bits, Math.abs(b), true);
      const listId = this.listUrl(key.agent, purpose);
      const list = buildStatusListCredential({ issuerDid: `did:web:status.example:a:${key.agent.address}`, listId, purpose, validFrom: iso(window.validFrom ?? T0), validUntil: iso(window.validUntil ?? T0 + 86400), encodedList: await encodeStatusList(bits) });
      const by = window.signWith ?? key;
      // A forged list: another key signs, under a facet that names this accreditor and this key id.
      const facet = by === key ? key.signed.facet : { ...by.signed.facet, subjectAgent: key.agent.address };
      this.served.set(listId, await issueVcJwt(list, { signer: by.signer, facet: facet as never }));
    }
  }

  async root(r: Agent, chainId: number, validUntil?: number): Promise<RootAuthorizationV1> {
    const body = buildRootAuthorization({ issuer: caip(chainId, r), governanceFramework: GF, scope: { actions: ['accredit', 'attest'], credentialTypes: ['*'], maxPathLength: 3 }, validFrom: iso(T0), ...(validUntil ? { validUntil: iso(validUntil) } : {}) });
    return signCredential(body, signer(chainId, r)) as Promise<RootAuthorizationV1>;
  }
  async link(input: { accreditor: Agent; accreditorChain: number; subject: Agent; subjectChain: number; scope: AccreditationScope; parent: AccreditationParent; validUntil?: number }): Promise<AccreditationV1> {
    const index = this.nextIndex++;
    const body = buildAccreditation({
      issuer: caip(input.accreditorChain, input.accreditor), subject: caip(input.subjectChain, input.subject), scope: input.scope, parent: input.parent,
      governanceFramework: GF, validFrom: iso(T0), validUntil: iso(input.validUntil ?? T0 + 300 * 86400),
      credentialStatus: bitstringStatusEntries({ revocationList: this.listUrl(input.accreditor, 'revocation'), suspensionList: this.listUrl(input.accreditor, 'suspension'), index }),
    });
    return (await signCredential(body, signer(input.accreditorChain, input.accreditor))) as AccreditationV1;
  }
  serve(uid: Hex, chainId: number, doc: unknown): void {
    this.served.set(`${DOCS}/accreditations/${chainId}/${uid.toLowerCase()}.json`, JSON.stringify(doc));
  }
  /** Set a link's bit on its accreditor's list and publish again. */
  async setStatus(vc: AccreditationV1, purpose: 'revocation' | 'suspension'): Promise<void> {
    const e = vc.credentialStatus.find((x) => x.statusPurpose === purpose)!;
    const index = Number(e.statusListIndex);
    this.keys.get(vc.issuer)!.bits.add(purpose === 'revocation' ? index : -index);
    await this.publish(vc.issuer);
  }

  fetcher: Fetcher = async (url, init) => {
    this.fetched.push(url);
    if (init.redirect !== 'manual' || init.method !== 'GET') throw new Error('an unbounded fetch');
    const body = this.served.get(url);
    if (body === undefined) return new Response('not found', { status: 404 });
    return typeof body === 'function' ? body() : new Response(body, { status: 200 });
  };

  settings(roots: RootAuthorizationV1[], over: { chains?: number[]; accreditors?: string[] } = {}): Settings {
    return parseSettings({
      ACCREDITATION_CHAINS: JSON.stringify((over.chains ?? [TOWN_CHAIN]).map((chainId) => ({ chainId, deploymentEpoch: EPOCH, rpc: 'RPC_URL', finality: 'TOWN_FINALITY', attestationRegistry: REGISTRY, agentProfileResolver: PROFILE, maxFinalizedAgeSeconds: MAX_AGE }))),
      ACCREDITATION_ROOTS: JSON.stringify(roots.map((document) => ({ digest: rootAuthorizationDigest(document), document }))),
      ACCREDITATION_DOCUMENTS: JSON.stringify([`${DOCS}/accreditations/{chainId}/{uid}.json`]),
      ACCREDITOR_STATUS: JSON.stringify(Object.fromEntries([...this.keys].filter(([account]) => !over.accreditors || over.accreditors.includes(account)).map(([account, k]) => [account, { origin: STATUS, signer: k.signed }]))),
    });
  }
  port(settings: Settings, documents?: Parameters<typeof createWalk>[0]['documents']): WalkPort {
    return createWalk({
      settings,
      head: async (setting) => { const h = this.heads.get(setting.chainId); if (!h || h instanceof Error) throw h ?? new Error('no head'); return h; },
      chain: (setting) => this.chains.get(setting.chainId)!.reader(),
      still: async () => this.canonical,
      now: () => this.now,
      fetcher: this.fetcher,
      ...(documents ? { documents } : {}),
    });
  }
}

function signer(chainId: number, a: Agent) {
  return { issuerAddress: a.address, chainId, verifyingContract: a.address, signDigest: (h: Hex32): Promise<Hex> => a.owner.sign({ hash: h }) };
}

/**
 * Root → town → estate → the estate's Connect issuer: four parties, a root authorization and three anchored links.
 * By default all on the town chain (the root account deployed there). `rootChain: COMMONS` puts the root and the
 * town's own account and link on a second chain, as Ring 0's fixture does.
 */
export async function fourLinkChain(opts: { hosted?: boolean; rootChain?: number; leafValidUntil?: number; rootValidUntil?: number; issuerType?: string | null } = {}) {
  const world = new World();
  world.hosted = !!opts.hosted;
  const upper = opts.rootChain ?? TOWN_CHAIN;
  const root = world.register(agent(), 'service');
  const town = world.register(agent(), 'service');
  const estate = world.register(agent(), 'org');
  const issuer = world.register(agent(), opts.issuerType === undefined ? 'service' : opts.issuerType);
  const rootDoc = await world.root(root, upper, opts.rootValidUntil);
  const rootDigest = rootAuthorizationDigest(rootDoc);
  const townChain = world.chains.get(TOWN_CHAIN)!;
  const upperChain = world.chains.get(upper)!;

  const townLink = await world.link({ accreditor: root, accreditorChain: upper, subject: town, subjectChain: upper, scope: { actions: ['accredit', 'attest'], credentialTypes: ['*'], maxPathLength: 2, context: { town: 'example.town' } }, parent: { root: rootDigest } });
  const townUid = await upperChain.anchor(townLink, root);
  const estateLink = await world.link({ accreditor: town, accreditorChain: upper, subject: estate, subjectChain: TOWN_CHAIN, scope: { actions: ['accredit', 'attest'], credentialTypes: [MEMBERSHIP], typeDefinitions: [DEFINITION], maxPathLength: 1, context: { town: 'example.town', estate: 'example.estate' } }, parent: { uid: townUid, chainId: upper } });
  const estateUid = await townChain.anchor(estateLink, town);
  const issuerLink = await world.link({ accreditor: estate, accreditorChain: TOWN_CHAIN, subject: issuer, subjectChain: TOWN_CHAIN, scope: { actions: ['attest'], credentialTypes: [MEMBERSHIP], typeDefinitions: [DEFINITION], maxPathLength: 0, context: { estate: 'example.estate' } }, parent: { uid: estateUid, chainId: TOWN_CHAIN }, ...(opts.leafValidUntil ? { validUntil: opts.leafValidUntil } : {}) });
  const issuerUid = await townChain.anchor(issuerLink, estate);

  world.serve(townUid, upper, townLink);
  world.serve(estateUid, TOWN_CHAIN, estateLink);
  world.serve(issuerUid, TOWN_CHAIN, issuerLink);
  const accounts = { root: caip(upper, root), town: caip(upper, town), estate: caip(TOWN_CHAIN, estate) };
  await world.statusKey(root, upper);
  await world.statusKey(town, upper);
  await world.statusKey(estate, TOWN_CHAIN);
  for (const account of Object.values(accounts)) await world.publish(account);

  const question: AccreditationQuestion = { issuer: caip(TOWN_CHAIN, issuer), accreditation: { uid: issuerUid, chainId: TOWN_CHAIN }, credentialType: MEMBERSHIP, typeDefinition: DEFINITION, at: AT, rootDigest };
  const heads = (): Heads => world.heads;
  return { world, root, town, estate, issuer, rootDoc, rootDigest, townLink, townUid, estateLink, estateUid, issuerLink, issuerUid, townChain, upperChain, accounts, question, heads };
}
