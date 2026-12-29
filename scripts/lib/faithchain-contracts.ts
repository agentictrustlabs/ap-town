// Use the same public deployment as naming, including Faithchain's in-place replacements.
import { loadTowns } from '../../checks/load-towns';
import { verifiedDeploymentOf } from '../../deployments/verify';
const town = loadTowns().towns.find((t) => t.town === 'faithchain');
if (!town) throw new Error('towns/faithchain/town.yaml was not found');
export const CONTRACTS = verifiedDeploymentOf(town);
