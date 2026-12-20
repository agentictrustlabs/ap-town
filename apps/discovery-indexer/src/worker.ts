// demo-discovery-indexer — HTTP trigger for TARGETED projection (the on-create / auto-index path).
//
// The home (demo-sso-next) fires `POST /project {agents:[sa,...]}` right after it deploys+names an agent
// (person, treasury, org) or registers one, so the new agent appears in the discovery KB within seconds
// instead of waiting for the next full `pnpm … index` run. This is the same projection pipeline as the
// batch indexer, scoped to the given SAs and writing INCREMENTALLY (it never disturbs other agents).
//
// ADR-0040: only PUBLIC, on-chain-derivable facts reach the KB, and only for SAs that actually reverse-
// resolve to a name. The mutating routes are NOT open (audit P9-3): each call costs chain reads, an outbound crawl,
// a GraphDB write and an embedding on the town's accounts, so they require the INDEXER_TOKEN bearer. Holds GraphDB
// WRITE creds as Worker secrets.
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { Address } from 'viem';
import { DiscoveryIndexer, type IndexerConfig } from './indexer.js';
import { SparqlGraphStore, type AgentNode, type KbStore } from './store.js';
import { SqlKbStore } from './sql-store.js';
import { d1Binding, type D1Like } from '@ap-town/kb/d1';
import { writeAgentPassages, type VectorWriter, type WorkersAi } from './vectors.js';
import { publicError } from './errors.js';
import { isShelfHint, projectShelfEntry, type ShelfDeps, type ShelfHint, type ShelfOutcome } from './shelf.js';

interface Fetcher { fetch(input: Request | string, init?: RequestInit): Promise<Response> }
interface KV { get(key: string): Promise<string | null>; put(key: string, value: string): Promise<void> }
interface Env {
  /** Shared secret the callers of the mutating routes (/project, /shelf, /watch) present as `Authorization: Bearer`.
   *  Unset ⇒ those routes refuse every caller (fail closed). The cron and the queue do not come through HTTP. */
  INDEXER_TOKEN?: string;
  /** Which store this deployment writes: `d1` (the `KB_DB` binding, spec 459) or `graphdb` (`GRAPHDB_URL`). Declared,
   *  never inferred — one store per deployment, and an unset value is refused rather than guessed (ADR-0013). */
  KB_STORE?: string;
  /** The public index (D1). The indexer is its only writer. Required when `KB_STORE = "d1"`. */
  KB_DB?: D1Like;
  GRAPHDB_URL?: string;
  /** Where the store reads back each write (the repository's SPARQL query endpoint). Unset: the HTTP result decides. */
  GRAPHDB_QUERY_URL?: string;
  GRAPHDB_USER?: string;
  GRAPHDB_PASSWORD?: string;
  RPC_URL?: string;
  LOGS_RPC_URL?: string;
  CHAIN_ID?: string;
  NAME_REGISTRY?: string;
  RESOLVER?: string;
  NAME_RESOLVER?: string;
  REGISTRY?: string;
  PROFILE_RESOLVER?: string;
  RELATIONSHIP?: string;
  ATTESTATION_REGISTRY?: string;
  DISCOVERY_REGISTRY_ID?: string;
  /** Cursor store for the event watcher (last block scanned). */
  INDEXER_STATE?: KV;
  /** The town's chain gateway as a SERVICE BINDING (same account: its hostname cannot be fetched). Absent, RPC_URL is
   *  fetched over the network as before. */
  CHAIN?: { fetch(req: Request): Promise<Response> };
  /** Max blocks to scan per cron tick (catch-up bound). */
  WATCH_MAX_BLOCKS?: string;
  /** Bounded Attested-log sweep for the targeted /project path (G1). 0 disables the sweep. */
  ATTEST_LOOKBACK?: string;
  ATTEST_CHUNK?: string;
  // ── Spec 413 — the public tier's passages. All optional: absent ⇒ the A-box projection runs exactly as before and the
  // passage writes report `vectors: 'unbound'`. This Worker holds no vault binding (check:no-vector-over-vault).
  /** Workers AI — embeds passages. */
  AI?: WorkersAi;
  /** The public-tier vector index (Vectorize). The indexer is its only writer. */
  KB_VECTORS?: VectorWriter;
  /** Which binding serves which host: `edge.faithnet.io=LANE_FAITHNET_1,*.faithnet.ai=LANE_FAITHNET_2`. GENERATED from
   *  the town manifest (`towns/<chain>/town.yaml` → each estate's `lanes`, `pnpm gen:town`), with the `LANE_<ESTATE>_<n>`
   *  service bindings beside it — how this Worker reads an owner's public lane on a same-account estate Worker
   *  (CF-1042). A host with no route is external and fetched over the network. One transport per host — routing,
   *  never a retry on another path (ADR-0013). No estate is named in this code (spec 429 §5). */
  LANE_ROUTES?: string;
  [lane: `LANE_${string}`]: Fetcher | string | undefined;
  /** The estate's delegation contracts — a release signed under an agent's session leaf is verified against them. */
  DELEGATION_MANAGER?: string;
  UNIVERSAL_SIGNATURE_VALIDATOR?: string;
  TIMESTAMP_ENFORCER?: string;
}


/** `REGISTRY` parsing: unset → the Base Sepolia default; the EMPTY STRING → `null` (no AgentRegistryBase on this chain —
 *  wrangler binds `VAR = ""` as "" not undefined, so an env that has no registry says so explicitly instead of
 *  inheriting another chain's address). */
function registryFromEnv(v: string | undefined, fallback: string): Address | null {
  if (v === undefined) return fallback as Address;
  const t = v.trim();
  return t === '' ? null : (t as Address);
}

const AGENTS_MAX = 20;
/** The watcher's whole state is ONE value — `{"cursor":"<block>","pending":[sa,…],"retry":[sa,…]}` — written in ONE
 *  put, so two overlapping ticks (the cron and a manual /watch) can only replace each other's state whole, never mix
 *  one tick's cursor with another's lists. Every state written is derived from the state its tick read, so the
 *  invariant "every agent touched by an event at or before `cursor` was projected after it, or is in `pending` or
 *  `retry`" survives whichever write lands last (projection is idempotent; the loser's work is at worst redone).
 *  `pending` = owed and not yet tried; `retry` = tried and failed. Older formats are migrated on read. */
const STATE_KEY = 'watch:lastBlock';
/** The first-pass format kept failed agents under a second key beside a bare-integer cursor. */
const LEGACY_RETRY_KEY = 'watch:retry';
/** With this many never-tried agents owed, a tick drains them instead of scanning new blocks (the cursor waits).
 *  Only `pending` counts: it drains at least AGENTS_MAX − RETRY_SLOTS per tick whatever those agents do (one that
 *  fails moves to `retry`), so scanning always resumes — agents that keep failing can never suspend it. */
const PENDING_SCAN_PAUSE = 400;
/** Of each tick's AGENTS_MAX, at most this many go to agents that already failed while new work is waiting. */
const RETRY_SLOTS = 5;
/** With this many failed agents carried, a tick scans no new blocks (the cursor waits) until the list drains below it
 *  (fix-up 3). No address is ever dropped: a dropped agent was unrecoverable short of a full run. The list can pass
 *  this number only by the failures of work already owed (`pending`), which no longer grows while scanning waits —
 *  so the state stays bounded, and a backlog that keeps failing stops the watcher visibly (`paused`), never silently. */
const RETRY_MAX = 5000;

interface WatchState { cursor: bigint | null; pending: string[]; retry: string[] }
function addressList(v: unknown, what: string): string[] {
  if (!Array.isArray(v)) throw new Error(`${what} is not a list`);
  return v.filter((x): x is string => typeof x === 'string').map((x) => x.toLowerCase());
}
/** Reads every format the watcher has written (audit P9-4, fix-up 2):
 *  - a bare integer (the deployed format), or no cursor at all — failed agents of the first-pass branch format, if any,
 *    are under `watch:retry` and are carried into `retry` here, not forgotten;
 *  - `{cursor, pending}` (fix-up 1) and `{cursor, pending, retry}` (now). An unreadable state throws: the tick fails
 *    visibly rather than restarting from the head and skipping what it owed (ADR-0013). */
function readWatchState(raw: string | null | undefined, legacyRetry: string | null | undefined): WatchState | null {
  // No cursor yet, but agents the first-pass format owed (fix-up 3): carried, and the cursor starts at the head.
  if (raw == null) return legacyRetry == null ? null : { cursor: null, pending: [], retry: addressList(JSON.parse(legacyRetry), LEGACY_RETRY_KEY) };
  if (/^\d+$/.test(raw.trim())) {
    return { cursor: BigInt(raw.trim()), pending: [], retry: legacyRetry == null ? [] : addressList(JSON.parse(legacyRetry), LEGACY_RETRY_KEY) };
  }
  const v = JSON.parse(raw) as { cursor?: unknown; pending?: unknown; retry?: unknown };
  if (typeof v.cursor !== 'string' || !/^\d+$/.test(v.cursor)) throw new Error(`${STATE_KEY} holds an unreadable watcher state`);
  return { cursor: BigInt(v.cursor), pending: addressList(v.pending, `${STATE_KEY}.pending`), retry: v.retry === undefined ? [] : addressList(v.retry, `${STATE_KEY}.retry`) };
}
const uniq = (xs: string[]): string[] => [...new Set(xs)];

/** The store this deployment declares. A missing declaration, or a declared store whose binding or URL is absent, is an
 *  error at the first write — never a second store tried in its place. */
export function store(env: Pick<Env, 'KB_STORE' | 'KB_DB' | 'GRAPHDB_URL' | 'GRAPHDB_QUERY_URL' | 'GRAPHDB_USER' | 'GRAPHDB_PASSWORD'>): KbStore {
  const kind = env.KB_STORE?.trim();
  if (kind === 'd1') {
    if (!env.KB_DB) throw new Error('KB_STORE is "d1" and no KB_DB database is bound');
    return new SqlKbStore(d1Binding(env.KB_DB, 'D1 binding KB_DB'));
  }
  if (kind === 'graphdb') {
    if (!env.GRAPHDB_URL?.trim()) throw new Error('KB_STORE is "graphdb" and GRAPHDB_URL is not configured');
    return new SparqlGraphStore(env.GRAPHDB_URL, { user: env.GRAPHDB_USER, password: env.GRAPHDB_PASSWORD }, env.GRAPHDB_QUERY_URL);
  }
  throw new Error('KB_STORE is not configured — declare "d1" or "graphdb"');
}

type TickResult =
  | { ok: true; from: string; to: string; affected: number; projected: string[]; pending: number; retry: number; paused?: 'retry-full' }
  | { ok: false; error: string };

/** One watcher tick: scan [cursor+1, …] for naming/registry/custody events → project the affected agents.
 *  Forward-only from the chain head on the very first run (the batch `pnpm index` does any backfill).
 *  The cursor advances past a block only once every agent its events touched is projected or recorded in
 *  `pending`/`retry` (audit P9-4): a tick projects at most AGENTS_MAX agents — new work first, with RETRY_SLOTS kept
 *  for agents that failed before — and carries the rest forward. Errors leave through `publicError`: the RPC URLs
 *  carry the gateway token. */
export async function watchTick(env: Env): Promise<TickResult> {
  try {
    const kb = store(env);
    const idx = new DiscoveryIndexer(cfg(env), kb);
    const raw = await env.INDEXER_STATE?.get(STATE_KEY);
    const legacy = raw == null || /^\d+$/.test(raw.trim()) ? await env.INDEXER_STATE?.get(LEGACY_RETRY_KEY) : null;
    const state = readWatchState(raw, legacy);
    const latest = await idx.head();
    const from = state?.cursor != null ? state.cursor + 1n : latest; // first run: watch forward only
    let cursor = state?.cursor ?? latest - 1n;
    let scanned: Address[] = [];
    const retryFull = (state?.retry.length ?? 0) >= RETRY_MAX;
    if (retryFull) console.log(`[watch] ${state!.retry.length} failed agents carried (limit ${RETRY_MAX}): no new blocks are scanned until they drain`);
    if (from <= latest && (state?.pending.length ?? 0) < PENDING_SCAN_PAUSE && !retryFull) {
      const max = BigInt(env.WATCH_MAX_BLOCKS ?? '20000');
      const to = from + max > latest ? latest : from + max;
      scanned = await idx.scanEvents(from, to);
      cursor = to;
    }
    // An agent with a new event is new work again, whatever it did before.
    const queue = uniq([...(state?.pending ?? []), ...scanned.map((a) => a.toLowerCase())]);
    const queued = new Set(queue);
    const retry = (state?.retry ?? []).filter((a) => !queued.has(a));
    const freshTake = queue.slice(0, AGENTS_MAX - Math.min(retry.length, RETRY_SLOTS));
    const retryTake = retry.slice(0, AGENTS_MAX - freshTake.length);
    const batch = [...freshTake, ...retryTake] as Address[]; // bound per-tick projection work
    const r = batch.length ? await idx.projectAgents(batch) : null;
    if (r?.nodes.length) await agentPassages(env, r.nodes, kb);
    for (const x of r?.refusedChildren ?? []) console.log('[watch] offering refused (past a bound; what is indexed is kept):', x.smartAgent, x.reason);
    const pending = queue.slice(freshTake.length);
    const owedNow = new Set(pending);
    const retryNext = uniq([...retry.slice(retryTake.length), ...(r?.failed ?? []).map((a) => a.toLowerCase())]).filter((a) => !owedNow.has(a));
    await env.INDEXER_STATE?.put(STATE_KEY, JSON.stringify({ cursor: cursor.toString(), pending, retry: retryNext }));
    return { ok: true, from: from.toString(), to: cursor.toString(), affected: batch.length, projected: r?.projected ?? [], pending: pending.length, retry: retryNext.length, ...(retryFull ? { paused: 'retry-full' as const } : {}) };
  } catch (e) {
    return { ok: false, error: publicError(e, [env.RPC_URL, env.LOGS_RPC_URL, env.GRAPHDB_URL]) };
  }
}

function required(v: string | undefined, name: string): string {
  if (!v?.trim()) throw new Error(`${name} is not configured — refusing to index an unnamed chain`);
  return v.trim();
}

function cfg(env: Env): IndexerConfig {
  return {
    // ONE chain per deployment, named by its own config: an unset RPC is refused, never defaulted to another chain
    // (a faithchain indexer reading Base Sepolia would advance its cursor on the wrong chain). Both are SECRETS on the
    // town's envs — the chain gateway URL with this Worker's own app token (spec 429 §5).
    rpcUrl: required(env.RPC_URL, 'RPC_URL'),
    logsRpcUrl: required(env.LOGS_RPC_URL, 'LOGS_RPC_URL'),
    ...(env.CHAIN ? { fetchFn: (url: string, init?: RequestInit) => env.CHAIN!.fetch(new Request(url, init)) } : {}),
    chainId: Number(env.CHAIN_ID ?? 84532),
    // Defaults track packages/contracts/deployments-base-sepolia.json. They were left on a PREVIOUS
    // deployment; the wrangler vars overrode most of them, but NAME_RESOLVER had no var at all, so the
    // node-keyed attribute reads silently hit a near-empty contract.
    nameRegistry: (env.NAME_REGISTRY ?? '0x6629Cca40B008C0984a1Ca266Ca10A344420cac3') as Address,
    resolver: (env.RESOLVER ?? '0xB890060dE1B3Fd2C78e1f0859da3883743eAD452') as Address,
    nameResolver: (env.NAME_RESOLVER ?? '0xA15B0703716DC8634B74F97723618f74Af3AaA73') as Address,
    registry: registryFromEnv(env.REGISTRY, '0xB18534CA9c679968132ca2a43E454f5fA341030D'),
    profileResolver: (env.PROFILE_RESOLVER ?? '0xfcd37F8dca26ead889922b22C169c21370bd352a') as Address,
    relationship: (env.RELATIONSHIP ?? '0x0AF2455e3f76594E81d9042aD5FE22A5A35dc57f') as Address,
    attestationRegistry: (env.ATTESTATION_REGISTRY ?? '0xD57f2e52395b9C99fAE8Abf823578faFe038f5B7') as Address,
    discoveryRegistryId: env.DISCOVERY_REGISTRY_ID ?? 'urn:ap:registry:impact-agents',
    tlds: [], maxDepth: 0, concurrency: 2,
    // G1 — the targeted /project path now runs the same bounded Attested-log sweep as the batch indexer, so
    // an agent's attestations reach the KB within seconds of being written instead of waiting for the next
    // full `pnpm index`. The sweep uses LOGS_RPC_URL (public Base, 2000-block eth_getLogs range), so the
    // default 50k-block lookback is ~25 requests. Set ATTEST_LOOKBACK=0 to disable it — the projector then
    // reports UNKNOWN and the store PRESERVES the batch-indexed attestations rather than wiping them.
    attestLookback: Number(env.ATTEST_LOOKBACK ?? 50000),
    attestChunk: Number(env.ATTEST_CHUNK ?? 1999),
    custodyWindow: 9,
  };
}

/** Spec 413 — restate each projected agent's own public description as a retrieval passage. Never fatal to the
 *  A-box projection it follows: the KB row is written either way, and a passage that failed says so. */
async function agentPassages(env: Env, nodes: AgentNode[], kb: KbStore): Promise<{ passages: number | 'unbound' | { error: string }; passagesUntouched?: Array<{ smartAgent: string; reason: string }> }> {
  if (!env.AI || !env.KB_VECTORS) return { passages: 'unbound' };
  try {
    // An agent whose offerings were not all observed takes them from the graph, read after the write (audit R9-4).
    const r = await writeAgentPassages(env.AI, env.KB_VECTORS, nodes, undefined, (n) => kb.storedOfferingDescriptions(n));
    for (const u of r.untouched) console.log('[passages] left as it is:', u.smartAgent, publicError(u.reason, [env.GRAPHDB_URL, env.GRAPHDB_QUERY_URL]));
    return { passages: r.written, ...(r.untouched.length ? { passagesUntouched: r.untouched.map((u) => ({ smartAgent: u.smartAgent, reason: publicError(u.reason, [env.GRAPHDB_URL, env.GRAPHDB_QUERY_URL]) })) } : {}) };
  } catch (e) { const error = publicError(e); console.log('[passages]', error); return { passages: { error } }; }
}

/** The service binding that serves `host` per `LANE_ROUTES` (exact host or `*.suffix`), or null for an external host. */
// The shared resolver (packages/town-model/src/lanes.ts) — re-exported because this app's tests name it here.
import { laneBindingFor } from '@ap-town/town-model';
import { withRedaction } from '@ap-town/redact';
export { laneBindingFor };

function shelfDeps(env: Env): ShelfDeps | null {
  if (!env.AI || !env.KB_VECTORS || !env.INDEXER_STATE) return null;
  const idx = new DiscoveryIndexer(cfg(env), store(env));
  const kv = env.INDEXER_STATE;
  const c = env.DELEGATION_MANAGER && env.UNIVERSAL_SIGNATURE_VALIDATOR && env.TIMESTAMP_ENFORCER
    ? { delegationManager: env.DELEGATION_MANAGER as Address, universalSignatureValidator: env.UNIVERSAL_SIGNATURE_VALIDATOR as Address, timestampEnforcer: env.TIMESTAMP_ENFORCER as Address }
    : null;
  return {
    chainId: Number(env.CHAIN_ID ?? 84532),
    laneRecordsOf: (sa) => idx.laneRecordsOf(sa),
    // ONE transport per deployment: the binding where it is configured, the network where it is not (the Node CLI).
    fetchPublic: (url, init) => { const b = laneBindingFor(env, new URL(url).hostname); return b ? b.fetch(new Request(url, init)) : fetch(url, init); },
    client: idx.chain,
    contracts: c,
    ai: env.AI,
    vectors: env.KB_VECTORS,
    works: store(env),
    previousIds: async (key) => { try { return JSON.parse((await kv.get(key)) ?? '[]') as string[]; } catch { return []; } },
    rememberIds: (key, ids) => kv.put(key, JSON.stringify(ids)),
    secretUrls: [env.RPC_URL, env.LOGS_RPC_URL, env.GRAPHDB_URL],
  };
}

async function shelf(env: Env, hint: ShelfHint): Promise<ShelfOutcome | { status: 'unbound'; reason: string }> {
  const deps = shelfDeps(env);
  if (!deps) return { status: 'unbound', reason: 'no vector index (AI + KB_VECTORS + INDEXER_STATE) on this indexer' };
  return projectShelfEntry(deps, hint);
}

/** Constant-time string equality (length is not secret here: the token is a fixed-length random value). */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Bearer check for the mutating routes; no configured token refuses everyone. */
export function callerRefusal(env: Pick<Env, 'INDEXER_TOKEN'>, authorization: string | undefined): { status: 401 | 503; error: string } | null {
  const want = env.INDEXER_TOKEN?.trim();
  if (!want) return { status: 503, error: 'INDEXER_TOKEN is not configured — the mutating routes are closed' };
  const m = /^Bearer\s+(.+)$/i.exec(authorization ?? '');
  if (!m || !safeEqual(m[1]!.trim(), want)) return { status: 401, error: 'unauthorized' };
  return null;
}

const app = new Hono<{ Bindings: Env }>();
app.use('*', cors());
for (const route of ['/project', '/shelf', '/watch']) {
  app.use(route, async (c, next) => {
    if (c.req.method === 'OPTIONS') return next();
    const refused = callerRefusal(c.env, c.req.header('authorization'));
    return refused ? c.json({ ok: false, error: refused.error }, refused.status) : next();
  });
}
app.get('/health', (c) => c.json({ ok: true, service: 'demo-discovery-indexer', store: c.env.KB_STORE ?? null }));

app.post('/project', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { agents?: unknown };
  const agents = Array.isArray(body.agents) ? body.agents.filter((x): x is string => typeof x === 'string').slice(0, AGENTS_MAX) : [];
  if (!agents.length) return c.json({ ok: false, error: 'agents[] required' }, 400);
  try {
    const kb = store(c.env);
    const { nodes, ...r } = await new DiscoveryIndexer(cfg(c.env), kb).projectAgents(agents as Address[]);
    return c.json({ ok: true, ...r, ...(await agentPassages(c.env, nodes, kb)) });
  } catch (e) {
    return c.json({ ok: false, error: publicError(e, [c.env.RPC_URL, c.env.LOGS_RPC_URL, c.env.GRAPHDB_URL]) }, 502);
  }
});

// Spec 413 — re-observe ONE shelf document now (what the queue consumer does per hint). Bearer-gated like /project.
app.post('/shelf', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as unknown;
  if (!isShelfHint(body)) return c.json({ ok: false, error: '{owner: 0x…, entryId} required' }, 400);
  try { return c.json({ ok: true, ...(await shelf(c.env, body)) }); }
  catch (e) { return c.json({ ok: false, error: publicError(e, [c.env.RPC_URL, c.env.LOGS_RPC_URL, c.env.GRAPHDB_URL]) }, 502); }
});

// Manual watcher trigger (same logic the cron runs) — for testing / forcing a catch-up tick.
app.post('/watch', async (c) => c.json(await watchTick(c.env)));

app.get('/', (c) => c.json({ service: 'demo-discovery-indexer', project: 'POST /project {agents:[sa,…]}', watch: 'POST /watch (also runs on cron)' }));

// fetch + scheduled (cron): the watcher reacts to on-chain naming/registry/custody events every tick.
interface QueueMessage { body: unknown; ack(): void; retry(): void }
// Every response, thrown error and log line of this Worker passes the one redaction rule (fix-up 5).
export default withRedaction({
  fetch: app.fetch,
  // Spec 413 — shelf hints from the agent Worker's Library acts (`{owner, entryId}` after a publish or a visibility
  // change). A malformed hint is acked and dropped (retrying it cannot make it well-formed); a transport failure retries.
  async queue(batch: { messages: QueueMessage[] }, env: Env): Promise<void> {
    for (const m of batch.messages) {
      if (!isShelfHint(m.body)) { console.log('[shelf] dropped a malformed hint'); m.ack(); continue; }
      try {
        const r = await shelf(env, m.body);
        console.log('[shelf]', JSON.stringify(r));
        if (r.status === 'skipped' && /could not be reached/.test(r.reason)) m.retry(); else m.ack();
      } catch (e) {
        console.log('[shelf] failed', publicError(e, [env.RPC_URL, env.LOGS_RPC_URL, env.GRAPHDB_URL]));
        m.retry();
      }
    }
  },
  async scheduled(_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<void> {
    ctx.waitUntil(watchTick(env).then((r) => console.log('[watch]', JSON.stringify(r))));
  },
});
