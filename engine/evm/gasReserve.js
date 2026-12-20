// THE BUYER GAS RESERVE FOR ORDER ACTIONS: THE READINESS MARK AND A POSSIBLE REFUND.
//
// THE POINT. In a direct swap the person deposits into the escrow, and after the XMR arrives calls markReady itself
// (when the XMR is confirmed) or refund (when the swap did not happen). Both calls cost gas in the network
// NATIVE coin, and a person coming from USDC has no native of their own. So BEFORE the quote it is decided HOW MUCH
// NATIVE to leave for those two calls; the decision is shown both in ETH and in dollars, and enters the price breakdown as a line.
//
// WHY PURE FUNCTIONS. The decision costs money and must be checked without a network
// and computed by THE SAME code on screen and in the run. Only reading the gas price touches the network - the
// caller supplies it (www/js/evm/prices.js puts gasPriceWei into the live prices, the screen passes it here).
//
// THE NUMBERS ARE THE CURRENT ACTION CEILINGS. The signer lets the wallet size each request at the moment of
// signing; the reserve must still cover both requests at the wallet's maximum fee. The old fixed
// 120,000/250,000 limits are no longer sent, so the reserve tracks the observed 125,000/255,000 ceilings.
//
// WHY THE RESERVE IS FIXED BEFORE THE QUOTE. The order `amount` is part of the SIGNED quote, and the reserve
// decision changes the final deposit amount; so it is made BEFORE the quote request and not recomputed afterwards.
// The screen puts the ready plan into the form state (www/js/ui/views/swapForm.js), and the signing screen uses the
// same fixed plan - a second recomputation would diverge from the first.

// THE DEPOSIT'S GAS COMES FROM THE FUNDING CODE, NOT FROM A SECOND NUMBER. `orderGasReservePlan` below can
// include the escrow deposit (createOrderAndFund, evm/funding.js: GAS_CREATE_ORDER_AND_FUND): on the path where
// the wallet holds no native of its own the deposit is paid AFTER the swap, so its gas must be part of the
// reserve that decides whether the wallet can afford the path. The constant is imported, not copied.
import { GAS_CREATE_ORDER_AND_FUND } from "./funding.js";

// THE GAS LIMITS ARE THE CURRENT DIRECT-ACTION ESTIMATES. The signer no longer sends a fixed limit; it lets the
// wallet size each request. The reserve still has to cover both requests at the wallet's maximum fee, so the
// constants track the observed claim/refund ceilings rather than the old 120,000/250,000 literals.
export const ORDER_READY_GAS_LIMIT = 125_000n; // markReady - current wallet estimate
export const ORDER_REFUND_GAS_LIMIT = 255_000n; // refund   - current wallet estimate
export const ORDER_GAS_LIMIT = ORDER_READY_GAS_LIMIT + ORDER_REFUND_GAS_LIMIT;
// THE ESCROW DEPOSIT'S OWN RESERVE CEILING - the wallet sizes each deposit at its request; this ceiling is the
// most gas the Max reserve must cover (GAS_CREATE_ORDER_AND_FUND, 1,200,000 gas). It is NOT folded into
// ORDER_GAS_LIMIT (that constant's meaning - the mark and the refund - stays intact for the checks that pin it);
// it is added ON TOP when the path pays the deposit separately (the no-own-native path), see
// orderGasReserveWei's `depositGasLimit`.
export const ORDER_DEPOSIT_GAS_LIMIT = GAS_CREATE_ORDER_AND_FUND;

const toBig = (v) => {
  if (v === null || v === undefined || v === "") return null;
  try {
    return BigInt(typeof v === "bigint" ? v : String(v));
  } catch {
    return null;
  }
};

// HOW MANY WEI IS NEEDED FOR BOTH CALLS. The gas price comes from the chain, the limits are ours. A zero price
// and an unreadable number mean "not measured", and this is NOT zero gas: an unknown requirement must be named,
// not passed off as zero (the same rule as for the claim gas: rfq/reverseGas.mjs).
export function orderGasReserveWei({
  gasPriceWei,
  readyGasLimit = ORDER_READY_GAS_LIMIT,
  refundGasLimit = ORDER_REFUND_GAS_LIMIT,
  depositGasLimit = 0n,
  extraFeeWei = 0n,
} = {}) {
  const gp = toBig(gasPriceWei);
  if (gp === null || gp <= 0n) return null;
  const ready = toBig(readyGasLimit);
  const refund = toBig(refundGasLimit);
  // THE DEPOSIT IS OPT-IN AND DEFAULTS TO ZERO: the mark+refund reserve is unchanged for every existing caller
  // (and the checks that pin 370 000 gas). A no-own-native path passes ORDER_DEPOSIT_GAS_LIMIT here so the reserve
  // it is judged against includes the deposit it will pay after the swap. A negative deposit is a defect -> null.
  const deposit = toBig(depositGasLimit);
  // THE SECOND LEG'S EXTRA FEE (a composed route) IS ADDED ON TOP, and it is a FLAT wei amount, not gas: the
  // conversion WETH->native costs the person that fee, so the native the path must cover is larger by it. Defaults to
  // zero so every existing caller (and the checks pinning the mark+refund reserve) is unchanged.
  const extra = toBig(extraFeeWei);
  if (ready === null || refund === null || deposit === null || extra === null) return null;
  if (ready <= 0n || refund <= 0n || deposit < 0n || extra < 0n) return null;
  return gp * (ready + refund + deposit) + extra;
}

// THE FUNDING RESERVE FOR MAX. The deposit is a separate transaction (`createOrderAndFund`) sized by the wallet
// at its request; the balance must keep the reserve ceiling times the maximum fee per gas. `orderGasReserveWei`
// remains the mark/refund reserve and does NOT include this deposit by default.
export function fundingGasReserveWei({ gasLimit = GAS_CREATE_ORDER_AND_FUND, maxFeePerGasWei } = {}) {
  const limit = toBig(gasLimit);
  const maxFee = toBig(maxFeePerGasWei);
  if (limit === null || limit <= 0n || maxFee === null || maxFee <= 0n) return null;
  return limit * maxFee;
}

// DISPLAY IN BOTH UNITS. A person coming from USDC has no sense of ETH scale, so the reserve is shown both
// in ETH and in dollars. The dollar is an estimate at the live native rate; no rate - no estimate (null), not a made-up one.
export function gasReserveDisplay({ reserveWei, nativeUsd, decimals = 18 } = {}) {
  const w = toBig(reserveWei);
  if (w === null || w <= 0n) return null;
  const native = Number(w) / 10 ** decimals;
  const usd = Number.isFinite(Number(nativeUsd)) && Number(nativeUsd) > 0 ? native * Number(nativeUsd) : null;
  return { native, usd };
}

// DECISION BY THE CHECKBOX. The checkbox is NEEDED only when one own native is NOT ENOUGH for both calls; with enough
// ETH it is not shown at all - the person pays with their own gas, and there is nothing to ask of them. An unreadable
// native balance is a separate state: we offer the reserve (better to offer than stay silent about the shortfall), and this is named by a field.
export function gasReserveChoice({ nativeBalanceWei, reserveWei } = {}) {
  const need = toBig(reserveWei);
  if (need === null || need <= 0n) return { measured: false, enough: null, show: false, balanceUnread: false };
  const have = toBig(nativeBalanceWei);
  if (have === null) return { measured: true, enough: false, show: true, balanceUnread: true };
  return { measured: true, enough: have >= need, show: have < need, balanceUnread: false };
}

// THE WHOLE DECISION IN ONE OBJECT - exactly what is fixed in the form state before the quote. All numeric fields
// are strings or null: so the plan survives writing and reading, and BigInt does not become "[object BigInt]".
export function orderGasReservePlan({
  gasPriceWei = null,
  nativeBalanceWei = null,
  nativeUsd = null,
  decimals = 18,
  depositGasLimit = 0n,
  extraFeeWei = 0n,
} = {}) {
  // depositGasLimit is carried INTO the reserve (see orderGasReserveWei): on the no-own-native path the plan must
  // be honest about the deposit the wallet will pay after the swap, so the reserve it decides on is larger. On a
  // COMPOSED route extraFeeWei additionally carries the second leg's own fee, which is deducted from the swap
  // proceeds - so the reserve must cover it too.
  const reserveWei = orderGasReserveWei({ gasPriceWei, depositGasLimit, extraFeeWei });
  const deposit = toBig(depositGasLimit);
  const extra = toBig(extraFeeWei);
  const display = reserveWei === null ? null : gasReserveDisplay({ reserveWei, nativeUsd, decimals });
  const choice = gasReserveChoice({ nativeBalanceWei, reserveWei });
  return {
    measured: reserveWei !== null,
    gasPriceWei: gasPriceWei === null || gasPriceWei === undefined ? null : String(gasPriceWei),
    reserveWei: reserveWei === null ? null : reserveWei.toString(),
    // THE DEPOSIT IS REPORTED SEPARATELY as well: a reader must be able to see how much of the reserve is the
    // escrow deposit rather than the mark/refund, and a drift between this field and the constant reddens a check.
    depositGasLimit: deposit === null ? null : deposit.toString(),
    // THE SECOND LEG'S FEE IS REPORTED SEPARATELY as well, so a reader sees how much of the reserve is the
    // conversion fee rather than gas or the deposit, and a drift between this field and the number reddens a check.
    extraFeeWei: extra === null ? null : extra.toString(),
    native: display ? display.native : null,
    usd: display ? display.usd : null,
    enough: choice.enough,
    show: choice.show,
    balanceUnread: Boolean(choice.balanceUnread),
  };
}
