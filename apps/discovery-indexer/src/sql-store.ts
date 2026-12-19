// The public index on SQLite (spec 459) — the A-box store with no graph database. The same `AboxStore` contract
// as `SparqlGraphStore`, and the same write rules, expressed as one transaction per agent:
//
//   - a write never replaces an agent held from a LATER block (the guard row fails and the whole batch rolls back);
//   - a child node shared by two agents (a relationship edge) is replaced only by a write from the same or a later block;
//   - a facet whose read did not complete keeps its children and its own agent-level predicates (ADR-0013: a failed
//     read is "unknown", not "zero"); a refused child keeps what is stored for it, and its siblings are written;
//   - an agent's custody tokens are written in the same transaction as the agent.
//
// Every value is a bound parameter or an element of a JSON parameter — nothing that crossed the network is ever SQL
// text. The values are still held to the IRI grammar and the scalar types the graph store accepts, so one projection
// is accepted or refused identically by both stores.
import {
  AGENT_COLUMNS, AGENT_INTEGER_COLUMNS, KIND_CLASSES, RDF_TYPE, SEARCH_COLUMNS, SH_CONFORMS, P,
  rows, type FactKind, type SqlClient, type SqlStatement, type SqlValue,
} from '@ap-town/kb';
import { clip } from '@ap-town/redact';
import { PUBLISHED_WORK_TERMS as W } from '@agenticprimitives/ontology';
import { CLASS, PREDICATE, agentIri } from './ontology.js';
import { iri, num, isIriRef, IRI_MAX } from './sparql-terms.js';
import type { AgentNode, KbStore, PublishedWorkRecord } from './store.js';

type Fact = [p: string, seq: number, o: string, kind: FactKind];

/** A facet-data value as a stored fact value. Throws on anything the graph store would also refuse. */
function value(v: unknown): [o: string, kind: FactKind] {
  if (typeof v === 'string') return [v, 'lit'];
  if (typeof v === 'number') { num(v); return [String(v), 'num']; }
  if (typeof v === 'boolean') return [v ? 'true' : 'false', 'bool'];
  if (isIriRef(v)) { iri(v['@id']); return [v['@id'], 'iri']; }
  throw new Error(`unsupported facet value of type ${v === null ? 'null' : typeof v}`);
}

/** The facts of one subject, deduplicated (a graph holds a statement once) and numbered per predicate. */
class FactSet {
  private byP = new Map<string, Array<[string, FactKind]>>();
  add(p: string, v: unknown): void {
    iri(p);
    const [o, kind] = value(v);
    const list = this.byP.get(p) ?? [];
    if (!list.some(([o2, k2]) => o2 === o && k2 === kind)) list.push([o, kind]);
    this.byP.set(p, list);
  }
  /** `offset` moves the numbering of the named predicates past what the store keeps for them. */
  rows(offsetFor?: Set<string>): Fact[] {
    const out: Fact[] = [];
    for (const [p, list] of this.byP) list.forEach(([o, kind], i) => out.push([p, (offsetFor?.has(p) ? KEPT_SEQ_BASE : 0) + i, o, kind]));
    return out;
  }
}
/** A predicate the store KEEPS (its facet was not observed) and another facet of the same projection also writes:
 *  the new values are numbered from here, after the kept ones, so both stand — as two statements do in a graph. */
const KEPT_SEQ_BASE = 1_000_000;

interface BuiltAgent {
  subject: string;
  facts: Fact[];
  keptPredicates: string[];
  /** link predicate → refreshed by this projection (its facet's read succeeded). */
  refreshedLinks: Set<string>;
  keepAllOf: Set<string>;
  keptChildren: string[];
  keepUnnameable: boolean;
  children: Array<{ iri: string; type: string; link: string; facts: Fact[] }>;
}

/** Everything ONE agent projects. Throws if any value is not expressible — the caller drops that agent alone. */
function buildAgent(n: AgentNode): BuiltAgent {
  if (!Number.isInteger(n.chainId)) throw new Error('chainId is not an integer');
  num(n.provenance.block);
  const subject = agentIri(n.chainId, n.smartAgent);
  iri(subject);
  const own = new FactSet();
  own.add(RDF_TYPE, { '@id': CLASS.Agent });
  if (n.kindClass) own.add(RDF_TYPE, { '@id': n.kindClass });
  if (n.derivedClass) own.add(RDF_TYPE, { '@id': n.derivedClass });
  if (typeof n.smartAgent !== 'string') throw new Error('smartAgent is not a string');
  own.add(PREDICATE.smartAgent, n.smartAgent);
  if (n.name) own.add(PREDICATE.name, n.name);
  if (typeof n.node !== 'string') throw new Error('node is not a string');
  own.add(PREDICATE.node, n.node);
  own.add(PREDICATE.blockNumber, n.provenance.block);
  own.add(SH_CONFORMS, n.facets.filter((f) => f.present).every((f) => f.conforms));

  const keptPredicates = n.facets.filter((f) => f.children === undefined && f.keeps?.length).flatMap((f) => f.keeps!.map((p) => { iri(p); return p; }));
  const refreshedLinks = new Set<string>();
  const keepAllOf = new Set<string>();
  const keptChildren: string[] = [];
  let keepUnnameable = false;
  const childByIri = new Map<string, { iri: string; type: string; link: string; set: FactSet }>();

  for (const f of n.facets.filter((x) => x.present)) {
    // A key that is not a full IRI is a CURIE the projectors do not emit as data; a value that is neither string,
    // number nor IRI reference is skipped — exactly what the graph store writes for an agent's own facts.
    for (const [k, v] of Object.entries(f.data)) {
      if (!k.startsWith('http')) continue;
      for (const item of Array.isArray(v) ? v : [v]) {
        if (typeof item === 'number' || typeof item === 'string' || isIriRef(item)) own.add(k, item);
      }
    }
    if (!Array.isArray(f.children)) continue;
    for (const r of f.refusedChildren ?? []) {
      if (r.unidentified) { if (f.childLink) keepAllOf.add(f.childLink); }
      else if (r.iri) { iri(r.iri); keptChildren.push(r.iri); }
      else keepUnnameable = true;
    }
    if (f.childLink) { iri(f.childLink); refreshedLinks.add(f.childLink); }
    for (const c of f.children) {
      iri(c.iri); iri(c.type); iri(c.linkPredicate);
      refreshedLinks.add(c.linkPredicate);
      const cur = childByIri.get(c.iri) ?? { iri: c.iri, type: c.type, link: c.linkPredicate, set: new FactSet() };
      for (const [k, v] of Object.entries(c.data)) {
        if (!k.startsWith('http')) continue;
        for (const item of Array.isArray(v) ? v : [v]) cur.set.add(k, item);
      }
      childByIri.set(c.iri, cur);
    }
  }
  return {
    subject,
    facts: own.rows(new Set(keptPredicates)),
    keptPredicates,
    refreshedLinks,
    keepAllOf,
    keptChildren,
    keepUnnameable,
    children: [...childByIri.values()].map((c) => ({ iri: c.iri, type: c.type, link: c.link, facts: c.set.rows() })),
  };
}

/** JSON parameters are split so no one string nears D1's 2 MB value bound. */
const JSON_CHUNK_CHARS = 400_000;
function chunks<T>(items: T[]): string[] {
  const out: string[] = [];
  let cur: T[] = [];
  let size = 2;
  for (const it of items) {
    const len = JSON.stringify(it).length + 1;
    if (cur.length && size + len > JSON_CHUNK_CHARS) { out.push(JSON.stringify(cur)); cur = []; size = 2; }
    cur.push(it); size += len;
  }
  if (cur.length) out.push(JSON.stringify(cur));
  return out;
}

const LATER_CHILD = (ref: string) => `NOT EXISTS (SELECT 1 FROM children c WHERE c.iri = ${ref} AND c.block > CAST(?2 AS INTEGER))`;
const J = (i: number) => `json_extract(j.value, '$[${i}]')`;

/** The one statement that rebuilds an agent's row from its facts, in the transaction that wrote them. */
function projectionStatement(subject: string, sa: string, block: number): SqlStatement {
  const params: SqlValue[] = [subject, sa, block];
  const bind = (v: SqlValue) => { params.push(v); return `?${params.length}`; };
  const first = (p: string) => `(SELECT o FROM facts WHERE s = ?1 AND p = ${bind(p)} ORDER BY seq LIMIT 1)`;
  const cols: string[] = [];
  const exprs: string[] = [];
  for (const [col, p] of Object.entries(AGENT_COLUMNS)) { cols.push(col); exprs.push(first(p)); }
  for (const [col, p] of Object.entries(AGENT_INTEGER_COLUMNS)) { cols.push(col); exprs.push(`CAST(${first(p)} AS INTEGER)`); }
  cols.push('kind');
  exprs.push(`(SELECT o FROM facts WHERE s = ?1 AND p = ${bind(RDF_TYPE)} AND o IN (${KIND_CLASSES.map((k) => bind(k)).join(', ')}) ORDER BY seq LIMIT 1)`);
  return {
    sql: `INSERT OR REPLACE INTO agents (iri, sa, block, ${cols.join(', ')}) SELECT ?1, ?2, CAST(?3 AS INTEGER), ${exprs.join(', ')}`,
    params,
  };
}
const SEARCH_TEXT_SQL = `UPDATE agents SET search_text = lower(${SEARCH_COLUMNS.map((c) => `coalesce(${c}, '')`).join(` || char(10) || `)}) WHERE iri = ?1`;

/** Every statement of one agent's write, in order. Exported for its tests. */
export function agentStatements(n: AgentNode): SqlStatement[] {
  const b = buildAgent(n);
  const S = b.subject;
  const B = n.provenance.block;
  const out: SqlStatement[] = [
    // The guard: held from a later block ⇒ this row fails the check and nothing below applies.
    { sql: `INSERT INTO kb_guard (ok) SELECT 0 WHERE EXISTS (SELECT 1 FROM agents WHERE iri = ?1 AND block > CAST(?2 AS INTEGER))`, params: [S, B] },
  ];
  // (a) Per link whose read SUCCEEDED: the agent's old children under it go (facts, node, link) — except a child
  //     the read refused, an unnameable one when a refusal could not be named, and a child held from a later block.
  const kept = JSON.stringify(b.keptChildren);
  const nameable = b.keepUnnameable ? ` AND length(child) <= ${IRI_MAX}` : '';
  for (const link of b.refreshedLinks) {
    if (b.keepAllOf.has(link)) continue;
    const mine = `SELECT child FROM links WHERE agent = ?1 AND link = ?3 AND child NOT IN (SELECT value FROM json_each(?4))${nameable}`;
    out.push(
      { sql: `DELETE FROM facts WHERE s IN (${mine}) AND ${LATER_CHILD('facts.s')}`, params: [S, B, link, kept] },
      { sql: `DELETE FROM children WHERE iri IN (${mine}) AND block <= CAST(?2 AS INTEGER)`, params: [S, B, link, kept] },
      { sql: `DELETE FROM links WHERE agent = ?1 AND link = ?3 AND child NOT IN (SELECT value FROM json_each(?4))${nameable} AND ${LATER_CHILD('links.child')}`, params: [S, B, link, kept] },
    );
  }
  // Each child this projection writes: its previous facts go first whichever agent wrote them, then the new ones,
  // both only while the store does not hold the child from a later block.
  if (b.children.length) {
    for (const ids of chunks(b.children.map((c) => c.iri))) {
      out.push({ sql: `DELETE FROM facts WHERE s IN (SELECT value FROM json_each(?3)) AND ${LATER_CHILD('facts.s')}`, params: [S, B, ids] });
    }
    for (const part of chunks(b.children.flatMap((c) => c.facts.map((f) => [c.iri, ...f])))) {
      out.push({ sql: `INSERT INTO facts (s, p, seq, o, kind) SELECT ${J(0)}, ${J(1)}, ${J(2)}, ${J(3)}, ${J(4)} FROM json_each(?3) j WHERE ${LATER_CHILD(J(0))}`, params: [S, B, part] });
    }
    for (const part of chunks(b.children.map((c) => [c.iri, c.type, c.link]))) {
      out.push(
        { sql: `INSERT INTO children (iri, type, block) SELECT ${J(0)}, ${J(1)}, CAST(?2 AS INTEGER) FROM json_each(?3) j WHERE true ON CONFLICT (iri) DO UPDATE SET type = excluded.type, block = excluded.block WHERE excluded.block >= children.block`, params: [S, B, part] },
        { sql: `INSERT OR IGNORE INTO links (agent, link, child) SELECT ?1, ${J(2)}, ${J(0)} FROM json_each(?3) j`, params: [S, B, part] },
      );
    }
  }
  // (b) The agent's own facts: replaced, except the predicates of a facet whose read did not complete.
  out.push({ sql: `DELETE FROM facts WHERE s = ?1 AND p NOT IN (SELECT value FROM json_each(?2))`, params: [S, JSON.stringify(b.keptPredicates)] });
  for (const part of chunks(b.facts)) {
    out.push({ sql: `INSERT INTO facts (s, p, seq, o, kind) SELECT ?1, ${J(0)}, ${J(1)}, ${J(2)}, ${J(3)} FROM json_each(?2) j`, params: [S, part] });
  }
  // (c) The row every list and search reads, rebuilt from the facts just written; and the agent's custody tokens.
  out.push(projectionStatement(S, String(n.smartAgent).toLowerCase(), B), { sql: SEARCH_TEXT_SQL, params: [S] });
  for (const part of chunks(n.custodyTokens ?? [])) out.push({ sql: `INSERT OR IGNORE INTO custody_tokens (token) SELECT value FROM json_each(?1)`, params: [part] });
  return out;
}

/** A failure the same write would meet again (a value the database refuses) — reported, never retried. */
const DETERMINISTIC = /constraint|too ?big|too large|malformed|syntax error|datatype mismatch|SQLITE_ERROR/i;

export class SqlKbStore implements KbStore {
  private pending: AgentNode[] = [];
  private custody: string[] | null = null;
  private custodyBlock = 0n;
  private custodyInsert: string[] = [];
  rejected: Array<{ smartAgent: string; error: string }> = [];
  unwritten: Array<{ smartAgent: string; error: string }> = [];
  superseded: Array<{ smartAgent: string; error: string }> = [];
  custodyNotReplaced: string | null = null;
  constructor(private db: SqlClient) {}

  async upsert(nodes: AgentNode[]) { this.pending.push(...nodes); }
  async setCustodyTokens(tokens: string[], atBlock: bigint | number) { this.custody = tokens; this.custodyBlock = BigInt(atBlock); }
  async addCustodyTokens(tokens: string[]) { this.custodyInsert.push(...tokens); }

  async flush() {
    this.rejected = [];
    this.unwritten = [];
    this.superseded = [];
    this.custodyNotReplaced = null;
    // ONE agent per transaction: a refusal or a failure drops THAT agent alone, and nothing of it is deleted.
    for (const n of this.pending) {
      const sa = String(n.smartAgent);
      let stmts: SqlStatement[];
      try { stmts = agentStatements(n); }
      catch (e) {
        const error = clip(String((e as Error)?.message ?? e), 200);
        this.rejected.push({ smartAgent: sa, error });
        console.log('[store] rejected one agent, batch continues:', sa.slice(0, 64), error);
        continue;
      }
      try { await this.db.batch(stmts); continue; }
      catch (e) {
        const error = clip(String((e as Error)?.message ?? e), 200);
        // Why it failed is READ, never parsed out of a message: a later block held for this agent is the guard.
        let later: boolean | null = null;
        try {
          const held = await rows(this.db, `SELECT block FROM agents WHERE iri = ?1`, [agentIri(n.chainId, n.smartAgent)]);
          later = held.length ? Number(held[0]!.block) > n.provenance.block : false;
        } catch { later = null; }
        if (later) { this.superseded.push({ smartAgent: sa, error: `the index holds this agent from a block after ${n.provenance.block}` }); continue; }
        (later === false && DETERMINISTIC.test(error) ? this.rejected : this.unwritten).push({ smartAgent: sa, error: `index write failed: ${error}` });
        console.log('[store] one agent not written, batch continues:', sa.slice(0, 64), error);
      }
    }
    this.pending = [];

    const notWritten = this.unwritten.length + this.rejected.length;
    if (this.custody !== null && (notWritten || this.superseded.length)) {
      // The full replacement belongs to the agents of this run: never past one that was not written, never over
      // one held from a later block — the agents and the custody set must not come from two blocks.
      this.custodyNotReplaced = notWritten
        ? `custody set not replaced: ${notWritten} agent(s) of this run were not written`
        : `custody set not replaced: ${this.superseded.length} agent(s) are held from a block after this run's ${this.custodyBlock}`;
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
      const add = this.custodyInsert;
      await this.db.batch(chunks(add).map((part) => ({ sql: `INSERT OR IGNORE INTO custody_tokens (token) SELECT value FROM json_each(?1)`, params: [part] })));
      this.custodyInsert = [];
    }
  }

  /** Full rebuild of the custody set from tokens read at `block`: one transaction, and only while nothing the index
   *  holds was read at a later block. Returns null when made, otherwise why not (reported, never thrown past the agents). */
  private async replaceCustody(tokens: string[], block: bigint): Promise<string | null> {
    const b = Number(block);
    const later = `EXISTS (SELECT 1 FROM agents WHERE block > CAST(?1 AS INTEGER)) OR EXISTS (SELECT 1 FROM children WHERE block > CAST(?1 AS INTEGER))`;
    try {
      await this.db.batch([
        { sql: `INSERT INTO kb_guard (ok) SELECT 0 WHERE ${later}`, params: [b] },
        { sql: `DELETE FROM custody_tokens` },
        ...chunks(tokens).map((part) => ({ sql: `INSERT OR IGNORE INTO custody_tokens (token) SELECT value FROM json_each(?1)`, params: [part] as SqlValue[] })),
      ]);
      return null;
    } catch (e) {
      const error = clip(String((e as Error)?.message ?? e), 160);
      try {
        const r = await rows(this.db, `SELECT (${later}) AS later`, [b]);
        if (Number(r[0]?.later) === 1) return `custody set not replaced: the index holds state from a block after ${block}`;
      } catch { /* the reason below stands */ }
      return `custody set not replaced: the replacement failed (${error})`;
    }
  }

  /** The offering descriptions the index holds for `n` now (after a write that kept refused or unobserved ones). */
  async storedOfferingDescriptions(n: AgentNode): Promise<string[]> {
    const r = await rows(this.db,
      `SELECT f.o AS d FROM links l JOIN facts f ON f.s = l.child WHERE l.agent = ?1 AND l.link = ?2 AND f.p = ?3 ORDER BY l.child, f.seq`,
      [agentIri(n.chainId, n.smartAgent), P.hasOffering, P.offeringDescription]);
    return r.map((x) => x.d).filter((v): v is string => typeof v === 'string');
  }

  /** Every Smart Agent the index holds (the custody rebuild scans exactly these). */
  async knownSmartAgents(): Promise<string[]> {
    return (await rows(this.db, `SELECT sa FROM agents ORDER BY sa`)).map((r) => String(r.sa));
  }

  /** Spec 413 — a published work: its row, and the same facts under the ontology's published-work terms (what the
   *  export serves), replaced together in one transaction. */
  async putWork(w: PublishedWorkRecord): Promise<void> {
    const set = new FactSet();
    set.add(RDF_TYPE, { '@id': W.PublishedWork });
    set.add(W.publisher, w.publisher);
    set.add(W.title, w.title);
    set.add(W.releaseId, w.releaseId);
    set.add(W.contentCommitment, w.contentCommitment);
    set.add(W.sourceEndpoint, w.sourceEndpoint);
    set.add(W.observedAt, w.observedAt);
    for (const id of w.vectorIds) set.add(W.vectorId, id);
    iri(w.iri);
    await this.db.batch([
      { sql: `DELETE FROM facts WHERE s = ?1`, params: [w.iri] },
      ...chunks(set.rows()).map((part) => ({ sql: `INSERT INTO facts (s, p, seq, o, kind) SELECT ?1, ${J(0)}, ${J(1)}, ${J(2)}, ${J(3)} FROM json_each(?2) j`, params: [w.iri, part] as SqlValue[] })),
      {
        sql: `INSERT OR REPLACE INTO works (iri, publisher, title, release_id, content_commitment, source_endpoint, observed_at, vector_ids) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
        params: [w.iri, w.publisher, w.title, w.releaseId, w.contentCommitment, w.sourceEndpoint, w.observedAt, JSON.stringify(w.vectorIds)],
      },
    ]);
  }
  async withdrawWork(workIri: string): Promise<void> {
    iri(workIri);
    await this.db.batch([
      { sql: `DELETE FROM facts WHERE s = ?1`, params: [workIri] },
      { sql: `DELETE FROM works WHERE iri = ?1`, params: [workIri] },
    ]);
  }

  describe() { return `public index → ${this.db.describe()}`; }
}
