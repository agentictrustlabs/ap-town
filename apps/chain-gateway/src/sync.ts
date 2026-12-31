// eth_sendRawTransactionSync (EIP-7966), answered by the gateway.
//
// The chain's node (Besu) does not have the method. The gateway runs beside the node, so it can do what a caller far
// away does badly: send the transaction, ask the node for the receipt every few tens of milliseconds, and answer with
// the receipt. The caller makes one request and never polls. On a one-second chain that is the block time and little
// more, where a distant caller paid a round trip for each look.
//
// It is the same write as eth_sendRawTransaction: this file is reached only after every rule for a write has passed.
import type { Rpc } from './config';

/** A Worker may make a bounded number of requests of its own for one it answers: the looks are counted, not only timed. */
export const SYNC = { everyMs: 120, defaultMs: 5_000, maxMs: 6_000, maxLooks: 40 } as const;
/** EIP-7966: the transaction was accepted and is not yet in a block. `data` is its hash; the caller may ask for the receipt later. */
export const SYNC_TIMEOUT_CODE = 4;

type Answer = { result?: unknown; error?: { code: number; message: string; data?: unknown } };
const reply = (id: unknown, a: Answer) => new Response(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, ...a }), { headers: { 'content-type': 'application/json' } });

export async function sendAndWait(body: Rpc, forward: (b: Rpc) => Promise<Response>,
  o: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {}): Promise<Response> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))), now = o.now ?? Date.now;
  const raw = body.params?.[0], asked = body.params?.[1];
  if (typeof raw !== 'string') return reply(body.id, { error: { code: -32602, message: 'Invalid params' } });
  const forMs = typeof asked === 'number' && Number.isFinite(asked) && asked > 0 ? Math.min(asked, SYNC.maxMs) : SYNC.defaultMs;
  const sent = await forward({ jsonrpc: '2.0', id: body.id, method: 'eth_sendRawTransaction', params: [raw] });
  const s = await sent.json().catch(() => null) as Answer | null;
  if (!s || s.error || typeof s.result !== 'string') return reply(body.id, { error: s?.error ?? { code: -32603, message: 'the chain did not accept the transaction' } });
  const hash = s.result, until = now() + forMs;
  for (let looks = 0; looks < SYNC.maxLooks && now() < until; looks++) {
    await sleep(SYNC.everyMs);
    const r = await forward({ jsonrpc: '2.0', id: body.id, method: 'eth_getTransactionReceipt', params: [hash] });
    const j = await r.json().catch(() => null) as Answer | null;
    if (j?.result) return reply(body.id, { result: j.result });
  }
  return reply(body.id, { error: { code: SYNC_TIMEOUT_CODE, message: 'The transaction was added to the mempool but was not in a block within the wait.', data: hash } });
}
