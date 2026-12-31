// LINK DOCUMENTS, from the operator's pinned sources. A link's document is public and its digest is on chain (the
// anchor's `credentialHash`), so a source is not trusted: what it returns is used only when it hashes to the anchor.
// Sources are tried in the operator's order. "Not here" (404) moves to the next source; a source that cannot be read
// is a failed read (the walk answers `indeterminate`), never a reason to believe an earlier answer.
import type { AccreditationDocumentSource } from '@agenticprimitives/issuer-trust';
import { credentialDigestOf, type AccreditationV1 } from '@agenticprimitives/verifiable-credentials';
import { boundedGet, ReadFailed, type Fetcher } from './net.js';

export const MAX_DOCUMENT_BYTES = 64 * 1024;
export const DOCUMENT_TIMEOUT_MS = 8_000;

/** Documents already checked against their digest. A cache: losing it costs one fetch. */
export interface DocumentCache {
  get(digest: string): Promise<AccreditationV1 | undefined>;
  put(digest: string, document: AccreditationV1): Promise<void>;
}

const digestOf = (doc: unknown): string | null => {
  try { return credentialDigestOf(doc as object).toLowerCase(); } catch { return null; }
};

/**
 * `seen` is told every document handed to the walk, before the walk has judged it. It is for discovery only (the
 * status origin an accreditor names in its own link); the walk decides whether the document counts.
 */
export function pinnedDocuments(templates: readonly string[], fetcher: Fetcher, cache?: DocumentCache, seen?: (document: AccreditationV1) => void): AccreditationDocumentSource {
  const read = readDocuments(templates, fetcher, cache);
  return async (reference) => {
    const document = await read(reference);
    if (document) seen?.(document);
    return document;
  };
}

function readDocuments(templates: readonly string[], fetcher: Fetcher, cache?: DocumentCache): AccreditationDocumentSource {
  return async ({ uid, chainId, credentialHash }) => {
    if (!/^0x[0-9a-fA-F]{64}$/.test(uid) || !/^0x[0-9a-fA-F]{64}$/.test(credentialHash) || !Number.isSafeInteger(chainId) || chainId < 1) throw new ReadFailed('not a link reference');
    const want = credentialHash.toLowerCase();
    const held = await cache?.get(want);
    if (held && digestOf(held) === want) return held;
    let other: AccreditationV1 | null = null;
    for (const template of templates) {
      const url = template.replaceAll('{chainId}', String(chainId)).replaceAll('{uid}', uid.toLowerCase());
      const read = await boundedGet(fetcher, url, { maxBytes: MAX_DOCUMENT_BYTES, timeoutMs: DOCUMENT_TIMEOUT_MS, accept: 'application/json' });
      if (read.status === 404) continue;
      let doc: unknown;
      try { doc = JSON.parse(read.text); } catch { throw new ReadFailed('a link document is not JSON'); }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new ReadFailed('a link document is not an object');
      if (digestOf(doc) === want) {
        await cache?.put(want, doc as AccreditationV1);
        return doc as AccreditationV1;
      }
      // Not the anchored document. It is never kept. If no source holds the right one, the walk is given this one and
      // refuses it itself (`anchor_mismatch`), so the refusal is Ring 0's and not this port's.
      other ??= doc as AccreditationV1;
    }
    return other;
  };
}
