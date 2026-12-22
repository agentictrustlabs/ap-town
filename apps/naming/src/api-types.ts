// The naming service's read API (spec 430 §4) — the shapes the Worker returns and the app renders. Every answer
// carries the town and the block it was read at: there is no index between this API and the chain.
import type { PlaceKind } from '@ap-town/town-scene';

export type Hex = `0x${string}`;
export type Address = `0x${string}`;

/** What the agent itself declares on chain. `noun` is the type as a visitor would say it ('a person'). */
export interface Declared { agentType: string | null; noun: string | null; serviceRole: string | null; agentKind: string | null; agentSubtype: string | null }

export interface Stamp {
  town: string; chainId: number; block: number;
  /** Set when this town's names are ROOTED at another town (spec 440 §C1): the answer was read from that town's chain, and
   *  `town`/`chainId`/`block` above are still this town's. Absent on a root. */
  rootedAt?: { town: string; chainId: number; block: number; /** The root town's naming service, where a root name is registered. */ host: string };
}

/** A name the chain of record reads as free, held in another chain's LOCAL table by a Home there (spec 440 C10). It is not
 *  the name — the root's record is — but nobody should be offered it, and the page says where it went. */
export interface ClaimedElsewhere { town: string; chainId: number; agent: Address | null; owner: Address | null }

/** This chain's own table, for a town rooted elsewhere: what a Home HERE wrote for the name, beside the root's answer. */
export interface LocalTableEntry { town: string; chainId: number; exists: boolean; agent: Address | null; owner: Address | null }

/** One of the four separate signals on a name (spec 430 D5). Never summed, never a score. */
export interface Signal { state: 'yes' | 'no' | 'warn' | 'unknown'; detail: string }

export interface Banner { tone: 'warn' | 'info'; title: string; body: string }

export interface EstateRef { id: string; home: string; naming: string }

/** WHICH ESTATE an agent belongs to — the Home that custodies it, read from the chain (spec 429 D2).
 *  `name` is the estate agent's name (`imbnet.estate`), the stable handle the agent's own profile carries;
 *  `home` is that estate agent's `atl:homepage`, which moves when the Home moves. `id` is the town's id for
 *  it, present only when the manifest knows an estate by that name. Absent (`null` on the view) = the agent
 *  declares no estate — which is an answer, never a licence to guess one. */
export interface EstateOfAgent { name: string; id: string | null; home: string | null; agent: Address | null }
/** Who this name is a name OF (spec 440 §C3): the agent's canonical id is its HOME account; the account the name points at on
 *  this chain is the agent's account here — on the root chain a satellite, never the canonical id by default. */
export type AccountRole = 'home' | 'satellite' | 'undeclared';
export interface IdentityAccount { account: string; chainId: number; town: string | null; role: AccountRole; here: boolean }
export interface NameIdentity {
  canonical: string | null; canonicalChainId: number | null; canonicalTown: string | null;
  here: IdentityAccount | null;
  accounts: IdentityAccount[];
  estate: { id: string | null; name: string | null; home: string | null; town: string | null; how: 'declared' | 'placed' } | null;
}

/** What a free name costs here (spec 431): whole coins, and the domain that protects the label, if any. */
export interface NamePrice {
  coins: number; coin: string; protectedBy: string | null; dnsUnknown: boolean;
  /** The label priced (the name's first label, at the root). */
  label: string;
  /** The priced subregistry the price was read from (`priceOf(label)`, on chain). */
  subregistry: Address;
  /** The person's estate may pay for it (estate credits, spec 460 §0b′) instead of the buyer's treasury. */
  estateMayPay: boolean;
}
/** What a registered name was bought for, when it was bought (read from the priced subregistry, never a log). */
export interface Purchase { coins: number; coin: string; at: number }

export interface RootView {
  tld: string;
  /** Names under this root are purchased (a priced subregistry fronts it). */
  priced: boolean;
  /** The base price, in whole coins, for a label of 8+ characters — what the root page shows. */
  baseCoins: number | null;
  /** What a name under this root is: 'a person', 'an organization', … or null for an untyped (legacy) root. */
  names: string | null;
  kind: PlaceKind;
  legacy: boolean;
  count: number;
  /** Who issues names under the root, in a sentence. */
  issuing: string;
  subregistry: Address | null;
  open: boolean;
  estates: string[];
}

export interface TownView extends Stamp {
  estates: EstateRef[];
  /** The town's naming treasury and what it holds (spec 431 §4) — null until names are purchased on this chain. */
  fees: { treasury: Address; coin: string; coins: number } | null;
  roots: Array<RootView & { sample: NameRow[] }>;
  total: number;
}

export interface NameRow {
  /** Display form (`x.t`, `x.t@c.u`). */
  name: string;
  label: string;
  owner: Address;
  kind: PlaceKind;
}

export interface RootPage extends Stamp {
  root: RootView;
  page: number;
  pages: number;
  pageSize: number;
  names: NameRow[];
  estates: EstateRef[];
}

export interface RecordRow { key: string; label: string; value: string; kind: 'address' | 'url' | 'hash' | 'text' }

export interface CanRow {
  who: string;
  address?: Address;
  name?: string | null;
  note?: string;
  can: string[];
  cannot: string[];
}

export type NameStatus = 'registered' | 'available' | 'expired' | 'invalid' | 'not-claimable';

/** One name above a subname, from its registrable domain down to its parent (spec 459 §4.7 N8). */
export interface LineageRow {
  /** Display form. */
  name: string;
  onChainName: string;
  /** Registered on this chain (the chain of record). */
  exists: boolean;
  owner: Address | null;
}

/**
 * How a name is (or would be) issued: at the root — bought, claimed, or by the root's owner — or below it, by the owner
 * of its parent (free, from the owner's Home) or through a subregistry the parent's owner named.
 */
export interface Issuance {
  how: 'bought' | 'claimed' | 'root-owner' | 'parent-owner' | 'subregistry';
  /** The parent, display form (a root as `.me`). */
  parent: string;
  /** Who issues: the parent's owner, or the contract issuing for it. */
  by: Address | null;
  sentence: string;
}

export interface NameView extends Stamp {
  input: string;
  status: NameStatus;
  /** Why the input is not a name here, in words. */
  invalid?: { rule: string; detail: string };
  name: string;
  onChainName: string;
  /** `subname`: 3+ labels issued by a name's owner, any depth (spec 459 §4.7); `untyped`: a name under `.town` / `.estate`. */
  form: 'canonical' | 'scoped' | 'legacy' | 'type-node' | 'root' | 'subname' | 'untyped';
  /** The root (the last label). For a subname the suffix names no type. */
  tld: string | null;
  /** The name's own first label on chain (`camp` for `camp.youth.riverbend.org`). */
  label: string;
  /** The on-chain parent (`youth.riverbend.org`; a root as `org`); null for an invalid input. */
  parent: string | null;
  /** Labels on chain, root included (2 for `alice.me`); 0 for an invalid input. */
  depth: number;
  /** The names above this one, registrable domain first, down to its parent — empty at the root level. */
  lineage: LineageRow[];
  /** How this name is (registered) or would be (free) issued. */
  issuance: Issuance | null;
  kind: PlaceKind;
  /** 'a person', 'an organization', … what the suffix says a name here is. */
  names: string | null;
  legacy: boolean;
  node: Hex;
  /** The agent the name points at. */
  agent: Address | null;
  displayName: string | null;
  owner: Address | null;
  ownerName: string | null;
  /** The name the agent presents as its own (round-trip checked on chain), and whether it is this one. */
  presented: string | null;
  presentsThis: boolean;
  declared: Declared | null;
  typeCheck: { ok: boolean; reason?: string; detail?: string } | null;
  records: RecordRow[];
  signals: { named: Signal; typed: Signal; listed: Signal; reachable: Signal } | null;
  banners: Banner[];
  can: CanRow[];
  children: NameRow[];
  childCount: number;
  details: {
    parent: string;
    resolver: Address | null;
    subregistry: Address | null;
    registeredAt: number | null;
    expiry: number | null;
    hosts: Array<{ estate: string; host: string }>;
  } | null;
  /** For a free name: who could claim it and where. */
  availability: { by: string; rule: string } | null;
  /** For a free name under a priced root: what it costs and whether a domain protects it. */
  price: NamePrice | null;
  /** For a registered name bought through the priced subregistry. */
  purchase: Purchase | null;
  /** The estate this name's agent declares (`atl:estate` → that estate agent's `atl:homepage`). */
  estate: EstateOfAgent | null;
  /** The agent behind the name — canonical id, this chain's account and its role, every account by chain, the estate and Home. */
  identity: NameIdentity | null;
  estates: EstateRef[];
  /** On a ROOT, for a free name: other towns whose local table holds it. `null` = a peer could not be asked (never "nowhere"). */
  claimedElsewhere?: ClaimedElsewhere[] | null;
  /** On a town ROOTED elsewhere: this chain's own table for the name, beside the root's answer above. */
  local?: LocalTableEntry | null;
}

export interface AddressView extends Stamp {
  address: Address;
  /** True when code is deployed at the address (a Smart Agent); false for a bare key. */
  isAccount: boolean;
  /** The name to show for this address — verified on chain — or null. THE display rule (spec 430 D7). */
  presented: string | null;
  declared: Declared;
  kind: PlaceKind;
  names: string | null;
  /** Every name this agent claimed through a root's open subregistry — one per root. */
  held: Array<{ tld: string; name: string; presented: boolean; kind: PlaceKind }>;
  banners: Banner[];
  /** Who this account is — the same block the name page leads with; null for a bare key. */
  identity: NameIdentity | null;
  /** Other towns whose registry lists this address — an account that lives on another chain. */
  elsewhere: Array<{ town: string; chainId: number; name: string | null; displayName: string | null; registry: string }>;
  estates: EstateRef[];
}

export interface SearchRow { name: string; tld: string; names: string | null; kind: PlaceKind; status: 'registered' | 'available' | 'expired'; agent: Address | null; by: string; coins: number | null; claimedElsewhere?: ClaimedElsewhere | null }

export type SearchView = Stamp & (
  | { kind: 'name'; name: string }
  | { kind: 'address'; address: Address }
  | { kind: 'root'; tld: string }
  | { kind: 'label'; label: string; rows: SearchRow[] }
  | { kind: 'invalid'; rule: string; detail: string }
);

export interface DisplayView extends Stamp { address: Address; name: string | null }

export type { ApiError } from '@ap-town/town-ui';
