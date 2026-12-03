// THE SALE OVERPAYMENT ALLOWANCE.
//
// A sale settles when the seller sends the signed amount through 105% of it, inclusive. Above that band the money
// follows the existing refusal and refund path. The rule is small and shared by the arrival read and the pure action
// decision, so neither can drift from the other.
export const SALE_AMOUNT_RULE = "sale-105";
export const SALE_OVERPAYMENT_BPS = 500n;
export const BPS_DENOMINATOR = 10000n;

export function saleAcceptanceLimit(signedAtomic) {
  let signed = null;
  try { signed = BigInt(signedAtomic); } catch { signed = null; }
  if (signed === null || signed <= 0n) return null;
  return signed + (signed * SALE_OVERPAYMENT_BPS) / BPS_DENOMINATOR;
}

export function saleAmountWithinAllowance({ signedAtomic, receivedAtomic } = {}) {
  const limit = saleAcceptanceLimit(signedAtomic);
  let signed = null;
  let received = null;
  try { signed = BigInt(signedAtomic); received = BigInt(receivedAtomic); } catch { return null; }
  if (limit === null || received < signed) return false;
  return received <= limit;
}
