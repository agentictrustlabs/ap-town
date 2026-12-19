// The public index on SQLite (spec 459): the one SQL seam the indexer (writer) and the discovery service (reader)
// share, and the vocabulary both sides must agree on. Pure: no Node, no Worker, no network in this entry. The
// transports that need a platform are `./d1` (a Worker binding or Cloudflare's REST API) and `./node` (a file).

export type SqlValue = string | number | null;
export interface SqlStatement { sql: string; params?: SqlValue[] }
export type SqlRow = Record<string, SqlValue>;

/** One SQLite database. `batch` runs its statements in order in ONE transaction — all apply or none — and returns
 *  each statement's rows. It throws when any statement fails. Every transport must keep that promise;
 *  `assertAtomic` checks it against the live database. */
export interface SqlClient {
  batch(statements: SqlStatement[]): Promise<SqlRow[][]>;
  describe(): string;
}

export async function rows(client: SqlClient, sql: string, params: SqlValue[] = []): Promise<SqlRow[]> {
  return (await client.batch([{ sql, params }]))[0] ?? [];
}

/** Proves a transport applies a batch whole or not at all: a batch whose second statement must fail may leave
 *  nothing of its first. Run before a write session over a transport whose documentation does not state it. */
export async function assertAtomic(client: SqlClient): Promise<void> {
  const nonce = `probe-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let failed = false;
  try {
    await client.batch([
      { sql: `INSERT OR REPLACE INTO kb_meta (key, value) VALUES ('atomicity-probe', ?1)`, params: [nonce] },
      { sql: `INSERT INTO kb_guard (ok) VALUES (0)` },
    ]);
  } catch { failed = true; }
  const left = await rows(client, `SELECT value FROM kb_meta WHERE key = 'atomicity-probe'`);
  if (left.some((r) => r.value === nonce)) {
    await client.batch([{ sql: `DELETE FROM kb_meta WHERE key = 'atomicity-probe'` }]);
    throw new Error(`${client.describe()} does not apply a batch atomically — refusing to write through it`);
  }
  if (!failed) throw new Error(`${client.describe()} accepted a row the guard table must refuse — the schema is not the public index's`);
}

// ── Vocabulary ─────────────────────────────────────────────────────────────────────────────────────────
// Full IRIs, the same ones the indexer's projectors emit (a test there holds the two to each other).
export const NS = {
  ap: 'https://agenticprimitives.dev/ns/core#',
  apnam: 'https://agenticprimitives.dev/ns/naming#',
  apreg: 'https://agenticprimitives.dev/ns/registry#',
  approf: 'https://agenticprimitives.dev/ns/profile#',
  apdisc: 'https://agenticprimitives.dev/ns/discovery#',
  apatt: 'https://agenticprimitives.dev/ns/attestation#',
} as const;

export const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
export const SH_CONFORMS = 'http://www.w3.org/ns/shacl#conforms';
export const AGENT_CLASS = `${NS.ap}Agent`;
/** The three root kinds (ADR-0046), as the classes an agent node is typed with. */
export const KIND_CLASSES = [`${NS.ap}PersonAgent`, `${NS.ap}OrganizationAgent`, `${NS.ap}ServiceAgent`] as const;

/** `agents` column → the predicate whose first value it holds. The ONE map: the writer builds its projection
 *  statement from it and the reader selects these columns. A column added here is added to the migration. */
export const AGENT_COLUMNS = {
  smart_agent: `${NS.ap}smartAgent`,
  name: `${NS.apnam}name`,
  conforms: SH_CONFORMS,
  display_name: `${NS.approf}displayName`,
  description: `${NS.approf}description`,
  name_description: `${NS.apnam}description`,
  skills: `${NS.approf}skills`,
  languages: `${NS.approf}languages`,
  regions: `${NS.approf}regions`,
  focus_areas: `${NS.approf}focusAreas`,
  distribution: `${NS.approf}distribution`,
  a2a_endpoint: `${NS.approf}a2aEndpoint`,
  mcp_endpoint: `${NS.approf}mcpEndpoint`,
  app_context: `${NS.apdisc}appContext`,
  org_role: `${NS.apdisc}orgRole`,
  service_url: `${NS.apdisc}serviceUrl`,
  site_url: `${NS.apdisc}siteUrl`,
  lifecycle_status: `${NS.apreg}lifecycleStatus`,
  active_edge_count: `${NS.ap}activeEdgeCount`,
  attestation_count: `${NS.ap}attestationCount`,
  valid_attestation_count: `${NS.ap}validAttestationCount`,
  independent_endorser_count: `${NS.ap}independentEndorserCount`,
  agent_type: `${NS.ap}agentType`,
  tld: `${NS.apnam}tld`,
  service_role: `${NS.ap}serviceRole`,
} as const satisfies Record<string, string>;

/** Integer columns, ordered numerically (`/names` lists most recently registered first). */
export const AGENT_INTEGER_COLUMNS = {
  registered_at: `${NS.apnam}registeredAt`,
  expiry: `${NS.apnam}expiry`,
} as const satisfies Record<string, string>;

/** The columns free-text search reads, in the order `search_text` joins them (one per line, lowercased). */
export const SEARCH_COLUMNS = ['name', 'display_name', 'description', 'name_description', 'skills', 'focus_areas'] as const;

/** Predicates the reader names when it assembles child nodes and facets. */
export const P = {
  declaresCapabilityId: `${NS.approf}declaresCapabilityId`,
  blockNumber: `${NS.apreg}blockNumber`,
  hasOffering: `${NS.apdisc}hasOffering`,
  hasRelationship: `${NS.ap}hasRelationship`,
  hasAttestation: `${NS.ap}hasAttestation`,
  ofAgent: `${NS.apdisc}ofAgent`,
  // relationship edge
  edgeId: `${NS.ap}edgeId`,
  edgeSubject: `${NS.ap}edgeSubject`,
  edgeObject: `${NS.ap}edgeObject`,
  edgeStatus: `${NS.ap}edgeStatus`,
  relationshipType: `${NS.ap}relationshipType`,
  relationshipTypeId: `${NS.ap}relationshipTypeId`,
  // attestation
  attestationUid: `${NS.apatt}uid`,
  credentialType: `${NS.apatt}credentialType`,
  attestationIssuer: `${NS.ap}attestationIssuer`,
  attestationValid: `${NS.ap}attestationValid`,
  attestationSchemaId: `${NS.ap}attestationSchemaId`,
  attestationIssuedAt: `${NS.ap}attestationIssuedAt`,
  // offering
  skillId: `${NS.apdisc}skillId`,
  offeringName: `${NS.apdisc}offeringName`,
  offeringDescription: `${NS.apdisc}offeringDescription`,
  effect: `${NS.apdisc}effect`,
  exposure: `${NS.apdisc}exposure`,
  family: `${NS.apdisc}family`,
  offeringStatus: `${NS.apdisc}offeringStatus`,
  hasInputSchema: `${NS.apdisc}hasInputSchema`,
  requiredCapability: `${NS.apdisc}requiredCapability`,
  sourceEndpoint: `${NS.apdisc}sourceEndpoint`,
  observedAt: `${NS.apdisc}observedAt`,
  cardDigest: `${NS.apdisc}cardDigest`,
} as const;

/** The value a fact row holds, as the store keeps it. */
export type FactKind = 'lit' | 'num' | 'bool' | 'iri';
