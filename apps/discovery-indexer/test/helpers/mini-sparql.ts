// A small in-memory SPARQL 1.1 UPDATE evaluator, for tests only: enough of the algebra (BGP, GRAPH, group FILTERs
// with = != < > <= >= && || ! BOUND IN NOT IN STR STRLEN, [NOT] EXISTS; INSERT DATA, DELETE/INSERT … WHERE, DROP GRAPH) to run the exact
// updates the store sends and look at the graph they leave — so a test asserts what the data IS after a write, not
// what the update text looks like. The parser is the reader app's own `sparqljs` (no new dependency).
import { createRequire } from 'node:module';

const req = createRequire(new URL('../../../discovery-mcp/package.json', import.meta.url));
const { Parser } = req('sparqljs') as { Parser: new () => { parse(q: string): any } };

type Term = { termType: string; value: string; datatype?: { value: string }; language?: string };
type Binding = Record<string, Term>;
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const NUMERIC = new Set(['integer', 'decimal', 'double', 'float', 'long', 'int'].map((t) => XSD + t));

const key = (t: Term): string =>
  t.termType === 'NamedNode' ? `<${t.value}>` : t.termType === 'Literal' ? `"${t.value}"^^${t.datatype?.value ?? XSD + 'string'}@${t.language ?? ''}` : `_:${t.value}`;

export class MiniGraph {
  /** graph ('' = default) → set of "s p o" keys, with the terms kept beside them */
  private quads = new Map<string, Map<string, [Term, Term, Term]>>();

  private g(name: string) { return this.quads.get(name) ?? this.quads.set(name, new Map()).get(name)!; }
  add(graph: string, s: Term, p: Term, o: Term) { this.g(graph).set(`${key(s)} ${key(p)} ${key(o)}`, [s, p, o]); }
  remove(graph: string, s: Term, p: Term, o: Term) { this.g(graph).delete(`${key(s)} ${key(p)} ${key(o)}`); }
  /** Every triple of a graph as [s, p, o] values. */
  triples(graph = ''): Array<[string, string, string]> { return [...this.g(graph).values()].map(([s, p, o]) => [s.value, p.value, o.value]); }
  objects(s: string, p: string, graph = ''): string[] { return this.triples(graph).filter(([a, b]) => a === s && b === p).map(([, , o]) => o); }

  /** Evaluate an ASK query (the store's read-back after a guarded write). */
  ask(text: string): boolean {
    const parsed = new Parser().parse(text);
    if (parsed.queryType !== 'ASK') throw new Error('mini-sparql: only ASK queries are supported');
    return this.group(parsed.where ?? [], [{}], '').length > 0;
  }

  /** Evaluate a SELECT query: one row per solution, the projected variables' values. */
  select(text: string): Array<Record<string, string>> {
    const parsed = new Parser().parse(text);
    if (parsed.queryType !== 'SELECT') throw new Error('mini-sparql: not a SELECT query');
    const vars = (parsed.variables as Array<{ value: string }>).map((v) => v.value);
    return this.group(parsed.where ?? [], [{}], '').map((b) => Object.fromEntries(vars.filter((v) => b[v]).map((v) => [v, b[v]!.value])));
  }

  update(text: string): void {
    const parsed = new Parser().parse(text);
    if (parsed.type !== 'update') throw new Error('not an update');
    for (const u of parsed.updates) this.apply(u);
  }

  private apply(u: any): void {
    if (u.type === 'drop' || u.type === 'clear') {
      const name = u.graph?.name?.value;
      if (name) this.quads.delete(name);
      return;
    }
    if (u.updateType === 'insert') { for (const q of u.insert) this.write(q, [{}], 'add'); return; }
    if (u.updateType === 'delete') { for (const q of u.delete) this.write(q, [{}], 'remove'); return; }
    if (u.updateType === 'insertdelete') {
      const sols = this.group(u.where ?? [], [{}], '');
      for (const q of u.delete ?? []) this.write(q, sols, 'remove');
      for (const q of u.insert ?? []) this.write(q, sols, 'add');
      return;
    }
    throw new Error(`mini-sparql: unsupported update ${JSON.stringify(u).slice(0, 80)}`);
  }

  private write(quadPattern: any, sols: Binding[], op: 'add' | 'remove'): void {
    const graph = quadPattern.type === 'graph' ? quadPattern.name.value : '';
    for (const b of sols) for (const t of quadPattern.triples) {
      const s = sub(t.subject, b), p = sub(t.predicate, b), o = sub(t.object, b);
      if (!s || !p || !o) continue;
      this[op](graph, s, p, o);
    }
  }

  private group(patterns: any[], input: Binding[], graph: string): Binding[] {
    let sols = input;
    const filters: any[] = [];
    for (const pat of patterns) {
      if (pat.type === 'filter') { filters.push(pat.expression); continue; }
      if (pat.type === 'bgp') sols = sols.flatMap((b) => this.bgp(pat.triples, b, graph));
      else if (pat.type === 'graph') sols = this.group([{ type: 'bgp', triples: pat.triples ?? [] }, ...(pat.patterns ?? [])], sols, pat.name.value);
      else if (pat.type === 'group') sols = this.group(pat.patterns, sols, graph);
      else throw new Error(`mini-sparql: unsupported pattern ${pat.type}`);
    }
    return sols.filter((b) => filters.every((f) => truthy(this.expr(f, b, graph))));
  }

  private bgp(triples: any[], b: Binding, graph: string): Binding[] {
    let sols: Binding[] = [b];
    for (const t of triples) {
      const next: Binding[] = [];
      for (const cur of sols) for (const [s, p, o] of this.g(graph).values()) {
        const m = { ...cur };
        if (unify(t.subject, s, m) && unify(t.predicate, p, m) && unify(t.object, o, m)) next.push(m);
      }
      sols = next;
    }
    return sols;
  }

  private expr(e: any, b: Binding, graph: string): Term | boolean | undefined {
    if (e.termType === 'Variable') return b[e.value];
    if (e.termType) return e as Term;
    const a = e.args ?? [];
    switch (e.operator) {
      case 'notexists': return this.group(a[0].patterns ?? [a[0]], [b], graph).length === 0;
      case 'exists': return this.group(a[0].patterns ?? [a[0]], [b], graph).length > 0;
      case 'bound': return b[a[0].value] !== undefined;
      case 'in': case 'notin': {
        const x = this.expr(a[0], b, graph) as Term | undefined;
        if (!x) return false;
        const hit = (a[1] as Term[]).some((y) => key(y) === key(x));
        return e.operator === 'in' ? hit : !hit;
      }
      case 'str': { const x = this.expr(a[0], b, graph) as Term | undefined; return x ? { termType: 'Literal', value: x.value } : undefined; }
      case 'strlen': {
        const x = this.expr(a[0], b, graph) as Term | undefined;
        return x ? { termType: 'Literal', value: String([...x.value].length), datatype: { value: XSD + 'integer' } } : undefined;
      }
      case '!': return !truthy(this.expr(a[0], b, graph));
      case '&&': return truthy(this.expr(a[0], b, graph)) && truthy(this.expr(a[1], b, graph));
      case '||': return truthy(this.expr(a[0], b, graph)) || truthy(this.expr(a[1], b, graph));
      case '=': case '!=': case '<': case '>': case '<=': case '>=': {
        const x = this.expr(a[0], b, graph) as Term | undefined, y = this.expr(a[1], b, graph) as Term | undefined;
        if (!x || !y) return false; // an unbound operand is an error → the filter is false
        const nx = num(x), ny = num(y);
        if (e.operator === '=') return nx !== null && ny !== null ? nx === ny : key(x) === key(y);
        if (e.operator === '!=') return nx !== null && ny !== null ? nx !== ny : key(x) !== key(y);
        if (nx === null || ny === null) return false;
        return e.operator === '<' ? nx < ny : e.operator === '>' ? nx > ny : e.operator === '<=' ? nx <= ny : nx >= ny;
      }
      default: throw new Error(`mini-sparql: unsupported operator ${e.operator}`);
    }
  }
}

function sub(t: any, b: Binding): Term | undefined { return t.termType === 'Variable' ? b[t.value] : (t as Term); }
function unify(pat: any, val: Term, b: Binding): boolean {
  if (pat.termType === 'Variable') {
    const have = b[pat.value];
    if (have) return key(have) === key(val);
    b[pat.value] = val;
    return true;
  }
  return key(pat as Term) === key(val);
}
function num(t: Term): number | null { return t.termType === 'Literal' && t.datatype && NUMERIC.has(t.datatype.value) ? Number(t.value) : null; }
function truthy(v: Term | boolean | undefined): boolean { return typeof v === 'boolean' ? v : !!v; }

/** Stub `fetch` as a GraphDB endpoint over `graph`. `refuse(body)` may answer a status instead of applying. Updates
 *  (`application/sparql-update`) are recorded in `bodies` and applied; queries (`application/sparql-query`) are
 *  recorded in `queries` and answered as SPARQL JSON results. */
export function graphDbFetch(graph: MiniGraph, refuse: (body: string) => number | null = () => null) {
  const bodies: string[] = [];
  const queries: string[] = [];
  const f = async (_u: unknown, init?: RequestInit): Promise<Response> => {
    const body = String(init?.body ?? '');
    const type = new Headers(init?.headers).get('content-type') ?? '';
    if (type.startsWith('application/sparql-query')) {
      queries.push(body);
      if (/^\s*SELECT\b/i.test(body)) {
        const rows = graph.select(body);
        return Response.json({ head: {}, results: { bindings: rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, { type: 'literal', value: v }]))) } });
      }
      return Response.json({ head: {}, boolean: graph.ask(body) });
    }
    bodies.push(body);
    const status = refuse(body);
    if (status) return new Response('refused', { status });
    graph.update(body);
    return new Response(null, { status: 204 });
  };
  return { fetch: f, bodies, queries };
}
