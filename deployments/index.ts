import faithchain from './faithchain.json';
import hopechain from './hopechain.json';

export function getDeployments(network: string) {
  if (network === 'faithchain') return faithchain;
  if (network === 'hopechain') return hopechain;
  throw new Error('Supply a deployment manifest for ' + network);
}
