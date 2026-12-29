// Node-side only. Workers read the public records without bundling the SDK's node:crypto helper.
import { deploymentEpoch, type DeploymentAuthority } from '@agenticprimitives/contracts/deployment-epoch';
import type { TownManifest } from '../packages/town-model/src/types';
import { deploymentOf } from './index';

export function verifiedDeploymentOf(town: TownManifest): ReturnType<typeof deploymentOf> & { deploymentEpoch: string } {
  const record = deploymentOf(town);
  const epoch = deploymentEpoch(record as typeof record & DeploymentAuthority, {
    existingDevelopment: town.status === 'demo' && town.chain.deployment === 'hopechain',
  });
  if (record.deploymentEpoch !== undefined && record.deploymentEpoch !== epoch) {
    throw new Error(`deploymentEpoch ${String(record.deploymentEpoch)} disagrees with the contract addresses (${epoch})`);
  }
  return { ...record, deploymentEpoch: epoch };
}
