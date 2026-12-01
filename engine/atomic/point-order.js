// THE PRIME-ORDER RULE FOR ED25519 POINTS, SHARED BY THE SCANNER AND THE DLEQ VERIFIER.
//
// ed25519 has cofactor 8: a compressed point can carry a small-order component. A point is usable for money only
// when it lies in the prime-order subgroup. @noble/curves expresses that check as [l]*P = 0; multiplyUnsafe(l)
// cannot be used directly because a scalar must stay below the order.
export function isPrimeOrder(point) {
  try {
    return point.isTorsionFree() === true;
  } catch {
    return false;
  }
}
