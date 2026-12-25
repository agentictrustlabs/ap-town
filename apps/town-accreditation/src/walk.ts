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
import type { Fetcher } from './net.js';
import type { AccreditationQuestion, BlockRef } from './question.js';
import type { ChainSetting, Settings } from './settings.js';
import { pinnedAccreditorStatus } from './status.js';

/** A finalized block's timestamp may be this far ahead of this service's clock. */
const MAX_BLOCK_AHEAD_SECONDS = 120;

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
      const root = settings.roots.get(question.rootDigest);
      const result: AccreditationResult = await resolveAccreditation({
        issuer: question.issuer,
        accreditation: question.accreditation,
        credentialType: question.credentialType,
        ...(question.typeDefinition ? { typeDefinition: question.typeDefinition } : {}),
        at,
        // Exactly the root asked about, and only if the operator pinned it.
        trustedRoots: root ? [root] : [],
        chains: async (chainId) => reader(chainId),
        documents: pinnedDocuments(settings.documents, deps.fetcher, deps.documents),
        statusOrigins: Object.fromEntries([...settings.accreditors].map(([account, a]) => [account, a.origin])),
        status: pinnedAccreditorStatus({
          accreditors: settings.accreditors,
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
