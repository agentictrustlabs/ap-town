// ONE redaction rule for every process boundary of this repository: a Worker's responses, thrown errors and console
// output, a Durable Object's console output, and a script's stdout/stderr and uncaught failures.
//
// What it guarantees: a value this process was CONFIGURED with as a secret does not leave the process through one of
// those boundaries in any of the exact forms this code knows — the value itself, its URL-encoded and URL-decoded forms,
// its JSON-escaped form, and the HTTP Basic base64 of a configured user/password pair. Matching is EXACT: a public value
// that merely shares a prefix with a secret, or a configured URL's public parts, are never changed.
//
// What is a configured secret: a value whose configuration NAME has a secret word below as a whole word (`…_TOKEN`,
// `…_PASSWORD`, `…_KEY`, …, not `…_PUBLIC_…`; never a substring — `AUTHOR` is not `AUTH`); a string under such a name inside a JSON-valued configuration
// (`CLOUDFLARE_ACCOUNTS = [{"token": …}]`); a configured URL's password and a query value under a credential-shaped
// parameter (`k`, `token`, `sig`, …); and anything a script registers with `addRedactionConfig`. Registration is by
// STRUCTURE and NAME only, never by how a value looks: a configured URL's host, path and other query values are public
// (a portal path, a routing slug) and are never registered (fix-up 7 — a shape rule registered a public slug).
//
// What it does NOT do: decide what a route may say, or defend against an upstream that TRANSFORMS a secret (re-encodes,
// splits, hashes or truncates it) — only the exact forms above are recognised. A secret the process did not get from
// its configuration, and did not register, is unknown here and is not touched.

/** The words of a name: split at every character that is not a letter or digit and at a lower-to-upper case change,
 *  lowercased (`GRAPHDB_PASSWORD` → graphdb, password; `apiKey` → api, key; `X-Auth-Token` → x, auth, token). */
function nameWords(name: string): string[] {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
/** A configuration name whose value is itself a secret has one of these as a WHOLE WORD (never a substring: `author`,
 *  `authority`, `keyword`, `tokenizer`, `secretary` are not secrets — audit R8-4). A `public` word overrides it. */
const SECRET_WORDS = new Set([
  'token', 'tokens', 'secret', 'secrets', 'password', 'passwords', 'passwd', 'credential', 'credentials',
  'key', 'keys', 'apikey', 'auth', 'authorization', 'bearer', 'private', 'cookie', 'cookies',
  'wire', 'mnemonic', 'seed',
]);
/** A URL query parameter is a credential when one of its words is a secret word, or when its WHOLE name (words joined
 *  by `_`, so `api-key`, `apiKey`, `API_KEY` are one name) is one of these. These are whole-name only, and only for
 *  query parameters: as a word `k` would catch `TOP_K`; as a configuration name `PWD` is the shell's working directory
 *  and `…_SIGNATURE_VALIDATOR` is a public contract address. */
const SECRET_PARAM_NAMES = new Set(['k', 'pass', 'pwd', 'sig', 'signature', 'api_key', 'access_token']);
export function isSecretParam(name: string): boolean {
  const w = nameWords(name);
  return SECRET_PARAM_NAMES.has(w.join('_')) || (w.some((x) => SECRET_WORDS.has(x)) && !w.includes('public'));
}
const URL_VALUE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;
/** Shorter values are not treated as needles: replacing a 3-letter value everywhere would mangle ordinary text, and a
 *  credential that short is not one. */
const MIN = 6;
const REDACTED = '[redacted]';

export interface Redactor {
  (text: string): string;
  /** Every string this redactor removes, longest first (for tests and diagnostics; never print it). */
  readonly needles: ReadonlyArray<readonly [string, string]>;
}

/** Whether a configuration NAME registers its whole value as a secret. */
export function isSecretName(name: string): boolean {
  const w = nameWords(name);
  return w.some((x) => SECRET_WORDS.has(x)) && !w.includes('public');
}

/** A secret and its exact encoded forms: URL-encoded, URL-decoded, JSON-escaped (and the JSON form of each). */
function addVariants(out: Map<string, string>, needle: string): void {
  if (needle.length < MIN) return;
  const forms = new Set<string>();
  for (const v of [needle, safeEncode(needle), safeDecode(needle)]) { forms.add(v); forms.add(JSON.stringify(v).slice(1, -1)); }
  for (const v of forms) if (v.length >= MIN && !out.has(v)) out.set(v, REDACTED);
}
function safeEncode(s: string): string { try { return encodeURIComponent(s); } catch { return s; } }
function safeDecode(s: string): string { try { return decodeURIComponent(s); } catch { return s; } }
function b64(s: string): string {
  try { return btoa(s); } catch { return ''; }
}

/** The secret parts of a configured URL — its password, and a query value under a credential-shaped parameter name —
 *  each removed where it stands. Its scheme, host, path and other query values are public and never registered. */
function urlNeedles(out: Map<string, string>, raw: string): void {
  let u: URL;
  try { u = new URL(raw); } catch { return; }
  if (u.password) {
    addVariants(out, u.password);
    addVariants(out, b64(`${safeDecode(u.username)}:${safeDecode(u.password)}`));
  }
  for (const pair of u.search.replace(/^\?/, '').split('&')) {
    const at = pair.indexOf('=');
    if (at < 0) continue;
    const name = safeDecode(pair.slice(0, at));
    const v = pair.slice(at + 1);
    if (v && isSecretParam(name)) addVariants(out, v);
  }
}

type Config = Readonly<Record<string, unknown>> | ReadonlyArray<readonly [string, unknown]>;

/** One configured name/value: its needles, and — for a JSON-valued configuration — those of every string in it, each
 *  judged by its own key's name. */
function addEntry(out: Map<string, string>, name: string, rawValue: string, depth: number): void {
  const value = rawValue.trim();
  if (!value) return;
  const secret = isSecretName(name);
  if (URL_VALUE.test(value)) urlNeedles(out, value);
  if (secret) {
    addVariants(out, value);
    if (value !== rawValue) addVariants(out, rawValue);
  }
  if (depth < 6 && /^[[{]/.test(value)) {
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { return; }
    walk(out, name, parsed, depth + 1);
  }
}
function walk(out: Map<string, string>, name: string, v: unknown, depth: number): void {
  if (typeof v === 'string') addEntry(out, name, v, depth);
  else if (Array.isArray(v)) for (const x of v) walk(out, name, x, depth);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(out, k, x, depth);
}

/** The redactor for one process's configuration: a Worker's `env`, or `process.env` for a script, as a record or as
 *  name/value pairs (a name may repeat). Bindings (objects) are ignored; every string value is examined. */
export function redactorFor(config: Config | undefined | null): Redactor {
  const out = new Map<string, string>();
  const pairs: Array<readonly [string, unknown]> = Array.isArray(config) ? [...(config as ReadonlyArray<readonly [string, unknown]>)] : Object.entries(config ?? {});
  const entries = pairs.filter((e): e is readonly [string, string] => typeof e[1] === 'string' && e[1].trim().length > 0);
  for (const [name, value] of entries) addEntry(out, name, value, 0);
  // HTTP Basic credentials built from a configured user and password pair (`X_USER` + `X_PASSWORD`).
  for (const [name, pass] of entries) {
    const m = /^(.*?)(PASSWORD|PASSWD|PASS)$/i.exec(name);
    if (!m) continue;
    for (const [uname, user] of entries) if (uname === `${m[1]}USER` || uname === `${m[1]}USERNAME`) addVariants(out, b64(`${user}:${pass}`));
  }
  const needles = [...out.entries()].sort((a, b) => b[0].length - a[0].length);
  const redact = ((text: string): string => {
    let s = String(text);
    for (const [n, r] of needles) if (s.includes(n)) s = s.split(n).join(r);
    return s;
  }) as Redactor;
  Object.defineProperty(redact, 'needles', { value: needles });
  return redact;
}

// ── the process's active redactor ─────────────────────────────────────────────────────────────────────────────────
const active = globalThis as typeof globalThis & { __apRedactActive?: () => Redactor };
/** The redactor this process installed (`activateRedaction` in a Worker, `redactScript` in a script); with none, the
 *  identity. */
export function activeRedactor(): Redactor {
  return active.__apRedactActive?.() ?? IDENTITY;
}
const IDENTITY: Redactor = Object.assign((t: string) => String(t), { needles: [] as ReadonlyArray<readonly [string, string]> });
/** A text cut to `n` characters AFTER it is redacted: matching is exact, so a site that truncates an upstream text
 *  first could leave the head of a secret the boundary no longer recognises. */
export function clip(text: string, n: number, r: Redactor = activeRedactor()): string {
  return r(String(text)).slice(0, n);
}

/** A value as it may be printed: strings redacted, an Error by its redacted stack (or message), any other object
 *  through its JSON form so its structure survives. */
export function redactValue(v: unknown, r: Redactor): unknown {
  if (typeof v === 'string') return r(v);
  if (v instanceof Error) return r(v.stack ?? `${v.name}: ${v.message}`) + (v.cause !== undefined ? ` [cause: ${String(redactValue(v.cause, r))}]` : '');
  if (v && typeof v === 'object') {
    try {
      const json = JSON.stringify(v);
      if (json === undefined) return r(String(v));
      const red = r(json);
      return red === json ? v : JSON.parse(red);
    } catch { return r(String(v)); }
  }
  return v;
}

/** An error as it may be thrown on: same name, redacted message and stack. */
export function redactError(e: unknown, r: Redactor): Error {
  if (!(e instanceof Error)) return new Error(r(String(e)));
  const out = new Error(r(e.message));
  out.name = e.name;
  if (e.stack) out.stack = r(e.stack);
  return out;
}

// ── console ───────────────────────────────────────────────────────────────────────────────────────────────────────
const METHODS = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;
type ConsoleMethod = (...args: unknown[]) => void;
const g = globalThis as typeof globalThis & { __apRedactConsole?: { current: Redactor; originals: Record<string, ConsoleMethod> } };

/** Route every console method through `r` (installed once; a later call replaces the redactor in use). */
export function redactConsole(r: Redactor): void {
  if (g.__apRedactConsole) { g.__apRedactConsole.current = r; return; }
  const state = { current: r, originals: {} as Record<string, ConsoleMethod> };
  g.__apRedactConsole = state;
  for (const m of METHODS) {
    const original = (console as unknown as Record<string, ConsoleMethod>)[m];
    if (typeof original !== 'function') continue;
    state.originals[m] = original;
    (console as unknown as Record<string, ConsoleMethod>)[m] = (...args: unknown[]) => state.originals[m]!.apply(console, args.map((a) => redactValue(a, state.current)));
  }
}

// ── Workers ───────────────────────────────────────────────────────────────────────────────────────────────────────
const cache = new WeakMap<object, Redactor>();
/** The redactor for a Worker / Durable Object `env`, with the console routed through it. Call at every entry point. */
export function activateRedaction(env: unknown): Redactor {
  const key = env && typeof env === 'object' ? env : null;
  let r = key ? cache.get(key) : undefined;
  if (!r) { r = redactorFor(key as Record<string, unknown> | null); if (key) cache.set(key, r); }
  redactConsole(r);
  const installed = r;
  active.__apRedactActive = () => installed;
  return r;
}

/** A body type that carries text: no declared type, `text/*`, JSON / XML / JavaScript / form / SPARQL / YAML family,
 *  SVG, or multipart. Anything else (images, fonts, audio, video, archives, `application/octet-stream`, wasm) is not. */
const TEXTUAL = /^(text\/|multipart\/|image\/svg\+xml|application\/(json|[\w.+-]*\+(json|xml)|javascript|ecmascript|xml|x-www-form-urlencoded|x-ndjson|ndjson|graphql|yaml|x-yaml|sparql-query|sparql-update))/i;
export function isTextual(contentType: string | null): boolean {
  return !contentType?.trim() || TEXTUAL.test(contentType.trim());
}
/**
 * A response as it may leave: status text and every header value redacted, a header whose NAME carries a secret
 * dropped. The body:
 *  - not text by its content type (an image, a font, an archive): passed through untouched, `Content-Length` kept;
 *  - text: passed through the byte-level redactor AS IT STREAMS (audit R8-5) — each chunk leaves as soon as it is
 *    scanned, holding back at most the bytes that could still begin a registered secret form (fewer than the longest
 *    form), so a secret split across chunks is still caught and nothing else waits for the end of the body.
 *    `Content-Length` is DROPPED: whether anything will be replaced is known only at the end of the body, after the
 *    headers have left, so keeping the header would mean buffering the whole body first. Fix-up 7 buffered a text
 *    body with a declared length to keep the header; that delayed every byte of a large bundle until its last chunk.
 * A failure reading the upstream body surfaces as a redacted error.
 */
export async function redactResponse(res: Response, r: Redactor): Promise<Response> {
  if (res.status === 101 || (res as Response & { webSocket?: unknown }).webSocket) return res;
  if (!r.needles.length) return res;
  const lowered = r.needles.map(([n]) => n.toLowerCase());
  const headers = new Headers();
  let changed = false;
  res.headers.forEach((v, k) => {
    const name = k.toLowerCase();
    if (lowered.some((n) => name.includes(n))) { changed = true; return; }
    const red = r(v);
    if (red !== v) changed = true;
    headers.append(k, red);
  });
  const statusText = r(res.statusText);
  if (statusText !== res.statusText) changed = true;
  if (!res.body || !isTextual(res.headers.get('content-type'))) {
    return changed ? new Response(res.body, { status: res.status, statusText, headers }) : res;
  }
  headers.delete('content-length');
  return new Response(redactStream(res.body, r), { status: res.status, statusText, headers });
}

/** A byte stream with every needle replaced, as it flows. */
export function redactStream(src: ReadableStream<Uint8Array>, r: Redactor): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const needles = r.needles.map(([n, rep]) => [enc.encode(n), enc.encode(rep)] as const);
  const first = new Set(needles.map(([n]) => n[0]));
  const reader = src.getReader();
  let carry: Uint8Array = new Uint8Array(0);
  const matches = (d: Uint8Array, at: number, n: Uint8Array, len: number): boolean => { for (let j = 0; j < len; j += 1) if (d[at + j] !== n[j]) return false; return true; };
  const concat = (parts: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(parts.reduce((t, p) => t + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  /** Replace every complete needle; stop at a tail that may still become one (unless the stream has ended). */
  const scan = (d: Uint8Array, final: boolean): { out: Uint8Array; rest: Uint8Array } => {
    const parts: Uint8Array[] = [];
    let start = 0;
    let i = 0;
    outer: while (i < d.length) {
      if (!first.has(d[i]!)) { i += 1; continue; }
      for (const [n, rep] of needles) {
        if (n[0] !== d[i]) continue;
        const avail = d.length - i;
        if (avail >= n.length) {
          if (matches(d, i, n, n.length)) { parts.push(d.subarray(start, i), rep); i += n.length; start = i; continue outer; }
        } else if (!final && matches(d, i, n, avail)) {
          parts.push(d.subarray(start, i));
          return { out: concat(parts), rest: d.slice(i) };
        }
      }
      i += 1;
    }
    parts.push(d.subarray(start));
    return { out: concat(parts), rest: new Uint8Array(0) };
  };
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      for (;;) {
        let next: ReadableStreamReadResult<Uint8Array>;
        try { next = await reader.read(); } catch (e) { ctl.error(redactError(e, r)); return; }
        if (next.done) {
          const { out } = scan(carry, true);
          carry = new Uint8Array(0);
          if (out.length) ctl.enqueue(out);
          ctl.close();
          return;
        }
        const v: unknown = next.value;
        const chunk = typeof v === 'string' ? enc.encode(v) : (v as Uint8Array);
        const { out, rest } = scan(carry.length ? concat([carry, chunk]) : chunk, false);
        carry = rest;
        if (out.length) { ctl.enqueue(out); return; }
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

type Handler = (...args: never[]) => unknown;
interface Ctx { waitUntil(p: Promise<unknown>): void; passThroughOnException?(): void; props?: unknown }
/** The execution context with `waitUntil` behind the boundary: a background task that fails is reported redacted. */
function redactCtx(ctx: unknown, r: Redactor): unknown {
  const c = ctx as Ctx | undefined;
  if (!c || typeof c.waitUntil !== 'function') return ctx;
  return {
    waitUntil: (p: Promise<unknown>) => c.waitUntil(Promise.resolve(p).catch((e: unknown) => { throw redactError(e, r); })),
    passThroughOnException: () => c.passThroughOnException?.(),
    props: c.props,
  };
}
/**
 * The Worker's default export with every entry point behind the boundary: `fetch` (response and thrown error),
 * `queue` and `scheduled` (thrown error), all with the console redacted for the `env` they run with. The object is
 * changed in place and returned, so a Hono app keeps `app.request` (which calls `app.fetch`).
 */
export function withRedaction<W extends object>(worker: W): W {
  const w = worker as unknown as Record<string, Handler | undefined>;
  const fetchFn = w.fetch;
  if (typeof fetchFn === 'function') {
    const call = fetchFn.bind(worker) as unknown as (req: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
    w.fetch = (async (req: Request, env: unknown, ctx: unknown) => {
      const r = activateRedaction(env);
      let res: Response;
      try { res = await call(req, env, redactCtx(ctx, r)); } catch (e) { throw redactError(e, r); }
      return redactResponse(res, r);
    }) as unknown as Handler;
  }
  for (const name of ['queue', 'scheduled'] as const) {
    const fn = w[name];
    if (typeof fn !== 'function') continue;
    const call = fn.bind(worker) as unknown as (event: unknown, env: unknown, ctx: unknown) => unknown;
    w[name] = (async (event: unknown, env: unknown, ctx: unknown) => {
      const r = activateRedaction(env);
      try { return await call(event, env, redactCtx(ctx, r)); } catch (e) { throw redactError(e, r); }
    }) as unknown as Handler;
  }
  return worker;
}

// ── scripts ───────────────────────────────────────────────────────────────────────────────────────────────────────
interface ScriptProcess {
  env: Record<string, string | undefined>;
  stdout: { write: (...a: unknown[]) => boolean };
  stderr: { write: (...a: unknown[]) => boolean };
  on(ev: string, fn: (e: unknown) => void): unknown;
  exit(code?: number): never;
  exitCode?: number | string;
}

const extraConfig: Array<readonly [string, unknown]> = [];
/** More of this script's configuration, read from somewhere other than its environment (an operator env file, a key
 *  file), as a record or as name/value pairs (a name may repeat — every value of it is registered): its secrets are
 *  redacted from everything the script prints from now on. */
export function addRedactionConfig(config: Config): void {
  extraConfig.push(...(Array.isArray(config) ? (config as ReadonlyArray<readonly [string, unknown]>) : Object.entries(config)));
}

/** `KEY=value` lines of an env file as a record (quotes stripped; a repeated name keeps its LAST value). For reading
 *  configuration; to register an env file's secrets use `envFilePairs`, which keeps every occurrence. */
export function envFileEntries(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of envFileLines(text)) out[k] = v.trim().replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1');
  return out;
}

/** Every `KEY=value` line of an env file as name/value pairs, for `addRedactionConfig`: EVERY occurrence of a repeated
 *  name, each both as written and with its quotes stripped — whichever of them a script reads, it is registered. */
export function envFilePairs(text: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, raw] of envFileLines(text)) {
    out.push([k, raw]);
    const v = raw.trim();
    for (const u of [v.replace(/^'(.*)'$/, '$1'), v.replace(/^"(.*)"$/, '$1'), v.replace(/^'|'$/g, ''), v.replace(/^"|"$/g, '')]) if (u !== raw) out.push([k, u]);
  }
  return out;
}
function envFileLines(text: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m) out.push([m[1]!, m[2]!]);
  }
  return out;
}

/**
 * A script's boundary: everything written to stdout and stderr is redacted against the process's configuration AS IT
 * IS AT THE TIME OF WRITING (a script may load more of it after start), and an uncaught failure is printed redacted and
 * exits 1. Call first thing in an operator script.
 */
export function redactScript(proc: ScriptProcess = (globalThis as unknown as { process: ScriptProcess }).process): void {
  const flag = proc as ScriptProcess & { __apRedacted?: boolean };
  if (flag.__apRedacted) return;
  flag.__apRedacted = true;
  let seen = '';
  let current: Redactor = redactorFor({});
  const now = (): Redactor => {
    const merged: Array<readonly [string, unknown]> = [...Object.entries(proc.env), ...extraConfig];
    const sig = merged.map(([k, v]) => `${k}=${typeof v === 'string' ? v : ''}`).join('\u0000');
    if (sig !== seen) { seen = sig; current = redactorFor(merged); }
    return current;
  };
  active.__apRedactActive = now;
  for (const stream of [proc.stdout, proc.stderr]) {
    const write = stream.write.bind(stream);
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      const text = typeof chunk === 'string' ? chunk : chunk instanceof Uint8Array ? new TextDecoder().decode(chunk) : null;
      return text === null ? write(chunk, ...rest) : write(now()(text), ...rest);
    }) as typeof stream.write;
  }
  const fail = (e: unknown) => {
    const r = now();
    proc.stderr.write(`${String(redactValue(e instanceof Error ? e : String(e), r))}\n`);
    proc.exit(1);
  };
  proc.on('uncaughtException', fail);
  proc.on('unhandledRejection', fail);
}
