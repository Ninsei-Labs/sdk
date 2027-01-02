<p align="center">
  <img src="https://raw.githubusercontent.com/Ninsei-Labs/sdk/main/docs/img/banner.png" width="100%" alt="Ninsei SDK, add Ninsei swaps to your app or wallet">
</p>

<h1 align="center">Ninsei SDK</h1>

<p align="center">
  Let people swap XMR and ETH in your JavaScript app or wallet.<br>
  The SDK checks quotes, tracks both payments and helps recover swaps.
</p>

<p align="center">
  <a href="https://github.com/Ninsei-Labs/sdk/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/Ninsei-Labs/sdk/ci.yml?branch=main&amp;style=flat-square&amp;label=CI&amp;labelColor=2b2740&amp;logo=githubactions&amp;logoColor=white" alt="CI on main"></a>
  <a href="https://www.npmjs.com/package/@ninsei-labs/sdk"><img src="https://img.shields.io/npm/v/@ninsei-labs/sdk?style=flat-square&amp;label=npm&amp;labelColor=2b2740&amp;color=6f5fe0&amp;logo=npm&amp;logoColor=white" alt="Ninsei SDK on npm"></a>
  <a href="https://x.com/ninsei_finance"><img src="https://raw.githubusercontent.com/Ninsei-Labs/sdk/main/docs/img/badges/x.svg" alt="Follow Ninsei on X"></a>
</p>

> [!WARNING]
> **Early alpha release, test network only**<br>
> You cannot add swaps to your app with one command yet: a large part of the integration is still yours to write, and the interface will change before mainnet. We are working on making it simple.
>
> Ninsei runs on Monero stagenet and Arbitrum Sepolia for now. Never send real XMR or ETH.

Ninsei's website already buys and sells XMR through this SDK on the test network. If you want to build on it now, pin an exact version.

## What your app has to do

| The SDK | Your app |
| --- | --- |
| Checks the quote, the maker and the contracts before money moves | Shows the screens and asks for each confirmation |
| Derives the keys of every swap from one 12-word recovery key | Stores the swaps and keeps the recovery key safe |
| Builds the transactions for the person's Ethereum wallet | Connects that wallet and an Arbitrum RPC |
| Follows both payments and says which actions are allowed | Comes back before each deadline, also after a restart |
| Prepares the withdrawal of the XMR | Brings `monero-ts` to sign and send it |

It is JavaScript only, with no native package for iOS or Android.

## Install

```bash
npm install @ninsei-labs/sdk
```

```js
import { createNinsei } from "@ninsei-labs/sdk";

const sdk = createNinsei({
  settlement: { chain: "arbitrum-sepolia" },
  xmrNetwork: "stagenet",
});
```

The package uses ES modules and needs Node.js 24.24.0 or later. In a browser app, also [set the path of the SDK assets](https://github.com/Ninsei-Labs/sdk/blob/main/docs/integration.md#11-support-matrix).

## How a swap runs

**Your user buys XMR**

1. `sdk.quotes.firmRelay` asks a relay for a maker's signed quote and checks it.
2. `sdk.swaps.start` locks the ETH, but only after the user confirms that the recovery key is saved.
3. `sdk.swaps.watch` waits for the maker's XMR.
4. `sdk.actions.markReady` releases the ETH to the maker. If the XMR never comes, `sdk.actions.refund` takes the ETH back.
5. `sdk.sweep` moves the XMR to the user's own Monero address.

**Your user sells XMR**

1. `sdk.quotes.firmRelay` returns the signed quote. The maker has already locked the ETH.
2. `sdk.swaps.startSell` checks the offer and gives the Monero address to pay.
3. `sdk.swaps.sellWatch` waits until the ETH can be claimed.
4. `sdk.swaps.claimViaRelay` claims it for a user without ETH for gas. `sdk.swaps.sellClaim` claims it from their own wallet.

The [integration guide](https://github.com/Ninsei-Labs/sdk/blob/main/docs/integration.md) covers every step, the deadlines and what to do when an answer is lost.

## Reference

- [Ninsei whitepaper](https://ninsei.finance/whitepaper) on how a swap works and what each side has to trust
- [TypeScript declarations](https://github.com/Ninsei-Labs/sdk/blob/main/index.d.ts) and [step, check and error codes](https://github.com/Ninsei-Labs/sdk/blob/main/src/codes.mjs)
- [Monero payment states](https://github.com/Ninsei-Labs/sdk/blob/main/docs/arrival-states.md) and [recovery worker checks](https://github.com/Ninsei-Labs/sdk/blob/main/docs/recovery-worker.md)
- [Release notes](https://github.com/Ninsei-Labs/sdk/blob/main/CHANGELOG.md) and [test coverage](https://github.com/Ninsei-Labs/sdk/blob/main/docs/coverage.md)

## Security

[Report a vulnerability privately](https://github.com/Ninsei-Labs/sdk/blob/main/SECURITY.md#report-a-vulnerability).

## Licence

The bundled DLEQ port uses LGPL-3.0-only. The rest of the SDK uses the [MIT licence](https://github.com/Ninsei-Labs/sdk/blob/main/LICENSE).

See the [licence policy](https://github.com/Ninsei-Labs/sdk/blob/main/LICENSE-POLICY.md) and [third-party notices](https://github.com/Ninsei-Labs/sdk/blob/main/THIRD_PARTY_NOTICES.md).
