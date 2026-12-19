-- The public index on SQLite (spec 459). One database per town; the indexer is its only writer, the discovery
-- service its reader. Everything here is derived from the chain and from what owners publish (ADR-0040), so the
-- whole database is rebuildable by a full index run: wiping it is a rebuild, never a bereavement.

-- What the store holds about a subject, one row per value. `s` is the subject IRI (an agent or a child node),
-- `p` the ontology predicate IRI, `o` the value in its lexical form, `kind` one of lit | num | bool | iri.
-- A multivalued predicate is several rows (`seq` 0, 1, …). This is the record; `agents` is projected from it.
CREATE TABLE IF NOT EXISTS facts (
  s    TEXT    NOT NULL,
  p    TEXT    NOT NULL,
  seq  INTEGER NOT NULL,
  o    TEXT    NOT NULL,
  kind TEXT    NOT NULL,
  PRIMARY KEY (s, p, seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS facts_p ON facts (p);

-- One row per Smart Agent: the single-valued facts every list, search and lookup reads, projected from `facts`
-- by ONE statement in the same transaction that wrote them (they cannot drift). `sa` is the lowercased address.
-- `block` is the block every chain read of the projection was made at; a write never replaces a later block.
CREATE TABLE IF NOT EXISTS agents (
  iri   TEXT PRIMARY KEY,
  sa    TEXT    NOT NULL,
  block INTEGER NOT NULL,
  smart_agent TEXT,
  name TEXT,
  conforms TEXT,
  display_name TEXT,
  description TEXT,
  name_description TEXT,
  skills TEXT,
  languages TEXT,
  regions TEXT,
  focus_areas TEXT,
  distribution TEXT,
  a2a_endpoint TEXT,
  mcp_endpoint TEXT,
  app_context TEXT,
  org_role TEXT,
  service_url TEXT,
  site_url TEXT,
  lifecycle_status TEXT,
  active_edge_count TEXT,
  attestation_count TEXT,
  valid_attestation_count TEXT,
  independent_endorser_count TEXT,
  agent_type TEXT,
  tld TEXT,
  service_role TEXT,
  registered_at INTEGER,
  expiry INTEGER,
  kind TEXT,
  search_text TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS agents_sa ON agents (sa);
CREATE INDEX IF NOT EXISTS agents_name ON agents (name);
CREATE INDEX IF NOT EXISTS agents_context ON agents (app_context, org_role);

-- A child node an agent's facet projects (an offering, a relationship edge, an attestation). Its facts are rows of
-- `facts` under its own IRI. A relationship edge is SHARED by its two endpoints, so it carries its own block.
CREATE TABLE IF NOT EXISTS children (
  iri   TEXT PRIMARY KEY,
  type  TEXT    NOT NULL,
  block INTEGER NOT NULL
);

-- agent → child, under the link predicate the facet owns. One row is both directions of the link.
CREATE TABLE IF NOT EXISTS links (
  agent TEXT NOT NULL,
  link  TEXT NOT NULL,
  child TEXT NOT NULL,
  PRIMARY KEY (agent, link, child)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS links_child ON links (child);

-- Custody membership (ADR-0040): opaque, public, chain-reproducible tokens. No column links a token to an agent,
-- and the only read is "do these exact tokens exist".
CREATE TABLE IF NOT EXISTS custody_tokens (
  token TEXT PRIMARY KEY
) WITHOUT ROWID;

-- Published works (spec 413): public AND owner-released shelf documents, written after the release verified.
CREATE TABLE IF NOT EXISTS works (
  iri TEXT PRIMARY KEY,
  publisher TEXT NOT NULL,
  title TEXT NOT NULL,
  release_id TEXT NOT NULL,
  content_commitment TEXT NOT NULL,
  source_endpoint TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  vector_ids TEXT NOT NULL DEFAULT '[]'
);

-- Never holds a row. A write inserts ok = 0 here when the store already holds a later block, which fails the
-- check and rolls the whole transaction back: the write applies whole or not at all.
CREATE TABLE IF NOT EXISTS kb_guard (
  ok INTEGER NOT NULL CONSTRAINT kb_superseded CHECK (ok = 1)
);

CREATE TABLE IF NOT EXISTS kb_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;
INSERT OR IGNORE INTO kb_meta (key, value) VALUES ('schema', '1');
