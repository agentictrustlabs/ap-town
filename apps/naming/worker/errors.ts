import { activeRedactor } from '@ap-town/redact';
// What a caller may be told about a failed chain read (audit P8-5). The client library's message carries the full
// request URL, and this Worker's RPC URL carries its gateway token (`?k=`), so an upstream failure used to hand an
// anonymous caller the token. At the boundary: the configured URL and the token itself are removed wherever they
// appear, then every remaining URL is replaced, markup is dropped, and the sentence is bounded.
export function publicError(e: unknown, secrets: { RPC_URL?: string } = {}): string {
  // The process's own redaction rule first, on the WHOLE text: matching is exact, so it must run before the cut below.
  let s = activeRedactor()(e instanceof Error ? e.message : String(e));
  const rpc = secrets.RPC_URL?.trim();
  if (rpc) {
    const needles = new Set<string>([rpc]);
    try { const k = new URL(rpc).searchParams.get('k'); if (k) { needles.add(k); needles.add(encodeURIComponent(k)); } } catch { /* not a URL: the whole string is the needle */ }
    for (const n of needles) if (n.length >= 6) s = s.split(n).join('[redacted]');
  }
  return s
    .replace(/<[^>]*>/g, ' ')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/([?&;])(k|key|token|apikey|api_key|access_token)=[^&\s"']*/gi, '$1$2=[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}
