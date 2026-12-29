import type { TownManifest } from '../packages/town-model/src/types';
import faithchain from './faithchain.json';
import hopechain from './hopechain.json';

/**
 * The operator supplies the public addresses. Faithchain's in-place replacements are in town.yaml.
 * Studio towns carry their whole record there and never inherit addresses from another chain.
 */
export function deploymentOf({ chain }: TownManifest): Record<string, unknown> & { chainId: number } {
  const base = chain.deployment === 'faithchain' ? faithchain : chain.deployment === 'hopechain' ? hopechain : undefined;
  const overlay = chain.deploymentOverlay ?? {};
  if (!base && !overlay.agentNameRegistry) throw new Error(`no deployment "${chain.deployment}" on file, and the manifest does not carry one`);
  const record: Record<string, unknown> = { ...base, ...overlay };
  if ((base && base.chainId !== chain.id) || record.chainId !== chain.id) {
    throw new Error(`deployment chain id mismatch for ${chain.deployment}`);
  }
  if (base && record.contractsGeneration !== base.contractsGeneration) {
    throw new Error(`overlay generation mismatch for ${chain.deployment}`);
  }
  if (String(record.contractsGeneration) !== chain.generation) {
    throw new Error(`the manifest's deployment is generation ${String(record.contractsGeneration)}, but the town says ${chain.generation}`);
  }
  for (const field of ['agentNameRegistry', 'agentNameUniversalResolver', 'agentProfileResolver']) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(record[field])) || /^0x0{40}$/.test(String(record[field]))) {
      throw new Error(`missing or invalid ${field} for ${chain.deployment}`);
    }
  }
  return { ...record, chainId: chain.id };
}
