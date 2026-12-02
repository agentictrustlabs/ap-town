# @ap-town/redact

One redaction rule at every process boundary of ap-town: a Worker's responses, thrown errors, background failures and
console output (`withRedaction`, `activateRedaction`), and an operator script's stdout, stderr and uncaught failures
(`redactScript`).

## What it guarantees

It removes secrets **this process was configured with** from **this process's own output**, in these exact forms:

- the value as configured (and as written in an env file, quotes and all);
- its URL-encoded and URL-decoded forms;
- its JSON-escaped form (a password containing `"` or `\` inside a JSON body);
- the HTTP Basic base64 of a configured user/password pair (`X_USER` + `X_PASSWORD`, or a URL's userinfo).

Matching is **exact**. A value that shares a prefix with a secret, or a configured URL's public parts (scheme, host,
path, ordinary query values), are never changed. A response body is matched byte for byte as it streams, whatever its
content type. A header whose name contains a secret is dropped. The status text is redacted. A body that fails while
streaming surfaces as a redacted error.

## What counts as a configured secret

A secret must be **registered**, either by name pattern or explicitly:

- **By name**: any configuration value whose name matches `TOKEN | SECRET | PASSWORD | PASSWD | PRIVATE | CREDENTIAL |
  API_KEY | _KEY | AUTH | COOKIE | WIRE | MNEMONIC | SEED`, and not `PUBLIC`.
- **Inside JSON configuration**: a string under a key matching that pattern, at any depth. For example,
  `CLOUDFLARE_ACCOUNTS = [{"token": …}]` registers the token.
- **Inside a configured URL**: the password, and a query value under a credential parameter (`k`, `key`, `token`,
  `apikey`, `sig`, …) or a secret-shaped name. Nothing else in it: the host, the path and every other query value are
  public, however they look. Registration never goes by a value's shape — a shape rule registered a public portal slug
  and changed a redirect (fix-up 7).
- **Explicitly**: `addRedactionConfig(...)` in a script, for configuration read from somewhere other than the
  environment. Use `envFilePairs(text)` for an env file: it registers **every** occurrence of a repeated name.

## What it does not do

- It does **not** guarantee anything against an upstream that **transforms** a secret: re-encodes it in another way,
  splits it, hashes it or truncates it. Only the exact forms listed above are recognised.
- It does not recognise a secret it was not given. A value with an innocuous name, held in an unregistered file or
  generated at run time, is not touched. A key carried in a configured URL's **path** (a provider's `/v2/<key>`) under
  a neutral name such as `RPC_URL` is not recognised: carry it as a credential query parameter (the town's RPC URLs use
  `?k=`) or under a secret-shaped name.
- It does not decide what a route may say. Sites still choose what they return; this package is the safety net under
  them.
- It sees only the parent process's streams. A child process that inherits stdout and stderr (`stdio: 'inherit'`)
  writes past it.

A site that **truncates** upstream text must cut it with `clip(text, n)`, which redacts the whole text before cutting.
Exact matching cannot recognise a secret after its tail has been cut off.

## What each Worker registers (fix-up 7)

`isSecretName(name)` decides a whole value; a URL contributes only its password and credential query values. Per Worker,
the configuration names the source reads or `wrangler.toml` declares:

| Worker | Whole value is a secret (by name) | URLs (password + credential query values only) |
| --- | --- | --- |
| chain-gateway | `ORIGIN_CLIENT_SECRET`, `TOKENS`, `TOWN_OPS_TOKEN` | `ORIGIN` |
| discovery-connector | `GATEWAY_PRIVATE_KEY`, `GATEWAY_SESSION_WIRE_<address>`, `HANDLE_SECRET` | `REGISTRY_ORIGIN` |
| discovery-indexer | `GRAPHDB_GDB_TOKEN`, `GRAPHDB_PASSWORD`, `GRAPHDB_TOKEN`, `INDEXER_TOKEN` | `GRAPHDB_URL`, `GRAPHDB_QUERY_URL`, `RPC_URL`, `LOGS_RPC_URL` |
| discovery-mcp | `GRAPHDB_PASSWORD`, `GRAPHDB_TOKEN` | `GRAPHDB_QUERY_URL` |
| discovery-web | — | `PORTAL_FIND` |
| inference | `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `INFERENCE_SIGNER_KEY`, `TOWN_OPS_TOKEN` | `VAULT_URL` |
| naming | — | `RPC_URL` |
| registry | — | `A2A_PUBLIC_ORIGIN`, `CATALOG_CARDS`, `MCP_URL` |
| town-agent | `AP_TOWN_SECRETS`, `CONTEXT_AGENT_CREDENTIALS`, `…_2`, `…_3`, `…_4`, `ESTATE_HEARTBEAT_TOKENS`, `TOWN_OPS_TOKEN`, `TOWN_SIGNER_KEY` | `FEDERATION_RPC_URL`, `PUBLIC_ORIGIN`, `RPC_URL`, `VAULT_URL` |
| town-mcp | `AZURE_CLIENT_SECRET`, `GRAPHDB_MONITOR_TOKEN`, `TOWN_OPS_TOKEN`, `VERCEL_TOKEN` | — |

No `[vars]` entry in any `wrangler.toml` has a secret-shaped name, so no public configuration value is registered whole.
A JSON-valued configuration (`AP_TOWN_SECRETS`, `CONTEXT_AGENT_CREDENTIALS…`) also registers each string under a
secret-shaped key inside it.

