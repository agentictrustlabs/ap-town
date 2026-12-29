import { describe, expect, it } from 'vitest';
import { TOWNS, type TownManifest } from '@ap-town/town-model';
import { verifiedDeploymentOf } from '../../../deployments/verify';
import { deploymentOf } from '../worker/chain';

const town = (chain: Partial<TownManifest['chain']>): TownManifest => ({ chain: { id: 1, generation: '5', rpc: 'https://rpc.example', deployment: 'front-range-town', ...chain } } as TownManifest);
const gen5 = {
  chainId: 1, contractsGeneration: 5,
  agentNameRegistry: '0x419B2451dF283E2EaE5CeE286dc54F4c7b548415',
  agentNameUniversalResolver: '0x0000000000000000000000000000000000000001',
  agentProfileResolver: '0x0000000000000000000000000000000000000002',
};
const faithchain = TOWNS.faithchain!;
const hopenet = TOWNS.hopenet!;

describe('deploymentOf', () => {
  it('reads a Studio town from its manifest alone', () => {
    expect(deploymentOf(town({ deploymentOverlay: gen5 }))).toEqual(gen5);
  });
  it('refuses a record whose generation differs from the town', () => {
    expect(() => deploymentOf(town({ generation: '4', deploymentOverlay: gen5 }))).toThrow(/generation 5, but the town says 4/);
    expect(() => deploymentOf(town({ ...faithchain.chain, deploymentOverlay: { contractsGeneration: 4 } }))).toThrow(/generation mismatch/);
  });
  it('refuses a chain with no record or an incomplete naming record', () => {
    expect(() => deploymentOf(town({}))).toThrow(/does not carry one/);
    expect(() => deploymentOf(town({ deploymentOverlay: { ...gen5, agentProfileResolver: undefined } }))).toThrow(/agentProfileResolver/);
  });
  it('prevents a mismatched chain id from being hidden by an overlay', () => {
    expect(() => deploymentOf(town({ deploymentOverlay: { ...gen5, chainId: 2 } }))).toThrow(/chain id mismatch/);
    expect(() => deploymentOf(town({ deployment: 'faithchain', deploymentOverlay: gen5 }))).toThrow(/chain id mismatch/);
    expect(() => deploymentOf(town({ ...faithchain.chain, deploymentOverlay: gen5 }))).toThrow(/chain id mismatch/);
  });
  it('keeps Faithchain names and uses only the generation 5 authority', () => {
    const d = verifiedDeploymentOf(faithchain);
    expect(d).toMatchObject({
      chainId: 34348, contractsGeneration: 5, deploymentEpoch: 'ep_63aeacc145f88b42',
      agentNameRegistry: '0x9BE6c96F198a7EDaE0Bb80c98A68EB76Cb85a4bC',
      // AgentNameRegistry.initializer() at Faithchain block 228233. The deployment epoch does not cover this field.
      namingInitializer: '0x23A1fE678a7971278852Fe4597009F35C15e0133',
      agentAccountFactory: faithchain.chain.deploymentOverlay!.agentAccountFactory,
      delegationManager: faithchain.chain.deploymentOverlay!.delegationManager,
    });
    expect(() => verifiedDeploymentOf(town({ ...faithchain.chain, deploymentOverlay: undefined }))).toThrow(/agentAccountFactory/);
    expect(() => verifiedDeploymentOf(town({ ...faithchain.chain, deploymentOverlay: {
      ...faithchain.chain.deploymentOverlay, delegationManager: gen5.agentNameRegistry,
    } }))).toThrow(/deploymentEpoch/);
  });
  it('allows generation 4 only for the existing Hopechain demo', () => {
    expect(verifiedDeploymentOf(hopenet)).toMatchObject({ chainId: 34349, contractsGeneration: 4, deploymentEpoch: 'ep_baf9bc2b7f2252cd' });
    expect(() => verifiedDeploymentOf({ ...hopenet, status: 'live' })).toThrow(/generation 5/);
  });
});
