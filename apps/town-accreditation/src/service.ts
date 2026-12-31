// THE DOORS. `resolve(question)` is the service-binding door an estate's membership trust reader calls. The HTTP
// routes are the same answer for a caller outside the town's account:
//
//   POST /v1/resolve      the question as JSON, the answer as JSON
//   POST /authorization   a TRQP v2.0 authorization query (Ring 0's mapping)
//   GET  /v1/pins         what this service trusts, for an operator or a third party to compare (public values only)
//
// Public data, no caller identity, nothing signed. Every answer that is not `accredited` is a refusal or an unknown;
// no failure is answered with an older or a weaker check.
import type { TrqpAuthorizationQuery } from '@agenticprimitives/issuer-trust';
import { MAX_CLOCK_SKEW_SECONDS, parseQuestion, refused, undecided, type AccreditationAnswer, type AccreditationQuestion } from './question.js';
import type { Settings } from './settings.js';
import { questionOfTrqp, trqpResponse } from './trqp.js';

export interface ServiceDeps {
  /** Throws when the operator's settings do not parse: then nothing is answered `accredited`. */
  settings(): Settings;
  /** Unix milliseconds. */
  now(): number;
  /** The kept decision for a valid question about a pinned root (the Durable Object). */
  decide(question: AccreditationQuestion): Promise<AccreditationAnswer>;
}

export const MAX_BODY_BYTES = 2048;
const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'access-control-allow-origin': '*' };
const reply = (body: unknown, status = 200, extra: Record<string, string> = {}) => Response.json(body, { status, headers: { ...headers, ...extra } });

async function body(request: Request): Promise<unknown> {
  if ((request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase() !== 'application/json') throw new Response(null, { status: 415, headers });
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES || !request.body) throw new Response(null, { status: declared > MAX_BODY_BYTES ? 413 : 400, headers });
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) { await reader.cancel().catch(() => undefined); throw new Response(null, { status: 413, headers }); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) { bytes.set(c, o); o += c.byteLength; }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)); } catch { throw new Response(null, { status: 400, headers }); }
}

export function createService(deps: ServiceDeps) {
  async function resolve(raw: unknown): Promise<AccreditationAnswer> {
    const parsed = parseQuestion(raw);
    if (!parsed.ok) return refused('query_invalid', parsed.detail);
    const question = parsed.question;
    if (Math.abs(question.at - Math.floor(deps.now() / 1000)) > MAX_CLOCK_SKEW_SECONDS) return refused('query_invalid', 'at: every link is judged now, by this service\'s clock');
    let settings: Settings;
    try { settings = deps.settings(); } catch { return undecided('chain_unavailable', 'this service is not configured'); }
    // Without anchors a digest the operator has not pinned is refused here, without one read. With anchors the root
    // may be any document a pinned root account issued, so the walk looks for it; a denied digest is still refused here.
    if (!settings.roots.has(question.rootDigest) && (!settings.anchors || settings.anchors.deniedRoots.has(question.rootDigest))) return refused('untrusted_root', 'not a root this town has pinned');
    if (!settings.chains.has(question.accreditation.chainId)) return undecided('chain_unavailable', 'no reader for chain ' + question.accreditation.chainId);
    try {
      return await deps.decide(question);
    } catch {
      return undecided('chain_unreadable', 'the decision could not be read');
    }
  }

  async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...headers, 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' } });
      if (url.search) return reply({ error: 'not_found' }, 404);
      if (url.pathname === '/v1/resolve' || url.pathname === '/authorization') {
        if (request.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405, { allow: 'POST' });
        const sent = await body(request);
        if (url.pathname === '/v1/resolve') {
          const answer = await resolve(sent);
          return reply(answer, 200, answer.decision === 'indeterminate' ? { 'retry-after': '25' } : {});
        }
        const query = (sent && typeof sent === 'object' && !Array.isArray(sent) ? sent : {}) as TrqpAuthorizationQuery;
        const now = Math.floor(deps.now() / 1000);
        const asked = questionOfTrqp(query, now);
        const answer = 'invalid' in asked ? refused('query_invalid', asked.invalid) : await resolve(asked.raw);
        return reply(trqpResponse(query, answer, asked.at, now), 200, answer.decision === 'indeterminate' ? { 'retry-after': '25' } : {});
      }
      if (url.pathname === '/v1/pins') {
        if (request.method !== 'GET') return reply({ error: 'method_not_allowed' }, 405, { allow: 'GET' });
        let s: Settings;
        try { s = deps.settings(); } catch { return reply({ configured: false }, 503); }
        return reply({
          configured: true,
          roots: [...s.roots].map(([digest, document]) => ({ digest, issuer: document.issuer })),
          chains: [...s.chains.values()].map((c) => ({ chainId: c.chainId, attestationRegistry: c.attestationRegistry, agentProfileResolver: c.agentProfileResolver, finality: c.finality, maxFinalizedAgeSeconds: c.maxFinalizedAgeSeconds })),
          documents: s.documents,
          accreditors: [...s.accreditors].map(([account, a]) => ({ account, origin: a.origin, statusKey: a.signer.facet.keyId, facetHash: a.signer.facetHash })),
          ...(s.anchors ? { anchors: { rootAccounts: [...s.anchors.rootAccounts], rootDocuments: s.anchors.rootDocuments, statusHosts: s.anchors.statusHosts, denied: { roots: [...s.anchors.deniedRoots], accreditors: [...s.anchors.deniedAccreditors] } } } : {}),
        });
      }
      return reply({ error: 'not_found' }, 404);
    } catch (e) {
      if (e instanceof Response) return e;
      return reply({ error: 'unavailable' }, 503);
    }
  }

  return { resolve, fetch };
}
