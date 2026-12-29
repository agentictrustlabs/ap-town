# @ap-town/town-client

A dependency-free ESM client for AP Town's public descriptor and verified finality service. The package ships
JavaScript and TypeScript declarations for Workers and Node. It needs no build step.

## Install

Within AP Town, depend on `@ap-town/town-client` with `workspace:*`. An external pnpm consumer can pin the
package directory to a reviewed commit. Replace `<full-commit-sha>` with the 40-character Git revision.

```sh
pnpm add '@ap-town/town-client@git+https://github.com/agentictrustlabs/ap-town.git#<full-commit-sha>&path:/packages/town-client'
```

For local integration, run `npm pack` in this directory and install the resulting tarball in a test project.
No registry publication is required.

## Descriptor

```ts
import { canonical, DESCRIPTOR_PATH, DESCRIPTOR_TYPE, type SignedDescriptor } from '@ap-town/town-client/descriptor';
```

`DESCRIPTOR_PATH` is `/.well-known/ap-town.json`. `SignedDescriptor` describes the envelope for
`ap.town-descriptor.v1`. `canonical(signed.descriptor)` returns the exact JSON string for signature verification.
It sorts object keys recursively and preserves extension fields and array order.

Treat downloaded data as untrusted. The application validates the document, verifies the signature and expected
signer, checks the town, chain, generation and deployment epoch, and applies its own admission and custody policy.
Use the whole descriptor for verification, including fields the application does not interpret.

## Verified block reads

```ts
import { verifiedBlockReader, type Finality, type NumberedBlockReader } from '@ap-town/town-client/finality';

export async function readHead(finality: Finality, reader: NumberedBlockReader, trustedEpoch: string) {
  const blocks = verifiedBlockReader(finality, reader, trustedEpoch);
  return blocks.getBlock({ blockTag: 'finalized' });
}
```

Pass a town service binding or an application adapter that implements `verifiedHead()`. The application owns
transport, response validation, logging and retries. Both `latest` and `finalized` require a verified head.
Missing heads and mismatched epochs throw `no_verified_head`. A conflicting local number, hash, timestamp or
supplied state root throws `reader_disagrees`. An explicit `blockNumber` passes through to the local reader
without a finality check. Pin subsequent contract and code reads to the verified hash with EIP-1898 and
`requireCanonical: true`.

The package root re-exports both modules.
