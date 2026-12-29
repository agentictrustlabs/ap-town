import type { Hex } from './finality.js';

export declare const DESCRIPTOR_TYPE: 'ap.town-descriptor.v1';
export declare const DESCRIPTOR_PATH: '/.well-known/ap-town.json';

/** AP Studio's public generation 5 document. These types describe the wire format only. */
export interface TownDescriptor {
  type: typeof DESCRIPTOR_TYPE;
  town: string;
  name: string;
  issuedAt: string;
  chain: {
    id: number;
    generation: 5;
    gateway: string;
    deploymentEpoch: string;
    deployment: Record<string, unknown> & {
      chainId: number;
      contractsGeneration: 5;
      agentAccountFactory: Hex;
      agentAccountImplementation: Hex;
      delegationManager: Hex;
      universalSignatureValidator: Hex;
    };
  };
  services: { agent: string; naming: string; registry: string; estates: string; createEstate?: string; site?: string };
  names: { roots: string[]; estateRoot: string };
  hosting?: { cloudflareAccount: string; workersSubdomain: string; gatewayTokensKv?: string };
  keyCustody?: { model: string; issuer: string; audience?: string; tenants?: string };
  estates?: { admission: string; perDay: number };
  operators?: unknown[];
  credentials?: unknown;
  federation?: unknown;
}

export interface SignedDescriptor {
  descriptor: TownDescriptor;
  signature: Hex;
  signer: Hex;
  scheme?: 'eip191-canonical-json';
}

/** Serialize the entire JSON value signed by the operator, preserving extension fields and array order. */
export declare function canonical(value: unknown): string;
