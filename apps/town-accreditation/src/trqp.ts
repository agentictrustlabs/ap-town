// The TRQP v2.0 authorization door (`POST /authorization`), for a caller outside the town's account. The query and
// response objects and the mapping are Ring 0's (`@agenticprimitives/issuer-trust` `trqp.ts`, divergences D1 to D6):
//
//   entity_id → issuer (CAIP-10)        authority_id → the root's digest
//   action → `attest`                   resource → the credential type IRI
//   context.time → `at`                 context.locator → `eip155:<chainId>:<accreditation uid>`
//
// One addition, as a profile member TRQP tells an endpoint to ignore when unknown: `context["ap:typeDefinition"]`,
// the type definition digest the leaf scope must admit. The answer comes from the same kept decision as `resolve`.
import { TRQP_ACTION_ATTEST, TRQP_VERSION, type TrqpAuthorizationQuery, type TrqpAuthorizationResponse } from '@agenticprimitives/issuer-trust';
import type { AccreditationAnswer, Hex32 } from './question.js';

const LOCATOR = /^eip155:([1-9][0-9]{0,17}):(0x[0-9a-f]{64})$/;
const iso = (s: number) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** The question a TRQP query asks, or why it asks none. */
export function questionOfTrqp(query: TrqpAuthorizationQuery, now: number): { raw: unknown; at: number } | { invalid: string; at: number } {
  const ctx = query?.context ?? {};
  let at = now;
  if (ctx.time !== undefined) {
    const t = typeof ctx.time === 'string' && /Z$/.test(ctx.time) ? Date.parse(ctx.time) : NaN;
    if (Number.isNaN(t)) return { invalid: 'context.time: RFC 3339 with a Z offset', at: now };
    at = Math.floor(t / 1000);
  }
  if (query?.action !== TRQP_ACTION_ATTEST) return { invalid: `action: '${TRQP_ACTION_ATTEST}' only`, at };
  const loc = typeof ctx.locator === 'string' ? LOCATOR.exec(ctx.locator) : null;
  if (!loc) return { invalid: 'context.locator: eip155:<chainId>:<accreditation uid>', at };
  const definition = ctx['ap:typeDefinition'];
  return {
    at,
    raw: {
      issuer: query.entity_id,
      accreditation: { uid: loc[2] as Hex32, chainId: Number(loc[1]) },
      credentialType: query.resource,
      ...(definition !== undefined ? { typeDefinition: definition } : {}),
      at,
      rootDigest: query.authority_id,
    },
  };
}

export function trqpResponse(query: TrqpAuthorizationQuery, answer: AccreditationAnswer, requested: number, now: number): TrqpAuthorizationResponse {
  const ctx = query?.context ?? {};
  return {
    entity_id: String(query?.entity_id ?? ''),
    authority_id: String(query?.authority_id ?? ''),
    action: String(query?.action ?? ''),
    resource: String(query?.resource ?? ''),
    authorized: answer.decision === 'accredited',
    time_requested: iso(requested),
    time_evaluated: iso(answer.judgedAt ?? now),
    message: answer.decision === 'accredited' ? 'accredited' : `${answer.decision}${answer.reason ? `: ${answer.reason}` : ''}${answer.detail ? ` (${answer.detail})` : ''}`,
    context: {
      ...(typeof ctx.time === 'string' ? { time: ctx.time } : {}),
      ...(typeof ctx.locator === 'string' ? { locator: ctx.locator } : {}),
      'ap:decision': answer.decision,
      ...(answer.reason ? { 'ap:reason': answer.reason } : {}),
      'ap:path': answer.path,
      ...(answer.root ? { 'ap:root': answer.root } : {}),
      'ap:trqpVersion': TRQP_VERSION,
    },
  };
}
