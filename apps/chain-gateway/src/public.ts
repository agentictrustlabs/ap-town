import { isWrite } from './config';
// PUBLIC ACCESS — a chain whose writes anyone may send to a few named contracts, with no token.
//
// A town can open its gateway to callers without a token (PUBLIC_TO set): they read, and they send transactions ONLY
// to the contracts PUBLIC_TO lists (a naming root's permissionless registrars and resolver: anyone claims a name and
// owns it, no gatekeeper). A transaction to anything else is refused before it reaches the chain. Each caller's
// address (CF-Connecting-IP) gets its own small budget. Unset, the gateway is token-only, as before.

/** Decode just enough of a signed raw transaction to read its `to`: legacy, EIP-2930 (0x01) and EIP-1559 (0x02). */
export function rawTxTo(raw: string): string | null {
  if (!/^0x[0-9a-fA-F]+$/.test(raw) || raw.length % 2) return null;
  const b = Uint8Array.from(raw.slice(2).match(/../g)!.map((x) => parseInt(x, 16)));
  let i = 0, index: number;
  if (b[0] === 0x01) { i = 1; index = 4; } else if (b[0] === 0x02) { i = 1; index = 5; } else if (b[0]! >= 0xc0) { index = 3; } else return null;
  // The outer list.
  const head = (at: number): { start: number; len: number; list: boolean } | null => {
    const p = b[at]; if (p === undefined) return null;
    if (p < 0x80) return { start: at, len: 1, list: false };
    if (p <= 0xb7) return { start: at + 1, len: p - 0x80, list: false };
    if (p <= 0xbf) { const n = p - 0xb7; let len = 0; for (let k = 1; k <= n; k++) len = len * 256 + b[at + k]!; return { start: at + 1 + n, len, list: false }; }
    if (p <= 0xf7) return { start: at + 1, len: p - 0xc0, list: true };
    const n = p - 0xf7; let len = 0; for (let k = 1; k <= n; k++) len = len * 256 + b[at + k]!; return { start: at + 1 + n, len, list: true };
  };
  const outer = head(i); if (!outer?.list) return null;
  let at = outer.start;
  for (let k = 0; k < index; k++) { const h = head(at); if (!h) return null; at = h.start + h.len; }
  const to = head(at); if (!to || to.list) return null;
  if (to.len === 0) return null; // contract creation: never public
  if (to.len !== 20) return null;
  return '0x' + [...b.slice(to.start, to.start + 20)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export const publicTargets = (v: string | undefined): Set<string> =>
  new Set(String(v ?? '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => /^0x[0-9a-f]{40}$/.test(s)));

/** Why a token-less batch may not go through, or null. */
export function publicRefusal(calls: Array<{ method: string; params?: unknown[] }>, targets: Set<string>): string | null {
  for (const c of calls) {
    if (!isWrite(c.method)) continue;
    const to = rawTxTo(String(c.params?.[0] ?? ''));
    if (!to || !targets.has(to)) return `without a token, transactions go only to ${[...targets].join(', ')}`;
  }
  return null;
}
