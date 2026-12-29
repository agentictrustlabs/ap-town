// Faithchain's contracts as the town's manifest has them: the published record, with what was replaced in place over it.
import { CONTRACTS as published } from '@agenticprimitives/contracts/deployments/faithchain';
import { loadTowns } from '../../checks/load-towns';
const town = loadTowns().towns.find((t) => t.town === 'faithchain');
if (!town) throw new Error('towns/faithchain/town.yaml was not found');
export const CONTRACTS = { ...published, ...town.chain.deploymentOverlay } as typeof published;
