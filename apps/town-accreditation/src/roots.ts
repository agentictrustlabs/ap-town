// A ROOT, BY ITS ACCOUNT. The operator pins the root ACCOUNTS (`ACCREDITATION_ANCHORS.rootAccounts`); a town signs
// one root authorization per estate, and none of them is a setting here. The document for the digest a question asks
// about is fetched from the operator's sources and used only when
//   · it is a well-formed root authorization that hashes to exactly that digest,
//   · its issuer, which is also its subject, is a pinned root account, and
//   · the digest is not denied.
// The source is not trusted: it can withhold a document, never change one. The walk then checks the root's signature
// at the root account, its validity and its status, as it does for a pinned root (Ring 0, `root_*`).
import { rootAuthorizationDigest, validateRootAuthorization, type RootAuthorizationV1 } from '@agenticprimitives/verifiable-credentials';
import { boundedGet, ReadFailed, type Fetcher } from './net.js';
import type { Hex32 } from './question.js';
import type { Settings } from './settings.js';

export const MAX_ROOT_BYTES = 32 * 1024;
export const ROOT_TIMEOUT_MS = 8_000;

/** Root documents already checked against their digest and account. A cache: losing it costs one fetch. */
export interface RootCache {
  get(digest: string): Promise<RootAuthorizationV1 | undefined>;
  put(digest: string, document: RootAuthorizationV1): Promise<void>;
}

const accountOf = (v: unknown): string | null => {
  const id = typeof v === 'string' ? v : v && typeof v === 'object' ? (v as { id?: unknown }).id : undefined;
  return typeof id === 'string' ? id.toLowerCase() : null;
};

/** Is `document` the root named `digest`, issued by a pinned root account? */
export function anchoredRootDocument(settings: Settings, digest: Hex32, document: unknown): document is RootAuthorizationV1 {
  const anchors = settings.anchors;
  if (!anchors || anchors.deniedRoots.has(digest) || !validateRootAuthorization(document).ok) return false;
  const root = document as RootAuthorizationV1;
  let hashed: string;
  try { hashed = rootAuthorizationDigest(root).toLowerCase(); } catch { return false; }
  const issuer = accountOf(root.issuer);
  return hashed === digest && issuer !== null && issuer === accountOf(root.credentialSubject) && anchors.rootAccounts.has(issuer);
}

/**
 * The trusted root for `digest`: the pinned one, else the anchored one, else none (the walk answers `untrusted_root`).
 * Throws `ReadFailed` when a source could not be read, so "we could not look" is never "it is not trusted".
 */
export async function trustedRoot(settings: Settings, digest: Hex32, fetcher: Fetcher, cache?: RootCache): Promise<RootAuthorizationV1 | null> {
  const pinned = settings.roots.get(digest);
  if (pinned) return pinned;
  const anchors = settings.anchors;
  if (!anchors || anchors.deniedRoots.has(digest)) return null;
  const held = await cache?.get(digest);
  if (held && anchoredRootDocument(settings, digest, held)) return held;
  for (const template of anchors.rootDocuments) {
    const read = await boundedGet(fetcher, template.replaceAll('{digest}', digest), { maxBytes: MAX_ROOT_BYTES, timeoutMs: ROOT_TIMEOUT_MS, accept: 'application/json' });
    if (read.status === 404) continue;
    let document: unknown;
    try { document = JSON.parse(read.text); } catch { throw new ReadFailed('a root document is not JSON'); }
    // A source that answers with another document, or one from another account, has nothing for this digest.
    if (!anchoredRootDocument(settings, digest, document)) continue;
    await cache?.put(digest, document);
    return document;
  }
  return null;
}
