// Facet projectors — the extension point for "every on-chain datum that relates to a Smart Agent".
//
// Each projector reads ONE on-chain source for a given SA and emits an ontology-shaped, SHACL-tagged
// facet. The indexer runs ALL projectors per agent and merges their facets into a single A-box node keyed
// by the SA. Adding a source = drop a FacetProjector here; the pipeline, store, and UI are unchanged.

import { fetchTextBounded, type PushHostResolver } from '@agenticprimitives/a2a/standard';
import { parseCapabilityIds } from '@agenticprimitives/capability-claims';
import { keccak256, toBytes, type Address, type Hex, type PublicClient } from 'viem';
import { RESOLVER_ABI, NAME_REGISTRY_ABI, REGISTRY_ABI, REGISTRY_STATUS, PROFILE_RESOLVER_ABI, NAME_ATTR_RESOLVER_ABI, RELATIONSHIP_ABI, EDGE_STATUS } from './abi.js';
import {
  PREDICATE, SHAPE, OFFERING_CLASS, offeringIri,
  RELATIONSHIP_EDGE_CLASS, ATTESTATION_CLASS, relationshipEdgeIri, attestationIri, relationshipTypeLabel,
  AGENT_TYPE_PRED, SERVICE_ROLE_PRED, agentTypeConcept,
} from './ontology.js';
import type { ProjectedChildNode, ProjectedFacet } from './store.js';
import { iri } from './sparql-terms.js';
import { answered, isChainAnswer } from './errors.js';

void RESOLVER_ABI;

/** A pre-scanned attestation (from the one Attested-log sweep), grouped by subject. `schemaId` carries the
 *  endorsed capability's skillId for a capability endorsement (`= keccak256(capabilityId)`); `issuedAt` is
 *  the on-chain epochBucket (attest time / EPOCH_SECONDS). Both are undefined only when the per-uid row
 *  read failed. */
export interface AttestationHit { uid: Hex; credentialType: Hex; issuer: Address; valid: boolean; schemaId?: Hex; issuedAt?: number }

export interface ProjectCtx {
  client: PublicClient;
  chainId: number;
  sa: Address;
  name: string | null;
  node: Hex;
  /** AgentNameRegistry — name-record storage views (registeredAt / expiry). */
  nameRegistry: Address;
  resolver: Address;
  /** AgentNameResolver attribute store (spec 280) — node-keyed a2aEndpoint/mcpEndpoint read via getString. */
  nameResolver: Address;
  registry: Address | null;
  profileResolver: Address;
  relationship: Address;
  discoveryRegistryId: string;
  /** subject(lowercased) → attestations, pre-scanned once by the indexer. */
  attestations: Map<string, AttestationHit[]>;
  /** Whether the Attested-log sweep actually RAN for this projection. An empty `attestations` map with
   *  `attestationsScanned: false` means "unknown", not "none" (ADR-0013) — see the attestation projector. */
  attestationsScanned: boolean;
  /** Host judgement for record-derived URLs (see `IndexerConfig.outbound`). */
  outbound?: { resolveHost?: PushHostResolver; requireResolution?: boolean };
}

export interface FacetProjector {
  kind: string;
  project(ctx: ProjectCtx): Promise<ProjectedFacet>;
}

const ZERO32 = `0x${'00'.repeat(32)}`;
// On-chain profile predicate id. AgentProfileResolver writes under keccak256("atl:<key>")
// (AgentProfilePredicates.ATL_*); the bare keccak256("<key>") used before never matched, so profile facets
// silently never projected. Prefix the canonical `atl:` namespace so reads hit the stored predicate.
const pred = (key: string) => keccak256(toBytes(`atl:${key}`));
const sha = (b: Hex) => `sha256:${b.slice(2)}`;
const urn = (s: string) => keccak256(toBytes(s));

/** Naming facet — canonical name + node (always present; it's how we found the agent), plus the
 *  name-record metadata off AgentNameRegistry storage (registeredAt / expiry — ADR-0040: plain
 *  on-chain views, so the KB can answer "names by registration time" without a log scan). */
const naming: FacetProjector = {
  kind: 'naming',
  async project({ client, nameRegistry, name, node }) {
    const data: Record<string, unknown> = { [PREDICATE.name]: name, [PREDICATE.node]: node };
    // Every read of a projection either answers (a revert is the chain's "none") or fails the projection (audit R9-3): an
    // outage never reads as an empty value, so an agent is never rewritten from a read that did not happen.
    const registeredAt = (await answered(client.readContract({ address: nameRegistry, abi: NAME_REGISTRY_ABI, functionName: 'registeredAt', args: [node] }), 0n)) as bigint;
    if (registeredAt > 0n) data[PREDICATE.nameRegisteredAt] = Number(registeredAt);
    const expiry = (await answered(client.readContract({ address: nameRegistry, abi: NAME_REGISTRY_ABI, functionName: 'expiry', args: [node] }), 0n)) as bigint;
    if (expiry > 0n) data[PREDICATE.nameExpiry] = Number(expiry);
    // spec 346 §8.5 — the root suffix of the on-chain name (`.agent` = untyped legacy; the typed
    // roots name a derived type). A projection of the string, never parsed as authority.
    if (name) { const tld = name.split('.').pop(); if (tld) data[PREDICATE.tld] = tld; }
    return { kind: 'naming', present: true, shapeIri: SHAPE.CanonicalAgentId, conforms: !!name, data };
  },
};

// Profile properties keyed by SA on the AgentProfileResolver (getStringProperty).
//
// G6 — `authOrigin` is NOT here. `packages/agent-profile/src/constants.ts` defines
// AUTH_ORIGIN = keccak256("authOrigin") with NO `atl:` prefix (spec 217), while `pred()` below prefixes
// everything, so this projector read keccak256("atl:authOrigin") — a key nothing has ever written. Spec 229
// states authOrigin is deliberately NOT written on-chain, so the predicate is also unregistered in
// OntologyTermRegistry and the write path reverts PredicateNotActive(). BOTH sides are therefore empty on
// chain: there is no data under either key to preserve, and the facet-registries doc's two options are
// "drop it from PROFILE_KEYS, or align the constant and register the term — but pick one". Dropping the
// read is the side with no on-chain data and no governance cost, so that is what is done here. The SDK
// constant is left untouched (it is spec-217 correct and not owned by this app).
const PROFILE_KEYS: Array<[string, string]> = [
  ['displayName', PREDICATE.displayName],
  // G8 — the SA-keyed tier: the agent's OWN self-description, written by the agent (`onlyAgent`
  // setStringProperty), surviving a rename and existing for nameless agents. The name-record description
  // is a different fact and now lands under `apnam:description` (see NAME_ATTR_KEYS below).
  ['description', PREDICATE.description],
  // ADR-0051 — publicly-asserted CAPABILITY ids. Read below rather than here, because it consults two
  // predicates (the current `atl:capabilities`, and `atl:skills` for an agent that has not published
  // since the rename) and this loop is one key → one predicate.
  // G2/G3/G4 — owner-asserted discovery-ranking facets on the same rail. Registered on-chain by
  // packages/contracts/script/AddDiscoveryPredicates.s.sol; unregistered predicates revert on write, so
  // these three are read paths for data that CAN now be written (the G5 rule, applied forward).
  ['languages', PREDICATE.languages],   // BCP-47, comma-separated, lowercase
  ['regions', PREDICATE.regions],       // ISO 3166 / GeoFeatureRegistry codes, comma-separated, uppercase
  ['focusAreas', PREDICATE.focusAreas], // subject-domain labels, comma-separated
  // spec 347 §8.5 — the JCS JSON of an AgentDistributionV1 (how to obtain + run the agent's software), stored
  // as a plain string literal; never parsed here (the MCP decodes it fail-closed). Public on-chain data.
  ['distribution', PREDICATE.distribution],
];
// Endpoint records keyed by NODE on the AgentNameResolver attribute store (getString) — spec 280. These
// live on a DIFFERENT resolver than the profile properties (the connect ceremony writes them via
// setStringAttribute(node, …)); reading them off the profileResolver/by-address silently returned nothing.
const NAME_ATTR_KEYS: Array<[string, string]> = [
  ['a2aEndpoint', PREDICATE.a2aEndpoint], // the agent's A2A host (its live skills card + offering crawl source)
  ['mcpEndpoint', PREDICATE.mcpEndpoint],
  ['appContext', PREDICATE.appContext],
  ['orgRole', PREDICATE.orgRole],
  ['serviceUrl', PREDICATE.serviceUrl],
  ['siteUrl', PREDICATE.siteUrl],
  // G8 — the node-keyed name-record description. This used to map to PREDICATE.description, the SAME IRI
  // the SA-keyed profile description above uses, into the SAME `data` object. Since this loop runs SECOND,
  // a name-record description silently DESTROYED the agent's own profile description; the reverse could
  // never happen, so the "winner" was decided by nothing but source order in this file. They are not the
  // same fact: tier 3 is written by the AGENT about itself and survives a rename; tier 2 is written by the
  // NAME's owner about the registration and transfers with the name. Distinct IRI (`apnam:description`) —
  // both are now projected, nothing is lost, and consumers pick the tier they mean.
  ['description', PREDICATE.nameDescription],
];

// G8 GUARD — the collision above was invisible because two independent key lists merged into one flat
// `data` object with no check. Any future entry that reuses an IRI across (or within) the two tiers now
// fails LOUDLY at module load instead of silently deciding the winner by loop order. This is the
// structural half of the fix: renaming one key stops today's bug, this stops the next one.
{
  const seen = new Map<string, string>();
  for (const [tier, keys] of [['PROFILE_KEYS', PROFILE_KEYS], ['NAME_ATTR_KEYS', NAME_ATTR_KEYS]] as const) {
    for (const [key, iri] of keys) {
      const prior = seen.get(iri);
      if (prior) throw new Error(`projector IRI collision: ${tier}.${key} → ${iri} is already written by ${prior}. Two tiers merging into one \`data\` object under one IRI means the later loop silently clobbers the earlier (facet-registries G8). Give the second one its own predicate.`);
      seen.set(iri, `${tier}.${key}`);
    }
  }
}

/** Profile facet — profile properties (AgentProfileResolver, SA-keyed) + the spec-280 endpoint records
 *  (AgentNameResolver, node-keyed). Both tiers merge into ONE `data` object, so their IRIs must be
 *  disjoint — enforced by the guard above (G8). */
const profile: FacetProjector = {
  kind: 'profile',
  async project({ client, profileResolver, nameResolver, sa, node }) {
    const data: Record<string, unknown> = {};
    for (const [key, iri] of PROFILE_KEYS) {
      const v = (await answered(client.readContract({ address: profileResolver, abi: PROFILE_RESOLVER_ABI, functionName: 'getStringProperty', args: [sa, pred(key)] }), '')) as string;
      if (v) data[iri] = v;
    }
    for (const [key, iri] of NAME_ATTR_KEYS) {
      const v = (await answered(client.readContract({ address: nameResolver, abi: NAME_ATTR_RESOLVER_ABI, functionName: 'getString', args: [node, pred(key)] }), '')) as string;
      if (v) data[iri] = v;
    }
    // spec 346 §2.3 — the SA-keyed derived type (bytes32 enum) → the agentTypeScheme concept, and its role.
    const typeId = (await answered(client.readContract({ address: profileResolver, abi: PROFILE_RESOLVER_ABI, functionName: 'getBytes32Property', args: [sa, AGENT_TYPE_PRED] }), null)) as Hex | null;
    const concept = agentTypeConcept(typeId);
    if (concept) data[PREDICATE.agentType] = { '@id': concept };
    const role = (await answered(client.readContract({ address: profileResolver, abi: PROFILE_RESOLVER_ABI, functionName: 'getStringProperty', args: [sa, SERVICE_ROLE_PRED] }), '')) as string;
    if (role) data[PREDICATE.serviceRole] = role;
    // Spec 331 W2 — project the CAPABILITY IDS out of atl:skills as their own triples.
    //
    // LENIENT by design: any CURIE-shaped token becomes a declaration, WITHOUT checking that a
    // definition for it exists in SkillDefinitionRegistry. That is spec 331 §9 open question 6,
    // answered here, and the reason is that strictness would buy nothing and cost correctness:
    //
    //   - It buys nothing, because the QUERY side is already strict. A matcher only ever looks for
    //     ids it resolved out of the catalog, so an id no catalog contains can never be matched —
    //     projecting it is inert, exactly like the unreferenced definition W0 tolerates.
    //   - It costs correctness, because the check is a network read. A transient RPC failure would
    //     be indistinguishable from "this agent does not declare that capability", and would
    //     silently un-declare a capability at rank time. That is the ADR-0013 silent-degradation
    //     failure, introduced into the one path this spec exists to make trustworthy.
    //
    // It also decouples the waves: an advisor's declaration projects correctly whether or not the
    // steward has published the definition yet.
    // ADR-0051 — the advertised capability ids. ONE mechanism with a documented migration (ADR-0013):
    // `atl:capabilities` is the rail; `atl:skills` is that same rail under the name it had before the
    // vocabulary settled, and an agent that has not published since still has its ids there. Same
    // contract, same owner, same kind of value — only the key moved.
    const readProfile = async (curie: string): Promise<string> =>
      (await answered(client.readContract({ address: profileResolver, abi: PROFILE_RESOLVER_ABI, functionName: 'getStringProperty', args: [sa, pred(curie)] }), '')) as string;
    const capabilityCsv = (await readProfile('capabilities')) || (await readProfile('skills'));
    if (capabilityCsv) {
      data[PREDICATE.capabilities] = capabilityCsv;
      // Deprecated alias, written for ONE release so consumers can move their queries. Dropping a
      // predicate out from under a live query is worse than a duplicated triple for one release.
      data[PREDICATE.skills] = capabilityCsv;
      // The shape rule lives in `capability-claims` (it owns the catalog, so it owns the vocabulary).
      // The copy here demanded a CURIE colon and dropped every dotted id the substrate catalog uses.
      const ids = parseCapabilityIds(capabilityCsv);
      if (ids.length) data[PREDICATE.declaresCapabilityId] = ids;
    }
    const present = Object.keys(data).length > 0;
    return { kind: 'profile', present, shapeIri: SHAPE.AgentProfile, conforms: present, data };
  },
};

/** Registry facet — the AgentRegistryBase entry, if onboarding has written one. */
const registry: FacetProjector = {
  kind: 'registry',
  async project({ client, registry: reg, discoveryRegistryId, name }) {
    // No AgentRegistryBase on this chain (e.g. faithchain until `deploy:registries:faithchain` runs) → absent, never guessed.
    if (!name || !reg) return { kind: 'registry', present: false, shapeIri: SHAPE.RegistryEntry, conforms: true, data: {} };
    const regId = urn(discoveryRegistryId);
    const entryId = urn(`urn:ap:registry-entry:${name}`);
    try {
      const e = (await client.readContract({ address: reg, abi: REGISTRY_ABI, functionName: 'getEntry', args: [regId, entryId] })) as { cardHash: Hex; bindingProofHash: Hex; claimsRoot: Hex; status: number; expiresAt: bigint };
      const live = (await client.readContract({ address: reg, abi: REGISTRY_ABI, functionName: 'isActive', args: [regId, entryId] })) as boolean;
      return {
        kind: 'registry', present: true, shapeIri: SHAPE.RegistryEntry,
        conforms: e.cardHash !== ZERO32 && e.bindingProofHash !== ZERO32 && !!REGISTRY_STATUS[e.status],
        data: { [PREDICATE.lifecycleStatus]: REGISTRY_STATUS[e.status] ?? 'none', [PREDICATE.cardHash]: sha(e.cardHash), [PREDICATE.bindingProofHash]: sha(e.bindingProofHash), [PREDICATE.claimsRoot]: sha(e.claimsRoot), [PREDICATE.expiresAt]: Number(e.expiresAt) || null, live },
      };
    } catch (e) {
      // A revert is the registry's "no such entry"; an outage fails the projection (audit R9-3).
      if (!isChainAnswer(e)) throw e;
      return { kind: 'registry', present: false, shapeIri: SHAPE.RegistryEntry, conforms: true, data: {} };
    }
  },
};

/** Relationship facet — trust-fabric edges where the SA is subject or object (per-SA views, no log scan).
 *
 *  G1: this used to emit `{ 'ap:edges': [ … ], 'ap:edgeCount': n }` — a CURIE key with an array value —
 *  which failed the SPARQL store's IRI-key + scalar-value gate on BOTH counts, so the entire trust fabric
 *  was silently dropped and only ever appeared in the dev JSON-LD store. Edges are now first-class CHILD
 *  NODES (the same `ProjectedChildNode` mechanism the offerings facet uses): each edge is its own subject,
 *  typed `aptrust:TrustGraphEdge` (an EXISTING term from tbox/trust.ttl), carrying the counterparty,
 *  relationship type, direction and status as separate triples — so a SPARQL consumer can filter on
 *  "?a ap:hasRelationship [ ap:relationshipType 'RECOMMENDS' ; ap:edgeStatus 'active' ]" rather than
 *  parsing a stringified blob. The agent itself additionally carries flat, denormalized scalars
 *  (edgeCount / activeEdgeCount) and one `ap:relatedAgent` triple per counterparty, for cheap ranking. */
/** The agent-level predicates each child-bearing facet alone writes: kept as indexed when that facet is unobserved. */
const RELATIONSHIP_AGENT_PREDICATES = [PREDICATE.edgeCount, PREDICATE.activeEdgeCount, PREDICATE.relObject, PREDICATE.edgeDirection];
const ATTESTATION_AGENT_PREDICATES = [PREDICATE.attestationCount, PREDICATE.validAttestationCount, PREDICATE.independentEndorserCount];
const OFFERINGS_AGENT_PREDICATES = [PREDICATE.sourceEndpoint, PREDICATE.observedAt];

const relationship: FacetProjector = {
  kind: 'relationship',
  async project({ client, relationship: rel, sa, chainId }): Promise<ProjectedFacet> {
    const edgeStatus = (s: number) => EDGE_STATUS[s] ?? 'unknown';
    // NO .catch here (ADR-0013): an RPC failure must surface as UNKNOWN (the indexer wraps project() and
    // returns present:false with no `children`, so the store PRESERVES existing edges) — never as "this
    // agent has zero relationships", which would wipe the real trust fabric on a transient read error.
    const collect = async (fn: 'getEdgesBySubject' | 'getEdgesByObject', dir: 'subject' | 'object') => {
      const ids = (await client.readContract({ address: rel, abi: RELATIONSHIP_ABI, functionName: fn, args: [sa] })) as readonly Hex[];
      return Promise.all([...ids].map(async (id) => {
        const e = (await client.readContract({ address: rel, abi: RELATIONSHIP_ABI, functionName: 'getEdge', args: [id] })) as { edgeId: Hex; subject: Address; object_: Address; relationshipType: Hex; status: number };
        return {
          id, dir, subject: e.subject.toLowerCase(), object: e.object_.toLowerCase(),
          counterparty: (dir === 'subject' ? e.object_ : e.subject).toLowerCase(),
          type: e.relationshipType, status: edgeStatus(e.status),
        };
      }));
    };
    // A revert leaves the edges unobserved: the store keeps the indexed ones and this facet's agent-level predicates. An
    // outage fails the projection, so the agent is not rewritten at all (audit R9-3).
    let edges: Awaited<ReturnType<typeof collect>>;
    try { edges = [...(await collect('getEdgesBySubject', 'subject')), ...(await collect('getEdgesByObject', 'object'))]; }
    catch (e) {
      if (!isChainAnswer(e)) throw e;
      return { kind: 'relationship', present: false, shapeIri: null, conforms: true, data: {}, keeps: RELATIONSHIP_AGENT_PREDICATES, pending: 'the relationship registry did not answer; indexed edges kept' };
    }
    // The edge node's IRI comes from the deterministic ON-CHAIN edgeId, so both endpoints converge on one
    // subject — its triples are therefore stated ABSOLUTELY (subject/object), never relative to the side
    // being projected. The endpoint-relative view (counterparty + direction) lives on the agent.
    const children: ProjectedChildNode[] = edges.map((e) => {
      const data: Record<string, string | number | string[]> = {
        [PREDICATE.edgeId]: e.id,
        [PREDICATE.relationshipTypeId]: e.type,
        [PREDICATE.edgeSubject]: e.subject,
        [PREDICATE.edgeObject]: e.object,
        [PREDICATE.edgeStatus]: e.status,
      };
      // Only the six governor-registered well-known types get a human label; an unknown type projects its
      // raw bytes32 id alone rather than a guess (ADR-0013).
      const label = relationshipTypeLabel(e.type);
      if (label) data[PREDICATE.relationshipType] = label;
      return { iri: relationshipEdgeIri(chainId, e.id), type: RELATIONSHIP_EDGE_CLASS, linkPredicate: PREDICATE.hasRelationship, data };
    });
    const active = edges.filter((e) => e.status === 'active');
    return {
      kind: 'relationship', present: edges.length > 0, shapeIri: null, conforms: true,
      data: {
        [PREDICATE.edgeCount]: edges.length,
        [PREDICATE.activeEdgeCount]: active.length,
        // Multivalued — the store now emits one triple per element (the other half of the G1 fix).
        // ACTIVE edges only: a PROPOSED or REVOKED edge is not a trust relationship.
        [PREDICATE.relObject]: [...new Set(active.map((e) => e.counterparty))],
        [PREDICATE.edgeDirection]: [...new Set(active.map((e) => e.dir))],
      },
      children, childLink: PREDICATE.hasRelationship,
    };
  },
};

/** Attestation facet — EAS-aligned attestations where the SA is subject (incl. skill/geo/agreement claims
 *  as credentialType). Read from the indexer's single pre-scanned Attested-log sweep.
 *
 *  G1: same defect as the relationship facet (CURIE keys + array values → silently dropped). Each
 *  attestation is now its own `apatt:Attestation` node (an EXISTING tbox/attestation.ttl class) carrying
 *  `apatt:uid` / `apatt:credentialType` — also existing T-box terms.
 *
 *  `attestationsScanned` is the ADR-0013 guard: the targeted `/project` path used to hand the projector an
 *  EMPTY map, which is "not scanned", not "no attestations". Emitting `children: []` for that would have
 *  DELETED every real attestation from the graph on every re-projection. When the sweep did not run we
 *  return NO `children` key at all, and the store preserves what is indexed. */
const attestation: FacetProjector = {
  kind: 'attestation',
  async project({ attestations, attestationsScanned, sa, chainId }): Promise<ProjectedFacet> {
    const hits = attestations.get(sa.toLowerCase()) ?? [];
    const subject = sa.toLowerCase();
    // Anti-self + anti-volume, enforced HERE so a gameable number never reaches the graph
    // (facet-registries anti-pattern 5 / capability-architecture §2): a self-endorsement (issuer == subject)
    // counts for nothing, and N valid endorsements from one issuer collapse to ONE independent signal. The
    // aggregate the trust matcher reads is DISTINCT non-self issuers, not raw attestation volume.
    const valid = hits.filter((h) => h.valid);
    const independentIssuers = new Set(valid.filter((h) => h.issuer.toLowerCase() !== subject).map((h) => h.issuer.toLowerCase()));
    const data = {
      [PREDICATE.attestationCount]: hits.length,
      [PREDICATE.validAttestationCount]: valid.length,
      [PREDICATE.independentEndorserCount]: independentIssuers.size,
    };
    if (!attestationsScanned) {
      return { kind: 'attestation', present: false, shapeIri: null, conforms: true, data: {}, keeps: ATTESTATION_AGENT_PREDICATES, pending: 'attestation log sweep not run or not complete for this projection — existing attestations preserved' };
    }
    // Per-attestation child nodes carry the RAW facts (issuer, valid, and for an endorsement the endorsed
    // capability's schemaId + issued-at). Per-capability independence and staleness decay are applied by the
    // matcher over these facts — the graph states what is true; policy lives in one place downstream.
    const children: ProjectedChildNode[] = hits.map((h) => {
      const cdata: Record<string, string | number> = {
        [PREDICATE.attestationUid]: h.uid,
        [PREDICATE.credentialType]: h.credentialType,
        [PREDICATE.attestationIssuer]: h.issuer.toLowerCase(),
        [PREDICATE.attestationValid]: String(h.valid),
      };
      // A capability endorsement pins the endorsed capability by skillId (its schemaId is non-zero); a bare
      // association leaves schemaId zero. Emit it only when present so a non-endorsement carries no phantom
      // capability triple.
      if (h.schemaId && h.schemaId !== ZERO32) cdata[PREDICATE.attestationSchemaId] = h.schemaId.toLowerCase();
      if (typeof h.issuedAt === 'number' && h.issuedAt > 0) cdata[PREDICATE.attestationIssuedAt] = h.issuedAt;
      return { iri: attestationIri(chainId, h.uid), type: ATTESTATION_CLASS, linkPredicate: PREDICATE.hasAttestation, data: cdata };
    });
    return { kind: 'attestation', present: hits.length > 0, shapeIri: null, conforms: true, data, children, childLink: PREDICATE.hasAttestation };
  },
};

/** One offering as served by a service host's public `GET /offerings` card (spec 286 / service-agent
 *  `projectOfferings`). We type only the fields we project; unknown fields are ignored. */
interface CardOffering {
  agentId?: string; skillId?: string; version?: string; name?: string; description?: string;
  effect?: string; exposure?: string; family?: string; requiredCapabilities?: string[];
  hasInputSchema?: boolean; status?: string;
}
interface OfferingsCard { ok?: boolean; agentId?: string; view?: string; observedAt?: number; offerings?: CardOffering[] }

/** The card is attacker-authored JSON (P9-1/P9-4): a field is accepted only as the type the projection expects —
 *  a string, a list of strings, a finite number — and anything else is dropped, never coerced. The length bounds sit
 *  far above what a public card carries; an offering past one is REFUSED whole and reported (its indexed node is kept),
 *  never written truncated (fix-up 7). A skillId bound keeps the offering's IRI inside the IRI bound. */
const CARD_TEXT_MAX = 16_384;
const CARD_LIST_MAX = 256;
const SKILL_ID_MAX = 4096;
const CARD_BYTES_MAX = 512 * 1024;
/** Offerings indexed per agent. Past it, each further offering is refused ALONE and keeps what is stored for it (rule 2,
 *  audit R9-2) — the list is never emptied. 10,000 is far above any plausible public card;
 *  the card's byte cap (512 KiB) is what bounds the work. */
export const CARD_OFFERINGS_MAX = 10_000;
export const cardText = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= CARD_TEXT_MAX ? v : undefined);
export const cardTexts = (v: unknown): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= CARD_TEXT_MAX).slice(0, CARD_LIST_MAX);
  return out.length ? out : undefined;
};
/** Why one offering cannot be indexed as served (a text field or the capability list past its bound), or null. */
function overBound(o: CardOffering): string | null {
  for (const f of ['version', 'name', 'description', 'effect', 'exposure', 'family', 'status'] as const) {
    const v = o[f] as unknown;
    if (typeof v === 'string' && v.length > CARD_TEXT_MAX) return `${f} is ${v.length} characters, over ${CARD_TEXT_MAX}`;
  }
  const caps = o.requiredCapabilities as unknown;
  if (Array.isArray(caps)) {
    if (caps.length > CARD_LIST_MAX) return `requiredCapabilities has ${caps.length} entries, over ${CARD_LIST_MAX}`;
    if (caps.some((c) => typeof c === 'string' && c.length > CARD_TEXT_MAX)) return `a requiredCapability is over ${CARD_TEXT_MAX} characters`;
  }
  return null;
}
/** `v` when it is expressible as an IRI term, else null. */
function nameable(v: string): string | null {
  try { iri(v); return v; } catch { return null; }
}
export const cardInstant = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 4e12 ? Math.floor(v) : undefined);

const CRAWL_TIMEOUT_MS = 5000;
/** sha256 of the raw card body (provenance digest). Web Crypto is available in the Worker (nodejs_compat)
 *  + Node 20 runtimes the indexer runs in. */
async function digestOf(body: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return 'sha256:' + [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Offerings facet (spec 286, ADR-0040 amended) — crawl the agent's PUBLIC A2A card and project each public
 *  skill as a first-class Offering CHILD node, typed host-asserted + carrying provenance (sourceEndpoint /
 *  observedAt / cardDigest). Single-tenant hosts serve exactly one SA, so we fetch `<a2aEndpoint>/offerings`
 *  with NO tenant param and REQUIRE the host's self-reported agentId to equal the SA we're crawling (a host
 *  may not project offerings for a different SA). PUBLIC view only — private/operational skills are never
 *  fetched, never indexed.
 *
 *  CRAWL FAILURE ≠ ZERO OFFERINGS (ADR-0013). A fetch error / non-ok / foreign-SA / missing endpoint returns
 *  the facet with NO `children` key (undefined) → present:false → the store PRESERVES whatever offerings are
 *  already indexed (a failed read must not destroy good data). Only a SUCCESSFUL crawl returns a defined
 *  `children` array (possibly empty = genuinely zero) → the store then refreshes/clears them. This matters
 *  because the indexer Worker cannot fetch a same-account host (Cloudflare loopback, CF error 1042) — only
 *  the Node CLI can — so the Worker cron's crawl always fails and MUST leave the CLI-populated offerings be. */
const offerings: FacetProjector = {
  kind: 'offerings',
  async project({ client, nameResolver, sa, node, chainId, outbound }): Promise<ProjectedFacet> {
    // Failure/unknown: NO children key → store preserves existing offering nodes (never wipes on a failed read).
    const unknown = (pending?: string): ProjectedFacet => ({ kind: 'offerings', present: false, shapeIri: SHAPE.Offering, conforms: true, data: {}, keeps: OFFERINGS_AGENT_PREDICATES, pending });
    // a2aEndpoint is a node-keyed record on the AgentNameResolver (spec 280) — NOT on the profile resolver.
    const a2a = (await answered(client.readContract({ address: nameResolver, abi: NAME_ATTR_RESOLVER_ABI, functionName: 'getString', args: [node, pred('a2aEndpoint')] }), '')) as string;
    if (!a2a) return unknown();
    const url = `${a2a.replace(/\/$/, '')}/offerings?view=public`;
    // A crawl reason names the URL as the on-chain record gives it, path and query included: it is public data. A
    // configured secret in it is removed at the process boundary by the one exact-match rule (fix-up 7).
    const shown = url;
    // ONE deadline for the whole crawl, started before the host is resolved (audit P9-11, fix-up 4): the package's own
    // timer starts only after its resolution step, so resolution and fetch are both bound to this signal as well.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new Error(`${shown} did not answer within ${CRAWL_TIMEOUT_MS} ms`)), CRAWL_TIMEOUT_MS);
    const resolveHost = outbound?.resolveHost;
    const bounded = { ...outbound, ...(resolveHost ? { resolveHost: (h: string) => untilAborted(resolveHost(h), deadline.signal) } : {}) };
    try {
      // A record-derived URL: https only, no redirects, a deadline and a byte cap (P9-11) — the package's bounded fetch.
      const { res, text } = await fetchTextBounded((u, i) => fetch(u, { ...i, signal: i?.signal ? AbortSignal.any([i.signal, deadline.signal]) : deadline.signal }), url, { headers: { accept: 'application/json' } }, { timeoutMs: CRAWL_TIMEOUT_MS, maxBytes: CARD_BYTES_MAX, ...bounded });
      if (!res.ok) return unknown(`crawl ${shown} → HTTP ${res.status}`);
      const card = JSON.parse(text) as OfferingsCard;
      if (typeof card !== 'object' || card === null) return unknown(`crawl ${shown} → card is not an object`);
      // Single-tenant trust check: the host must claim exactly this SA, or we don't index its offerings.
      if (card.agentId !== undefined && (typeof card.agentId !== 'string' || card.agentId.toLowerCase() !== sa.toLowerCase())) {
        return unknown(`crawl ${shown} → agentId ${card.agentId} ≠ ${sa} (foreign-SA card; not indexed)`);
      }
      // A card that reports its own read FAILED (`ok: false`), or carries no offerings list, is an observation that did
      // not happen — unknown, never "zero offerings" (fix-up 3). The store then keeps what it holds.
      if (card.ok !== undefined && card.ok !== true) return unknown(`crawl ${shown} → the card reports its read failed`);
      if (!Array.isArray(card.offerings)) return unknown(`crawl ${shown} → card has no offerings list`);
      const observedAt = cardInstant(card.observedAt) ?? Math.floor(Date.now() / 1000);
      const cardDigest = await digestOf(text);
      // Each entry is judged ALONE (rule 2, audit R8-2/R9-2): one that is malformed, past a bound, or past the count
      // indexed is refused, reported, and keeps what is stored for it; its siblings are written. A refused entry is named
      // by the IRI it would have; one that names no skill at all is `unidentified`, and the store then deletes no stored
      // offering of this agent on this write.
      const refusedChildren: NonNullable<ProjectedFacet['refusedChildren']> = [];
      const accepted: CardOffering[] = [];
      (card.offerings as unknown[]).forEach((entry, i) => {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) { refusedChildren.push({ iri: null, unidentified: true, reason: `offering #${i}: not an object` }); return; }
        const o = entry as CardOffering;
        if (typeof o.skillId !== 'string' || !o.skillId.trim()) { refusedChildren.push({ iri: null, unidentified: true, reason: `offering #${i}: no usable skillId` }); return; }
        const id = o.skillId;
        const reason = i >= CARD_OFFERINGS_MAX ? `past the ${CARD_OFFERINGS_MAX} offerings indexed per agent`
          : id.length > SKILL_ID_MAX ? `skillId is ${id.length} characters, over ${SKILL_ID_MAX}` : overBound(o);
        if (reason) refusedChildren.push({ iri: nameable(offeringIri(chainId, sa, id)), reason: `offering ${id.slice(0, 80)}: ${reason}` });
        else accepted.push(o);
      });
      const children: ProjectedChildNode[] = accepted.map((o) => {
        const data: Record<string, string | number | string[]> = {
          [PREDICATE.skillId]: cardText(o.skillId)!,
          [PREDICATE.sourceEndpoint]: a2a,
          [PREDICATE.observedAt]: observedAt,
          [PREDICATE.cardDigest]: cardDigest,
        };
        if (cardText(o.version)) data[PREDICATE.offeringVersion] = cardText(o.version)!;
        if (cardText(o.name)) data[PREDICATE.offeringName] = cardText(o.name)!;
        // G8, third writer — an OFFERING's blurb, not an agent's. Distinct subject, so nothing was ever
        // clobbered here; but `approf:description` is domain-restricted to `approf:AgentProfile`, so this
        // typed every crawled Offering as an agent profile. `apdisc:offeringDescription` mirrors
        // `apdisc:offeringName` directly above it. Nothing read the old triple (the MCP's getOfferings
        // never selected it), so no consumer regresses.
        if (cardText(o.description)) data[PREDICATE.offeringDescription] = cardText(o.description)!;
        if (cardText(o.effect)) data[PREDICATE.effect] = cardText(o.effect)!;
        if (cardText(o.exposure)) data[PREDICATE.exposure] = cardText(o.exposure)!;
        if (cardText(o.family)) data[PREDICATE.offeringFamily] = cardText(o.family)!;
        if (typeof o.hasInputSchema === 'boolean') data[PREDICATE.hasInputSchema] = String(o.hasInputSchema);
        if (cardText(o.status)) data[PREDICATE.offeringStatus] = cardText(o.status)!;
        const caps = cardTexts(o.requiredCapabilities);
        if (caps) data[PREDICATE.requiredCapability] = caps;
        return { iri: offeringIri(chainId, sa, cardText(o.skillId)!), type: OFFERING_CLASS, linkPredicate: PREDICATE.hasOffering, data };
      });
      // Successful crawl → present:true (even with zero offerings, so the store refreshes/clears stale ones).
      // `childLink` declares the predicate this facet OWNS, so a successful crawl that returns ZERO
      // offerings still clears the agent's stale ones (with no child in the array, the store has nothing
      // else to read the predicate off). Preserves the pre-existing behaviour now that the store tracks
      // freshness per link predicate rather than assuming hasOffering is the only one.
      return {
        kind: 'offerings', present: true, shapeIri: SHAPE.Offering, conforms: true, data: { [PREDICATE.sourceEndpoint]: a2a, [PREDICATE.observedAt]: observedAt }, children, childLink: PREDICATE.hasOffering,
        ...(refusedChildren.length ? { refusedChildren, pending: `refused ${refusedChildren.length} offering(s): ${refusedChildren.slice(0, 5).map((r) => r.reason).join('; ')}${refusedChildren.length > 5 ? '; …' : ''}` } : {}),
      };
    } catch (e) {
      if (deadline.signal.aborted) return unknown(`crawl ${shown} → did not answer within ${CRAWL_TIMEOUT_MS} ms`);
      return unknown(`crawl ${shown} → ${String((e as Error)?.message ?? e)}`);
    } finally {
      clearTimeout(timer);
    }
  },
};

/** `p`, or a rejection as soon as `signal` aborts — whichever comes first. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then((v) => { signal.removeEventListener('abort', onAbort); resolve(v); }, (e) => { signal.removeEventListener('abort', onAbort); reject(e); });
  });
}

/** The projector registry — every PUBLIC source that relates to a Smart Agent (on-chain + the agent's own
 *  public A2A card, ADR-0040 amended). Extend here. */
export const PROJECTORS: FacetProjector[] = [naming, profile, registry, relationship, attestation, offerings];
