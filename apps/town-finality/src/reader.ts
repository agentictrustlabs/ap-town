// The header reader: JSON-RPC to the operator's one configured reader address and nowhere else. The address is a
// secret (it carries this Worker's read-only app token), so no error here carries it, a redirect is never followed,
// and only three methods are ever sent. Calls made together travel as one JSON-RPC batch: that reads the node and
// not a single-method gateway cache, and it is one request against the gateway's rate limit window.
import { numberToHex } from 'viem';
import type { HeaderReader, RawHeader } from './qbft.js';

export type Fetcher = (input: string, init: RequestInit) => Promise<Response>;
const METHODS = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber']);
const TIMEOUT_MS = 3500;
/** The gateway accepts at most 50 calls in a batch. */
const MAX_BATCH = 24;

interface Call { method: string; params: unknown[]; resolve(v: unknown): void; reject(e: Error): void }

export function headerReader(address: string | undefined, fetcher: Fetcher = (input, init) => fetch(input, init)): HeaderReader {
  if (typeof address !== 'string' || !address || /\s/.test(address)) throw Error('missing_read_binding');
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw Error('missing_read_binding');
  let queue: Call[] = [];
  let id = 0;

  async function send(calls: Call[]): Promise<void> {
    try {
      const body = calls.map((c) => ({ jsonrpc: '2.0', id: ++id, method: c.method, params: c.params }));
      const ids = new Map(body.map((b, i) => [b.id, i]));
      let response: Response;
      try {
        response = await fetcher(url.href, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch { throw Error('chain_unavailable'); }
      if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); throw Error('chain_unavailable'); }
      let rows: unknown;
      try { rows = await response.json(); } catch { throw Error('invalid_rpc_batch'); }
      // Reject missing, repeated or unrelated ids before any result is associated with a call.
      if (!Array.isArray(rows) || rows.length !== calls.length) throw Error('invalid_rpc_batch');
      const results = new Array<unknown>(calls.length);
      for (const r of rows as { jsonrpc?: unknown; id?: unknown; result?: unknown; error?: unknown }[]) {
        const at = r && r.jsonrpc === '2.0' && typeof r.id === 'number' ? ids.get(r.id) : undefined;
        if (at === undefined) throw Error('invalid_rpc_batch');
        ids.delete(r.id as number);
        if (r.error !== undefined || r.result === undefined) throw Error('rpc_error');
        results[at] = r.result;
      }
      if (ids.size) throw Error('invalid_rpc_batch');
      calls.forEach((c, i) => c.resolve(results[i]));
    } catch (e) {
      const error = e instanceof Error ? e : Error('chain_unavailable');
      for (const c of calls) c.reject(error);
    }
  }
  function request(method: string, params: unknown[] = []): Promise<unknown> {
    if (!METHODS.has(method)) throw Error('method_not_allowed');
    return new Promise((resolve, reject) => {
      queue.push({ method, params, resolve, reject });
      if (queue.length === 1) queueMicrotask(() => {
        const all = queue;
        queue = [];
        for (let i = 0; i < all.length; i += MAX_BATCH) void send(all.slice(i, i + MAX_BATCH));
      });
    });
  }
  return {
    chainId: () => request('eth_chainId'),
    height: () => request('eth_blockNumber'),
    async header(n) {
      if (!Number.isSafeInteger(n) || n < 0) throw Error('bad_height');
      const h = await request('eth_getBlockByNumber', [numberToHex(n), false]);
      if (!h || typeof h !== 'object' || Array.isArray(h)) throw Error('missing_header');
      return h as RawHeader;
    },
  };
}
