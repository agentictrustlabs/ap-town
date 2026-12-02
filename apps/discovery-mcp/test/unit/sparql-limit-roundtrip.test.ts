// Audit P9-8, fix-up 4 — lowering the LIMIT must not change any other part of a query the guard accepts.
//
// Every query below is a valid read. Each must still be accepted, and the query that RUNS must parse to the same
// syntax tree as the caller's with one difference: its top-level LIMIT is min(caller's, cap), or the cap when the
// caller wrote none. A LIMIT at or under the cap is forwarded verbatim. The first three are the case the review
// found: sparqljs's generator re-serialises two HAVING conditions as one bracket the parser then refuses.
import { describe, expect, it } from 'vitest';
import { Parser } from 'sparqljs';
import { decideKbQuery, KB_RESULT_CAP } from '../../src/sparql-guard.js';

const READ_ALL = ['SELECT', 'ASK', 'CONSTRUCT', 'DESCRIBE'] as const;
const HAVING2 = 'SELECT ?s (COUNT(?o) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?s HAVING (COUNT(?o) > 1) (COUNT(?o) < 5)';

const CORPUS: string[] = [
  `${HAVING2} LIMIT 10`,
  HAVING2,
  `${HAVING2} LIMIT 1000000`,
  'PREFIX ex: <http://example.org/> SELECT ?p (COUNT(DISTINCT ?s) AS ?n) (SAMPLE(?o) AS ?x) (GROUP_CONCAT(STR(?o); SEPARATOR=", ") AS ?g) (AVG(?v) AS ?a) WHERE { ?s ?p ?o OPTIONAL { ?s ex:v ?v } } GROUP BY ?p HAVING (COUNT(?s) >= 2) ORDER BY DESC(?n)',
  'SELECT ?s WHERE { { SELECT ?s WHERE { ?s ?p ?o } LIMIT 5 } ?s ?q ?r }',
  'SELECT ?s WHERE { { SELECT ?s WHERE { ?s ?p ?o } LIMIT 5000 } } LIMIT 9000',
  'SELECT ?s WHERE { VALUES ?s { <http://a/> <http://b/> } ?s ?p ?o } VALUES ?p { <http://p/1> <http://p/2> }',
  'SELECT ?s WHERE { ?s ?p ?o } LIMIT 50000 VALUES ?p { <http://p/1> }',
  'PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> SELECT ?s ?l WHERE { ?s ?p ?o OPTIONAL { ?s rdfs:label ?l FILTER(?o < 5 && LANG(?l) = "en") } }',
  'SELECT ?x WHERE { { ?x a <http://c/A> } UNION { ?x a <http://c/B> } UNION { ?x <http://p/q> [] } }',
  'PREFIX ex: <http://example.org/> SELECT ?s ?o WHERE { ?s (ex:a/ex:b)*|^ex:c|!(ex:d|^ex:e) ?o . ?o ex:f+/ex:g? ?z }',
  'SELECT ?s WHERE { ?s ?p ?o } ORDER BY DESC(?o) ASC(?s) OFFSET 10',
  'SELECT ?s WHERE { ?s ?p ?o } ORDER BY ?o OFFSET 10 LIMIT 3000',
  'SELECT ?s WHERE { ?s ?p ?o } LIMIT 3000 OFFSET 10',
  'SELECT ?l WHERE { ?s <http://p/l> ?l FILTER(CONTAINS(?l, "} LIMIT 9 # {") || ?l = \'LIMIT 3\' || ?l = """a "quoted" } LIMIT 1""") }',
  'SELECT ?s WHERE { ?s ?p ?o } # LIMIT 1 in a comment\n',
  'SELECT ?s WHERE { ?s <http://example.org/x#LIMIT> ?o } # trailing comment, no newline',
  'PREFIX limit: <http://example.org/limit/> SELECT ?limit ?values WHERE { ?limit limit:values ?values }',
  'select ?s where { ?s ?p ?o } limit 1000000',
  'SELECT ?s WHERE { ?s ?p ?o } limit 2000',
  'SELECT ?s ?y WHERE { ?s ?p ?o BIND(IF(BOUND(?o), COALESCE(?o, 1), 0) AS ?y) MINUS { ?s a <http://c/X> } FILTER NOT EXISTS { ?s <http://p/r> _:b } }',
  'SELECT * { ?s ?p ?o }',
  'SELECT REDUCED ?s WHERE { ?s ?p "x"@en , "y"^^<http://www.w3.org/2001/XMLSchema#string> ; ?q 1.5e3 }',
  'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o } LIMIT 99999',
  'CONSTRUCT WHERE { ?s ?p ?o }',
  'CONSTRUCT { ?s <http://p/n> ?n } WHERE { { SELECT ?s (COUNT(*) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?s HAVING (COUNT(*) > 1) (COUNT(*) < 9) } }',
  'DESCRIBE <http://example.org/a>',
  'DESCRIBE ?s WHERE { ?s ?p ?o } ORDER BY ?s',
  'ASK { ?s ?p ?o FILTER(?o > 1) }',
  'BASE <http://example.org/> SELECT ?s WHERE { ?s <p> <o> }',
  // Fix-up 5: comments end at LF, CRLF or a bare CR (SPARQL 1.1 §19.4), `#` inside strings and IRIs is not a
  // comment, an escaped `\#` in a local name is not one either, and LIMIT/OFFSET inside a subquery are not the top level.
  'SELECT ?s WHERE { ?s ?p ?o } # comment\nLIMIT 5000',
  'SELECT ?s WHERE { ?s ?p ?o } # comment\r\nLIMIT 5000',
  'SELECT ?s WHERE { ?s ?p ?o } # comment\rLIMIT 5000',
  'SELECT ?s WHERE { ?s ?p ?o } # comment\rLIMIT 50',
  'SELECT ?s WHERE { ?s ?p ?o } # LIMIT 1\rOFFSET 2 # LIMIT 3\r\nLIMIT 5000 # tail',
  'SELECT ?s WHERE {\r  ?s ?p ?o # inner LIMIT 1 }\r} # a\rLIMIT 5000',
  'SELECT ?s WHERE { ?s ?p ?o } # comment ended by CR, no LIMIT\r',
  'SELECT ?s WHERE { ?s ?p ?o } # a CRLF comment, no LIMIT\r\n',
  'SELECT ?s WHERE { ?s <http://p/a> "x # not a comment" ; <http://p/b> \'y # nor this\' } LIMIT 5000',
  'SELECT ?s WHERE { ?s <http://example.org/a#b> """long # string\rLIMIT 1""" } LIMIT 5000',
  'SELECT ?s WHERE { ?s <http://example.org/x#y> ?o } # c\rVALUES ?o { 1 }',
  'PREFIX ex: <http://example.org/> SELECT ?s WHERE { ?s ex:a\\#b ?o } LIMIT 5000',
  'SELECT ?s WHERE { { SELECT ?s WHERE { ?s ?p ?o } LIMIT 3 OFFSET 1 } }',
  'SELECT ?s WHERE { { SELECT ?s WHERE { ?s ?p ?o } OFFSET 1 LIMIT 9000 } } OFFSET 4',
  'SELECT ?s WHERE { { SELECT ?s WHERE { ?s ?p ?o } LIMIT 3 } } OFFSET 1 LIMIT 5000',
];

const tree = (q: string) => {
  const parser = new Parser() as InstanceType<typeof Parser> & { _resetBlanks?: () => void };
  parser._resetBlanks?.();
  return JSON.parse(JSON.stringify(parser.parse(q))) as Record<string, unknown>;
};

describe('the capped query is the caller\'s query, apart from the cap (audit P9-8, fix-up 4)', () => {
  for (const q of CORPUS) {
    it(q.replace(/\r/g, '\\r').replace(/\n/g, '\\n').slice(0, 110), () => {
      const d = decideKbQuery(q, READ_ALL as never);
      expect(d.ok, d.ok ? '' : d.refusal).toBe(true);
      if (!d.ok) return;
      const want = tree(q);
      if (d.form !== 'ASK') want.limit = typeof want.limit === 'number' ? Math.min(want.limit, KB_RESULT_CAP) : KB_RESULT_CAP;
      expect(tree(d.bounded)).toEqual(want);
      const original = tree(q).limit;
      if (d.form === 'ASK' || (typeof original === 'number' && original <= KB_RESULT_CAP)) expect(d.bounded).toBe(q.trim());
    });
  }
});
