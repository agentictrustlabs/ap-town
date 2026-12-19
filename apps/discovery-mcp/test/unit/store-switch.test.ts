// Spec 459 — one declared store per deployment. On `KB_STORE = "d1"` every base route answers from the SQL index
// with no graph database configured at all; the graph-only routes refuse by name; an undeclared store is an error.
import { describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { schemaSql } from '@ap-town/kb/node';
import app from '../../src/index.js';

/** A D1 binding over an in-memory SQLite database: `batch` is one transaction, as D1's is. */
function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql());
  return {
    raw: db,
    prepare: (sql: string) => ({ bind: (...values: unknown[]) => ({ sql, values }) }),
    batch: async (stmts: unknown[]) => {
      db.exec('BEGIN');
      try {
        const out = (stmts as Array<{ sql: string; values: unknown[] }>).map((s) => ({ results: db.prepare(s.sql).all(...(s.values as never[])) }));
        db.exec('COMMIT');
        return out;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}
const SA = '0x' + 'aa'.repeat(20);
const IRI = `urn:ap:agent:eip155:34348:${SA}`;
function seeded() {
  const kb = d1();
  kb.raw.exec(`
    INSERT INTO agents (iri, sa, block, smart_agent, name, display_name, description, tld, search_text) VALUES ('${IRI}', '${SA}', 10, '${SA}', 'aaaa.me', 'Alpha', 'plans outreach', 'me', 'aaaa.me\nalpha\nplans outreach\n\n\n');
    INSERT INTO facts (s, p, seq, o, kind) VALUES ('${IRI}', 'https://agenticprimitives.dev/ns/naming#name', 0, 'aaaa.me', 'lit');
  `);
  return kb;
}
const call = (env: Record<string, unknown>, path: string, init?: RequestInit) => app.fetch(new Request(`https://kb.example${path}`, init), env as never, { waitUntil() {}, passThroughOnException() {} } as never);
const json = async (r: Response) => (await r.json()) as Record<string, any>;
const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('KB_STORE = "d1": the base reads need no graph database', () => {
  it('search, lookup, names, agent, offerings, trust, facets and custody answer from the index', async () => {
    const fetched = vi.fn(async () => { throw new Error('no network call is expected'); });
    vi.stubGlobal('fetch', fetched);
    const env = { KB_STORE: 'd1', KB_DB: seeded() };
    const search = await json(await call(env, '/search?q=outreach'));
    expect(search.ok).toBe(true);
    expect(search.results.map((r: any) => r.name)).toEqual(['aaaa.me']);
    expect(search.truncated).toBe(false);
    expect((await json(await call(env, '/lookup', post({ agents: [SA] })))).returned).toBe(1);
    expect((await json(await call(env, '/names'))).names[0].name).toBe('aaaa.me');
    expect((await json(await call(env, `/agent?key=${SA}`))).agent).toBe(IRI);
    expect((await call(env, '/agent?key=nobody.me')).status).toBe(404);
    expect((await json(await call(env, '/offerings?key=aaaa.me'))).offerings).toEqual([]);
    expect(await json(await call(env, '/trust?key=aaaa.me'))).toMatchObject({ ok: true, relationships: [], attestations: [] });
    expect((await json(await call(env, '/facets'))).tlds).toEqual([{ value: 'me', count: 1 }]);
    expect((await json(await call(env, '/custody', post({ subjectAgents: [SA], credential: '0x' + 'bb'.repeat(20) })))).results).toEqual({ [SA]: false });
    expect(await json(await call(env, '/health'))).toMatchObject({ ok: true, store: 'd1' });
    expect(fetched).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('the graph-only routes refuse by name with 501 — never an empty answer', async () => {
    const env = { KB_STORE: 'd1', KB_DB: seeded() };
    for (const r of [
      await call(env, '/kb/query', post({ query: 'SELECT * WHERE { ?s ?p ?o } LIMIT 1' })),
      await call(env, '/kb/construct', post({ query: 'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o } LIMIT 1' })),
      await call(env, '/kb/schema'),
      await call(env, '/ontology/term?term=Agent'),
      await call(env, '/ontology/shapes'),
    ]) {
      expect(r.status).toBe(501);
      const body = await json(r);
      expect(body.ok).toBe(false);
      expect(body.error).toMatch(/served only by a graph store/);
    }
    const tools = (await json(await call(env, '/mcp', post({ id: 1, method: 'tools/list' })))).result.tools.map((t: any) => t.name);
    expect(tools).toContain('search_agents');
    expect(tools).not.toContain('describe_term');
    expect(tools).not.toContain('list_shapes');
  });

  it('serves the export as N-Triples', async () => {
    const r = await call({ KB_STORE: 'd1', KB_DB: seeded() }, '/kb/export');
    expect(r.headers.get('content-type')).toMatch(/n-triples/);
    expect(await r.text()).toContain(`<${IRI}> <https://agenticprimitives.dev/ns/naming#name> "aaaa.me" .`);
  });

  it('a search of more words than one query may bind is refused whole', async () => {
    const q = Array.from({ length: 61 }, (_, i) => `word${i}`).join(' ');
    const r = await call({ KB_STORE: 'd1', KB_DB: seeded() }, `/search?q=${encodeURIComponent(q)}`);
    expect((await json(r)).error).toMatch(/at most 60/);
  });
});

describe('a listing by kind is a filter over declared facts, from either store', () => {
  const ORG = '0x' + 'cc'.repeat(20);
  function withOrg() {
    const kb = seeded();
    kb.raw.exec(`
      UPDATE agents SET kind = 'https://agenticprimitives.dev/ns/core#PersonAgent', agent_type = 'https://agenticprimitives.dev/ns/core#PersonType';
      INSERT INTO agents (iri, sa, block, smart_agent, name, kind, agent_type, tld, search_text) VALUES ('urn:ap:agent:eip155:34348:${ORG}', '${ORG}', 10, '${ORG}', 'harvest.workspace', 'https://agenticprimitives.dev/ns/core#ServiceAgent', 'https://agenticprimitives.dev/ns/core#WorkspaceCoordinatorType', 'workspace', 'harvest.workspace');
    `);
    return { KB_STORE: 'd1', KB_DB: kb };
  }

  it('D1: lists by root kind, by derived type (the retired concept included) and by name root', async () => {
    const env = withOrg();
    const names = async (q: string) => (await json(await call(env, `/kinds?${q}`))).results.map((r: any) => r.name);
    expect(await names('kind=person')).toEqual(['aaaa.me']);
    expect(await names('kind=service')).toEqual(['harvest.workspace']);
    expect(await names('agentType=workspace')).toEqual(['harvest.workspace']);
    expect(await names('tld=.me')).toEqual(['aaaa.me']);
    expect(await names('kind=org')).toEqual([]); // none of that kind — a true emptiness, not a word that matched nothing
    expect(await names('kind=service&tld=me')).toEqual([]);
    const page = await json(await call(env, '/kinds?kind=person&limit=1'));
    expect(page).toMatchObject({ ok: true, returned: 1, truncated: false, filter: { kind: 'person' } });
  });

  it('refuses a listing with no filter or an unknown one — 400, never "everything" and never a query built from the text', async () => {
    const env = withOrg();
    for (const q of ['', 'kind=robot', 'agentType=wizard', 'tld=a%22%20b', 'kind=%7D%20UNION%20%7B']) {
      const r = await call(env, `/kinds?${q}`);
      expect(r.status, q).toBe(400);
    }
  });

  it('graph store: the same filter becomes closed SPARQL patterns', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (_u: unknown, init?: RequestInit) => { asked.push(decodeURIComponent(String(init?.body ?? _u)).replace(/\+/g, ' ')); return Response.json({ head: { vars: [] }, results: { bindings: [] } }); });
    const env = { KB_STORE: 'graphdb', GRAPHDB_QUERY_URL: 'https://graphdb.example/repositories/kb' };
    expect((await json(await call(env, '/kinds?kind=org&agentType=workspace&tld=org'))).results).toEqual([]);
    const q = asked.join('\n');
    expect(q).toContain('?a a ap:OrganizationAgent .');
    expect(q).toContain('ap:WorkspaceType');
    expect(q).toContain('ap:WorkspaceCoordinatorType');
    expect(q).toContain('?a apnam:tld "org" .');
    expect((await call(env, '/kinds?kind=robot')).status).toBe(400);
    vi.unstubAllGlobals();
  });
});

describe('the store is declared, never guessed', () => {
  it('an undeclared store is an error on every read, even with both a database and a graph URL present', async () => {
    const r = await call({ KB_DB: seeded(), GRAPHDB_QUERY_URL: 'https://graphdb.example/repositories/kb' }, '/search?q=x');
    expect(r.status).toBe(502);
    expect((await json(r)).error).toMatch(/KB_STORE is not configured/);
  });

  it('a declared store whose binding is missing is an error — the other store is not tried', async () => {
    const fetched = vi.fn(async () => Response.json({ results: { bindings: [] } }));
    vi.stubGlobal('fetch', fetched);
    const r = await call({ KB_STORE: 'd1', GRAPHDB_QUERY_URL: 'https://graphdb.example/repositories/kb' }, '/names');
    expect((await json(r)).error).toMatch(/no KB_DB database is bound/);
    expect(fetched).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('KB_STORE = "graphdb" asks the graph store, as before', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (u: unknown) => { asked.push(String(u)); return Response.json({ head: { vars: [] }, results: { bindings: [] } }); });
    const env = { KB_STORE: 'graphdb', GRAPHDB_QUERY_URL: 'https://graphdb.example/repositories/kb', KB_DB: seeded() };
    const r = await json(await call(env, '/search?q=outreach'));
    expect(r.results).toEqual([]); // the seeded SQL row is not consulted
    expect(asked[0]).toContain('https://graphdb.example/repositories/kb');
    expect((await call(env, '/kb/export')).status).toBe(501);
    vi.unstubAllGlobals();
  });
});
