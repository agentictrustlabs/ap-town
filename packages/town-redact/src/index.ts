// ONE redaction rule for every process boundary of this repository: a Worker's responses, thrown errors and console
// output, a Durable Object's console output, and a script's stdout/stderr and uncaught failures.
//
// What it guarantees: no value a process was CONFIGURED with as a secret — a token, a password, a private key, a
// session wire — and no secret-bearing part of a configured URL (userinfo, a query value, a key-shaped path segment)
// leaves the process through one of those boundaries. A configured URL that carries any secret part is reported as
// scheme and host only. A URL that is not configured (a card URL from a public record, say) is left as it is apart from
// any configured secret inside it.
//
// What it does NOT do: decide what a route may say. Sites still choose what they return; this is the net under them,
// so a new error path, an upstream error body that echoes its request URL, or a library error that carries the URL it
// called cannot carry a configured secret out (audit fix-up 5). Secrets a process did not get from its configuration
// (a key it generates and is meant to print) are not known here and are not touched.

/** A configuration name whose value is itself a secret. `PUBLIC` names (a public key) are not. */
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|(^|_)KEY($|_)|AUTH|COOKIE|WIRE|MNEMONIC|SEED/i;
const PUBLIC_NAME = /PUBLIC/i;
const URL_VALUE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;
/** Shorter values are not treated as needles: replacing a 3-letter value everywhere would mangle ordinary text, and a
 *  credential that short is not one. */
const MIN = 6;
/** How many leading characters of a secret identify it when the rest was cut off. */
const PREFIX = 8;

export interface Redactor {
  (text: string): string;
  /** Every string this redactor removes, longest first (for tests and diagnostics; never print it). */
  readonly needles: ReadonlyArray<readonly [string, string]>;
}

/** A path segment shaped like a key (an RPC provider's `/v2/<key>`): long, or long-ish with letters and digits. An
 *  account address is public and is not one. */
const KEYLIKE = (seg: string): boolean => !/^0x[0-9a-f]{40}$/i.test(seg) && (seg.length >= 24 || (seg.length >= 16 && /\d/.test(seg) && /[a-z]/i.test(seg)));

function addVariants(out: Map<string, string>, needle: string, replacement: string): void {
  if (needle.length < MIN) return;
  for (const v of [needle, safeEncode(needle), safeDecode(needle)]) if (v && v.length >= MIN && !out.has(v)) out.set(v, replacement);
}
function safeEncode(s: string): string { try { return encodeURIComponent(s); } catch { return s; } }
function safeDecode(s: string): string { try { return decodeURIComponent(s); } catch { return s; } }
function b64(s: string): string {
  try { return btoa(s); } catch { return ''; }
}

/** The needles a configured URL contributes: its secret parts, and — when it has any — the URL itself (and its forms
 *  without query, without a trailing slash) mapped to scheme + host. */
function urlNeedles(out: Map<string, string>, raw: string, secretByName: boolean): void {
  let u: URL;
  try { u = new URL(raw); } catch { return; }
  const parts: string[] = [];
  if (u.username) parts.push(u.username);
  if (u.password) parts.push(u.password);
  for (const pair of u.search.replace(/^\?/, '').split('&')) {
    const v = pair.slice(pair.indexOf('=') + 1);
    if (pair.includes('=') && v) parts.push(v);
  }
  if (u.hash.length > 1) parts.push(u.hash.slice(1));
  for (const seg of u.pathname.split('/')) if (seg && KEYLIKE(safeDecode(seg))) parts.push(seg);
  if (!parts.length && !secretByName) return;
  const origin = `${u.protocol}//${u.host}`;
  const forms = new Set<string>([raw, raw.replace(/\/+$/, ''), u.toString(), `${origin}${u.pathname}${u.search}`, `${origin}${u.pathname}`, `${u.host}${u.pathname}${u.search}`, `${u.host}${u.pathname}`]);
  for (const f of forms) if (f !== origin && f !== `${origin}/` && f !== u.host && f !== `${u.host}/`) addVariants(out, f, origin);
  if (u.username && u.password) addVariants(out, b64(`${safeDecode(u.username)}:${safeDecode(u.password)}`), '[redacted]');
  for (const p of parts) addVariants(out, p, '[redacted]');
}

/** The redactor for one process's configuration: a Worker's `env`, or `process.env` for a script. Bindings (objects)
 *  are ignored; every string value is examined. */
export function redactorFor(config: Readonly<Record<string, unknown>> | undefined | null): Redactor {
  const out = new Map<string, string>();
  const entries = Object.entries(config ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].trim().length > 0);
  for (const [name, rawValue] of entries) {
    const value = rawValue.trim();
    const secret = SECRET_NAME.test(name) && !PUBLIC_NAME.test(name);
    if (URL_VALUE.test(value)) urlNeedles(out, value, secret);
    if (secret) {
      addVariants(out, value, '[redacted]');
      if (value !== rawValue) addVariants(out, rawValue, '[redacted]');
    }
  }
  // HTTP Basic credentials built from a configured user and password pair (`X_USER` + `X_PASSWORD`).
  const byName = new Map(entries);
  for (const [name, pass] of entries) {
    const m = /^(.*?)(PASSWORD|PASSWD|PASS)$/i.exec(name);
    if (!m) continue;
    for (const u of ['USER', 'USERNAME']) {
      const user = byName.get(`${m[1]}${u}`);
      if (user) addVariants(out, b64(`${user}:${pass}`), '[redacted]');
    }
  }
  const needles = [...out.entries()].sort((a, b) => b[0].length - a[0].length);
  // A secret cut short by a site that truncates its text (`.slice(0, 200)` of an upstream body) is still a secret: any
  // run of at least PREFIX leading characters of a secret is removed too. Only opaque secrets — a URL's leading
  // characters are its public origin, which stays.
  const opaque = needles.filter(([n, r]) => r === '[redacted]' && n.length >= PREFIX).map(([n]) => n);
  const redact = ((text: string): string => {
    let s = String(text);
    for (const [n, r] of needles) if (s.includes(n)) s = s.split(n).join(r);
    for (const n of opaque) {
      const head = n.slice(0, PREFIX);
      for (let i = s.indexOf(head); i >= 0; i = s.indexOf(head, i + 1)) {
        let k = PREFIX;
        while (k < n.length && s[i + k] === n[k]) k += 1;
        s = `${s.slice(0, i)}[redacted]${s.slice(i + k)}`;
      }
    }
    return s;
  }) as Redactor;
  Object.defineProperty(redact, 'needles', { value: needles });
  return redact;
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
    (console as unknown as Record<string, ConsoleMethod>)[m] = (...args: unknown[]) => original.apply(console, args.map((a) => redactValue(a, state.current)));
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
  return r;
}

/** Bodies that are read and redacted whole. Script and style assets are not (a configured secret is not in a bundle,
 *  and scanning one on every request costs CPU); an event stream is redacted event by event instead. */
const TEXTUAL = /^(text\/(plain|html|xml|markdown|csv)|application\/((.*\+)?json|(.*\+)?xml|x-ndjson)|application\/problem)/i;

/** A response as it may leave: every header value and every textual body redacted; an event stream redacted event by
 *  event. A binary body is passed through (a configured secret is not in an image). */
export async function redactResponse(res: Response, r: Redactor): Promise<Response> {
  if (res.status === 101 || (res as Response & { webSocket?: unknown }).webSocket) return res;
  const headers = new Headers();
  let headersChanged = false;
  res.headers.forEach((v, k) => { const red = r(v); if (red !== v) headersChanged = true; headers.append(k, red); });
  const type = res.headers.get('content-type') ?? '';
  if (!res.body) return headersChanged ? new Response(null, { status: res.status, statusText: res.statusText, headers }) : res;
  if (/^text\/event-stream/i.test(type)) {
    headers.delete('content-length');
    return new Response(res.body.pipeThrough(eventStreamRedactor(r)), { status: res.status, statusText: res.statusText, headers });
  }
  if (type && !TEXTUAL.test(type)) return headersChanged ? new Response(res.body, { status: res.status, statusText: res.statusText, headers }) : res;
  const text = await res.text();
  const red = r(text);
  if (red !== text) headers.delete('content-length');
  return new Response(red, { status: res.status, statusText: res.statusText, headers });
}

function eventStreamRedactor(r: Redactor): TransformStream<Uint8Array, Uint8Array> {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  let buf = '';
  return new TransformStream({
    transform(chunk, ctl) {
      buf += dec.decode(chunk, { stream: true });
      const cut = Math.max(buf.lastIndexOf('\n\n'), buf.lastIndexOf('\r\n\r\n'));
      if (cut < 0) return;
      const end = buf.startsWith('\r\n\r\n', cut) ? cut + 4 : cut + 2;
      ctl.enqueue(enc.encode(r(buf.slice(0, end))));
      buf = buf.slice(end);
    },
    flush(ctl) { buf += dec.decode(); if (buf) ctl.enqueue(enc.encode(r(buf))); },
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

const extraConfig: Array<Readonly<Record<string, unknown>>> = [];
/** More of this script's configuration, read from somewhere other than its environment (an operator env file, a key
 *  file): its secrets are redacted from everything the script prints from now on. */
export function addRedactionConfig(config: Readonly<Record<string, unknown>>): void { extraConfig.push({ ...config }); }

/** `KEY=value` lines of an env file as a record (quotes stripped), for `addRedactionConfig`. */
export function envFileEntries(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m) out[m[1]!] = m[2]!.trim().replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1');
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
    const merged: Record<string, unknown> = { ...proc.env };
    extraConfig.forEach((c, i) => { for (const [k, v] of Object.entries(c)) merged[k in merged ? `${k}__${i}` : k] = v; });
    const sig = Object.entries(merged).map(([k, v]) => `${k}=${typeof v === 'string' ? v : ''}`).join('\u0000');
    if (sig !== seen) { seen = sig; current = redactorFor(merged); }
    return current;
  };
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
