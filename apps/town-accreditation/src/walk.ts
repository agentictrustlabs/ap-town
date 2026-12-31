// THE WALK. It is Ring 0's `resolveAccreditation` and nothing else decides: this file binds its ports to the
// operator's pins and to one finalized block per chain, and reports every end the result rests on.
//
// The trust rule is the published one and is not changed here. Each link's anchor is read on the chain its `parent`
// reference names, and the code requires that to be the SUBJECT's chain. Each link's signature, the root's included,
// is checked by ERC-1271 at the accreditor's address on the chain named in the accreditor's own CAIP-10 account. A
// chain the operator has not configured is `chain_unavailable` (indeterminate), never skipped.
import { resolveAccreditation, type AccreditationResult, type IssuerTrustChain } from '@agenticprimitives/issuer-trust';
import type { Heads, Walked, WalkPort } from './decisions.js';
import { pinnedDocuments, type DocumentCache } from './documents.js';
import { trustedRoot, type RootCache } from './roots.js';
import type { Fetcher } from './net.js';
import type { AccreditationQuestion, BlockRef } from './question.js';
import { pinnedOrigin, statusHostAllowed, type ChainSetting, type Settings } from './settings.js';
import { pinnedAccreditorStatus } from './status.js';

/** A finalized block's timestamp may be this far ahead of this service's clock. */
const MAX_BLOCK_AHEAD_SECONDS = 120;
/** How long "no such root" is kept before the sources are asked again. */
export const UNKNOWN_ROOT_SECONDS = 120;

export interface WalkDeps {
  settings: Settings;
  /** The verified final block of one configured chain. Throws when it cannot be read. */
  head(setting: ChainSetting): Promise<BlockRef>;
  /** The reader for one configured chain, bound to `block`. */
  chain(setting: ChainSetting, block: BlockRef): IssuerTrustChain;
  /** At exit: is `block` still the canonical block at its height on this service's own reader? */
  still(setting: ChainSetting, block: BlockRef): Promise<boolean>;
  /** Unix seconds. */
  now(): number;
  fetcher: Fetcher;
  documents?: DocumentCache;
  roots?: RootCache;
}

/** A public answer never carries an address a node error may have printed. */
const scrub = (detail: string) => detail.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[address]').split('\n')[0]!.slice(0, 240);

export function createWalk(deps: WalkDeps): WalkPort {
  const { settings } = deps;
  return {
    async heads(): Promise<Heads> {
      const out = new Map<number, BlockRef | Error>();
      await Promise.all([...settings.chains.values()].map(async (setting) => {
        try {
          const block = await deps.head(setting);
          out.set(setting.chainId, block.chainId === setting.chainId ? block : new Error('the reader is for another chain'));
        } catch (e) {
          out.set(setting.chainId, e instanceof Error ? e : new Error(String(e)));
        }
      }));
      return out;
    },

    async walk(question: AccreditationQuestion, heads: Heads, at: number): Promise<Walked> {
      const used = new Map<number, BlockRef>();
      const readers = new Map<number, IssuerTrustChain>();
      const ends: number[] = [];
      const reader = (chainId: number): IssuerTrustChain | null => {
        const setting = settings.chains.get(chainId);
        if (!setting) return null;
        const held = readers.get(chainId);
        if (held) return held;
        const head = heads.get(chainId);
        if (!head || head instanceof Error) throw new Error('the finalized block could not be read');
        if (at - head.timestamp > setting.maxFinalizedAgeSeconds) throw new Error('the finalized block is older than the limit');
        if (head.timestamp - at > MAX_BLOCK_AHEAD_SECONDS) throw new Error('the finalized block is ahead of this clock');
        used.set(chainId, head);
        ends.push(head.timestamp + setting.maxFinalizedAgeSeconds);
        const made = deps.chain(setting, head);
        readers.set(chainId, made);
        return made;
      };
      const root = await trustedRoot(settings, question.rootDigest, deps.fetcher, deps.roots);
      // No such root from a pinned account: answered before any chain is read. It is asked again soon, because a
      // new estate's root document may be published a moment after its first question.
      if (!root) return { result: { decision: 'not_accredited', path: [], reason: 'untrusted_root', detail: 'not a root this town has pinned or anchored' }, judgedAt: at, blocks: [], ends: [at + UNKNOWN_ROOT_SECONDS] };
      // The status origin of an accreditor the operator did not pin is the one in the links it issued: every list
      // of a link must be under `<origin>/a/<the issuer's address>/status/`, on a host the operator allows. It is read
      // before the walk has judged the document, which is safe: the walk checks the issuer's signature before it
      // asks for the origin, a document that fails stops the walk, and nothing here outlives this walk.
      const discovered = new Map<string, string>();
      const anchors = settings.anchors;
      const seen = !anchors ? undefined : (document: { issuer?: unknown; credentialStatus?: readonly { statusListCredential?: unknown }[] }) => {
        const issuer = typeof document.issuer === 'string' ? document.issuer.toLowerCase() : '';
        const address = issuer.slice(issuer.lastIndexOf(':') + 1);
        if (!/^eip155:[1-9][0-9]{0,17}:0x[0-9a-f]{40}$/.test(issuer) || settings.accreditors.has(issuer) || discovered.has(issuer) || anchors.deniedAccreditors.has(issuer)) return;
        const lists = document.credentialStatus;
        if (!Array.isArray(lists) || lists.length < 1) return;
        let origin: string | null = null;
        for (const entry of lists) {
          let url: URL;
          try { url = new URL(String(entry.statusListCredential)); } catch { return; }
          const here = pinnedOrigin(url.origin);
          if (!here || (origin !== null && here !== origin) || !url.pathname.startsWith('/a/' + address + '/status/')) return;
          origin = here;
        }
        if (origin && statusHostAllowed(origin, anchors.statusHosts)) discovered.set(issuer, origin);
      };
      // One object, read by the walk at each link AFTER that link's document was fetched: a pinned origin, else the
      // discovered one.
      const statusOrigins: Record<string, string> = new Proxy({}, {
        get: (_, account) => (typeof account === 'string' ? settings.accreditors.get(account.toLowerCase())?.origin ?? discovered.get(account.toLowerCase()) : undefined),
      });
      const result: AccreditationResult = await resolveAccreditation({
        issuer: question.issuer,
        accreditation: question.accreditation,
        credentialType: question.credentialType,
        ...(question.typeDefinition ? { typeDefinition: question.typeDefinition } : {}),
        at,
        // Exactly the root asked about, and only if the operator pinned it.
        trustedRoots: root ? [root] : [],
        chains: async (chainId) => reader(chainId),
        documents: pinnedDocuments(settings.documents, deps.fetcher, deps.documents, seen),
        statusOrigins,
        status: pinnedAccreditorStatus({
          accreditors: settings.accreditors,
          ...(anchors ? { anchors, discovered } : {}),
          chain: async (chainId) => {
            const c = reader(chainId);
            if (!c) throw new Error('no reader for chain ' + chainId);
            return c;
          },
          fetcher: deps.fetcher,
          end: (t) => { ends.push(t); },
        }),
      });
      // Exit: every block the walk read must still be canonical on this service's own reader, and still inside its
      // age limit. Otherwise nothing was decided.
      const after = deps.now();
      for (const block of used.values()) {
        const setting = settings.chains.get(block.chainId)!;
        if (after - block.timestamp > setting.maxFinalizedAgeSeconds) throw new Error('the final block passed its age limit during the walk');
        if (!(await deps.still(setting, block))) throw new Error('the final block is no longer canonical');
      }
      for (const link of result.path) ends.push(Math.floor(Date.parse(link.validUntil) / 1000));
      if (result.decision === 'accredited' && root?.validUntil !== undefined) ends.push(Math.floor(Date.parse(root.validUntil) / 1000));
      return {
        result: { ...result, ...(result.detail ? { detail: scrub(result.detail) } : {}) },
        judgedAt: at,
        blocks: [...used.values()],
        ends,
      };
    },
  };
}
