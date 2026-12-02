// WHAT A QUERY DOES, not what it looks like — spec 357 §2/§4, W1.
//
// The guards this replaces were regexes over query TEXT: reject `INSERT|DELETE|…`, reject `SERVICE`,
// reject any mention of the custody graph. They were correct for the queries they were written against,
// and they are a FILTER rather than a DECISION — each new evasion is a new pattern, and the pattern list
// can never state what it permits.
//
// A parsed query can. Every check below is a property of the syntax tree: this is a CONSTRUCT, it reads
// no named graph, it federates nowhere. A query that does not parse is refused rather than guessed at.
//
// WHAT THIS IS NOT: it is not an authorization decision. The knowledge base holds only public,
// on-chain-derivable facts (ADR-0040) — a query here decides what is SHOWN, never what may be seen, and
// nothing in this file may ever be cited as the reason something was disclosed (spec 357 §4).
import { Parser } from 'sparqljs';

/** The most solutions any caller-written SELECT / CONSTRUCT / DESCRIBE may return (audit P9-8): enforced here
 *  on the parsed query, so a caller's own `LIMIT 1000000000` is lowered to it rather than honoured. */
export const KB_RESULT_CAP = 2000;

export type KbQueryForm = 'SELECT' | 'ASK' | 'CONSTRUCT' | 'DESCRIBE';

export interface KbQueryOk { ok: true; form: KbQueryForm; hasLimit: boolean; /** The query to RUN: the caller's, with its LIMIT set to at most `KB_RESULT_CAP` (absent ⇒ the cap). */ bounded: string }
export interface KbQueryRefused { ok: false; refusal: string }
export type KbQueryDecision = KbQueryOk | KbQueryRefused;

/**
 * The cheap pre-filter, kept deliberately. It is redundant with the parse for everything the parser
 * understands — and it still earns its place for what a parser accepts happily: a custody IRI or the
 * membership CLASS anywhere in a query is a query nobody should be writing, whatever position it holds in
 * the tree.
 *
 * NOT THE CONTROL, and no longer pretending to be (finding KC-2b, closed). The membership tokens were
 * reachable without naming the graph or the class, because GraphDB's default dataset is the union of every
 * graph — and no filter over query TEXT can separate them while they are in the queryable dataset. The
 * control is `graphdb.ts`, which now CONSTRUCTS the dataset so the custody graph is not in it. This stays
 * as a cheap first refusal with a clearer message than an empty result.
 */
const CUSTODY_GRAPH_REF = /urn:ap:c(ustody|m)|core#CustodyMember/i;

/** Named graphs a caller-supplied query may name. Empty: the public A-box is the DEFAULT graph, and the
 *  only named graph this KB has is the custody membership one, which answers existence and never
 *  enumeration (ADR-0040). A query that names any graph is refused rather than filtered. */
const ALLOWED_GRAPHS: readonly string[] = [];

/** Every node in a parsed query, depth-first. sparqljs nests patterns, groups, subqueries and expressions
 *  in a dozen shapes; walking them all is the only way a check can say "nowhere in this query". */
function* nodes(value: unknown): Generator<Record<string, unknown>> {
  if (Array.isArray(value)) { for (const v of value) yield* nodes(v); return; }
  if (value === null || typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  yield obj;
  for (const v of Object.values(obj)) yield* nodes(v);
}

/**
 * Decide whether this query may run.
 *
 * `allow` is the caller's surface talking: the admin KB browser reads in every read-only form, while the
 * ANSWER path takes CONSTRUCT alone — a table of bindings is not a domain, and an answer shaped like the
 * domain is the whole point of asking (spec 357 §2).
 */
export function decideKbQuery(query: string, allow: readonly KbQueryForm[]): KbQueryDecision {
  const q = query.trim();
  if (!q) return { ok: false, refusal: 'empty query' };
  if (CUSTODY_GRAPH_REF.test(q)) return { ok: false, refusal: 'the custody membership graph is not directly queryable' };

  let parsed: Record<string, unknown>;
  try {
    parsed = parse(q);
  } catch (e) {
    // Refused, not repaired. A validator that fixes a query has silently answered a different one.
    return { ok: false, refusal: `not a valid SPARQL query: ${(e as Error).message.split('\n')[0]}` };
  }

  // An UPDATE parses as its own type — no verb list to keep current.
  if (parsed.type !== 'query') return { ok: false, refusal: 'read-only: only SPARQL queries may run here' };

  const form = String(parsed.queryType ?? '').toUpperCase() as KbQueryForm;
  if (!allow.includes(form)) {
    return { ok: false, refusal: `this surface answers ${allow.join(' / ')} queries; that is a ${form || 'unknown'}` };
  }

  for (const node of nodes(parsed)) {
    // Federation makes the STORE fetch a URL while evaluating — SSRF from its network position, which no
    // read of a local knowledge base ever needs.
    if (node.type === 'service') return { ok: false, refusal: 'SPARQL SERVICE (federation) is not allowed' };
    if (node.type === 'graph') {
      const graph = node.name as { termType?: string; value?: string } | undefined;
      // A VARIABLE graph is the worse of the two: it does not name a graph, it ranges over EVERY named
      // graph — the custody membership one included. Refused in its own words, because "graph <g> is not
      // queryable" would describe it as though `g` were an IRI somebody could have picked differently.
      if (graph?.termType === 'Variable') {
        return { ok: false, refusal: 'GRAPH ?var ranges over every named graph and is not allowed here' };
      }
      const name = String(graph?.value ?? '');
      if (!ALLOWED_GRAPHS.includes(name)) {
        return { ok: false, refusal: name ? `named graph <${name}> is not queryable here` : 'named-graph patterns are not allowed here' };
      }
    }
  }
  // FROM / FROM NAMED choose the dataset out from under the default graph — the same question as GRAPH,
  // asked in the header.
  const from = parsed.from as { default?: unknown[]; named?: unknown[] } | undefined;
  if ((from?.default?.length ?? 0) > 0 || (from?.named?.length ?? 0) > 0) {
    return { ok: false, refusal: 'FROM / FROM NAMED are not allowed here' };
  }

  const hasLimit = typeof parsed.limit === 'number';
  if (form === 'ASK' || (hasLimit && (parsed.limit as number) <= KB_RESULT_CAP)) return { ok: true, form, hasLimit, bounded: q };
  const bounded = withCappedLimit(q, hasLimit);
  // The query that runs must be the caller's apart from its LIMIT (audit P9-8): re-parsed and compared whole. A
  // rewrite that cannot be shown equal is refused, never run as something the caller did not write.
  const want = canonical({ ...parsed, limit: KB_RESULT_CAP });
  let got = '';
  try { if (bounded !== null) got = canonical(parse(bounded)); } catch { got = ''; }
  if (got !== want) return { ok: false, refusal: `this query could not be bounded to LIMIT ${KB_RESULT_CAP}; add LIMIT ${KB_RESULT_CAP} (or lower) yourself` };
  return { ok: true, form, hasLimit, bounded: bounded as string };
}

/** sparqljs numbers anonymous blank nodes from a module-wide counter; it is reset so that the same text always
 *  parses to the same tree (the bounded query is compared with the caller's). */
function parse(q: string): Record<string, unknown> {
  const parser = new Parser() as InstanceType<typeof Parser> & { _resetBlanks?: () => void };
  parser._resetBlanks?.();
  return parser.parse(q) as unknown as Record<string, unknown>;
}

/** A syntax tree as text with object keys sorted, so two trees compare by content rather than key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : v));
}

/** One token of the caller's text as sparqljs's OWN lexer reads it: the terminal name and its source range. */
interface Token { name: string; start: number; end: number }

/** The caller's text as the parser's lexer tokenises it — the same grammar for comments (ended by LF or CR), strings,
 *  IRIs and escaped local names that decided the query parses. Nothing here re-implements that grammar. */
function tokens(q: string): Token[] | null {
  const parser = new Parser() as unknown as { lexer: Record<string, unknown> & { options: Record<string, unknown> }; terminals_: Record<number, string> };
  const lexer = Object.create(parser.lexer) as { options: Record<string, unknown>; setInput(i: string, yy: object): void; lex(): number | string; yylloc: { range: [number, number] } };
  lexer.options = { ...parser.lexer.options, ranges: true };
  const out: Token[] = [];
  try {
    lexer.setInput(q, {});
    for (let guard = 0; guard <= q.length + 1; guard += 1) {
      const t = lexer.lex();
      const name = typeof t === 'number' ? parser.terminals_[t] ?? String(t) : t;
      if (name === 'EOF') return out;
      out.push({ name, start: lexer.yylloc.range[0], end: lexer.yylloc.range[1] });
    }
  } catch { return null; }
  return null;
}

/**
 * The caller's text with its top-level LIMIT set to the cap: the number replaced when there is one, otherwise
 * `LIMIT <cap>` placed before a trailing VALUES block or at the end. The top level is brace depth 0 in the parser's
 * own token stream — a subquery's LIMIT is inside braces. The text is edited, not re-generated: sparqljs's generator
 * does not round-trip every query its parser accepts (two HAVING conditions come back as one bracket the parser
 * refuses). Returns null when no edit point is found; the caller re-parses and compares either way.
 */
function withCappedLimit(q: string, hasLimit: boolean): string | null {
  const all = tokens(q);
  if (!all) return null;
  const top: Token[] = [];
  let depth = 0;
  for (const t of all) {
    if (t.name === '{') { depth += 1; continue; }
    if (t.name === '}') { depth -= 1; continue; }
    if (depth === 0) top.push(t);
  }
  if (hasLimit) {
    const at = top.findIndex((t) => t.name === 'LIMIT');
    const n = top[at + 1];
    if (at < 0 || !n || n.name !== 'INTEGER') return null;
    return q.slice(0, n.start) + String(KB_RESULT_CAP) + q.slice(n.end);
  }
  const values = top.find((t) => t.name === 'VALUES');
  if (values) return `${q.slice(0, values.start)}LIMIT ${KB_RESULT_CAP} ${q.slice(values.start)}`;
  return `${q}\nLIMIT ${KB_RESULT_CAP}`;
}
