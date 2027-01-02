# Checks for contributors

## Pull requests

Open a pull request as a draft. The CI battery, license check, house-rules check and dependency scan stay skipped
while the pull request is a draft, so an intermediate push does not spend runner minutes. Run the local checks
while you work; `pnpm run check:lint` is the static gate for `src` and `tools`, including `no-console` on the
library. Mark the pull request ready only when the branch is final; that starts the full battery. A push
after that runs it again, so keep the work in draft until the last commit.

## Rules

1. **No DOM.** There is exactly one exception, and it is named: the `src/adapters` directory (the `localStorage`
   adapter is wired in explicitly, `@ninsei-labs/sdk/adapters`). The core loads in bare Node — this is checked.
2. **No texts.** Not a single user-facing phrase: only codes and params.
   Network -> virtual machine -> driver: the SDK takes networks from the engine's registry (`CHAINS`) rather than
   keeping its own list; a network without a driver is rejected by name (`not-implemented` with `vm` and the list
   of supported ones), rather than being assumed EVM.
   Storage arrives through the `storage` option and becomes THAT INSTANCE'S swap store: the state of unfinished
   swaps lives where the interface decided. Without the option the instance takes the default — web storage if it
   is present in the environment, otherwise process memory. Actions read the chain through the provider of the
   wallet adapter they were given, not through a process-wide provider.
3. **The wallet is outside.** The SDK opens no windows and does not look for injected providers itself.
4. **The step order and the guards are inside `swaps.start`** (stage 2): funds are not locked until the interface
   has confirmed the recovery key is saved; retrying after an error or a reload is safe.
5. **WalletConnect is the host's connector.** The SDK ships no vendor bundle and loads no connector at runtime; a page that wants mobile wallets loads `@walletconnect/ethereum-provider` itself (from its own lock or a pinned CDN asset), draws the QR, and passes the resulting EIP-1193 provider to `evmWallet(provider)`. A page without it works with injected wallets only. Monero mnemonic, key and address code is part of the package core: it needs no separate file and no vendored browser bundle.
6. **Strict CSP.** The package is designed for a policy without `eval` and inline.
7. **Few dependencies, all permissive.** Every production dependency is checked in CI against an allowlist: MIT, MIT-0,
   ISC, Apache-2.0, BSD-2-Clause, BSD-3-Clause, Unlicense, 0BSD, CC0-1.0 and BlueOak-1.0.0. Copyleft,
   source-available, unknown or missing licences fail `pnpm run check:licenses`; the licence texts travel in
   [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md), and the policy is in [LICENSE-POLICY.md](../LICENSE-POLICY.md).

See [security invariants and coverage](coverage.md), [test quality](test-quality.md) and [package releases](releases.md).
