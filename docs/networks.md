# Add a settlement network

## Extending to other networks (Tron, Solana and beyond)

The package name is deliberately common: the shared part — the quote client, the Monero leg, the state machine,
recovery, the codes — stays the same for any settlement chain. The extension is done through three seams, and none
of them requires edits in the core:

| Seam | What it is | What a new network adds |
|---|---|---|
| `sdk/src/legs/` | the leg driver registry: `vm → driver` | a driver file (`vm`, `walletChainId`, `sameChain`, then — deposit/mark/claim/refund/read state) and one registration line |
| `sdk/src/adapters/` | wallet and storage | `tronWallet(...)`, `solanaWallet(...)` next to `evmWallet(...)` |
| the contract | `settlement.vm`, `counterparty.{chain,vm,leg}`, the check codes | nothing: the names already name a role, not a chain |

## Drivers and adapters

What is already ready for this now: a network without a driver answers `not-implemented` and **names** the vm,
rather than being assumed EVM by default; an adapter must be for the same vm as the settlement network; the driver
registry is checked for completeness (a half-added driver reddens the check).

Separately, about what is already in place:

- **The authorization method** is set by the adapter, not the core: `evmWallet(provider)` accepts any EIP-1193
  provider (injected, WalletConnect, your own broker), and for another VM its own adapter will stand next to it.
  The core needs only `connect`, `address`, `chainId`, `subscribe` and `driver()`. If a signer without a provider
  appears (a local key, a hardware wallet, MPC), the adapter will gain a "sign" capability — that is an edit of one
  interface, not a rewrite of the swap.
- **EVM fee limits.** Every send through `evmWallet` names `maxFeePerGas = 2 x base fee + tip` and
  `maxPriorityFeePerGas = tip`, where the tip is `eth_gasPrice - base fee` (0 when the wallet refuses to name it).
  The fee read is bounded, so a hanging provider cannot hold the request up. If the base fee is unreadable or the
  network has no EIP-1559 base fee, both fields are left out and the wallet decides; the wallet still sizes gas.
- **Executing the DEX leg and aggregators.** The route-provider registry already exists in the EVM driver:
  `routeProviders()` and `routeProviderFor(id)`, a requirement for a provider — `id`, `kind`, `shape`, `plan(...)` and, for `shape: "async"`, `settled(...)`.
  One provider is declared: `declared` (our routes; execution — stage 3). An external aggregator (1inch and the
  like) is added **by a file and a line in the registry**, and the order of preference is set by options
  (`routing: { prefer: [...] }`) and checked against the registry: an unknown identifier is `bad-input`, not
  "we'll try and see". The pre-signature guards (the price is not market, the amount is covered, the token
  allowance) stay shared by all providers: otherwise an external route would become a hole in those very guards.

## Proposed Bitcoin support

Bitcoin is a separate case and, most likely, a separate SDK: it has no contract in the EVM-contract sense, the leg
is done by a script (HTLC or a signature adapter), and the wallet needs PSBT rather than a provider. The shared
core is reused in that case: quotes, the Monero leg, states and recovery do not depend on the settlement chain.

## EVM checks

The check codes tied to EVM are named plainly: `allowance` (token allowances) and `gas` (the network-fee margin)
trigger where those exist; on another VM they simply do not appear, rather than turning into "all good".

See the [support matrix](integration.md#11-support-matrix) for working drivers and VM profiles.
