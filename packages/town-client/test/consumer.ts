// Compile against public entry points exactly as a Node or Worker application would.
import { canonical, verifiedBlockReader, type SignedDescriptor } from '@ap-town/town-client';
import { DESCRIPTOR_TYPE, type TownDescriptor } from '@ap-town/town-client/descriptor';
import type { Finality, NumberedBlockReader, TownFinality } from '@ap-town/town-client/finality';

export function consumer(signed: SignedDescriptor, binding: TownFinality, reader: NumberedBlockReader) {
  const d: TownDescriptor = signed.descriptor;
  const type: typeof DESCRIPTOR_TYPE = d.type;
  const finality: Finality = binding;
  const blocks = verifiedBlockReader(finality, reader, d.chain.deploymentEpoch);
  return { type, bytes: canonical(d), head: () => blocks.getBlock({ blockTag: 'finalized' }) };
}
