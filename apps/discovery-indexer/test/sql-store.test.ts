// Spec 459 — the public index on SQLite. The write rules the graph store's tests hold it to, held here against a
// real SQLite database, and every base read of the discovery service answered from what the indexer wrote — with
// no graph database anywhere in the test.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AGENT_COLUMNS, AGENT_INTEGER_COLUMNS, P, rows } from '@ap-town/kb';
import { nodeSqlite, schemaStatements } from '@ap-town/kb/node';
import { d1Binding, type D1Like } from '@ap-town/kb/d1';
import type { SqlClient } from '@ap-town/kb';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqlKbStore } from '../src/sql-store.js';
import type { AgentNode, ProjectedFacet } from '../src/store.js';
import { OFFERING_CLASS, PREDICATE, RELATIONSHIP_EDGE_CLASS, agentIri, offeringIri, relationshipEdgeIri } from '../src/ontology.js';
import { IRI_MAX } from '../src/sparql-terms.js';
import { writeAgentPassages } from '../src/vectors.js';
import * as read from '../../discovery-mcp/src/sql.js';
import { A, B, CHAIN, description, indexerOn, offeringDescription, ownerOf, routedFetch, tokenOf, twoOfferings, vectorSink, type Card } from './helpers/world.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const quiet = () => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); vi.spyOn(console, 'log').mockImplementation(() => undefined); };

const EDGE = '0x' + '11'.repeat(32);
const edgeIri = relationshipEdgeIri(CHAIN, EDGE);
const node = (sa: string, block: number, facets: ProjectedFacet[], extra: Partial<AgentNode> = {}): AgentNode => ({
  chainId: CHAIN, smartAgent: sa, name: `${sa.slice(2, 6)}.me`, node: '0x' + '00'.repeat(32), facets,
  provenance: { source: 'test', block, indexedAt: 'now' }, ...extra,
});
const profile = (text: string): ProjectedFacet => ({ kind: 'profile', present: true, shapeIri: null, conforms: true, data: { [PREDICATE.description]: text, [PREDICATE.displayName]: 'Display' } });
function relFacet(status: string): ProjectedFacet {
  return {
    kind: 'relationship', present: true, shapeIri: null, conforms: true,
    data: { [PREDICATE.edgeCount]: 1, [PREDICATE.activeEdgeCount]: 1 },
    children: [{ iri: edgeIri, type: RELATIONSHIP_EDGE_CLASS, linkPredicate: PREDICATE.hasRelationship, data: { [PREDICATE.edgeId]: EDGE, [PREDICATE.edgeSubject]: A, [PREDICATE.edgeObject]: B, [PREDICATE.edgeStatus]: status, [PREDICATE.relationshipTypeId]: '0x' + '22'.repeat(32) } }],
    childLink: PREDICATE.hasRelationship,
  };
}
const offering = (sa: string, skill: string, text: string, caps: string[] = []) => ({
  iri: offeringIri(CHAIN, sa, skill), type: OFFERING_CLASS, linkPredicate: PREDICATE.hasOffering,
  data: { [PREDICATE.skillId]: skill, [PREDICATE.offeringDescription]: text, [PREDICATE.requiredCapability]: caps },
});
const offeringsFacet = (sa: string, children: ReturnType<typeof offering>[], extra: Partial<ProjectedFacet> = {}): ProjectedFacet => ({
  kind: 'offerings', present: true, shapeIri: null, conforms: true,
  data: { [PREDICATE.sourceEndpoint]: 'https://a.example/a2a', [PREDICATE.observedAt]: 1700 }, children, childLink: PREDICATE.hasOffering, ...extra,
});

type Fresh = () => Promise<{ db: SqlClient; store: SqlKbStore }>;
const TABLES = ['facts', 'agents', 'children', 'links', 'custody_tokens', 'works', 'kb_guard'];

async function write(store: SqlKbStore, nodes: AgentNode[]) { await store.upsert(nodes); await store.flush(); return store; }
const objects = async (db: SqlClient, s: string, p: string) => (await rows(db, `SELECT o FROM facts WHERE s = ?1 AND p = ?2 ORDER BY seq`, [s, p])).map((r) => r.o);

describe('the vocabulary the reader and the writer share is the projectors\' own', () => {
  it('every column predicate and child predicate is the IRI the indexer emits', () => {
    const emitted = new Set<string>(Object.values(PREDICATE));
    emitted.add('http://www.w3.org/ns/shacl#conforms');
    for (const [col, p] of Object.entries({ ...AGENT_COLUMNS, ...AGENT_INTEGER_COLUMNS })) expect(emitted.has(p), `${col} → ${p}`).toBe(true);
    for (const [k, p] of Object.entries(P)) expect(emitted.has(p), `${k} → ${p}`).toBe(true);
  });
});

/** Every rule below is held on BOTH transports: Node's SQLite (the local file store) and a real local D1 database
 *  in Cloudflare's own runtime (what a deployed town binds) — D1 refuses some SQL that plain SQLite accepts. */
function suite(label: string, fresh: Fresh) {
describe(label, () => {
describe('one agent, one transaction', () => {
  it('writes the facts, the row every list reads, and the custody tokens together', async () => {
    const { db, store } = await fresh();
    await write(store, [node(A, 10, [profile('Helps with outreach planning')], { kindClass: 'https://agenticprimitives.dev/ns/core#OrganizationAgent', custodyTokens: [tokenOf(A)] })]);
    const page = await read.searchAgentsPage(db, '');
    expect(page.results).toHaveLength(1);
    expect(page.results[0]).toMatchObject({ agent: agentIri(CHAIN, A), smartAgent: A, name: 'aaaa.me', description: 'Helps with outreach planning', displayName: 'Display', kind: 'OrganizationAgent', shaclConforms: true, facets: ['naming', 'profile'] });
    expect(await read.checkCustody(db, [A, B], ownerOf(A))).toEqual({ [A]: true, [B]: false });
    expect((await read.getFacets(db)).kinds).toEqual([{ value: 'org', count: 1 }]);
  });

  it('a write never replaces an agent held from a later block — nothing of it applies', async () => {
    const { db, store } = await fresh();
    await write(store, [node(A, 12, [profile('as of 12')], { custodyTokens: [tokenOf(A)] })]);
    await write(store, [node(A, 10, [profile('as of 10')], { custodyTokens: ['0x' + 'ee'.repeat(32)] })]);
    expect(store.superseded.map((s) => s.smartAgent)).toEqual([A]);
    expect(store.rejected).toEqual([]);
    expect(store.unwritten).toEqual([]);
    expect((await read.lookupAgents(db, [A]))[0]!.description).toBe('as of 12');
    expect((await rows(db, `SELECT token FROM custody_tokens`)).map((r) => r.token)).toEqual([tokenOf(A)]);
    // an equal block is the same chain state: the write applies
    await write(store, [node(A, 12, [profile('as of 12, again')])]);
    expect(store.superseded).toEqual([]);
    expect((await read.lookupAgents(db, [A]))[0]!.description).toBe('as of 12, again');
  });

  it('a value that cannot be stored rejects THAT agent alone; its neighbours are written and nothing of it is deleted', async () => {
    quiet();
    const { db, store } = await fresh();
    await write(store, [node(A, 10, [profile('kept')])]);
    const bad = node(A, 11, [offeringsFacet(A, [{ ...offering(A, 's1', 'x'), iri: 'not an iri' }])]);
    await write(store, [bad, node(B, 11, [profile('written')])]);
    expect(store.rejected.map((r) => r.smartAgent)).toEqual([A]);
    expect((await read.lookupAgents(db, [A, B])).map((r) => r.description).sort()).toEqual(['kept', 'written']);
  });

  it('a re-projection replaces the agent\'s facts — no value of the previous one remains', async () => {
    const { db, store } = await fresh();
    await write(store, [node(A, 10, [profile('first')])]);
    await write(store, [node(A, 11, [{ ...profile('second'), data: { [PREDICATE.description]: 'second' } }])]);
    expect(await objects(db, agentIri(CHAIN, A), PREDICATE.description)).toEqual(['second']);
    const row = (await read.lookupAgents(db, [A]))[0]!;
    expect(row.description).toBe('second');
    expect(row.displayName).toBeNull();
  });
});

describe('children: offerings', () => {
  it('a successful read replaces the offerings; a successful EMPTY read clears them', async () => {
    const { db, store } = await fresh();
    await write(store, [node(A, 10, [offeringsFacet(A, [offering(A, 's1', 'one', ['c1', 'c2']), offering(A, 's2', 'two')])])]);
    expect((await read.getOfferings(db, 'aaaa.me')).map((o) => [o.skillId, o.description, o.requiredCapabilities])).toEqual([['s1', 'one', ['c1', 'c2']], ['s2', 'two', []]]);
    await write(store, [node(A, 11, [offeringsFacet(A, [offering(A, 's1', 'one again')])])]);
    expect((await read.getOfferings(db, A)).map((o) => [o.skillId, o.description])).toEqual([['s1', 'one again']]);
    await write(store, [node(A, 12, [offeringsFacet(A, [])])]);
    expect(await read.getOfferings(db, A)).toEqual([]);
    expect(await rows(db, `SELECT iri FROM children`)).toEqual([]);
  });

  it('a read that did not complete keeps the offerings and the facet\'s own predicates (a failed read is not zero)', async () => {
    const { db, store } = await fresh();
    await write(store, [node(A, 10, [profile('p10'), offeringsFacet(A, [offering(A, 's1', 'one')])])]);
    const unknown: ProjectedFacet = { kind: 'offerings', present: false, shapeIri: null, conforms: true, data: {}, keeps: [PREDICATE.sourceEndpoint, PREDICATE.observedAt], pending: 'crawl failed' };
    await write(store, [node(A, 11, [profile('p11'), unknown])]);
    expect((await read.getOfferings(db, A)).map((o) => o.description)).toEqual(['one']);
    expect(await objects(db, agentIri(CHAIN, A), PREDICATE.sourceEndpoint)).toEqual(['https://a.example/a2a']);
    expect((await read.lookupAgents(db, [A]))[0]!.description).toBe('p11');
    expect(await store.storedOfferingDescriptions(node(A, 11, []))).toEqual(['one']);
  });

  it('a refused offering keeps what is stored for it; its siblings are written', async () => {
    const { db, store } = await fresh();
    await write(store, [node(A, 10, [offeringsFacet(A, [offering(A, 's1', 'one @10'), offering(A, 's2', 'two @10')])])]);
    await write(store, [node(A, 11, [offeringsFacet(A, [offering(A, 's1', 'one @11')], { refusedChildren: [{ iri: offeringIri(CHAIN, A, 's2'), reason: 'past a bound' }] })])]);
    expect((await read.getOfferings(db, A)).map((o) => o.description)).toEqual(['one @11', 'two @10']);
  });

  it('a refusal that names no child keeps every stored offering of the link; one that cannot be named keeps the unnameable', async () => {
    const { db, store } = await fresh();
    const long = { ...offering(A, 'long', 'long @10'), iri: `urn:ap:offering:${'x'.repeat(IRI_MAX)}` };
    await write(store, [node(A, 10, [offeringsFacet(A, [offering(A, 's1', 'one @10'), offering(A, 's2', 'two @10')])])]);
    // `long` cannot be written by this store (past the IRI bound), so plant it as an older writer left it.
    await db.batch([
      { sql: `INSERT INTO children (iri, type, block) VALUES (?1, ?2, 10)`, params: [long.iri, OFFERING_CLASS] },
      { sql: `INSERT INTO links (agent, link, child) VALUES (?1, ?2, ?3)`, params: [agentIri(CHAIN, A), PREDICATE.hasOffering, long.iri] },
      { sql: `INSERT INTO facts (s, p, seq, o, kind) VALUES (?1, ?2, 0, 'long', 'lit'), (?1, ?3, 0, 'long @10', 'lit')`, params: [long.iri, PREDICATE.skillId, PREDICATE.offeringDescription] },
    ]);
    await write(store, [node(A, 11, [offeringsFacet(A, [offering(A, 's1', 'one @11')], { refusedChildren: [{ iri: null, reason: 'an IRI past the bound' }] })])]);
    expect((await read.getOfferings(db, A)).map((o) => o.description)).toEqual(['long @10', 'one @11']);
    await write(store, [node(A, 12, [offeringsFacet(A, [offering(A, 's1', 'one @12')], { refusedChildren: [{ iri: null, unidentified: true, reason: 'not an object' }] })])]);
    expect((await read.getOfferings(db, A)).map((o) => o.description)).toEqual(['long @10', 'one @12']);
  });
});

describe('children: a relationship edge shared by its two endpoints', () => {
  it('re-projecting one endpoint keeps the other endpoint\'s link', async () => {
    const { db, store } = await fresh();
    await write(store, [node(A, 10, [relFacet('active')])]);
    await write(store, [node(B, 10, [relFacet('active')])]);
    await write(store, [node(A, 11, [relFacet('active')])]);
    expect((await rows(db, `SELECT agent FROM links WHERE child = ?1 ORDER BY agent`, [edgeIri])).map((r) => r.agent)).toEqual([agentIri(CHAIN, A), agentIri(CHAIN, B)]);
    const fromB = (await read.getTrustFabric(db, B)).relationships;
    expect(fromB).toEqual([{ edgeId: EDGE, relationshipType: null, relationshipTypeId: '0x' + '22'.repeat(32), subject: A, object: B, counterparty: A, direction: 'object', status: 'active' }]);
    expect((await read.getTrustFabric(db, A)).relationships[0]).toMatchObject({ direction: 'subject', counterparty: B });
  });

  it('an older endpoint write landing after a newer one does not regress the edge', async () => {
    const { db, store } = await fresh();
    await write(store, [node(A, 10, [relFacet('active')])]);
    await write(store, [node(A, 12, [relFacet('revoked')])]);
    await write(store, [node(B, 10, [relFacet('active')])]); // read at block 10, lands last
    expect(await objects(db, edgeIri, PREDICATE.edgeStatus)).toEqual(['revoked']);
    expect((await read.getTrustFabric(db, B)).relationships[0]!.status).toBe('revoked');
  });

  it('a newer endpoint write replaces the edge whole — never two statuses', async () => {
    const { db, store } = await fresh();
    await write(store, [node(A, 12, [relFacet('active')])]);
    await write(store, [node(B, 14, [relFacet('revoked')])]);
    expect(await objects(db, edgeIri, PREDICATE.edgeStatus)).toEqual(['revoked']);
    expect((await rows(db, `SELECT block FROM children WHERE iri = ?1`, [edgeIri]))[0]!.block).toBe(14);
  });
});

describe('custody membership', () => {
  it('a full replacement drops revoked members; it is not made over state from a later block or past an unwritten agent', async () => {
    quiet();
    const { db, store } = await fresh();
    await write(store, [node(A, 10, [profile('a')], { custodyTokens: ['0x' + '01'.repeat(32), '0x' + '02'.repeat(32)] })]);
    await store.setCustodyTokens(['0x' + '02'.repeat(32)], 10);
    await store.flush();
    expect(store.custodyNotReplaced).toBeNull();
    expect((await rows(db, `SELECT token FROM custody_tokens`)).map((r) => r.token)).toEqual(['0x' + '02'.repeat(32)]);

    await write(store, [node(A, 20, [profile('a @20')])]);
    await store.setCustodyTokens([], 15);
    await store.flush();
    expect(store.custodyNotReplaced).toMatch(/holds state from a block after 15/);
    expect(await rows(db, `SELECT token FROM custody_tokens`)).toHaveLength(1);

    await store.upsert([node(B, 30, [offeringsFacet(B, [{ ...offering(B, 's', 'x'), iri: 'not an iri' }])])]);
    await store.setCustodyTokens([], 30);
    await store.flush();
    expect(store.custodyNotReplaced).toMatch(/1 agent\(s\) of this run were not written/);
    expect(await rows(db, `SELECT token FROM custody_tokens`)).toHaveLength(1);
  });

  it('added tokens join the set without replacing it, and the custody table links no token to an agent', async () => {
    const { db, store } = await fresh();
    await store.addCustodyTokens([tokenOf(A)]);
    await store.flush();
    await store.addCustodyTokens([tokenOf(B)]);
    await store.flush();
    expect(await read.checkCustody(db, [A], ownerOf(A))).toEqual({ [A]: true });
    expect(await read.checkCustody(db, [B], ownerOf(B))).toEqual({ [B]: true });
    expect((await rows(db, `SELECT name FROM pragma_table_info('custody_tokens')`)).map((r) => r.name)).toEqual(['token']);
  });
});

describe('published works (spec 413)', () => {
  it('a work is recorded under the ontology\'s terms, replaced whole, and withdrawn whole', async () => {
    const { db, store } = await fresh();
    const work = { iri: 'urn:ap:work:eip155:34348:0xaa:art-1', publisher: A, title: 'A guide', releaseId: '0x01', contentCommitment: '0x02', sourceEndpoint: 'https://a.example/a2a', observedAt: '2026-01-01T00:00:00.000Z', vectorIds: ['v1', 'v2'] };
    await store.putWork(work);
    await store.putWork({ ...work, title: 'A guide, revised', vectorIds: ['v3'] });
    expect((await rows(db, `SELECT title, vector_ids FROM works`))).toEqual([{ title: 'A guide, revised', vector_ids: '["v3"]' }]);
    const exported = (await read.exportPage(db)).ntriples;
    expect(exported).toContain(`<${work.iri}>`);
    expect(exported).toContain('"A guide, revised"');
    expect(exported).not.toContain('"A guide"');
    await store.withdrawWork(work.iri);
    expect(await rows(db, `SELECT iri FROM works`)).toEqual([]);
    expect((await read.exportPage(db)).subjects).toBe(0);
  });
});

describe('a full index run into SQLite answers every base read (no graph database)', () => {
  async function indexed(card: Card = twoOfferings(), head = 101) {
    quiet();
    vi.stubGlobal('fetch', routedFetch(() => card));
    const { db, store } = await fresh();
    const r = await (await indexerOn(store, { head })).run();
    return { db, store, r };
  }

  it('projects the named agents with their offerings, attestations and custody', async () => {
    const { db, r } = await indexed();
    expect(r.count).toBe(2);
    expect(r.rejected).toEqual([]);
    expect(r.unwritten).toEqual([]);
    expect(r.custodyNotReplaced).toBeNull();

    const names = await read.listNames(db);
    expect(names.map((n) => n.name).sort()).toEqual(['aaaa.me', 'bbbb.me']);
    const found = await read.searchAgentsPage(db, 'aaaa describes');
    expect(found.results.map((x) => x.name)).toEqual(['aaaa.me']);
    expect(found.results[0]!.description).toBe(description(A, 101));
    expect((await read.searchAgentsPage(db, 'nothing-matches-this')).results).toEqual([]);
    expect((await read.searchAgentsPage(db, '', 1)).truncated).toBe(true);

    expect((await read.lookupAgents(db, [B.toUpperCase().replace('0X', '0x'), '0x' + 'cc'.repeat(20)])).map((x) => x.smartAgent.toLowerCase())).toEqual([B]);
    expect((await read.getOfferings(db, 'aaaa.me')).map((o) => o.description)).toEqual([offeringDescription(A, 's1', 101), offeringDescription(A, 's2', 101)]);
    expect(await read.checkCustody(db, [A, B], ownerOf(A))).toEqual({ [A]: true, [B]: false });
    expect(await read.checkCustody(db, [A, B], ownerOf(B))).toEqual({ [A]: false, [B]: true });

    const agent = await read.getAgent(db, A);
    expect(agent!.agent).toBe(agentIri(CHAIN, A));
    expect(agent!.triples).toContainEqual({ p: PREDICATE.name, o: 'aaaa.me' });
    expect(agent!.triples.filter((t) => t.p === PREDICATE.hasOffering)).toHaveLength(2);
    expect(await read.getAgent(db, 'nobody.me')).toBeNull();

    const facets = await read.getFacets(db);
    expect(facets.tlds).toEqual([{ value: 'me', count: 2 }]);
    expect(facets.undeclaredType + facets.agentTypes.reduce((n, f) => n + f.count, 0)).toBe(2);
  });

  it('an older run that lands after a newer one changes nothing', async () => {
    const { db, store } = await indexed(twoOfferings(), 101);
    const older = await (await indexerOn(store, { head: 100 })).run();
    expect(older.custodyNotReplaced).not.toBeNull();
    expect((await read.lookupAgents(db, [A]))[0]!.description).toBe(description(A, 101));
    expect((await read.listNames(db)).map((n) => n.name).sort()).toEqual(['aaaa.me', 'bbbb.me']);
    expect(await read.checkCustody(db, [B], ownerOf(B))).toEqual({ [B]: true });
  });

  it('the passage of an agent with a refused offering is written from what the index holds', async () => {
    const { db, store } = await indexed(twoOfferings(), 100);
    vi.stubGlobal('fetch', routedFetch(() => twoOfferings(true)));
    const second = await (await indexerOn(store, { head: 101 })).run();
    const v = vectorSink();
    await writeAgentPassages(v.ai as never, v.index as never, second.nodes, undefined, (n) => store.storedOfferingDescriptions(n));
    expect((await read.getOfferings(db, A)).map((o) => o.description)).toEqual([offeringDescription(A, 's1', 101), offeringDescription(A, 's2', 100)]);
    expect(v.textOf(A)).toContain(offeringDescription(A, 's2', 100));
    expect(v.textOf(A)).not.toContain('(refused)');
  });

  it('the export pages every subject once and never carries a custody token', async () => {
    const { db } = await indexed();
    let after = ''; let text = ''; let pages = 0;
    for (;;) {
      const p = await read.exportPage(db, after, 2);
      text += p.ntriples; pages++;
      if (!p.next) break;
      after = p.next;
    }
    expect(pages).toBeGreaterThan(1);
    expect(text).toContain(`<${agentIri(CHAIN, A)}> <${PREDICATE.name}> "aaaa.me" .`);
    expect(text).toContain(`<${agentIri(CHAIN, A)}> <${PREDICATE.hasOffering}> <${offeringIri(CHAIN, A, 's1')}> .`);
    expect(text).not.toContain(tokenOf(A).slice(2));
    const lines = text.trim().split('\n');
    expect(new Set(lines).size).toBe(lines.length);
  });
});
});
}

suite('node:sqlite', async () => { const db = nodeSqlite(':memory:'); return { db, store: new SqlKbStore(db) }; });

describe('a local D1 database', () => {
  let proxy: { env: { KB_DB: D1Like }; dispose(): Promise<void> };
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ap-town-d1-'));
    writeFileSync(join(dir, 'wrangler.toml'), 'name = "kb-test"\ncompatibility_date = "2026-01-01"\n[[d1_databases]]\nbinding = "KB_DB"\ndatabase_name = "kb-test"\ndatabase_id = "00000000-0000-0000-0000-000000000000"\n');
    const { getPlatformProxy } = await import('wrangler');
    proxy = (await getPlatformProxy({ configPath: join(dir, 'wrangler.toml'), persist: false })) as never;
    await d1Binding(proxy.env.KB_DB, 'local D1').batch(schemaStatements().map((sql) => ({ sql })));
  }, 60_000);
  afterAll(async () => { await proxy?.dispose(); });
  suite('rules', async () => {
    const db = d1Binding(proxy.env.KB_DB, 'local D1');
    await db.batch(TABLES.map((t) => ({ sql: `DELETE FROM ${t}` })));
    return { db, store: new SqlKbStore(db) };
  });
});
