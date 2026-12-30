# Deployment pins

`deployments/<vm>/<network>.json` is a reviewed copy of the contract repository's release manifest. It is the source
for `engine/core/deployments.generated.js`; the SDK never reads the contracts repository at runtime.

`deployments/history/<vm>/<network>.json` is the reviewed list of older factories for a network. History is
mainnet-only: a testnet manifest has no retired factories and may have no history file at all. When a history file
exists, the generator adds the current factory as `status: "live"` and marks the older entries `status: "retired"`;
consumers that must find old orders read `FACTORY_HISTORY`, while new quotes use `DEPLOYMENTS`.

`tools/gen-deployment-pins.mjs --write` generates the module, and `--check` fails when the committed module is stale.
The manifest names the network, CAIP-2, status, release, anchor and artifacts. EVM artifacts carry `factory`,
`cashier`, `registry` and `implementation`, plus typed transaction references.

Do not edit `deployments.generated.js` by hand. A redeploy copies the new manifest here, regenerates the module, and
runs `node tools/check-deployment-pins.mjs` before release.

## Manifest signatures

Every manifest under `deployments/` (except `archive/` and `history/`) must carry a detached OpenPGP signature beside it:
`<manifest>.json.asc`. The key is [`release-key.asc`](release-key.asc), the Ninsei Labs release key:

- primary key: `4D24 EF9E 532B 003F A206  8AFC CE0C 637F E3AE F375`
- signing subkey: `1AF5 6ADE B1FE 01A3 772D  1ED3 E73A 48C7 5B9D 6AC4`

`tools/gen-deployment-pins.mjs` and `tools/check-manifest-signature.mjs` verify the key fingerprints and every
manifest signature; a missing signature, a changed manifest byte, another key or another subkey fails. The public key
is pinned by fingerprint in `tools/manifest-signature.mjs`; the private key stays offline on hardware tokens and is
never in this repository or CI. The sync from the contracts repository copies the `.asc` file beside the manifest.

The existing `deployments/evm/arbitrum-sepolia.json` predates the rule and is accepted unsigned only while the
SHA-256 of its LF-normalized content equals `3c5a2b957547ae001b6ae806f806ea513d8101f2a710b7b1c81d8cb125366d3b`.
Sign it and remove that legacy hash in the same change; the guard refuses a signed manifest that is still listed in
`LEGACY_UNSIGNED_SHA256`.

Sign the LF bytes of a reviewed manifest with the signing subkey. The repository's `.gitattributes` keeps the
manifest and `.asc` files LF; on Windows convert CRLF to LF before signing, for example with `tr -d '\r'` into a
temporary file:

    gpg --import deployments/release-key.asc
    gpg --local-user 1AF56ADEB1FE01A3772D1ED3E73A48C75B9D6AC4! --detach-sign --armor \
      --output deployments/evm/arbitrum-sepolia.json.asc deployments/evm/arbitrum-sepolia.json

Verify it with `gpg --verify deployments/evm/arbitrum-sepolia.json.asc deployments/evm/arbitrum-sepolia.json` on an
LF checkout; the generator normalizes CRLF before checking, but `gpg --verify` itself does not.
A key rotation replaces `deployments/release-key.asc`, the two fingerprints in `tools/manifest-signature.mjs` and
this section in one reviewed pull request.
