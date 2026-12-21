# chain-rpc-gateway

A Cloudflare Worker that fronts a **private chain JSON-RPC origin** for apps that cannot reach it
directly: per-app tokens, a JSON-RPC method allow-list, per-app rate limits, a read cache, and an
optional `eth_estimateGas` gas-cap injection. Deployed infrastructure (the same class as
[`apps/edge`](../demo-edge)), not a Ring-0 primitive. The implementation is chain-agnostic;
every hostname, origin and Worker name lives in a `wrangler.toml` `[env.<name>]` block (ADR-0021).

```
clients ──Bearer or ?k=──▶ chain-rpc-gateway ──ORIGIN──▶ private RPC origin ──▶ node
```

## What is here / what is not

| Here | Not here (stays where it is) |
| --- | --- |
| `src/index.ts` — CORS, Bearer/`?k=`, allow-list, gas-cap inject, cache, forward | The node, its VM/terraform, the tunnel + access layer in front of the origin |
| `src/config.ts` — `READ_METHODS` / `WRITE_METHODS` / `CACHE_TTL_S` / `injectEstimateGasCap` | Token issuance beyond the KV command below (no package, no secrets in git) |
| `src/ratelimit.ts` — `RateLimiter` Durable Object (per-app token bucket) | Consumer `RPC_URL` values |

## Auth

`Authorization: Bearer <token>` **or** `?k=<token>` in the URL (header-less clients — a viem client in
the browser, forge). A token that ships in a browser bundle is issued with `writeRps: 0`, so it can
only read. Tokens are looked up by hash; the raw token is never stored.

Mint / revoke (operator action, per env):

```bash
TOKEN=$(openssl rand -base64 32 | tr -d '=/+' )                       # give this to ONE app
KEY="t:$(printf '%s' "$TOKEN" | sha256sum | cut -d' ' -f1)"
wrangler kv key put --binding TOKENS --env <env> "$KEY" '{"app":"<app-name>","readRps":20,"writeRps":0}'
wrangler kv key delete --binding TOKENS --env <env> "$KEY"            # revoke
```

## Behaviour

- Allowed methods: the read set + `eth_sendRawTransaction`. Anything else → `403` / `-32601`.
- Batches ≤ 50. Rate limit per `app` (reads / writes separately) → `429` / `-32005`.
- Read cache: chain identity 1 h; keyed reads (block hash / receipt / explicit block) 30 s; tip reads
  2 s; `pending` never. Errors and `null` results are never cached (receipt polls stay live).
- `ESTIMATE_GAS_CAP` (hex) is injected into `eth_estimateGas` calls that set no `gas`; empty = never.
- CORS reflects `Origin` — auth is the token, never a cookie.
- `ORIGIN_CLIENT_ID` / `ORIGIN_CLIENT_SECRET` (secrets, optional): when both are set, every request to
  `ORIGIN` carries them as `CF-Access-Client-Id` / `CF-Access-Client-Secret`. Set them when the origin
  is published on a hostname behind Cloudflare Access (or any front that checks the same pair);
  leave them unset for a VNet-private origin. TOKENS says who may use the chain; this pair says the
  request really came from the gateway.

## A chain reached through Workers VPC

A town whose chain runs on its own server (AP Studio's `town addresses`) publishes no hostname for the chain: a
Cloudflare Tunnel runs on the server and a Workers VPC service names the RPC through it. Bind that service as
`CHAIN` (`"vpc_services": [{ "binding": "CHAIN", "service_id": "<id>" }]`, wrangler 4) and set `ORIGIN` to
`http://<town>-chain-rpc/`: every forward then goes through the binding, and ORIGIN, which the binding ignores for
routing, still keeps the read cache to this chain. No `ORIGIN_CLIENT_*` pair is needed: nothing else can reach it.

## The town's paymaster signer (ERC-7677)

A town's `SmartAgentPaymaster` sponsors an operation only when `paymasterAndData` carries a signature from its
`verifyingSigner` (dev mode off). That key is the town's own: a secp256k1 SIGNING key in the town's tenant of the shared
key custody (AKCS), purpose `town-paymaster-signer`. The gateway is the one service that signs with it, as the AKCS
caller `<town>-paymaster` (signing purpose `PERSONAL_SIGN_DIGEST` only). No raw key exists anywhere.

- Methods: `pm_getPaymasterStubData` and `pm_getPaymasterData` (ERC-7677, EntryPoint v0.7 fields:
  `[userOp, entryPoint, chainId, context]`). One call per request, never in a batch, never without a token.
- Who is sponsored: a token that may send transactions (`writeRps > 0`, an estate runtime's), counted as one write.
- What is signed: the gateway computes `SmartAgentPaymaster.getHash` itself (generation 5: the paymaster gas limits
  are in the preimage) and signs its EIP-191 wrap. It never signs a hash it is handed. A signature is good for ten
  minutes, or for what the caller asks in the context, `{ validitySeconds }` (60 to 3600: an operation a person signs
  in the browser can wait up to an hour; anything else is refused); `paymasterVerificationGasLimit` at most 300000 (default 50000), `paymasterPostOpGasLimit` at most 50000.
- Answer: `{ paymaster, paymasterData, paymasterVerificationGasLimit, paymasterPostOpGasLimit }`, where
  `paymasterData` is `validUntil(6) ‖ validAfter(6) ‖ signature(65)`. A stub carries a dummy signature and
  `isFinal: false`.
- Settings (vars): `PAYMASTER`, `ENTRY_POINT`, `CHAIN_ID`, `AKCS_BASE_URL`, `AKCS_TENANT_ID`,
  `AKCS_PAYMASTER_KEY_ID`, and optionally `PAYMASTER_VERIFYING_SIGNER` (then the key must be that address, or
  nothing is signed). Secret: `AKCS_TOKEN`, the `<town>-paymaster` caller's token. Any unset: the methods answer
  "no paymaster signer on this gateway" and nothing else changes.

AP Studio's `ap-studio town operational-keys --run` makes the key, binds the caller, sets these and the chain's
`verifyingSigner` for a town it built.

## Environments and deploy

Each private chain is one `[env.<name>]` in `wrangler.toml` carrying its Worker name, custom domain,
`ORIGIN`, `ESTIMATE_GAS_CAP`, KV and DO bindings. **The Worker name of an env must never change** —
its KV, DO storage and custom domain are bound to it, and a rename 401s every issued token.
The bare `name` at the top of `wrangler.toml` exists for `wrangler dev` only; `pnpm run deploy` refuses
to run without `WRANGLER_ENV`, so a second Worker cannot be published by accident.

```bash
pnpm --filter @ap-town/chain-gateway typecheck
pnpm --filter @ap-town/chain-gateway test
WRANGLER_ENV=<env> pnpm --filter @ap-town/chain-gateway run deploy
```

Smoke after a deploy (with an issued read token, `$GW` = the env's custom domain):

```bash
curl -s "$GW" -H 'content-type: application/json' -H "authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'                    # → the env's chain id
curl -s "$GW/?k=$TOKEN" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_sendRawTransaction","params":["0x"]}'   # writeRps 0 → 429; unlisted → 403
```

The Base Sepolia demo stack (`scripts/deploy-cloudflare.ts`) does not include this Worker — it
fronts private chains only.
