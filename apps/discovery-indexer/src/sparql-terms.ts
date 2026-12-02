// The ONE place a value becomes SPARQL text (audit P9-1). Every triple the indexer writes is built from
// these constructors, so a string that crossed the network (a crawled card, an on-chain record, a request)
// can only ever be a string literal, an IRI that passed the IRIREF grammar, or a finite number — never
// syntax. A value that cannot be one of those THROWS; callers that project many agents isolate the failure
// to the one agent (SparqlGraphStore.flush).

/** SPARQL 1.1 IRIREF: no control/space, none of `<>"{}|^` or backtick, no backslash; and an absolute IRI
 *  (scheme first) so a relative reference can never resolve against the endpoint's base. */
// eslint-disable-next-line no-control-regex
const IRIREF = /^[A-Za-z][A-Za-z0-9+.-]*:[^\u0000- <>"{}|^`\\\u007f-\u009f]*$/;

/** A validated `<iri>` term. Throws on anything outside the IRI grammar. */
/** Above every IRI the indexer builds from a bounded card value (an offering's skillId is at most 4096 characters). */
export const IRI_MAX = 8192;
export function iri(v: unknown): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > IRI_MAX || !IRIREF.test(v)) {
    throw new Error(`not a valid IRI: ${String(v).slice(0, 80).replace(/[^\x20-\x7e]/g, '?')}`);
  }
  return `<${v}>`;
}

/** A string literal `"…"`: backslash, quote, newline, CR, tab and every other C0/DEL/C1 control are escaped, so
 *  neither `"`, `"""` nor a line break can end the literal. Only the short `"…"` form is ever emitted. */
export function lit(v: string): string {
  if (typeof v !== 'string') throw new Error(`not a string literal value: ${typeof v}`);
  return `"${v
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`;
}

/** A finite number as a bare SPARQL numeric literal. NaN / ±Infinity are refused. */
export function num(n: unknown): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`not a finite number: ${String(n)}`);
  return String(n);
}

export const bool = (b: boolean): string => (b ? 'true' : 'false');

/** A JSON-LD style IRI reference in facet data — serialized as `<iri>`, never as a literal. */
export const isIriRef = (v: unknown): v is { '@id': string } =>
  typeof v === 'object' && v !== null && typeof (v as { '@id'?: unknown })['@id'] === 'string';

/** Facet-data value → object term. string → literal; number → numeric; boolean → boolean; `{'@id'}` → IRI. Anything else throws. */
export function term(v: unknown): string {
  if (typeof v === 'string') return lit(v);
  if (typeof v === 'number') return num(v);
  if (typeof v === 'boolean') return bool(v);
  if (isIriRef(v)) return iri(v['@id']);
  throw new Error(`unsupported facet value of type ${v === null ? 'null' : typeof v}`);
}

/** One triple line. Subject and predicate are always IRIs. */
export const triple = (s: string, p: string, o: string): string => `${iri(s)} ${iri(p)} ${o} .`;
