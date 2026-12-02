// What a caller (the `/watch`, `/project`, `/shelf` responses) or a log line may be told about a failure. viem's
// request errors carry the full request URL, and this Worker's RPC URLs carry its chain-gateway token, so an
// exhausted log scan used to put the token into the `/watch` response and the cron log. At the boundary the
// configured URLs and their tokens are removed wherever they appear, then every remaining URL, credential parameter
// and bearer is replaced, and the sentence is bounded. (Same rule as the naming Worker's `publicError`.)
export function publicError(e: unknown, secretUrls: ReadonlyArray<string | undefined> = []): string {
  let s = e instanceof Error ? e.message : String(e);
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
