// A town the published contracts package does not carry brings its whole deployment in the manifest, and is read
// from that alone: never a mix with another chain's generation from the package.
import { describe, expect, it } from 'vitest';
import type { TownManifest } from '@ap-town/town-model';
import { deploymentOf } from '../worker/chain';

const town = (chain: Partial<TownManifest['chain']>): TownManifest => ({ chain: { id: 1, generation: '5', rpc: 'https://rpc.example', deployment: 'front-range-town', ...chain } } as TownManifest);
const gen5 = { contractsGeneration: 5, agentNameRegistry: '0x419B2451dF283E2EaE5CeE286dc54F4c7b548415', agentNameUniversalResolver: '0x0000000000000000000000000000000000000001' };

describe('deploymentOf', () => {
  it('refuses records for a different chain or generation', () => {
    expect(() => deploymentOf(town({ deploymentOverlay: { ...gen5, chainId: 3436996 } }))).toThrow(/chain/);
    expect(() => deploymentOf(town({ id: 3436996, deployment: 'faithchain' }))).toThrow(/chain/);
    expect(() => deploymentOf(town({ id: 34348, deployment: 'faithchain', generation: '5' }))).toThrow(/generation/);
  });
  it('reads a chain the package does not carry from the manifest alone', () => {
    expect(deploymentOf(town({ deploymentOverlay: gen5 }))).toEqual(gen5);
  });
  it('refuses a record whose generation is not the town\'s', () => {
    expect(() => deploymentOf(town({ generation: '4', deploymentOverlay: gen5 }))).toThrow(/generation 5, but the town says 4/);
  });
  it('refuses a chain with no record anywhere', () => {
    expect(() => deploymentOf(town({}))).toThrow(/does not carry one/);
  });
  it('keeps the reviewed deployment for a known chain, with the overlay over it', () => {
    const d = deploymentOf(town({ id: 34348, generation: '4', deployment: 'faithchain', deploymentOverlay: { namingFeeTreasury: '0x00000000000000000000000000000000000000aa' } }));
    expect(d.contractsGeneration).toBe(4);
    expect(d.namingFeeTreasury).toBe('0x00000000000000000000000000000000000000aa');
  });
});
