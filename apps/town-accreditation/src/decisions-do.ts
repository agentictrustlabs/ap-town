// The Durable Object: one instance per question (named by the digest of the question without its time), holding the
// one kept decision for it. Its storage is a cache of public, re-derivable facts: wiped, it is rebuilt by the next
// question. It holds no key, signs nothing and calls no key service.
import { createPublicClient, http } from 'viem';
import { chainAt, finalizedBlock, stillCanonical, type FinalityReader, type RpcClient } from './chain.js';
import { Decisions, type DecisionStorage } from './decisions.js';
import type { AccreditationV1 } from '@agenticprimitives/verifiable-credentials';
import { parseQuestion, undecided } from './question.js';
import { parseSettings, type ChainSetting, type SettingsEnv } from './settings.js';
import { createWalk } from './walk.js';

export type Env = SettingsEnv & { DECISIONS: DurableObjectNamespace } & Record<string, unknown>;

export class AccreditationDecisions {
  #decisions?: Decisions;
  constructor(private readonly state: DurableObjectState, private readonly env: Env) {}

  #get(): Decisions {
    if (this.#decisions) return this.#decisions;
    const settings = parseSettings(this.env);
    const clients = new Map<number, RpcClient>();
    const client = (setting: ChainSetting): RpcClient => {
      let c = clients.get(setting.chainId);
      if (!c) {
        const address = this.env[setting.rpc];
        if (typeof address !== 'string' || !address.startsWith('https://')) throw new Error('no reader for chain ' + setting.chainId);
        // One request per call: no batching, so no request waits on another caller's batch.
        c = createPublicClient({ transport: http(address, { batch: false, retryCount: 1, timeout: 8_000 }) }) as unknown as RpcClient;
        clients.set(setting.chainId, c);
      }
      return c;
    };
    const storage = this.state.storage;
    const port = createWalk({
      settings,
      head: (setting) => finalizedBlock(setting, client(setting), this.env[setting.finality] as FinalityReader | undefined),
      chain: (setting, block) => chainAt(setting, client(setting), block),
      still: (setting, block) => stillCanonical(client(setting), block),
      now: () => Math.floor(Date.now() / 1000),
      fetcher: (input, init) => fetch(input, init),
      documents: {
        get: (digest) => storage.get<AccreditationV1>('doc:' + digest),
        put: (digest, document) => storage.put('doc:' + digest, document),
      },
    });
    return (this.#decisions = new Decisions(storage as unknown as DecisionStorage, port));
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const parsed = parseQuestion(await request.json());
      if (!parsed.ok) return Response.json(undecided('chain_unreadable', 'not a question'));
      return Response.json(await this.#get().resolve(parsed.question));
    } catch {
      return Response.json(undecided('chain_unavailable', 'this service is not configured'));
    }
  }

  async alarm(): Promise<void> {
    try { await this.#get().alarm(); } catch { /* an unconfigured service keeps nothing current */ }
  }
}
