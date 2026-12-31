// THE ACCREDITOR'S STATUS LISTS. Ring 0's `signedAccreditorStatus` does the check; this file supplies its two ports.
//
//   the live signer   The accreditor's status key is its signed key facet (spec 304). The operator pins the facet
//                     document; this service proves, at the finalized block, that the accreditor's Smart Agent signed
//                     it (ERC-1271) and that its anchor on the accreditor's own chain is live and not revoked. The
//                     anchor's fields are the issuer ceremony's (ap-federation `publish-issuer-facet`, ap-home
//                     `apps/shared/src/estate-issuer.ts`): the key never comes from the list it signs.
//   the list          Fetched from the accreditor's pinned origin and nowhere else, bounded, never following a redirect.
//
// Each list's own end and each signer's end are reported to the caller: a decision is not used past either.
import { computeAttestationUid, verifyAnchoredCredential, type AttestationReadClient } from '@agenticprimitives/attestations';
import { signedAccreditorStatus, type AccreditorStatusCheck, type IssuerTrustChain } from '@agenticprimitives/issuer-trust';
import { isPinnedStatusUrl, parseEip155Caip10, type VcJwtIssuerFacet } from '@agenticprimitives/verifiable-credentials';
import { keccak256, toBytes, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { boundedGet, ReadFailed, type Fetcher } from './net.js';
import { signedStatusFacet, type AccreditorSetting, type Anchors, type SignedStatusFacet } from './settings.js';

export const MAX_STATUS_LIST_TEXT_BYTES = 1024 * 1024;
export const STATUS_TIMEOUT_MS = 8_000;
export const MAX_STATUS_SIGNER_BYTES = 16 * 1024;
/** Where an accreditor publishes its signed status key facet, under its status origin. */
export const statusSignerUrl = (origin: string, agent: string) => origin + '/a/' + agent + '/status-signer.json';

/** The anchor's typed fields for a key facet: the issuer ceremony's. */
export const KEY_FACET_CREDENTIAL_TYPE = keccak256(toBytes('issuer-key-facet'));
export const KEY_FACET_SCHEMA_ID = keccak256(toBytes('ap.issuer-key-facet.v1'));

/** Sorted-key JSON with undefined members dropped: the canonical form a facet hash is taken over
 *  (`@agenticprimitives/types` `canonicalizeJson`, which `privacy-credentials` `computeFacetHash` delegates to). */
function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}
export async function facetHashOf(facet: SignedStatusFacet['facet']): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(facet)));
  return 'sha256:' + Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}
/** The UID of a key facet's anchor: the agent attests its own facet, salted by the facet digest. */
export function facetAnchorUid(agent: Address, facetDigest: Hex): Hex {
  return computeAttestationUid({ subject: agent, issuer: agent, party2: zeroAddress, credentialType: KEY_FACET_CREDENTIAL_TYPE, credentialHash: facetDigest, refUID: zeroHash, salt: BigInt(facetDigest) });
}

export interface StatusDeps {
  accreditors: ReadonlyMap<string, AccreditorSetting>;
  /** With anchors: an accreditor that is not pinned is found at the origin its own links name (`discovered`). */
  anchors?: Anchors;
  /** By lowercase CAIP-10 account: the status origin read from a link that account issued. Filled during the walk. */
  discovered?: ReadonlyMap<string, string>;
  /** The walk's own reader for a chain (bound to its finalized block). Throws when the chain cannot be read. */
  chain(chainId: number): Promise<IssuerTrustChain>;
  fetcher: Fetcher;
  /** Unix seconds: called with every end the status answer rests on. */
  end(at: number): void;
}

function listEnd(jwt: string): number {
  // Read only after `signedAccreditorStatus` verified this exact text: the signature, the signer, the list's id and
  // its freshness are already checked. This reads the end of the list it verified.
  const part = jwt.split('.')[1] ?? '';
  const bytes = Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const until = Date.parse(String((JSON.parse(new TextDecoder().decode(bytes)) as { validUntil?: unknown }).validUntil));
  if (!Number.isFinite(until)) throw new ReadFailed('the status list has no end');
  return Math.floor(until / 1000);
}

export function pinnedAccreditorStatus(deps: StatusDeps): AccreditorStatusCheck {
  const signers = new Map<string, Promise<{ account: string; issuerDid: string; facet: VcJwtIssuerFacet } | null>>();
  const lists = new Map<string, Promise<string>>();

  async function liveSigner(account: string, at: number) {
    const parsed = parseEip155Caip10(account);
    if (!parsed) return null;
    const agent = parsed.address.toLowerCase() as Address;
    const pin = deps.accreditors.get(account.toLowerCase()) ?? await discoveredSigner(account.toLowerCase(), agent);
    if (!pin) return null;
    const { facet, facetHash, signature } = pin.signer;
    if (facet.subjectAgent.toLowerCase() !== agent || (await facetHashOf(facet)) !== facetHash) return null;
    const from = Date.parse(facet.validFrom);
    const until = facet.validUntil === undefined ? undefined : Date.parse(facet.validUntil);
    if (!Number.isFinite(from) || at * 1000 < from || (until !== undefined && (!Number.isFinite(until) || at * 1000 >= until))) return null;
    const digest = ('0x' + facetHash.slice(7)) as Hex;
    const chain = await deps.chain(parsed.chainId);
    if (!(await chain.verifier.verifyHash({ address: agent, hash: digest, signature }))) return null;
    const anchored = await verifyAnchoredCredential(chain.client as unknown as AttestationReadClient, {
      registry: chain.attestationRegistry,
      uid: facetAnchorUid(agent, digest),
      expected: { issuer: agent, subject: agent, credentialHash: digest, credentialType: KEY_FACET_CREDENTIAL_TYPE, schemaId: KEY_FACET_SCHEMA_ID },
    });
    if (!anchored.ok) return null;
    if (until !== undefined) deps.end(Math.floor(until / 1000));
    return { account, issuerDid: 'did:web:' + new URL(pin.origin).host + ':a:' + agent, facet: facet as VcJwtIssuerFacet };
  }

  // An accreditor the operator did not pin: its signed key facet is read from the origin its own links name. What
  // is read is only a candidate. The checks above (its hash, the agent's signature at the final block, its live
  // anchor) are the same ones a pinned facet passes, so the origin can withhold the signer and never forge one.
  async function discoveredSigner(account: string, agent: Address): Promise<AccreditorSetting | null> {
    const origin = deps.discovered?.get(account);
    if (!deps.anchors || !origin || deps.anchors.deniedAccreditors.has(account)) return null;
    const read = await boundedGet(deps.fetcher, statusSignerUrl(origin, agent), { maxBytes: MAX_STATUS_SIGNER_BYTES, timeoutMs: STATUS_TIMEOUT_MS, accept: 'application/json' });
    if (read.status !== 200) throw new ReadFailed('the accreditor publishes no status signer');
    let signer: unknown;
    try { signer = JSON.parse(read.text); } catch { throw new ReadFailed('the status signer is not JSON'); }
    return signedStatusFacet(signer, agent) ? { origin, signer } : null;
  }
  const origins = () => [...[...deps.accreditors.values()].map((a) => a.origin), ...(deps.discovered?.values() ?? [])];

  const check = signedAccreditorStatus({
    resolveLiveSigner: (account, at) => {
      const key = account.toLowerCase();
      let found = signers.get(key);
      if (!found) signers.set(key, (found = liveSigner(account, at)));
      return found;
    },
    fetchList: (url) => {
      let text = lists.get(url);
      if (!text) {
        text = (async () => {
          if (!origins().some((origin) => isPinnedStatusUrl(url, origin))) throw new ReadFailed('a status list outside the pinned origins');
          const read = await boundedGet(deps.fetcher, url, { maxBytes: MAX_STATUS_LIST_TEXT_BYTES, timeoutMs: STATUS_TIMEOUT_MS, accept: 'application/vc+jwt, application/jwt, text/plain' });
          if (read.status !== 200) throw new ReadFailed('the status list is not published');
          return read.text.trim();
        })();
        lists.set(url, text);
      }
      return text;
    },
  });

  return async (entry, context) => {
    const status = await check(entry, context);
    deps.end(listEnd(await lists.get(entry.statusListCredential)!));
    return status;
  };
}
