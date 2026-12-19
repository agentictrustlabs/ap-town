// Pluggable A-box read store. The indexer projects ONE node per Smart Agent, carrying every available
// on-chain facet (naming, profile, registry entry, relationships, attestations, …) as SHACL-shaped data.
// The discovery API queries this; the UI renders it. Default: JSON-LD file (zero infra). Production:
// GraphDB at agentkg.io via SPARQL UPDATE.

import { writeFile, mkdir, readFile, rename, unlink, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CLASS, NS, PREDICATE, agentIri } from './ontology.js';
import { iri, lit, num, bool, term, isIriRef, IRI_MAX } from './sparql-terms.js';
import { CUSTODY_GRAPH, CUSTODY_MEMBER_CLASS, custodyMemberIri } from './custody.js';
import { redactUrl } from './errors.js';
import { clip } from '@ap-town/redact';
import { PUBLISHED_WORK_TERMS as W, SHELF_GRAPH } from '@agenticprimitives/ontology';

/** A first-class CHILD node a facet projects alongside the agent (spec 286 Offerings). It is its OWN
 *  subject (deterministic IRI), `rdf:type`d, linked from the agent via `linkPredicate`, and carries its own
 *  scalar/multivalued triples. Re-crawls converge: the store deletes an agent's existing children (by the
 *  link predicate) before re-inserting, so removed children drop out. */
export interface ProjectedChildNode {
  iri: string;
  type: string;            // rdf:type IRI
  linkPredicate: string;   // agent → child predicate IRI (also drives idempotent cleanup)
  /** Child's own props, IRI-keyed. A string[] value emits one triple per element (multivalued). */
  data: Record<string, string | number | string[]>;
}

/** One on-chain facet of an agent, ontology-shaped + SHACL-tagged. Everything keys off the SA. */
export interface ProjectedFacet {
  /** Facet source, e.g. 'naming' | 'profile' | 'registry' | 'relationship' | 'attestation' | 'offerings'. */
  kind: string;
  /** Whether this facet exists on-chain for the agent. */
  present: boolean;
  /** The SHACL NodeShape (ontology C-box) this facet conforms to, if any. */
  shapeIri: string | null;
  /** Lightweight SHACL conformance of the projected data (full engine validation is a pipeline stage). */
  conforms: boolean;
  /** Ontology-IRI-keyed facet data (the triples). */
  data: Record<string, unknown>;
  /** First-class child nodes this facet projects (own subjects, linked from the agent). Optional.
   *  DEFINED (even empty) = the read SUCCEEDED → the store refreshes/clears this agent's children under
   *  `childLink`. UNDEFINED = the read is UNKNOWN → the store preserves what is already indexed (ADR-0013:
   *  a failed read is not "zero"). */
  children?: ProjectedChildNode[];
  /** The agent → child link predicate this facet OWNS. Required alongside `children` so an empty array can
   *  still clear stale children (with no child to read the predicate off). */
  childLink?: string;
  /** If not yet implemented: the on-chain source this projector will read. */
  pending?: string;
  /** Children this read saw but refused to write (a value past a bound, a malformed entry), with why. Each keeps what is
   *  stored for it, and its siblings are written (rule 2, audit R9-2/R9-4): a named child (`iri`) keeps the node the graph
   *  holds under that IRI; `iri: null` is a child whose IRI is past the IRI bound, and every stored child the store could
   *  not have named is kept; `unidentified` is an entry that names no child at all, so no stored child of this link is
   *  deleted by this write (the valid siblings are still replaced). */
  refusedChildren?: Array<{ iri: string | null; reason: string; unidentified?: true }>;
  /** Set when the facet's read did NOT complete (a crawl that failed, an attestation sweep that did not run or could not
   *  read every chunk): `children` is then undefined and the store keeps what it holds for this facet — its child nodes,
   *  and these agent-level predicates, which only this facet writes (rule 1, audit R9). */
  keeps?: string[];
}

export interface AgentNode {
  chainId: number;
  smartAgent: string;
  name: string | null;
  node: string;
  /** The agent-kind subclass IRI (ap:PersonAgent / OrganizationAgent / ServiceAgent), decoded from the
   *  on-chain `agentKind` — null when the agent declares no kind on-chain (then it's typed only ap:Agent;
   *  we never infer kind from names/heuristics, ADR-0040). */
  kindClass?: string | null;
  /** The DERIVED class IRI (spec 346 §2.1: ap:TeamAgent / ap:WorkspaceAgent / ap:Treasury / ap:RegistryAgent …),
   *  decoded from the SA-keyed on-chain `atl:agentType` — null when undeclared. Never inferred from the suffix. */
  derivedClass?: string | null;
  facets: ProjectedFacet[];
  /** `block` is the block every chain read of this projection was made at; a write never replaces an agent indexed
   *  from a LATER block (see `SparqlGraphStore.flush`). */
  provenance: { source: string; block: number; indexedAt: string };
  /** This agent's custody-membership tokens (ADR-0040), written in the same request as the agent (targeted path). */
  custodyTokens?: string[];
}

export interface AboxStore {
  upsert(nodes: AgentNode[]): Promise<void>;
  /** Replace the custody-membership set (ADR-0040): opaque, public, on-chain-reproducible tokens written
   *  to a private named graph, never as plaintext agent→custodian edges. Full-rebuild — for the full run. `atBlock` is
   *  the block the tokens were read at: the replacement is not made over a graph that holds state from a later block. */
  setCustodyTokens(tokens: string[], atBlock: bigint | number): Promise<void>;
  /** Add custody tokens WITHOUT a full rebuild (the targeted on-create projection — must not wipe others). */
  addCustodyTokens(tokens: string[]): Promise<void>;
  flush(): Promise<void>;
  describe(): string;
  /** After `flush`: agents refused for good (retrying cannot help) and agents not written for a reason that may pass.
   *  A store that writes everything or throws leaves both absent. */
  readonly rejected?: ReadonlyArray<{ smartAgent: string; error: string }>;
  readonly unwritten?: ReadonlyArray<{ smartAgent: string; error: string }>;
  /** After `flush`: agents whose write applied nothing because the graph holds them from a LATER block. Not written
   *  and not owed — a newer projection stands, and it is the one whose results are published. */
  readonly superseded?: ReadonlyArray<{ smartAgent: string; error: string }>;
  /** After `flush`: why a requested full custody replacement was not made, or null/absent when it was (or none was asked). */
  readonly custodyNotReplaced?: string | null;
  /** True when `flush` replaces EVERYTHING the store holds (a snapshot file): a full run writes to it only when every agent
   *  and the custody set were read completely (audit R8-1, R9-3). */
  readonly replacesWhole?: boolean;
  /** After `flush` of a whole-replacing store: why the snapshot was NOT replaced (it holds a later block, it cannot be read,
   *  no observation block was given), or null when it was. */
  readonly snapshotNotWritten?: string | null;
}

/** A published work (spec 413): a public AND owner-released shelf document, written after its release verified. */
export interface PublishedWorkRecord {
  iri: string;
  /** The owner's Smart Agent address, lowercased. */
  publisher: string;
  title: string;
  releaseId: string;
  contentCommitment: string;
  sourceEndpoint: string;
  observedAt: string;
  vectorIds: string[];
}

/** What the Worker and the operator scripts need of a store beyond the projection writes: the two reads and the
 *  published-work writes. Both `SparqlGraphStore` (GraphDB) and `SqlKbStore` (SQLite / D1, spec 459) are one. */
export interface KbStore extends AboxStore {
  /** The offering descriptions the store holds for `n` now. Throws when it cannot be asked. */
  storedOfferingDescriptions(n: AgentNode): Promise<string[]>;
  putWork(work: PublishedWorkRecord): Promise<void>;
  withdrawWork(workIri: string): Promise<void>;
}

const FACET_PRED: Record<string, string> = {
  naming: `${NS.ap}hasNamingRecord`,
  profile: `${NS.ap}hasProfile`,
  registry: `${NS.ap}hasRegistryEntry`,
  relationship: PREDICATE.hasRelationship,
  attestation: PREDICATE.hasAttestation,
  offerings: `${NS.ap}hasOfferings`,
};

/** Every agent → child-node link predicate the projectors can emit (spec 286 offerings + the G1 trust
 *  fabric). These drive BOTH the idempotent child cleanup and the "don't orphan children on an agent
 *  re-projection" filter, so a new child-bearing facet is one entry here — not a second special case. */
const CHILD_LINK_PREDICATES = [PREDICATE.hasOffering, PREDICATE.hasRelationship, PREDICATE.hasAttestation] as const;

const SH_CONFORMS = 'http://www.w3.org/ns/shacl#conforms';

type JsonLdNode = Record<string, unknown>;
type StoredChild = { iri?: unknown };

/** One agent as the snapshot writes it. `prev` is the same agent in the snapshot being replaced (from a block at or before
 *  this one): what this projection could not observe is carried from it, never dropped (rules 1 and 2, audit R9).
 *  - a facet whose read did not complete (`children` undefined, `keeps` set) keeps its previous entry whole;
 *  - a refused child keeps its previous copy (by IRI; an unnameable or unidentified refusal keeps every previous child
 *    of that facet that this projection did not write), and the valid siblings are the new ones. */
function nodeToJsonLd(n: AgentNode, prev?: JsonLdNode) {
  const facetKey = (f: ProjectedFacet) => FACET_PRED[f.kind] ?? `${NS.ap}has_${f.kind}`;
  const entries: Array<[string, unknown]> = [];
  for (const f of n.facets) {
    const key = facetKey(f);
    const before = prev?.[key] as Record<string, unknown> | undefined;
    if (f.children === undefined && f.keeps) { if (before) entries.push([key, before]); continue; }
    if (!f.present) continue;
    let children: unknown[] | undefined = f.children;
    if (f.refusedChildren?.length && Array.isArray(before?.['ap:children'])) {
      const fresh = new Set((f.children ?? []).map((c) => c.iri));
      const named = new Set(f.refusedChildren.filter((r) => r.iri && !r.unidentified).map((r) => r.iri));
      const keepAll = f.refusedChildren.some((r) => !r.iri || r.unidentified);
      const kept = (before['ap:children'] as StoredChild[]).filter((c) => typeof c?.iri === 'string' && !fresh.has(c.iri) && (keepAll || named.has(c.iri)));
      children = [...(f.children ?? []), ...kept];
    }
    entries.push([key, { ...f.data, 'sh:shape': f.shapeIri, 'sh:conforms': f.conforms, ...(children?.length ? { 'ap:children': children } : {}) }]);
  }
  const present = n.facets.filter((f) => f.present);
  return {
    '@id': agentIri(n.chainId, n.smartAgent),
    '@type': [CLASS.Agent, ...(n.kindClass ? [n.kindClass] : []), ...(n.derivedClass ? [n.derivedClass] : [])],
    [PREDICATE.smartAgent]: n.smartAgent,
    [PREDICATE.name]: n.name,
    [PREDICATE.node]: n.node,
    'sh:conforms': present.every((f) => f.conforms),
    ...Object.fromEntries(entries),
    'ap:facetCoverage': n.facets.map((f) => ({ kind: f.kind, present: f.present, pending: f.pending ?? null })),
    'prov:wasDerivedFrom': n.provenance.source,
    [PREDICATE.blockNumber]: n.provenance.block,
  };
}

/** The key under which a snapshot names the block it was observed at (audit R9-1). */
export const SNAPSHOT_BLOCK = 'ap:snapshotBlock';
const LOCK_WAIT_MS = 10_000;

/** The block a snapshot was observed at: its `ap:snapshotBlock`; a snapshot written before that key existed is as new as
 *  the newest agent it holds (every agent node carries the block it was read at). */
function snapshotBlockOf(doc: Record<string, unknown>): number {
  const b = doc[SNAPSHOT_BLOCK];
  if (typeof b === 'number' && Number.isInteger(b)) return b;
  const blocks = (Array.isArray(doc['@graph']) ? doc['@graph'] : []).map((x) => (x as JsonLdNode)?.[PREDICATE.blockNumber]).filter((x): x is number => typeof x === 'number');
  return blocks.length ? Math.max(...blocks) : -1;
}

/** JSON-LD file store — the zero-infra default. Its flush replaces the whole file, so it is written only by a full run
 *  that read every agent and the custody set completely (`setCustodyTokens` gives it the run's block), and only over a
 *  snapshot observed at the same block or an earlier one (rule 1, audit R9-1). The comparison and the replacement run
 *  under an exclusive lock file, and the new file is renamed into place, so two runs cannot interleave a write. */
export class JsonLdFileStore implements AboxStore {
  readonly replacesWhole = true;
  snapshotNotWritten: string | null = null;
  private nodes = new Map<string, AgentNode>();
  private custody: string[] = [];
  private block: number | null = null;
  constructor(private path: string) {}
  async upsert(nodes: AgentNode[]) {
    for (const n of nodes) {
      this.nodes.set(n.smartAgent.toLowerCase(), n);
      if (n.custodyTokens?.length) this.custody = [...new Set([...this.custody, ...n.custodyTokens])];
    }
  }
  async setCustodyTokens(tokens: string[], atBlock: bigint | number) { this.custody = tokens; this.block = Number(atBlock); }
  async addCustodyTokens(tokens: string[]) { this.custody = [...new Set([...this.custody, ...tokens])]; }
  async flush() {
    this.snapshotNotWritten = null;
    const block = this.block;
    if (block === null) {
      this.snapshotNotWritten = 'snapshot not written: a snapshot is replaced only by a full run (no complete custody set and block were given)';
      return;
    }
    await mkdir(dirname(this.path), { recursive: true });
    const lock = `${this.path}.lock`;
    const held = await acquireLock(lock);
    if (!held) { this.snapshotNotWritten = `snapshot not written: ${lock} is held by another writer (remove it if no run is in progress)`; return; }
    try {
      let prev: Record<string, unknown> | null = null;
      try { prev = JSON.parse(await readFile(this.path, 'utf8')) as Record<string, unknown>; }
      catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          this.snapshotNotWritten = `snapshot not written: the existing snapshot cannot be read, so it cannot be compared (${clip(String((e as Error)?.message ?? e), 120)})`;
          return;
        }
      }
      const prevBlock = prev ? snapshotBlockOf(prev) : -1;
      if (prevBlock > block) {
        this.snapshotNotWritten = `snapshot not written: it holds block ${prevBlock}, after this run's ${block}`;
        return;
      }
      const prevNodes = new Map<string, JsonLdNode>();
      for (const x of Array.isArray(prev?.['@graph']) ? (prev!['@graph'] as JsonLdNode[]) : []) if (typeof x?.['@id'] === 'string') prevNodes.set(x['@id'], x);
      const doc = {
        '@context': { ap: NS.ap, apnam: NS.apnam, apreg: NS.apreg, apdisc: NS.apdisc, sh: 'http://www.w3.org/ns/shacl#', prov: 'http://www.w3.org/ns/prov#' },
        [SNAPSHOT_BLOCK]: block,
        '@graph': [...this.nodes.values()].map((n) => nodeToJsonLd(n, prevNodes.get(agentIri(n.chainId, n.smartAgent)))),
        // Custody membership (ADR-0040): opaque, reproducible tokens in a separate named graph — no agent link.
        [CUSTODY_GRAPH]: this.custody.map((t) => ({ '@id': custodyMemberIri(t as `0x${string}`), '@type': CUSTODY_MEMBER_CLASS })),
      };
      const tmp = `${this.path}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, JSON.stringify(doc, null, 2));
      await rename(tmp, this.path);
    } finally {
      await unlink(lock).catch(() => undefined);
    }
  }
  describe() { return `JSON-LD file → ${this.path}`; }
}

/** Create `path` exclusively, waiting up to LOCK_WAIT_MS for another writer to release it. False when it stays held. */
async function acquireLock(path: string): Promise<boolean> {
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try { await (await open(path, 'wx')).close(); return true; }
    catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST' || Date.now() > until) return false;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

export interface SparqlAuth {
  /** GraphDB token / bearer (Authorization: Bearer …, or X-GraphDB-Auth-Token if `gdbToken`). */
  token?: string;
  gdbToken?: string;
  /** HTTP Basic (GraphDB security): user + password. */
  user?: string;
  password?: string;
}

export { lit, iri, isIriRef };

/** Every statement ONE agent projects, built only from the term constructors (iri/lit/num/term). Throws if any
 *  value is not expressible — the caller drops that agent alone. */
function buildNodeTriples(n: AgentNode): { subject: string; triples: string[]; freshChildren: Array<[string, string]>; childNodes: Array<{ node: string; triples: string[] }>; keptChildren: string[]; keepUnnameable: boolean; keepAllOf: Set<string>; keptPredicates: string[] } {
  if (!Number.isInteger(n.chainId)) throw new Error('chainId is not an integer');
  const sIri = agentIri(n.chainId, n.smartAgent);
  const s = iri(sIri);
  const freshChildren: Array<[string, string]> = [];
  const childNodes: Array<{ node: string; triples: string[] }> = [];
  const keptChildren: string[] = [];
  let keepUnnameable = false;
  const keepAllOf = new Set<string>();
  // An unobserved facet's agent-level predicates stay as indexed (rule 1): its read did not complete.
  const keptPredicates = n.facets.filter((f) => f.children === undefined && f.keeps?.length).flatMap((f) => f.keeps!.map((p) => iri(p)));
  const t = [`${s} a ${iri(CLASS.Agent)} .`, `${s} ${iri(PREDICATE.smartAgent)} ${lit(n.smartAgent)} .`];
  if (n.kindClass) t.push(`${s} a ${iri(n.kindClass)} .`); // agent-kind subclass, when declared on-chain
  if (n.derivedClass) t.push(`${s} a ${iri(n.derivedClass)} .`); // derived type (spec 346), when declared on-chain
  if (n.name) t.push(`${s} ${iri(PREDICATE.name)} ${lit(n.name)} .`);
  t.push(`${s} ${iri(PREDICATE.node)} ${lit(n.node)} .`);
  t.push(`${s} ${iri(PREDICATE.blockNumber)} ${num(n.provenance.block)} .`);
  // G7 — the aggregate `sh:conforms` the discovery matcher's `requireShaclConforms` mandate filters on.
  t.push(`${s} ${iri(SH_CONFORMS)} ${bool(n.facets.filter((f) => f.present).every((f) => f.conforms))} .`);
  for (const f of n.facets.filter((x) => x.present)) {
    // Arrays are multivalued: one triple per element. A key that is not a full IRI (`startsWith('http')`) is a CURIE
    // the projectors do not emit as data and is skipped; a value that is neither string, number nor IRI ref is skipped.
    for (const [k, v] of Object.entries(f.data)) {
      if (!k.startsWith('http')) continue;
      for (const item of Array.isArray(v) ? v : [v]) {
        if (typeof item === 'number' || typeof item === 'string' || isIriRef(item)) t.push(`${s} ${iri(k)} ${term(item)} .`);
      }
    }
    // First-class child nodes: own subject, typed, linked from the agent. A defined `children` array (even empty)
    // marks a SUCCESSFUL read → that link predicate is refreshed; `undefined` is "unknown" and preserves (ADR-0013).
    if (Array.isArray(f.children)) {
      for (const r of f.refusedChildren ?? []) {
        if (r.unidentified) { if (f.childLink) keepAllOf.add(f.childLink); }
        else if (r.iri) keptChildren.push(iri(r.iri));
        else keepUnnameable = true;
      }
      for (const c of f.children) freshChildren.push([c.linkPredicate, s]);
      if (f.childLink) freshChildren.push([f.childLink, s]);
      for (const c of f.children) {
        const ci = iri(c.iri);
        // This agent's link and its own `ofAgent` belong to the agent; the child's facts belong to the child, which can
        // be SHARED (a relationship edge has two endpoints) and so carries its own block stamp (fix-up 3).
        t.push(`${s} ${iri(c.linkPredicate)} ${ci} .`, `${ci} ${iri(PREDICATE.ofAgent)} ${s} .`);
        const ct = [`${ci} a ${iri(c.type)} .`, `${ci} ${iri(PREDICATE.blockNumber)} ${num(n.provenance.block)} .`];
        for (const [k, v] of Object.entries(c.data)) {
          if (!k.startsWith('http')) continue;
          for (const item of Array.isArray(v) ? v : [v]) ct.push(`${ci} ${iri(k)} ${term(item)} .`);
        }
        childNodes.push({ node: ci, triples: ct });
      }
    }
  }
  return { subject: s, triples: t, freshChildren, childNodes, keptChildren, keepUnnameable, keepAllOf, keptPredicates };
}

/** The repository a GraphDB / RDF4J `…/statements` update URL belongs to, or null when the URL's PATH does not end in
 *  `/statements`. A convenience for an operator script that lists the KB; the store itself derives nothing — its
 *  read-back endpoint is configured (`GRAPHDB_QUERY_URL`) or absent. */
export function repositoryEndpoint(statementsUrl: string): string | null {
  let u: URL;
  try { u = new URL(statementsUrl); } catch { return null; }
  if (!/\/statements\/?$/.test(u.pathname)) return null;
  u.pathname = u.pathname.replace(/\/statements\/?$/, '');
  return u.toString();
}

/** GraphDB / SPARQL 1.1 Update store (agentkg.io). Enabled when GRAPHDB_URL is set. Idempotent: each
 *  agent's subject is DELETEd then re-INSERTed so re-runs converge (no duplicate triples). */
export class SparqlGraphStore implements KbStore {
  private pending: AgentNode[] = [];
  private custody: string[] | null = null;
  private custodyBlock = 0n;
  private custodyInsert: string[] = [];
  /** Agents the last flush refused deterministically (a value not expressible as a SPARQL term, or GraphDB answered
   *  400 to the agent's update), with why. Retrying cannot help. */
  rejected: Array<{ smartAgent: string; error: string }> = [];
  /** Agents the last flush could not write for a reason that may pass (transport, 5xx, auth) — the caller retries. */
  unwritten: Array<{ smartAgent: string; error: string }> = [];
  /** Agents the last flush found already held from a later block: the guarded update changed nothing (see `flush`). */
  superseded: Array<{ smartAgent: string; error: string }> = [];
  /** Where the read-back after each agent's write is asked: CONFIGURED (`GRAPHDB_QUERY_URL`), never derived from the
   *  update URL. Absent, a write is judged by its HTTP result alone (a guarded write overtaken by a later block is then
   *  not detected, which is how the store behaved before the guard was read back). */
  private queryEndpoint: string | null;
  /** After `flush`: why a requested full custody replacement was NOT made or not confirmed — an agent of the same flush
   *  was not written or is held from a later block, the graph holds state from a block after the tokens', or the
   *  replacement request itself failed — or null when it was made (or none was asked). The agents a flush wrote stay
   *  written either way; the next full run (or rebuild-custody) makes the replacement. A caller must not report a run
   *  with this set as a success. */
  custodyNotReplaced: string | null = null;
  constructor(private endpoint: string, private auth: SparqlAuth = {}, queryEndpoint?: string) {
    this.queryEndpoint = queryEndpoint?.trim() ? queryEndpoint.trim() : null;
  }
  async upsert(nodes: AgentNode[]) { this.pending.push(...nodes); }
  async setCustodyTokens(tokens: string[], atBlock: bigint | number) { this.custody = tokens; this.custodyBlock = BigInt(atBlock); }
  async addCustodyTokens(tokens: string[]) { this.custodyInsert.push(...tokens); }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'content-type': 'application/sparql-update' };
    if (this.auth.gdbToken) h['X-GraphDB-Auth-Token'] = this.auth.gdbToken;
    else if (this.auth.token) h.authorization = `Bearer ${this.auth.token}`;
    else if (this.auth.user) h.authorization = `Basic ${Buffer.from(`${this.auth.user}:${this.auth.password ?? ''}`).toString('base64')}`;
    return h;
  }

  async flush() {
    this.rejected = [];
    this.unwritten = [];
    this.superseded = [];
    this.custodyNotReplaced = null;
    if (this.pending.length) {
      // ONE agent per update request (audit P9-4, isolated at the write boundary): building an agent's statements
      // can throw (a value that cannot be a SPARQL term) and GraphDB can refuse an agent's update; either drops THAT
      // agent alone, never its neighbours. A refusal of the update itself (HTTP 400) is deterministic and reported in
      // `rejected`; any other failure (transport, 5xx, auth) is reported in `unwritten` for the caller to retry.
      // Nothing of a rejected or unwritten agent is deleted, so what is already indexed for it stays.
      const keepLinks = CHILD_LINK_PREDICATES.map((p) => `?p != ${iri(p)}`).join(' && ');
      for (const n of this.pending) {
        const sa = String(n.smartAgent);
        let stmts: string[];
        try {
          const built = buildNodeTriples(n);
          const s = built.subject;
          // Every statement of this agent's request runs only if the graph does not already hold this agent from a
          // LATER block (audit P9-4, fix-up 2): two watcher ticks can overlap and an older projection can land last.
          // The request is one GraphDB transaction, and the only statement that removes the block stamp is (b), which
          // runs only when the stamp passed — so the request applies whole or not at all. An equal block is the same
          // chain state (reads are pinned to it), so either write is right.
          const fresh = `FILTER NOT EXISTS { ${s} ${iri(PREDICATE.blockNumber)} ?seen FILTER(?seen > ${num(n.provenance.block)}) }`;
          // The same rule for a child node, which another agent may also write (a relationship edge is shared by its two
          // endpoints): the child's facts are replaced only by a write from the same or a later block (fix-up 3).
          const childFresh = (c: string) => `FILTER NOT EXISTS { ${c} ${iri(PREDICATE.blockNumber)} ?cseen FILTER(?cseen > ${num(n.provenance.block)}) }`;
          stmts = [];
          // (a) Per child-link predicate whose read SUCCEEDED for this agent: clear its OLD child nodes (reachable via
          //     the link, while it still exists) + the links; both re-inserted below. A failed read (children
          //     undefined) keeps the agent's existing children (a failed read is "unknown", not "zero" — ADR-0013;
          //     the indexer Worker cannot fetch a same-account host, so its crawl fails and MUST preserve the
          //     CLI-populated offerings). A relationship edge node is SHARED by both endpoints: each endpoint owns only
          //     its own `ofAgent` on it, so the other endpoint's `ofAgent` is never deleted here (fix-up 2).
          //     A child the read refused (a value past a bound) keeps its node and link as indexed (fix-up 7).
          //     A refused child whose IRI cannot be expressed (`iri: null`) cannot be named either: every child node this
          //     store could not have named (an IRI past the bound) is then left as it is (audit R8-2).
          const kept = (built.keptChildren.length ? ` FILTER(?c NOT IN (${built.keptChildren.join(', ')}))` : '')
            + (built.keepUnnameable ? ` FILTER(STRLEN(STR(?c)) <= ${IRI_MAX})` : '');
          //     A refused entry that names no child at all (audit R9) keeps every stored child of its link: nothing of that
          //     link is deleted, the valid siblings are replaced below.
          for (const link of new Set(built.freshChildren.map(([l]) => l))) {
            if (built.keepAllOf.has(link)) continue;
            const lp = iri(link);
            stmts.push(`DELETE { ?c ?p ?o } WHERE { ${s} ${lp} ?c . ?c ?p ?o FILTER(?p != ${iri(PREDICATE.ofAgent)} || ?o = ${s})${kept} ${fresh} ${childFresh('?c')} }`);
            stmts.push(`DELETE { ${s} ${lp} ?c } WHERE { ${s} ${lp} ?c${kept} ${fresh} ${childFresh('?c')} }`);
          }
          //     Each child this projection writes: its previous facts go first, whichever agent wrote them (every
          //     endpoint's `ofAgent` stays), so a shared node never holds two versions of one fact.
          for (const c of built.childNodes) {
            stmts.push(`DELETE { ${c.node} ?p ?o } WHERE { ${c.node} ?p ?o FILTER(?p != ${iri(PREDICATE.ofAgent)}) ${fresh} ${childFresh(c.node)} }`);
          }
          // (b) Idempotent reset of the agent's OWN triples — PRESERVING every child link so a failed/absent read never
          //     orphans previously-indexed children (fresh ones were already cleared in (a)).
          //     An unobserved facet's own agent-level predicates are kept as well (rule 1, audit R9).
          const keptPreds = built.keptPredicates.length ? ` && ?p NOT IN (${built.keptPredicates.join(', ')})` : '';
          stmts.push(`DELETE { ${s} ?p ?o } WHERE { ${s} ?p ?o FILTER(${keepLinks}${keptPreds}) ${fresh} }`);
          // (c) The agent, and its custody tokens in the same request: an agent that is not written leaves no tokens,
          //     and there is no later custody write that can fail after the agents stand (fix-up 2).
          const custody = (n.custodyTokens ?? []).map((t) => `${iri(custodyMemberIri(t as `0x${string}`))} a ${iri(CUSTODY_MEMBER_CLASS)} .`);
          const graphPart = custody.length ? `\nGRAPH ${iri(CUSTODY_GRAPH)} {\n${custody.join('\n')}\n}` : '';
          stmts.push(`INSERT {\n${built.triples.join('\n')}${graphPart}\n} WHERE { ${fresh} }`);
          for (const c of built.childNodes) stmts.push(`INSERT {\n${c.triples.join('\n')}\n} WHERE { ${fresh} ${childFresh(c.node)} }`);
        } catch (e) {
          const error = clip(String((e as Error)?.message ?? e), 200);
          this.rejected.push({ smartAgent: sa, error });
          console.log('[store] rejected one agent, batch continues:', sa.slice(0, 64), error);
          continue;
        }
        let res: Response;
        try { res = await fetch(this.endpoint, { method: 'POST', headers: this.headers(), body: stmts.join(';\n') }); }
        catch (e) { this.unwritten.push({ smartAgent: sa, error: clip(String((e as Error)?.message ?? e), 200) }); continue; }
        if (res.ok) {
          // A guarded update that matched nothing answers 2xx like one that applied (audit P9-4, fix-up 3), so whether
          // THIS projection is what the graph holds is read back: the agent's stamp must be this projection's block.
          // A later stamp means the update changed nothing (or was overtaken) — the agent is neither written nor owed,
          // and nothing derived from this projection (passages, counts) may be published. A read-back that cannot be
          // made leaves the outcome unknown, which is retried like any write that may not have landed. With no query
          // endpoint configured the 2xx is the outcome.
          if (!this.queryEndpoint) continue;
          let current: boolean;
          try { current = await this.holdsBlock(n); }
          catch (e) { this.unwritten.push({ smartAgent: sa, error: `write not confirmed: ${clip(String((e as Error)?.message ?? e), 160)}` }); continue; }
          if (!current) this.superseded.push({ smartAgent: sa, error: `the graph holds this agent from a block after ${n.provenance.block}` });
          continue;
        }
        const error = `SPARQL update failed: ${res.status} ${clip(await res.text().catch(() => ''), 200)}`;
        (res.status === 400 ? this.rejected : this.unwritten).push({ smartAgent: sa, error });
        console.log('[store] one agent not written, batch continues:', sa.slice(0, 64), error);
      }
      this.pending = [];
    }
    const notWritten = this.unwritten.length + this.rejected.length;
    if (this.custody !== null && (notWritten || this.superseded.length)) {
      // The full replacement belongs to the agents of this run; it is not made past an agent that was not written
      // (audit P9-4, fix-up 4), nor over an agent the graph already holds from a later block (fix-up 5): the tokens
      // were read at this run's block, and the graph's agents and its custody set must not come from two blocks.
      this.custodyNotReplaced = notWritten
        ? `custody graph not replaced: ${notWritten} agent(s) of this run were not written`
        : `custody graph not replaced: ${this.superseded.length} agent(s) are held from a block after this run's ${this.custodyBlock}`;
      console.log(`[store] ${this.custodyNotReplaced}`);
      this.custody = null;
    }
    if (this.custody !== null) {
      const tokens = this.custody;
      const block = this.custodyBlock;
      this.custody = null;
      this.custodyNotReplaced = await this.replaceCustody(tokens, block);
      if (this.custodyNotReplaced) console.log(`[store] ${this.custodyNotReplaced}`);
    }
    if (this.custodyInsert.length) {
      // Targeted projection: ADD this agent's tokens without dropping the graph (don't disturb others).
      const cm = this.custodyInsert.map((t) => `${iri(custodyMemberIri(t as `0x${string}`))} a ${iri(CUSTODY_MEMBER_CLASS)} .`).join('\n');
      const res = await fetch(this.endpoint, { method: 'POST', headers: this.headers(), body: `INSERT DATA { GRAPH ${iri(CUSTODY_GRAPH)} {\n${cm}\n} }` });
      if (!res.ok) throw new Error(`SPARQL update failed: ${res.status} ${await res.text().catch(() => '')}`);
      this.custodyInsert = [];
    }
  }
  /**
   * Full rebuild of the opaque custody-membership graph (ADR-0040) from tokens read at `block`: every old member goes
   * and the new set goes in, so revoked custodians drop out. Tokens are public + on-chain-reproducible; no
   * agent→custodian edge is stored. Both statements run only while NO node of the graph carries a block stamp after
   * `block` (fix-up 5) — a later projection's custody is never replaced by an older read — and they are one request, so
   * they apply together or not at all. Returns null when the replacement is confirmed, otherwise why it is not: a
   * failed request leaves the agents this flush wrote standing and the custody graph as it was, and it is REPORTED for
   * the next full run to complete, never thrown past the agents' outcome.
   */
  private async replaceCustody(tokens: string[], block: bigint): Promise<string | null> {
    const newer = `?n ${iri(PREDICATE.blockNumber)} ?b FILTER(?b > ${num(Number(block))})`;
    const cm = tokens.map((t) => `${iri(custodyMemberIri(t as `0x${string}`))} a ${iri(CUSTODY_MEMBER_CLASS)} .`).join('\n');
    const body = [
      `DELETE { GRAPH ${iri(CUSTODY_GRAPH)} { ?m ?p ?o } } WHERE { GRAPH ${iri(CUSTODY_GRAPH)} { ?m ?p ?o } FILTER NOT EXISTS { ${newer} } }`,
      ...(tokens.length ? [`INSERT { GRAPH ${iri(CUSTODY_GRAPH)} {\n${cm}\n} } WHERE { FILTER NOT EXISTS { ${newer} } }`] : []),
    ].join(';\n');
    let res: Response;
    try { res = await fetch(this.endpoint, { method: 'POST', headers: this.headers(), body }); }
    catch (e) { return `custody graph not replaced: the replacement request failed (${clip(String((e as Error)?.message ?? e), 160)})`; }
    if (!res.ok) return `custody graph not replaced: the replacement request failed: ${res.status} ${clip(await res.text().catch(() => ''), 160)}`;
    // A guarded update that matched nothing answers 2xx like one that applied: whether it applied is read back.
    if (!this.queryEndpoint) return null; // no read-back configured: the 2xx is the outcome
    let later: boolean;
    try {
      const ask = await fetch(this.queryEndpoint, { method: 'POST', headers: { ...this.headers(), 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: `ASK { ${newer} }` });
      if (!ask.ok) throw new Error(`SPARQL query failed: ${ask.status}`);
      const v = ((await ask.json().catch(() => null)) as { boolean?: unknown } | null)?.boolean;
      if (typeof v !== 'boolean') throw new Error('SPARQL ASK answered no boolean');
      later = v;
    } catch (e) { return `custody graph replacement not confirmed: ${clip(String((e as Error)?.message ?? e), 160)}`; }
    return later ? `custody graph not replaced: the graph holds state from a block after ${block}` : null;
  }
  /** Does the graph hold `n` stamped with the block of this projection (its own write, or an equal-block one)? */
  private async holdsBlock(n: AgentNode): Promise<boolean> {
    if (!this.queryEndpoint) throw new Error('no query endpoint is configured to confirm the write');
    const q = `ASK { ${iri(agentIri(n.chainId, n.smartAgent))} ${iri(PREDICATE.blockNumber)} ${num(n.provenance.block)} }`;
    const res = await fetch(this.queryEndpoint, { method: 'POST', headers: { ...this.headers(), 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: q });
    if (!res.ok) throw new Error(`SPARQL query failed: ${res.status}`);
    const body = (await res.json().catch(() => null)) as { boolean?: unknown } | null;
    if (typeof body?.boolean !== 'boolean') throw new Error('SPARQL ASK answered no boolean');
    return body.boolean;
  }
  /** The offering descriptions the graph holds for `n` now — after a write that kept refused or unobserved offerings, the
   *  valid new ones and the retained stored copies together (rule 2, audit R9-4). Throws when it cannot be asked. */
  async storedOfferingDescriptions(n: AgentNode): Promise<string[]> {
    if (!this.queryEndpoint) throw new Error('no query endpoint is configured to read the stored offerings');
    const q = `SELECT ?d WHERE { ${iri(agentIri(n.chainId, n.smartAgent))} ${iri(PREDICATE.hasOffering)} ?c . ?c ${iri(PREDICATE.offeringDescription)} ?d }`;
    const res = await fetch(this.queryEndpoint, { method: 'POST', headers: { ...this.headers(), 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: q });
    if (!res.ok) throw new Error(`SPARQL query failed: ${res.status}`);
    const body = (await res.json().catch(() => null)) as { results?: { bindings?: Array<{ d?: { value?: unknown } }> } } | null;
    const rows = body?.results?.bindings;
    if (!Array.isArray(rows)) throw new Error('SPARQL SELECT answered no bindings');
    return rows.map((r) => r.d?.value).filter((v): v is string => typeof v === 'string');
  }
  /** Spec 413 — one raw SPARQL 1.1 update (the shelf projector's graph writes), with the store's own credentials. */
  async update(stmt: string): Promise<void> {
    const res = await fetch(this.endpoint, { method: 'POST', headers: this.headers(), body: stmt });
    if (!res.ok) throw new Error(`SPARQL update failed: ${res.status} ${await res.text().catch(() => '')}`);
  }
  /** Spec 413 — a published work, in the shelf graph: its previous statements go and the new ones go in, one request. */
  async putWork(w: PublishedWorkRecord): Promise<void> {
    const work = iri(w.iri);
    await this.update([
      `DELETE WHERE { GRAPH ${iri(SHELF_GRAPH)} { ${work} ?p ?o } }`,
      `INSERT DATA { GRAPH ${iri(SHELF_GRAPH)} {\n${work} a ${iri(W.PublishedWork)} ;\n  ${iri(W.publisher)} ${lit(w.publisher)} ;\n  ${iri(W.title)} ${lit(w.title)} ;\n  ${iri(W.releaseId)} ${lit(w.releaseId)} ;\n  ${iri(W.contentCommitment)} ${lit(w.contentCommitment)} ;\n  ${iri(W.sourceEndpoint)} ${lit(w.sourceEndpoint)} ;\n  ${iri(W.observedAt)} ${lit(w.observedAt)}${w.vectorIds.map((id) => ` ;\n  ${iri(W.vectorId)} ${lit(id)}`).join('')} .\n} }`,
    ].join(';\n'));
  }
  async withdrawWork(workIri: string): Promise<void> {
    await this.update(`DELETE WHERE { GRAPH ${iri(SHELF_GRAPH)} { ${iri(workIri)} ?p ?o } }`);
  }
  describe() { return `SPARQL/GraphDB → ${redactUrl(this.endpoint)}${this.auth.user || this.auth.token || this.auth.gdbToken ? ' (authed)' : ' (no auth)'}${this.queryEndpoint ? '' : ' (no read-back: GRAPHDB_QUERY_URL unset)'}`; }
}
