// namehash lives in `@agenticprimitives/agent-naming`. This file had a LOCAL copy that skipped
// `normalizeAgentName`, so any name containing uppercase produced a DIFFERENT on-chain node than
// the package computes — `Alice.agent` and `alice.agent` resolved to unrelated nodes, and a UI
// using the copy would claim one the resolver can never find.
import { namehash } from '@agenticprimitives/agent-naming';
// The discovery indexer core.
//
// Population = the agent-naming service: walk `childLabelhashes` under each configured TLD parent
// (storage views, no log scan) to enumerate EVERY named Smart Agent, recursing into sub-names. For each
// SA, run ALL registered facet projectors and merge their ontology-shaped, SHACL-tagged facets into one
// A-box node keyed by the SA. Everything on-chain that relates to an agent flows through this one pipeline
// into the A-box → discovery API → UI. Attestations are pre-scanned ONCE (a single Attested-log sweep,
// grouped by subject) so per-agent projection stays read-only views.

import { createPublicClient, http, keccak256, toBytes, encodePacked, type Address, type Hex, type PublicClient } from 'viem';
import { NAME_REGISTRY_ABI, RESOLVER_ABI, REGISTRY_ABI, ATTESTATION_ABI, CUSTODY_EVENTS_ABI, NAMING_EVENTS_ABI, REGISTRY_EVENTS_ABI, NAME_ATTR_RESOLVER_ABI, NAME_ATTRIBUTE_EVENTS_ABI, PROFILE_EVENTS_ABI, PROFILE_RESOLVER_ABI } from './abi.js';
import type { AboxStore, AgentNode } from './store.js';
import { AGENT_KIND_PRED, AGENT_TYPE_PRED, agentKindClass, agentTypeClass } from './ontology.js';
import type { PushHostResolver } from '@agenticprimitives/a2a/standard';
import { PROJECTORS, type ProjectCtx, type AttestationHit } from './projectors.js';
import { custodyToken } from './custody.js';
import { answered, publicError } from './errors.js';

export interface IndexerConfig {
  /** RPC for state reads (readContract enumeration, eth_getCode) — a reliable endpoint (e.g. Alchemy). */
  rpcUrl: string;
  /** RPC for `eth_getLogs` scans (attestations, custody, watcher). Public Base allows a 2000-block range
   *  vs Alchemy free-tier's 10 — so log scans get their own RPC + ~2000-block windows. Defaults to rpcUrl. */
  logsRpcUrl: string;
  /** How a request to the RPC leaves. Unset: the network. A Worker on the same Cloudflare account as the town's chain
   *  gateway cannot fetch the gateway's hostname (CF-1042), so a town deployed on one account passes the gateway's
   *  service binding here; the URL, token included, is unchanged. */
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  chainId: number;
  nameRegistry: Address;
  resolver: Address;
  /** AgentNameResolver attribute store (spec 280) — node-keyed a2aEndpoint/mcpEndpoint live here, NOT on the
   *  profileResolver. Distinct from `resolver` (the universal resolver used for resolveName). */
  nameResolver: Address;
  /** AgentRegistryBase. `null` = not deployed on this chain → the registry facet is projected as ABSENT and the
   *  watcher skips registry events (never a substitute address from another chain — ADR-0013). */
  registry: Address | null;
  profileResolver: Address;
  relationship: Address;
  attestationRegistry: Address;
  tlds: string[];
  discoveryRegistryId: string;
  maxDepth: number;
  concurrency: number;
  /** Bounded attestation log scan: how many blocks back from head, and the chunk size. */
  attestLookback: number;
  attestChunk: number;
  /** Custody-membership log scan (ADR-0040). Per agent we binary-search its deploy block (eth_getCode) and
   *  scan custody events over [deployBlock, deployBlock + custodyWindow] — `initialize` emits the initial
   *  set at deploy, so a small window also catches near-deploy recovery/multi-credential changes. Chunked
   *  with `attestChunk`. Widen `custodyWindow` if an agent rotated credentials long after deploy. */
  custodyWindow: number;
  /** How a record-derived URL's host is judged before the crawl fetches it (audit P9-11). On a Worker the outbound
   *  fetch cannot reach private ranges and the literal-host policy is the check; a host on a network that can (the
   *  Node CLI) supplies `resolveHost` with `requireResolution`, so a name resolving to a private address is refused. */
  outbound?: { resolveHost?: PushHostResolver; requireResolution?: boolean };
}

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const ROOT = `0x${'00'.repeat(32)}` as Hex;
const labelhash = (l: string): Hex => keccak256(toBytes(l));

const ATTESTED_EVENT = ATTESTATION_ABI[0];

async function pool<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) || 1 }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx]!); }
  }));
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Retry the SAME call with exponential backoff — the discovery RPC intermittently rejects bursty reads
 *  ("JSON is not a valid request object" = rate limit), so bounded same-call retries (ADR-0013-compatible)
 *  keep the custody scan complete instead of silently dropping chunks. Throws after `tries`. */
async function retry<R>(fn: () => Promise<R>, tries = 3): Promise<R> {
  let last: unknown;
  for (let t = 0; t < tries; t++) {
    try { return await fn(); } catch (e) { last = e; await sleep(150 * 2 ** t); }
  }
  throw last;
}

export class DiscoveryIndexer {
  private client: PublicClient;
  /** Dedicated client for eth_getLogs (bigger range cap than the reads RPC). */
  private logsClient: PublicClient;
  constructor(private cfg: IndexerConfig, private store: AboxStore) {
    const road = cfg.fetchFn ? { fetchFn: cfg.fetchFn as never } : {};
    this.client = createPublicClient({ transport: http(cfg.rpcUrl, road) });
    this.logsClient = createPublicClient({ transport: http(cfg.logsRpcUrl || cfg.rpcUrl, road) });
  }

  /** One bounded, chunked Attested-log sweep → subject(lowercased) → attestations (+ validity, schemaId,
   *  issued-at). The Attested EVENT lacks schemaId, so the full row is read per uid (getAttestation),
   *  which also yields validity (`revocationEpochBucket == 0`) and the endorsed capability's `schemaId`
   *  — the claimed-capability tier's shared identity. */
  /** `complete` is false when a log chunk or an attestation row could not be read: the attestation facet is then unobserved
   *  and the store keeps what it holds (rule 1, audit R9) — a row that could not be read is never "revoked". */
  private async prefetchAttestations(latest: bigint): Promise<{ map: Map<string, AttestationHit[]>; complete: boolean }> {
    let complete = true;
    const map = new Map<string, AttestationHit[]>();
    const from = latest > BigInt(this.cfg.attestLookback) ? latest - BigInt(this.cfg.attestLookback) : 0n;
    const step = BigInt(this.cfg.attestChunk);
    const uids = new Set<string>();
    const raw: { subject: Address; issuer: Address; credentialType: Hex; uid: Hex }[] = [];
    for (let start = from; start <= latest; start += step + 1n) {
      const end = start + step > latest ? latest : start + step;
      try {
        const logs = await retry(() => this.logsClient.getLogs({ address: this.cfg.attestationRegistry, event: ATTESTED_EVENT, fromBlock: start, toBlock: end }));
        for (const l of logs) {
          const a = l.args as { subject?: Address; issuer?: Address; credentialType?: Hex; uid?: Hex };
          if (a.subject && a.uid) { raw.push({ subject: a.subject, issuer: a.issuer!, credentialType: a.credentialType!, uid: a.uid }); uids.add(a.uid); }
        }
      } catch { complete = false; break; } // the facet is unobserved now; the rest of the window cannot change that
    }
    // One getAttestation per uid → validity + schemaId (endorsed capability) + issued-at (epochBucket).
    const row = new Map<string, { valid: boolean; schemaId: Hex; issuedAt: number }>();
    if (complete) await pool([...uids], this.cfg.concurrency, async (uid) => {
      // Read at the run's block, like every other read of the projection.
      const a = (await this.client.readContract({ address: this.cfg.attestationRegistry, abi: ATTESTATION_ABI, functionName: 'getAttestation', args: [uid as Hex], blockNumber: latest }).catch(() => { complete = false; return null; })) as { schemaId: Hex; epochBucket: bigint; revocationEpochBucket: bigint } | null;
      if (a) row.set(uid, { valid: a.revocationEpochBucket === 0n, schemaId: a.schemaId, issuedAt: Number(a.epochBucket) });
    });
    for (const r of raw) {
      const key = r.subject.toLowerCase();
      const rd = row.get(r.uid);
      (map.get(key) ?? map.set(key, []).get(key)!).push({
        uid: r.uid, credentialType: r.credentialType, issuer: r.issuer,
        valid: rd?.valid ?? false, schemaId: rd?.schemaId, issuedAt: rd?.issuedAt,
      });
    }
    return { map, complete };
  }

  /** Binary-search an agent's deploy block via eth_getCode (no log scan, no range limit). null if undeployed. */
  /** The block an SA's code first appears at (bisection over eth_getCode, archive RPC required). `'undeployed'` when
   *  there is no code at `latest` (a counterfactual SA — genuinely no custody events); THROWS on RPC failure so the
   *  caller can tell "no custody" from "could not look". */
  private async deployBlock(sa: Address, latest: bigint): Promise<bigint | 'undeployed'> {
    const has = async (b: bigint) => { const c = await retry(() => this.client.getCode({ address: sa, blockNumber: b })); return !!c && c !== '0x'; };
    if (!(await has(latest))) return 'undeployed';
    let lo = 0n, hi = latest;
    while (lo < hi) { const mid = (lo + hi) / 2n; if (await has(mid)) hi = mid; else lo = mid + 1n; }
    return lo;
  }

  /** Reconstruct CURRENT custody membership for the enumerated agents from their event logs (ADR-0040:
   *  custodian sets are public on-chain). This endpoint rejects `address` arrays and is flaky on wide
   *  ranges, so we go per-agent (singular address), bound to [deployBlock, deployBlock + custodyWindow]
   *  (initialize emits the initial set at deploy), and loop the four events SINGULARLY. Tokens cover EOA
   *  custodians, the passkey-PIA, AND the passkey credentialIdDigest — so a wallet viewer (EOA), a passkey
   *  viewer (digest), or a PIA all resolve. */
  private async scanCustody(latest: bigint, agents: Address[]): Promise<string[]> {
    return [...new Set([...(await this.scanCustodyBySa(latest, agents)).values()].flat())];
  }

  /** `scanCustody`, keyed by agent (lowercased SA → its tokens), so each agent's tokens can be written with it. */
  private async scanCustodyBySa(latest: bigint, agents: Address[]): Promise<Map<string, string[]>> {
    const tokens = new Map<string, string[]>();
    // `initialize` emits the initial custody set AT the deploy block, so we bisect that block (eth_getCode
    // is NOT range-limited) and scan a tiny [deploy, deploy + custodyWindow] window for the events. getLogs
    // is chunked so the block SPAN ≤ LOG_CHUNK to respect the logs RPC's eth_getLogs range cap (public Base
    // = 2000; with a 10-block free-tier RPC, lower it via the constant below).
    const LOG_CHUNK = 1999n;
    const window = BigInt(Math.max(0, this.cfg.custodyWindow));
    let dropped = 0;
    let unlocated = 0;
    await pool(agents, Math.min(2, this.cfg.concurrency), async (sa) => {
      const dep = await this.deployBlock(sa, latest).catch(() => null);
      // A deploy-block bisection that fails (historical eth_getCode unsupported / rate-limited) is NOT
      // "this agent has no custodians" — count it so the caller can refuse to treat the scan as complete.
      // An UNDEPLOYED (counterfactual) SA has no custody events at all: skip it, that is a complete answer.
      if (dep === null) { unlocated++; return; }
      if (dep === 'undeployed') return;
      const end = dep + window > latest ? latest : dep + window;
      const creds = new Set<string>();
      for (const ev of CUSTODY_EVENTS_ABI) {
        const remove = ev.name === 'CustodianRemoved' || ev.name === 'PasskeyRemoved';
        for (let start = dep; start <= end; start += LOG_CHUNK + 1n) {
          const to = start + LOG_CHUNK > end ? end : start + LOG_CHUNK;
          try {
            const logs = await retry(() => this.logsClient.getLogs({ address: sa, event: ev, fromBlock: start, toBlock: to }));
            for (const l of logs) {
              const a = l.args as { owner?: Address; credentialIdDigest?: Hex };
              const cred = (a.owner ?? a.credentialIdDigest)?.toLowerCase();
              if (cred) remove ? creds.delete(cred) : creds.add(cred);
            }
          } catch { dropped++; /* exhausted retries — surfaced below, never silent (ADR-0040) */ }
        }
      }
      tokens.set(sa.toLowerCase(), [...creds].map((cred) => custodyToken(cred, sa)));
    });
    if (dropped) console.warn(`[agent-indexer] WARNING: ${dropped} custody log chunk(s) failed after retries — custody coverage may be incomplete; re-run.`);
    if (unlocated) console.warn(`[agent-indexer] WARNING: deploy block not located for ${unlocated}/${agents.length} agent(s) (historical eth_getCode failed) — custody coverage incomplete.`);
    this.lastCustodyScanComplete = dropped === 0 && unlocated === 0;
    return tokens;
  }

  /** Whether the last `scanCustody` located every agent and read every log chunk. A full run only REPLACES the
   *  custody graph on a complete scan; an incomplete or empty one preserves what is indexed (ADR-0013: a failed
   *  crawl is not "zero", and a blanked custody graph breaks credential → home resolution for everyone). */
  private lastCustodyScanComplete = true;

  private async childNodes(parentNode: Hex): Promise<Hex[]> {
    // A failed listing throws (the caller records the node as unread): "could not list" is not "has no names".
    const lhs = (await this.client.readContract({ address: this.cfg.nameRegistry, abi: NAME_REGISTRY_ABI, functionName: 'childLabelhashes', args: [parentNode] })) as readonly Hex[];
    return pool([...lhs], this.cfg.concurrency, (lh) => this.client.readContract({ address: this.cfg.nameRegistry, abi: NAME_REGISTRY_ABI, functionName: 'childNode', args: [parentNode, lh] }) as Promise<Hex>);
  }

  /** The reads client with every `readContract` made AT `block` (unless the call names its own): a projection then
   *  describes exactly one chain state, the one its `provenance.block` names — which is what lets the store refuse a
   *  write older than the one it holds (audit P9-4, fix-up 2). */
  private at(block: bigint): PublicClient {
    const c = this.client;
    return { ...c, readContract: ((args: Parameters<PublicClient['readContract']>[0]) => c.readContract({ ...args, blockNumber: args.blockNumber ?? block } as never)) as PublicClient['readContract'] } as PublicClient;
  }

  private async projectAgent(sa: Address, name: string | null, node: Hex, block: number, attestations: Map<string, AttestationHit[]>, attestationsScanned: boolean): Promise<AgentNode> {
    const client = this.at(BigInt(block));
    const ctx: ProjectCtx = { client, chainId: this.cfg.chainId, sa, name, node, nameRegistry: this.cfg.nameRegistry, resolver: this.cfg.resolver, nameResolver: this.cfg.nameResolver, registry: this.cfg.registry, profileResolver: this.cfg.profileResolver, relationship: this.cfg.relationship, discoveryRegistryId: this.cfg.discoveryRegistryId, attestations, attestationsScanned, ...(this.cfg.outbound ? { outbound: this.cfg.outbound } : {}) };
    // A projector that throws could not read what it needed: the WHOLE agent is then unread and nothing of it is written
    // (rule 1, audit R9-3). A facet that is merely unobserved (a failed crawl) says so itself and keeps what is stored.
    const facets = await Promise.all(PROJECTORS.map((p) => p.project(ctx)));
    // Agent-kind subclass from on-chain agentKind (node-keyed on the AgentNameResolver). Null = not declared
    // on-chain → typed only ap:Agent (never inferred from the name; ADR-0040).
    const agentKind = (await answered(client.readContract({ address: this.cfg.nameResolver, abi: NAME_ATTR_RESOLVER_ABI, functionName: 'getBytes32', args: [node, AGENT_KIND_PRED] }), null)) as Hex | null;
    // spec 346 §8.5 — the SA-keyed DERIVED class (ap:TeamAgent / ap:RegistryAgent / …) next to the root kind.
    const agentType = (await answered(client.readContract({ address: this.cfg.profileResolver, abi: PROFILE_RESOLVER_ABI, functionName: 'getBytes32Property', args: [sa, AGENT_TYPE_PRED] }), null)) as Hex | null;
    // ONE case for the address literal. The subject IRI is lowercased (`agentIri`) but this literal was written in
    // whichever case the path had — checksummed from `resolveName` on the batch run, lowercase from event logs on
    // the watcher — so one agent carried two `ap:smartAgent` values and the registry's roster listed it twice
    // (hopenet, 2026-10-15; faithnet's graph holds both cases too). Lowercase, as the IRI and every reader's
    // `LCASE(STR(?sa))` comparison already are.
    return { chainId: this.cfg.chainId, smartAgent: sa.toLowerCase() as Address, name, node, kindClass: agentKindClass(agentKind), derivedClass: agentTypeClass(agentType), facets, provenance: { source: 'agent-naming:childLabelhashes', block, indexedAt: new Date().toISOString() } };
  }

  private async collect(parentNode: Hex, depth: number, block: number, attestations: Map<string, AttestationHit[]>, attestationsScanned: boolean, acc: Map<string, AgentNode>, unread: Hex[]): Promise<void> {
    let nodes: Hex[];
    try { nodes = await this.childNodes(parentNode); }
    catch (e) {
      unread.push(parentNode);
      console.warn('[agent-indexer] the names under a node could not be listed — the run is incomplete:', publicError(e, [this.cfg.rpcUrl, this.cfg.logsRpcUrl]));
      return;
    }
    await pool(nodes, this.cfg.concurrency, async (node) => {
      const at = this.at(BigInt(block));
      // `resolveName` answers the zero address for a node with no record and does not revert, so a FAILED read is not
      // "absent": the node is recorded as unread and the run is incomplete — nothing of it is deleted or replaced.
      try {
        const sa = (await at.readContract({ address: this.cfg.resolver, abi: RESOLVER_ABI, functionName: 'resolveName', args: [node] })) as Address;
        if (sa && sa !== ZERO_ADDR && !acc.has(sa.toLowerCase())) {
          const name = ((await at.readContract({ address: this.cfg.resolver, abi: RESOLVER_ABI, functionName: 'reverseResolveString', args: [sa] })) as string) || null;
          acc.set(sa.toLowerCase(), await this.projectAgent(sa, name, node, block, attestations, attestationsScanned));
        }
      } catch (e) {
        unread.push(node);
        console.warn('[agent-indexer] a name node could not be read at block', block, '— the run is incomplete:', publicError(e, [this.cfg.rpcUrl, this.cfg.logsRpcUrl]));
      }
      if (depth < this.cfg.maxDepth) await this.collect(node, depth + 1, block, attestations, attestationsScanned, acc, unread);
    });
  }

  /** Every projection is read AT one block and stamped with it; the store's freshness guard compares those stamps, so
   *  it is sound only if the stamp names the state that was read. ONE mechanism: the configured RPC must serve
   *  `eth_call` at a block number. This asks it once before anything is read or written; an RPC that refuses fails the
   *  run here, loudly, instead of each pinned read failing later and reading as "no such agent". */
  private async requirePinnedReads(block: bigint): Promise<void> {
    try {
      await this.client.readContract({ address: this.cfg.resolver, abi: RESOLVER_ABI, functionName: 'reverseResolveString', args: [ZERO_ADDR], blockNumber: block });
    } catch (e) {
      throw new Error(`the RPC cannot serve contract reads at a block (eth_call at block ${block} failed) — the indexer needs an RPC that does; nothing was read or written: ${publicError(e, [this.cfg.rpcUrl, this.cfg.logsRpcUrl])}`);
    }
  }

  /** Current chain head. */
  async head(): Promise<bigint> { return this.client.getBlockNumber(); }

  /** Event-driven watcher (chain → KB). Scan [from, to] for the events that signal an agent needs
   *  (re)projection — PrimaryNameSet (a SA got a name), the AgentRegistryBase lifecycle events (registration
   *  changed), and the custody events (recovery / new deploy) — and return the DISTINCT affected SAs. getLogs
   *  is windowed at SPAN ≤ 9 (free-tier eth_getLogs cap); the watcher only ever scans the small tail of new
   *  blocks per tick, so that's 1–few windows. Naming/registry filter by contract address; custody is
   *  topic-only (the emitter is the SA). Caller hands the SAs to projectAgents (which skips unnamed). */
  async scanEvents(from: bigint, to: bigint): Promise<Address[]> {
    if (to < from) return [];
    // A window whose logs could not be read (after retries) throws: the watcher then does not advance its cursor past
    // events it never saw ("could not read" is not "no events", ADR-0013).
    const SPAN = 1999n; // logs RPC range cap (public Base = 2000)
    const sas = new Set<string>();
    const windows = async (fn: (s: bigint, e: bigint) => Promise<void>) => {
      for (let s = from; s <= to; s += SPAN + 1n) { const e = s + SPAN > to ? to : s + SPAN; await fn(s, e); }
    };
    // 1) PrimaryNameSet → agent (the SA) directly.
    await windows(async (s, e) => {
      const logs = await retry(() => this.logsClient.getLogs({ address: this.cfg.nameRegistry, event: NAMING_EVENTS_ABI[0], fromBlock: s, toBlock: e }));
      for (const l of logs) { const a = (l.args as { agent?: Address }).agent; if (a) sas.add(a.toLowerCase()); }
    });
    // 2) Registry lifecycle. Registered carries subjectAgent; others resolve it via getEntry.
    const registry = this.cfg.registry;
    if (registry) for (const ev of REGISTRY_EVENTS_ABI) {
      await windows(async (s, e) => {
        const logs = await retry(() => this.logsClient.getLogs({ address: registry, event: ev, fromBlock: s, toBlock: e }));
        for (const l of logs) {
          const a = l.args as { subjectAgent?: Address; registryId?: Hex; entryId?: Hex };
          if (a.subjectAgent) { sas.add(a.subjectAgent.toLowerCase()); continue; }
          if (a.registryId && a.entryId) {
            // An outage fails the tick (the cursor does not pass an event whose agent was never identified); a revert is the
            // registry's "no such entry".
            const entry = (await answered(this.client.readContract({ address: registry, abi: REGISTRY_ABI, functionName: 'getEntry', args: [a.registryId, a.entryId] }), null)) as { subjectAgent: Address } | null;
            if (entry?.subjectAgent && entry.subjectAgent !== ZERO_ADDR) sas.add(entry.subjectAgent.toLowerCase());
          }
        }
      });
    }
    // 3) Naming-record edits (spec 314) — AttributeSet/Unset on the name resolver. `subject` is the
    //    name NODE; resolve node → SA via the universal resolver (one readContract per distinct node).
    const editedNodes = new Set<Hex>();
    for (const ev of NAME_ATTRIBUTE_EVENTS_ABI) {
      await windows(async (s, e) => {
        const logs = await retry(() => this.logsClient.getLogs({ address: this.cfg.nameResolver, event: ev, fromBlock: s, toBlock: e }));
        for (const l of logs) { const n = (l.args as { subject?: Hex }).subject; if (n) editedNodes.add(n); }
      });
    }
    for (const node of editedNodes) {
      const sa = (await answered(this.client.readContract({ address: this.cfg.resolver, abi: RESOLVER_ABI, functionName: 'resolveName', args: [node] }), null)) as Address | null;
      if (sa && sa !== ZERO_ADDR) sas.add(sa.toLowerCase());
    }
    // 4) Profile-property edits (spec 314) — PropertySet carries the SA directly.
    await windows(async (s, e) => {
      const logs = await retry(() => this.logsClient.getLogs({ address: this.cfg.profileResolver, event: PROFILE_EVENTS_ABI[0], fromBlock: s, toBlock: e }));
      for (const l of logs) { const a = (l.args as { agent?: Address }).agent; if (a) sas.add(a.toLowerCase()); }
    });
    // 5) Custody (recovery / new deploy) — topic-only; the emitter address IS the SA.
    for (const ev of CUSTODY_EVENTS_ABI) {
      await windows(async (s, e) => {
        const logs = await retry(() => this.logsClient.getLogs({ event: ev, fromBlock: s, toBlock: e }));
        for (const l of logs) { const sa = (l.address as Address)?.toLowerCase(); if (sa) sas.add(sa); }
      });
    }
    return [...sas] as Address[];
  }

  /** The chain client — the shelf projector's signature checks read through it (spec 413). */
  get chain(): PublicClient { return this.client; }

  /** Spec 413 — the records that say where the agent is reached, AS THE CHAIN SAYS THEM (the node-keyed `cardUri` and
   *  `a2aEndpoint` of its reverse-resolved name, spec 280). `null` = unnamed. A record that is absent is `null`; a read
   *  that FAILS throws — "could not ask the chain" is not "publishes none" (ADR-0013), and the caller retries. */
  async laneRecordsOf(sa: Address): Promise<{ name: string; cardUri: string | null; a2aEndpoint: string | null } | null> {
    const name = (await this.client.readContract({ address: this.cfg.resolver, abi: RESOLVER_ABI, functionName: 'reverseResolveString', args: [sa] })) as string;
    if (!name) return null;
    const read = async (key: string): Promise<string | null> => {
      const v = (await this.client.readContract({ address: this.cfg.nameResolver, abi: NAME_ATTR_RESOLVER_ABI, functionName: 'getString', args: [namehash(name), keccak256(toBytes(`atl:${key}`))] })) as string;
      return v && /^https:\/\//.test(v) ? v : null;
    };
    const [cardUri, a2aEndpoint] = await Promise.all([read('cardUri'), read('a2aEndpoint')]);
    return { name, cardUri, a2aEndpoint };
  }

  /** Targeted projection (the on-create / auto-index trigger): project EXACTLY these named SAs into the
   *  store incrementally, skipping the full TLD enumeration. Only agents that reverse-resolve to a name
   *  reach the public KB (ADR-0040 — junk/unnamed SAs are ignored). Custody tokens are INSERTED, not
   *  full-rebuilt, so one agent's projection never disturbs the rest. Idempotent (per-subject upsert). */
  async projectAgents(sas: Address[]): Promise<{ projected: string[]; custodyTokens: number; nodes: AgentNode[]; failed: string[]; rejected: Array<{ smartAgent: string; error: string }>; refusedChildren: Array<{ smartAgent: string; reason: string }> }> {
    const latest = await this.client.getBlockNumber();
    await this.requirePinnedReads(latest);
    const block = Number(latest);
    // G1 — the targeted path used to hand the attestation projector `new Map()` unconditionally, so
    // /project could never surface an attestation. Run the same bounded Attested-log sweep the batch run
    // uses when a lookback is configured; when it is 0 (sweep disabled) pass `scanned:false` so the
    // projector reports UNKNOWN and the store preserves whatever the batch run already indexed, instead
    // of deleting it on every targeted re-projection (ADR-0013).
    const sweep = this.cfg.attestLookback > 0 ? await this.prefetchAttestations(latest) : null;
    const scanned = !!sweep?.complete;
    const attestations = sweep?.map ?? new Map<string, AttestationHit[]>();
    const nodes: AgentNode[] = [];
    // One agent's failure (an RPC error, a malformed record) must not stop its neighbours (audit P9-4): it is
    // reported in `failed` for the caller to retry, and the batch carries on.
    const failed: string[] = [];
    for (const sa of sas) {
     try {
      // A read that FAILS is not "unnamed": it throws into `failed` and the caller retries (ADR-0013).
      const name = ((await this.client.readContract({ address: this.cfg.resolver, abi: RESOLVER_ABI, functionName: 'reverseResolveString', args: [sa], blockNumber: latest })) as string) || null;
      if (!name) continue; // not a named agent → not in the public discovery KB
      nodes.push(await this.projectAgent(sa, name, namehash(name), block, attestations, scanned));
     } catch (e) {
      console.log('[indexer] projection failed for one agent, batch continues:', String(sa).slice(0, 64), publicError(e, [this.cfg.rpcUrl, this.cfg.logsRpcUrl]));
      failed.push(sa);
     }
    }
    if (!nodes.length) return { projected: [], custodyTokens: 0, nodes: [], failed, rejected: [], refusedChildren: [] };
    // Each agent carries its own custody tokens into its own write (fix-up 2): an agent the store does not write leaves
    // no tokens behind, and no custody write can fail after the agents it belongs to already stand.
    const custody = await this.scanCustodyBySa(latest, nodes.map((n) => n.smartAgent as Address));
    for (const n of nodes) n.custodyTokens = custody.get(n.smartAgent.toLowerCase()) ?? [];
    await this.store.upsert(nodes);
    await this.store.flush();
    const { written, rejected, unwritten } = this.flushOutcome(nodes);
    // `nodes` is what the store HOLDS now — the caller indexes passages from it, so a refused agent is not in it.
    return { projected: written.map((n) => n.name as string), custodyTokens: written.reduce((k, n) => k + (n.custodyTokens?.length ?? 0), 0), nodes: written, failed: [...failed, ...unwritten], rejected, refusedChildren: this.refusedChildrenOf(written) };
  }

  /** Children a projection saw and refused to write (a card value past a bound), per agent — reported, never silent. */
  private refusedChildrenOf(nodes: AgentNode[]): Array<{ smartAgent: string; reason: string }> {
    return nodes.flatMap((n) => n.facets.flatMap((f) => (f.refusedChildren ?? []).map((r) => ({ smartAgent: n.smartAgent, reason: r.reason }))));
  }

  /** Which of `nodes` the last flush wrote, which it refused for good, and which it could not write (retry). */
  private flushOutcome(nodes: AgentNode[]): { written: AgentNode[]; rejected: Array<{ smartAgent: string; error: string }>; unwritten: string[] } {
    // A whole-replacing store that kept its previous snapshot wrote none of them.
    if (this.store.snapshotNotWritten) return { written: [], rejected: [], unwritten: nodes.map((n) => n.smartAgent) };
    const rejected = [...(this.store.rejected ?? [])];
    const unwritten = (this.store.unwritten ?? []).map((u) => u.smartAgent);
    // A superseded agent's write changed nothing: it is not written (nothing derived from it is published) and not owed.
    const superseded = (this.store.superseded ?? []).map((u) => u.smartAgent);
    const out = new Set([...rejected.map((r) => r.smartAgent), ...unwritten, ...superseded]);
    return { written: nodes.filter((n) => !out.has(n.smartAgent)), rejected, unwritten };
  }

  /** `custodyNotReplaced` set ⇒ the run is NOT a success: the agents it wrote stand, the custody graph is the one before
   *  it, and the next full run (or scripts/rebuild-custody.ts) completes the replacement (fix-up 5).
   *  `snapshotNotWritten` set ⇒ the store replaces its whole content on flush (a snapshot file) and this run did not
   *  observe every agent and the custody set completely (audit R8-1, R9-3), or the snapshot holds a later block than this
   *  run's (R9-1): nothing was written and the previous snapshot stands. Offerings a run refused or could not crawl do not
   *  stop the snapshot: their previous copies are carried into it (R9-2). */
  async run(): Promise<{ count: number; registered: number; custodyTokens: number; nodes: AgentNode[]; rejected: Array<{ smartAgent: string; error: string }>; unwritten: string[]; custodyNotReplaced: string | null; snapshotNotWritten: string | null; refusedChildren: Array<{ smartAgent: string; reason: string }> }> {
    const latest = await this.client.getBlockNumber();
    await this.requirePinnedReads(latest);
    const sweep = await this.prefetchAttestations(latest);
    const acc = new Map<string, AgentNode>();
    const unread: Hex[] = [];
    for (const tld of this.cfg.tlds) await this.collect(namehash(tld), 1, Number(latest), sweep.map, sweep.complete, acc, unread);
    const nodes = [...acc.values()];
    const custodyTokens = await this.scanCustody(latest, nodes.map((n) => n.smartAgent as Address));
    const refusedChildren = this.refusedChildrenOf(nodes);
    // A node that could not be read may be an agent with custodians: the full replacement waits for a run that read them all.
    const custodyComplete = unread.length === 0 && this.lastCustodyScanComplete && (nodes.length === 0 || custodyTokens.length > 0);
    const unreadReason = unread.length ? `${unread.length} name node(s) could not be read at block ${latest} (a node, or the agent under it)` : null;
    // Every reason this run did not observe everything, known BEFORE anything is written.
    const incomplete = [
      unreadReason,
      custodyComplete || unreadReason ? null : `custody scan incomplete (${custodyTokens.length} tokens for ${nodes.length} agents)`,
    ].filter((x): x is string => x !== null);
    if (this.store.replacesWhole && incomplete.length) {
      const snapshotNotWritten = `snapshot not written: ${incomplete.join('; ')}`;
      console.warn(`[agent-indexer] ${snapshotNotWritten} — the previous snapshot stands. Fix the cause and re-run.`);
      return { count: 0, registered: 0, custodyTokens: custodyTokens.length, nodes: [], rejected: [], unwritten: [], custodyNotReplaced: null, snapshotNotWritten, refusedChildren };
    }
    if (!custodyComplete) {
      console.warn(`[agent-indexer] custody scan INCOMPLETE (${custodyTokens.length} tokens for ${nodes.length} agents) — existing custody graph PRESERVED, not replaced. Fix the RPC and re-run (scripts/rebuild-custody.ts).`);
    }
    await this.store.upsert(nodes);
    if (custodyComplete) await this.store.setCustodyTokens(custodyTokens, latest);
    await this.store.flush();
    if (this.store.snapshotNotWritten) {
      console.warn(`[agent-indexer] ${this.store.snapshotNotWritten} — the previous snapshot stands.`);
      return { count: 0, registered: 0, custodyTokens: custodyTokens.length, nodes: [], rejected: [], unwritten: [], custodyNotReplaced: null, snapshotNotWritten: this.store.snapshotNotWritten, refusedChildren };
    }
    const notReplaced = unreadReason ? `custody graph not replaced: ${unreadReason}` : (this.store.custodyNotReplaced ?? null);
    if (notReplaced) console.warn(`[agent-indexer] ${notReplaced} — existing custody graph PRESERVED. Re-run (or scripts/rebuild-custody.ts) to complete it.`);
    const { written, rejected, unwritten } = this.flushOutcome(nodes);
    return { count: written.length, registered: written.filter((n) => n.facets.some((f) => f.kind === 'registry' && f.present)).length, custodyTokens: custodyTokens.length, nodes: written, rejected, unwritten, custodyNotReplaced: notReplaced, snapshotNotWritten: null, refusedChildren };
  }
}
