// The discovery reads over the public index on SQLite / D1 (spec 459) — the same answers `graphdb.ts` gives over
// GraphDB, with no graph database. Every route's response shape is the one its callers already read; what changes
// is only where the rows come from. The index is written by the indexer alone (`@ap-town/kb` holds the schema).
//
// Nothing here builds SQL from a caller's text: every value is a bound parameter. The custody table is reached by
// exactly ONE function, `checkCustody`, which asks only whether named tokens exist (ADR-0040) — no other query
// names it, and the export below never reads it.
import { AGENT_COLUMNS, AGENT_INTEGER_COLUMNS, NS, P, RDF_TYPE, rows, type SqlClient, type SqlRow, type SqlValue } from '@ap-town/kb';
import { parseCapabilityIds } from '@agenticprimitives/capability-claims';
import { decodeDistribution } from './distribution.js';
import {
  AGENTS_PER_READ_MAX, InputBoundError, SEARCH_MAX_LIMIT, derivedTypeSlug, KIND_CLASS, agentTypeConcepts, checkedKindFilter, type KindFilter,
  type AgentResult, type AttestationResult, type Facets, type FacetCount, type NameListing, type OfferingResult, type RelationshipResult, type SearchPage,
} from './graphdb.js';

const AGENT_SELECT = `SELECT iri, sa, ${[...Object.keys(AGENT_COLUMNS), ...Object.keys(AGENT_INTEGER_COLUMNS), 'kind'].join(', ')} FROM agents`;
const str = (v: SqlValue | undefined): string | null => (v === null || v === undefined || v === '' ? null : String(v));
const count = (v: SqlValue | undefined): number => (v === null || v === undefined || v === '' ? 0 : Number(v));
const localName = (iri: string | null): string | null => (iri ? (iri.split('#').pop() ?? null) : null);

function agentResult(r: SqlRow): AgentResult {
  const edges = count(r.active_edge_count), atts = count(r.attestation_count);
  const facets: string[] = [];
  if (str(r.name)) facets.push('naming');
  if (str(r.lifecycle_status)) facets.push('registry');
  if (str(r.display_name) || str(r.description) || str(r.skills) || str(r.languages) || str(r.regions) || str(r.focus_areas)) facets.push('profile');
  // The name record's description is a DISCOVERY signal, not a profile one (the two descriptions are different facts).
  if (str(r.app_context) || str(r.org_role) || str(r.service_url) || str(r.site_url) || str(r.name_description)) facets.push('discovery');
  if (edges > 0) facets.push('relationship');
  if (atts > 0) facets.push('attestation');
  const skills = str(r.skills);
  return {
    agent: String(r.iri),
    smartAgent: str(r.smart_agent) ?? '',
    name: str(r.name),
    shaclConforms: r.conforms !== 'false',
    registryStatus: str(r.lifecycle_status),
    displayName: str(r.display_name),
    description: str(r.description),
    nameDescription: str(r.name_description),
    skills,
    capabilityIds: parseCapabilityIds(skills ?? undefined),
    languages: str(r.languages),
    regions: str(r.regions),
    focusAreas: str(r.focus_areas),
    distribution: decodeDistribution(str(r.distribution) ?? undefined),
    a2aEndpoint: str(r.a2a_endpoint),
    mcpEndpoint: str(r.mcp_endpoint),
    appContext: str(r.app_context),
    orgRole: str(r.org_role),
    serviceUrl: str(r.service_url),
    siteUrl: str(r.site_url),
    activeRelationships: edges,
    attestations: atts,
    validAttestations: count(r.valid_attestation_count),
    independentEndorsers: count(r.independent_endorser_count),
    kind: localName(str(r.kind)),
    agentType: derivedTypeSlug(str(r.agent_type) ?? undefined),
    tld: str(r.tld),
    serviceRole: str(r.service_role),
    facets,
  };
}

/** Most distinct words one search may carry (each is one bound parameter). */
export const SEARCH_WORDS_MAX = 60;

/** The free-text filter, the rule `searchFilterClause` states for the graph store: every word of three characters
 *  or more must appear SOMEWHERE in the agent's public text (name, display name, both descriptions, skills, focus
 *  areas); a query of nothing but short words matches the literal phrase in name, display name or description.
 *  Substring matching on purpose — it is what the callers already get — and no ranking: the order stays by name. */
export function searchFilter(q: string): { where: string; params: SqlValue[] } {
  const words = [...new Set(q.trim().toLowerCase().split(/[^a-z0-9]+/i).filter((w) => w.length > 2))];
  if (words.length > SEARCH_WORDS_MAX) throw new InputBoundError(`a search names ${words.length} words; at most ${SEARCH_WORDS_MAX} per call`);
  if (words.length) return { where: words.map(() => `instr(search_text, ?) > 0`).join(' AND '), params: words };
  if (!q.trim()) return { where: '1 = 1', params: [] };
  const phrase = q.toLowerCase();
  return { where: `(instr(lower(coalesce(name, '')), ?) > 0 OR instr(lower(coalesce(display_name, '')), ?) > 0 OR instr(lower(coalesce(description, '')), ?) > 0)`, params: [phrase, phrase, phrase] };
}

export async function searchAgentsPage(db: SqlClient, q: string, limit = 25): Promise<SearchPage> {
  const want = Math.min(Math.max(limit, 1), SEARCH_MAX_LIMIT);
  const f = searchFilter(q);
  // Over-fetch by ONE so truncation is detected rather than assumed.
  const found = await rows(db, `${AGENT_SELECT} WHERE ${f.where} ORDER BY name, iri LIMIT ?`, [...f.params, want + 1]);
  const results = found.slice(0, want).map(agentResult);
  return { results, truncated: found.length > want, limit: want, returned: results.length };
}

/** A listing by kind — the same rule and the same closed filter as the graph store's `listAgentsByKind`. */
export async function listAgentsByKind(db: SqlClient, filter: KindFilter, limit = 100): Promise<SearchPage> {
  const f = checkedKindFilter(filter);
  const want = Math.min(Math.max(limit, 1), SEARCH_MAX_LIMIT);
  const where: string[] = [], params: SqlValue[] = [];
  if (f.kind) { where.push('kind = ?'); params.push(`${NS.ap}${KIND_CLASS[f.kind]}`); }
  if (f.agentType) { where.push('agent_type IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(agentTypeConcepts(f.agentType).map((c) => `${NS.ap}${c}`))); }
  if (f.tld) { where.push('tld = ?'); params.push(f.tld); }
  const found = await rows(db, `${AGENT_SELECT} WHERE ${where.join(' AND ')} ORDER BY name, iri LIMIT ?`, [...params, want + 1]);
  const results = found.slice(0, want).map(agentResult);
  return { results, truncated: found.length > want, limit: want, returned: results.length };
}

function boundAgents(list: string[], what: string): void {
  if (list.length > AGENTS_PER_READ_MAX) throw new InputBoundError(`${what} names ${list.length} agents; at most ${AGENTS_PER_READ_MAX} per call — split the request`);
}

/** EXACT, bounded read of the given Smart Agents. An absent address means "not in the index"; a failed read throws. */
export async function lookupAgents(db: SqlClient, smartAgents: string[]): Promise<AgentResult[]> {
  boundAgents(smartAgents, 'a lookup');
  const wanted = [...new Set(smartAgents.map((s) => s.trim().toLowerCase()).filter((s) => /^0x[0-9a-f]{40}$/.test(s)))];
  if (!wanted.length) return [];
  const found = await rows(db, `${AGENT_SELECT} WHERE sa IN (SELECT value FROM json_each(?1)) ORDER BY name, iri`, [JSON.stringify(wanted)]);
  return found.map(agentResult);
}

/** One agent by name (exact) or Smart Agent address (any casing). */
async function agentRow(db: SqlClient, key: string): Promise<SqlRow | null> {
  const found = key.startsWith('0x')
    ? await rows(db, `SELECT iri, smart_agent FROM agents WHERE sa = ?1 ORDER BY iri LIMIT 1`, [key.toLowerCase()])
    : await rows(db, `SELECT iri, smart_agent FROM agents WHERE name = ?1 ORDER BY iri LIMIT 1`, [key]);
  return found[0] ?? null;
}

/** The children an agent links under `link`, each as predicate → values (in the order they were written). */
async function childrenOf(db: SqlClient, agentIri: string, link: string): Promise<Array<{ iri: string; get(p: string): string | undefined; all(p: string): string[] }>> {
  const found = await rows(db,
    `SELECT l.child AS c, f.p AS p, f.o AS o FROM links l JOIN facts f ON f.s = l.child WHERE l.agent = ?1 AND l.link = ?2 ORDER BY l.child, f.p, f.seq`,
    [agentIri, link]);
  const byChild = new Map<string, Map<string, string[]>>();
  for (const r of found) {
    const facts = byChild.get(String(r.c)) ?? new Map<string, string[]>();
    facts.set(String(r.p), [...(facts.get(String(r.p)) ?? []), String(r.o)]);
    byChild.set(String(r.c), facts);
  }
  return [...byChild].map(([iri, facts]) => ({ iri, get: (p) => facts.get(p)?.[0], all: (p) => facts.get(p) ?? [] }));
}

export async function getTrustFabric(db: SqlClient, key: string): Promise<{ relationships: RelationshipResult[]; attestations: AttestationResult[] }> {
  const a = await agentRow(db, key);
  if (!a) return { relationships: [], attestations: [] };
  const me = (str(a.smart_agent) ?? '').toLowerCase();
  const relationships = (await childrenOf(db, String(a.iri), P.hasRelationship))
    // An edge is listed only when it carries every fact that makes it one (the graph query's required patterns).
    .filter((e) => e.get(P.edgeId) !== undefined && e.get(P.edgeSubject) !== undefined && e.get(P.edgeObject) !== undefined && e.get(P.edgeStatus) !== undefined && e.get(P.relationshipTypeId) !== undefined)
    .map((e): RelationshipResult => {
      const subject = e.get(P.edgeSubject)!.toLowerCase();
      const object = e.get(P.edgeObject)!.toLowerCase();
      const direction: 'subject' | 'object' = subject === me ? 'subject' : 'object';
      return {
        edgeId: e.get(P.edgeId)!,
        relationshipType: e.get(P.relationshipType) ?? null,
        relationshipTypeId: e.get(P.relationshipTypeId)!,
        subject, object,
        counterparty: direction === 'subject' ? object : subject,
        direction,
        status: e.get(P.edgeStatus)!,
      };
    })
    .sort((x, y) => (x.edgeId < y.edgeId ? -1 : x.edgeId > y.edgeId ? 1 : 0));
  const attestations = (await childrenOf(db, String(a.iri), P.hasAttestation))
    .filter((t) => t.get(P.attestationUid) !== undefined && t.get(P.credentialType) !== undefined)
    .map((t): AttestationResult => ({
      uid: t.get(P.attestationUid)!,
      credentialType: t.get(P.credentialType)!,
      issuer: t.get(P.attestationIssuer) ?? '',
      valid: t.get(P.attestationValid) === 'true',
      schemaId: t.get(P.attestationSchemaId) ?? '',
      issuedAt: t.get(P.attestationIssuedAt) ? Number(t.get(P.attestationIssuedAt)) : 0,
    }))
    .sort((x, y) => (x.uid < y.uid ? -1 : x.uid > y.uid ? 1 : 0));
  return { relationships, attestations };
}

export async function getOfferings(db: SqlClient, key: string): Promise<OfferingResult[]> {
  const a = await agentRow(db, key);
  if (!a) return [];
  return (await childrenOf(db, String(a.iri), P.hasOffering))
    .filter((o) => o.get(P.skillId) !== undefined)
    .map((o): OfferingResult => ({
      skillId: o.get(P.skillId)!,
      name: o.get(P.offeringName) ?? null,
      description: o.get(P.offeringDescription) ?? null,
      effect: o.get(P.effect) ?? null,
      exposure: o.get(P.exposure) ?? null,
      family: o.get(P.family) ?? null,
      status: o.get(P.offeringStatus) ?? null,
      hasInputSchema: o.get(P.hasInputSchema) === 'true',
      requiredCapabilities: [...new Set(o.all(P.requiredCapability))],
      sourceEndpoint: o.get(P.sourceEndpoint) ?? null,
      observedAt: o.get(P.observedAt) ? Number(o.get(P.observedAt)) : null,
      cardDigest: o.get(P.cardDigest) ?? null,
    }))
    .sort((x, y) => (x.skillId < y.skillId ? -1 : x.skillId > y.skillId ? 1 : 0));
}

/** Everything the index holds about one agent, as predicate / value pairs — its facts and its links to children. */
export async function getAgent(db: SqlClient, key: string): Promise<{ agent: string; triples: { p: string; o: string }[] } | null> {
  const a = await agentRow(db, key);
  if (!a) return null;
  const agent = String(a.iri);
  const [facts, links] = await db.batch([
    { sql: `SELECT p, o FROM facts WHERE s = ?1 ORDER BY p, seq`, params: [agent] },
    { sql: `SELECT link AS p, child AS o FROM links WHERE agent = ?1 ORDER BY link, child`, params: [agent] },
  ]);
  return { agent, triples: [...(facts ?? []), ...(links ?? [])].map((r) => ({ p: String(r.p), o: String(r.o) })) };
}

function nameListing(r: SqlRow): NameListing {
  return {
    name: String(r.name),
    smartAgent: str(r.smart_agent) ?? '',
    registeredAt: r.registered_at === null || r.registered_at === undefined ? null : Number(r.registered_at),
    expiresAt: r.expiry === null || r.expiry === undefined ? null : Number(r.expiry),
    kind: localName(str(r.kind)),
    agentType: derivedTypeSlug(str(r.agent_type) ?? undefined), tld: str(r.tld), serviceRole: str(r.service_role),
    displayName: str(r.display_name),
    description: str(r.description),
    nameDescription: str(r.name_description),
    appContext: str(r.app_context),
    orgRole: str(r.org_role),
    serviceUrl: str(r.service_url),
    siteUrl: str(r.site_url),
  };
}
const page = (limit: number): number => Math.min(Math.max(limit, 1), 500);

/** Every named agent, most recently registered first; names with no recorded registration sort last. */
export async function listNames(db: SqlClient, limit = 100): Promise<NameListing[]> {
  return (await rows(db, `${AGENT_SELECT} WHERE name IS NOT NULL ORDER BY registered_at DESC, name, iri LIMIT ?1`, [page(limit)])).map(nameListing);
}

export async function listAgentsByContext(db: SqlClient, appContext: string, orgRole = '', limit = 100): Promise<NameListing[]> {
  const found = orgRole
    ? await rows(db, `${AGENT_SELECT} WHERE name IS NOT NULL AND app_context = ?1 AND org_role = ?2 ORDER BY name, iri LIMIT ?3`, [appContext, orgRole, page(limit)])
    : await rows(db, `${AGENT_SELECT} WHERE name IS NOT NULL AND app_context = ?1 ORDER BY name, iri LIMIT ?2`, [appContext, page(limit)]);
  return found.map(nameListing);
}

// ── Custody check (ADR-0040) ─────────────────────────────────────────────────────────────────────────────
// MUST hash identically to discovery-indexer/src/custody.ts: sha256(lower(credential) | lower(smartAgent)).
async function custodyToken(credential: string, smartAgent: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${credential.toLowerCase()}|${smartAgent.toLowerCase()}`));
  return '0x' + [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const CUSTODY_CREDENTIAL = /^0x(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const SUBJECT_MAX_CHARS = 42;

/** Which of `smartAgents` does `credential` custody? The ONE read of the custody table: do these exact tokens exist. */
export async function checkCustody(db: SqlClient, smartAgents: string[], credential: string): Promise<Record<string, boolean>> {
  boundAgents(smartAgents, 'a custody check');
  if (!CUSTODY_CREDENTIAL.test(credential)) throw new InputBoundError('credential must be a 0x address or a 0x bytes32 credentialIdDigest');
  if (smartAgents.some((sa) => sa.length > SUBJECT_MAX_CHARS)) throw new InputBoundError(`a subject agent is longer than ${SUBJECT_MAX_CHARS} characters — subjects are Smart Agent addresses`);
  const out: Record<string, boolean> = {};
  const saByToken = new Map<string, string>();
  for (const sa of smartAgents) { out[sa.toLowerCase()] = false; saByToken.set(await custodyToken(credential, sa), sa.toLowerCase()); }
  if (!saByToken.size) return out;
  const found = await rows(db, `SELECT token FROM custody_tokens WHERE token IN (SELECT value FROM json_each(?1))`, [JSON.stringify([...saByToken.keys()])]);
  for (const r of found) { const sa = saByToken.get(String(r.token)); if (sa) out[sa] = true; }
  return out;
}

// ── Facets ───────────────────────────────────────────────────────────────────────────────────────────────
const KIND_SLUG: Record<string, string> = { PersonAgent: 'person', OrganizationAgent: 'org', ServiceAgent: 'service' };
export async function getFacets(db: SqlClient): Promise<Facets> {
  const tally = (found: SqlRow[], map: (v: string) => string | null = (v) => v): FacetCount[] =>
    found.map((r) => ({ value: map(String(r.v ?? '')) ?? '', count: Number(r.n ?? 0) })).filter((f) => f.value).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  const [types, kinds, caps, tlds, undeclared] = await db.batch([
    { sql: `SELECT agent_type AS v, COUNT(*) AS n FROM agents WHERE agent_type IS NOT NULL GROUP BY agent_type` },
    { sql: `SELECT kind AS v, COUNT(*) AS n FROM agents WHERE kind IS NOT NULL GROUP BY kind` },
    { sql: `SELECT f.o AS v, COUNT(DISTINCT f.s) AS n FROM facts f JOIN agents a ON a.iri = f.s WHERE f.p = ?1 GROUP BY f.o`, params: [P.declaresCapabilityId] },
    { sql: `SELECT tld AS v, COUNT(*) AS n FROM agents WHERE tld IS NOT NULL GROUP BY tld` },
    { sql: `SELECT COUNT(*) AS n FROM agents WHERE agent_type IS NULL` },
  ]);
  return {
    agentTypes: tally(types ?? [], (v) => derivedTypeSlug(v)),
    kinds: tally(kinds ?? [], (v) => KIND_SLUG[v.split('#').pop() ?? ''] ?? null),
    capabilityIds: tally(caps ?? []),
    tlds: tally(tlds ?? []),
    undeclaredType: Number(undeclared?.[0]?.n ?? 0),
  };
}

// ── Export ───────────────────────────────────────────────────────────────────────────────────────────────
// The public index as N-Triples, a page of subjects at a time: what a domain that WANTS a graph store loads into
// its own. Agents, their children and the links between them, and published works — each under the ontology terms
// the indexer wrote it with. Never custody (ADR-0040).
const ntLiteral = (v: string): string => `"${v.replace(/[\\"\n\r\t]/g, (c) => (c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\t' ? '\\t' : `\\${c}`))
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u001f\u007f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`;
const XSD = 'http://www.w3.org/2001/XMLSchema#';
function ntObject(o: string, kind: string): string {
  if (kind === 'iri') return `<${o}>`;
  if (kind === 'num') return `${ntLiteral(o)}^^<${XSD}${/^-?\d+$/.test(o) ? 'integer' : 'double'}>`;
  if (kind === 'bool') return `${ntLiteral(o)}^^<${XSD}boolean>`;
  return ntLiteral(o);
}
export const EXPORT_PAGE_MAX = 500;

/** One page of the export: the subjects after `after` (exclusive), in IRI order. `next` is the cursor for the
 *  following page, or null when this one is the last. */
export async function exportPage(db: SqlClient, after = '', limit = 200): Promise<{ ntriples: string; subjects: number; next: string | null }> {
  const n = Math.min(Math.max(limit, 1), EXPORT_PAGE_MAX);
  const subjects = (await rows(db,
    `SELECT iri FROM (SELECT iri FROM agents UNION SELECT iri FROM children UNION SELECT iri FROM works) WHERE iri > ?1 ORDER BY iri LIMIT ?2`,
    [after, n + 1])).map((r) => String(r.iri));
  const pageOf = subjects.slice(0, n);
  if (!pageOf.length) return { ntriples: '', subjects: 0, next: null };
  const ids = JSON.stringify(pageOf);
  const [facts, kids, links] = await db.batch([
    { sql: `SELECT s, p, o, kind FROM facts WHERE s IN (SELECT value FROM json_each(?1)) ORDER BY s, p, seq`, params: [ids] },
    { sql: `SELECT iri, type FROM children WHERE iri IN (SELECT value FROM json_each(?1))`, params: [ids] },
    { sql: `SELECT agent, link, child FROM links WHERE agent IN (SELECT value FROM json_each(?1)) ORDER BY agent, link, child`, params: [ids] },
  ]);
  const lines: string[] = [];
  for (const f of facts ?? []) lines.push(`<${f.s}> <${f.p}> ${ntObject(String(f.o), String(f.kind))} .`);
  for (const c of kids ?? []) lines.push(`<${c.iri}> <${RDF_TYPE}> <${c.type}> .`);
  for (const l of links ?? []) lines.push(`<${l.agent}> <${l.link}> <${l.child}> .`, `<${l.child}> <${P.ofAgent}> <${l.agent}> .`);
  return { ntriples: lines.join('\n') + '\n', subjects: pageOf.length, next: subjects.length > n ? pageOf[pageOf.length - 1]! : null };
}

/** Whether the index answers at all, and how much it holds — for `/health`. */
export async function indexSize(db: SqlClient): Promise<{ agents: number }> {
  return { agents: Number((await rows(db, `SELECT COUNT(*) AS n FROM agents`))[0]?.n ?? 0) };
}

export { NS };
