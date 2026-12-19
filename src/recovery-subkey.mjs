// DOMAIN-SEPARATED SUBKEYS FROM THE ONE RECOVERY ROOT.
//
// The recovery root is a single BIP39 key. The swap halves already have their own domains; every other key a
// client derives from the same root needs the same rule. A session key, an authorization key and a per-order key
// must never be interchangeable, and a key derived for one order must not open another.
//
// The binding is public data: purpose, chain, factory, escrow/order and role. The derived key stays local. A URL,
// referrer, log or request body may carry the public order identifier, never the binding's derived secret.
import { SdkError } from "./errors.mjs";

export const RECOVERY_SUBKEY_DOMAIN = "ninsei-recovery-subkey-v1";
export const RECOVERY_SUBKEY_PURPOSES = Object.freeze(["order", "session", "authorization"]);

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ROLE_RE = /^[a-z0-9-]{1,32}$/;
const PURPOSE = new Set(RECOVERY_SUBKEY_PURPOSES);
const bad = (field, why = null) => new SdkError("bad-input", why ? { field, why } : { field });
const chainIdOf = (value) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw bad("chainId");
  return n;
};
const addressOf = (value, field) => {
  if (typeof value !== "string" || !ADDRESS_RE.test(value)) throw bad(field);
  return value.toLowerCase();
};

/**
 * The public scope a subkey is bound to. `order` is the escrow address or another public order identifier of the
 * same shape; it is never a secret. The purpose is one of `order`, `session` or `authorization`.
 */
export function recoverySubkeyBinding({ purpose, chainId, factory, order, role = "taker" } = {}) {
  if (typeof purpose !== "string" || !PURPOSE.has(purpose)) {
    throw bad("purpose", "unknown-purpose");
  }
  if (typeof role !== "string" || !ROLE_RE.test(role)) throw bad("role");
  return [
    RECOVERY_SUBKEY_DOMAIN,
    purpose,
    chainIdOf(chainId),
    addressOf(factory, "factory"),
    addressOf(order, "order"),
    role,
  ].join("|");
}
