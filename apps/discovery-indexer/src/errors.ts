import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError } from 'viem';
import { activeRedactor } from '@ap-town/redact';
// What a caller (the `/watch`, `/project`, `/shelf` responses) or a log line may be told about a failure. viem's
// request errors carry the full request URL, and this Worker's RPC URLs carry its chain-gateway token, so an
// exhausted log scan used to put the token into the `/watch` response and the cron log. At the boundary the
// configured URLs and their tokens are removed wherever they appear, then every remaining URL, credential parameter
// and bearer is replaced, and the sentence is bounded. (Same rule as the naming Worker's `publicError`.)
export function publicError(e: unknown, secretUrls: ReadonlyArray<string | undefined> = []): string {
  // The process's own redaction rule first, on the WHOLE text: matching is exact, so it must run before the cut below.
  let s = activeRedactor()(e instanceof Error ? e.message : String(e));
  const needles = new Set<string>();
  for (const raw of secretUrls) {
    const u = raw?.trim();
    if (!u) continue;
    needles.add(u);
    try {
      for (const [, v] of new URL(u).searchParams) if (v) { needles.add(v); needles.add(encodeURIComponent(v)); }
    } catch { /* not a URL: the whole string is the needle */ }
  }
  for (const n of [...needles].sort((a, b) => b.length - a.length)) if (n.length >= 6) s = s.split(n).join('[redacted]');
  return s
    .replace(/<[^>]*>/g, ' ')
    .replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/([?&;])(k|key|token|apikey|api_key|access_token)=[^&\s"']*/gi, '$1$2=[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

/** A URL as a report or log line may carry it: scheme, host and path — never userinfo, query string or fragment, where
 *  a credential rides. `path: false` gives the origin alone, for a configured endpoint whose path can itself hold a key
 *  (an RPC provider's `/v2/<key>`). A string that is not a URL is not echoed at all. */
export function redactUrl(raw: string | null | undefined, opts: { path?: boolean } = {}): string {
  let u: URL;
  try { u = new URL(String(raw ?? '')); } catch { return '[unparseable url]'; }
  return opts.path === false ? `${u.protocol}//${u.host}` : `${u.protocol}//${u.host}${u.pathname}`;
}

/** A read that reverted, or found no contract to ask, is the chain's ANSWER; any other failure (transport, rate limit, a
 *  block the RPC cannot serve) is an outage — no answer at all. */
export function isChainAnswer(e: unknown): boolean {
  return e instanceof BaseError && !!e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError);
}

/** `read`, with a revert taken as the chain's answer `absent`. An outage is rethrown: "could not ask" is never "absent"
 *  (ADR-0013), and the projection that needed the read is then incomplete and writes nothing (audit R9-3). */
export async function answered<T>(read: Promise<T>, absent: T): Promise<T> {
  try { return await read; } catch (e) { if (isChainAnswer(e)) return absent; throw e; }
}
