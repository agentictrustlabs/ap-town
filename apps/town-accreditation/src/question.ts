// THE QUESTION AND THE ANSWER (spec 465 §6.2.2).
//
// The question is the one an estate's membership trust reader asks through its `MEMBERSHIP_ACCREDITATION` binding
// (ap-home `apps/agent-runtime/src/estate-membership-trust.ts`, `AccreditationQuestion`). The same JSON is the body of
// `POST /v1/resolve`. Nothing in it chooses a root document, a chain reader, a document source or a status origin:
// `rootDigest` only names WHICH of the operator's pinned roots is asked about, and a digest the operator has not
// pinned is answered `untrusted_root` without one read.
import type { AccreditationResult } from '@agenticprimitives/issuer-trust';

export type Hex32 = `0x${string}`;

export interface AccreditationQuestion {
  /** CAIP-10 of the issuer, `eip155:<chainId>:<address>`. */
  issuer: string;
  /** The issuer's own accreditation link, as anchored. */
  accreditation: { uid: Hex32; chainId: number };
  credentialType: string;
  /** A `CredentialTypeDefinitionV1` digest the leaf scope must admit. Optional for a caller that names none. */
  typeDefinition?: Hex32;
  /** The caller's clock, unix seconds. It is checked against this service's clock and is not part of the key. */
  at: number;
  rootDigest: Hex32;
}

/** One final block a decision was read at (the town finality reader's verified head). Numbers are decimal strings: the answer is JSON. */
export interface BlockRef { chainId: number; number: string; hash: Hex32; stateRoot: Hex32; timestamp: number; epoch: string }

/** The Ring 0 result, with where and when it was decided. `decision` and `root.digest` are what an estate reads. */
export interface AccreditationAnswer extends AccreditationResult {
  /** Unix seconds this service judged the path at. Absent when no walk ran (a refused question). */
  judgedAt?: number;
  /** The finalized blocks the walk read. */
  blocks?: BlockRef[];
  /** Unix seconds this service stops giving this answer without reading again. */
  freshUntil?: number;
}

/** How far a caller's clock may be from this service's (the estate's own reader allows itself 120 s). */
export const MAX_CLOCK_SKEW_SECONDS = 120;

const HEX32 = /^0x[0-9a-f]{64}$/;
const ZERO32 = /^0x0{64}$/;
const CAIP10 = /^eip155:([1-9][0-9]{0,17}):(0x[0-9a-f]{40})$/;
const hash = (v: unknown): v is Hex32 => typeof v === 'string' && HEX32.test(v) && !ZERO32.test(v);
const chain = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

export type Parsed = { ok: true; question: AccreditationQuestion } | { ok: false; detail: string };

/** Strict: exact members, lowercase hex, no extra keys. A caller that sends anything else is answered `query_invalid`. */
export function parseQuestion(raw: unknown): Parsed {
  const bad = (detail: string): Parsed => ({ ok: false, detail });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('a JSON object');
  const q = raw as Record<string, unknown>;
  const keys = Object.keys(q).filter((k) => !(k === 'typeDefinition' && q[k] === undefined)).sort().join();
  if (keys !== 'accreditation,at,credentialType,issuer,rootDigest' && keys !== 'accreditation,at,credentialType,issuer,rootDigest,typeDefinition') return bad('members: issuer, accreditation, credentialType, typeDefinition, at, rootDigest');
  const issuer = typeof q.issuer === 'string' ? CAIP10.exec(q.issuer) : null;
  if (!issuer || !chain(Number(issuer[1])) || /^0x0{40}$/.test(issuer[2]!)) return bad('issuer: eip155:<chainId>:<lowercase address>');
  const acc = q.accreditation as Record<string, unknown> | null;
  if (!acc || typeof acc !== 'object' || Array.isArray(acc) || Object.keys(acc).sort().join() !== 'chainId,uid' || !hash(acc.uid) || !chain(acc.chainId)) return bad('accreditation: { uid, chainId }');
  if (typeof q.credentialType !== 'string' || q.credentialType.length < 1 || q.credentialType.length > 512 || /[\u0000-\u0020\u007f]/.test(q.credentialType)) return bad('credentialType: an IRI');
  if (q.typeDefinition !== undefined && !hash(q.typeDefinition)) return bad('typeDefinition: a digest');
  if (typeof q.at !== 'number' || !Number.isSafeInteger(q.at) || q.at <= 0) return bad('at: unix seconds');
  if (!hash(q.rootDigest)) return bad('rootDigest: a digest');
  return {
    ok: true,
    question: {
      issuer: q.issuer as string,
      accreditation: { uid: acc.uid as Hex32, chainId: acc.chainId as number },
      credentialType: q.credentialType,
      ...(q.typeDefinition !== undefined ? { typeDefinition: q.typeDefinition as Hex32 } : {}),
      at: q.at,
      rootDigest: q.rootDigest as Hex32,
    },
  };
}

/** The question WITHOUT its time: what one kept decision answers. */
export function questionKey(q: AccreditationQuestion): string {
  return JSON.stringify([q.issuer, q.accreditation.chainId, q.accreditation.uid, q.credentialType, q.typeDefinition ?? null, q.rootDigest]);
}

export async function questionId(q: AccreditationQuestion): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(questionKey(q)));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

export const refused = (reason: 'query_invalid' | 'untrusted_root', detail: string): AccreditationAnswer => ({ decision: 'not_accredited', path: [], reason, detail });
export const undecided = (reason: 'chain_unavailable' | 'chain_unreadable', detail: string): AccreditationAnswer => ({ decision: 'indeterminate', path: [], reason, detail });
