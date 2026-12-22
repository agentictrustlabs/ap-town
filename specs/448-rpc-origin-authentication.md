# Gateway authentication to the chain origin

This is the Town implementation of Core spec 448 §P, A1202-H-21, under the
chain access responsibilities in spec 429. The origin hosting operator still
owns the node, network, tunnel and Access policy.

1. Require a bare HTTPS origin and `ORIGIN_AUTH = "cloudflare-access"` on each
   named gateway deployment. Keep its client ID and client secret in Worker
   secrets. Refuse inline credentials and secret-file origin overrides. No
   changes to Worker names, bindings, migrations, app tokens or RPC methods.
2. Validate the destination and the complete pair before any RPC cache hit
   or upstream request. A missing or partial pair makes the gateway unready.
   Isolated local development may explicitly select `loopback` for a local
   HTTP origin without credentials. Named deploys must refuse this mode.
3. Use only configured service credentials when forwarding. Never follow a
   redirect or forward upstream authentication failures, headers or diagnostic
   bodies. Keep the gateway's own token, allow-list and rate checks in force.
4. Exercise both local and deployment paths with synthetic configuration and
   mocked HTTP. Do not contact any origin. A healthy Worker only confirms the
   local configuration. Keep H-21 open until the host operator verifies the
   Access policy, network isolation and effective restrictions on each origin.

## Deployment preflight

Before the supported wrapper uploads a named gateway, check the configured
Worker's secret names and the origin's account-level Access policy against
provider metadata. Require an exact self-hosted application and a single
Service Auth policy restricted to the operator's reviewed service token ID.
Stop on missing permissions, ambiguous results, unsupported policies, or
partial configuration. Dry builds and tests use no account. Never print a
credential or contact an origin. The network operator still verifies the
token pair, host isolation, and absence of alternate ingress before cutover.
