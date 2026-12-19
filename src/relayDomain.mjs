// THE EIP-712 DOMAIN OF A RELAY'S SIGNATURES.
//
// Revision 77 of the relay protocol binds every relay-domain signature to the address of the relay's published
// signing key. The former two-field domain named only `relayId`, which two relays could share: a registration
// made for one relay could be replayed to the other within the registration clock. The key in the domain makes
// that replay verify under neither relay.
//
// The domain has no chainId because a registration can cover markets on more than one chain.
import { SdkError } from "./errors.mjs";

export const RELAY_DOMAIN_NAME = "Ninsei Relay";
export const RELAY_DOMAIN_VERSION = "1";
export const RELAY_DOMAIN_TYPE = "EIP712Domain(string name,string version,address verifyingContract)";

const utf8 = (value) => new TextEncoder().encode(String(value));
const concat = (...arrays) => {
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const array of arrays) {
    out.set(array, at);
    at += array.length;
  }
  return out;
};

/**
 * The relay key is required, not defaulted. A missing, malformed or zero key cannot identify a signer, and a
 * fallback to the former domain would accept a signature made for another relay.
 */
export function requireRelayKey(relayKey) {
  const text = typeof relayKey === "string" ? relayKey.trim().toLowerCase() : "";
  if (!/^0x[0-9a-f]{40}$/.test(text) || /^0x0{40}$/.test(text)) {
    throw new SdkError("bad-input", { field: "relayKey" });
  }
  return text;
}

export function relayDomainSeparator(crypto, relayKey) {
  if (!crypto || typeof crypto.keccak256 !== "function") {
    throw new SdkError("bad-input", { field: "crypto" });
  }
  const key = requireRelayKey(relayKey);
  const address = new Uint8Array(32);
  for (let i = 0; i < 20; i += 1) {
    address[12 + i] = parseInt(key.slice(2 + i * 2, 4 + i * 2), 16);
  }
  return crypto.keccak256(
    concat(
      crypto.keccak256(utf8(RELAY_DOMAIN_TYPE)),
      crypto.keccak256(utf8(RELAY_DOMAIN_NAME)),
      crypto.keccak256(utf8(RELAY_DOMAIN_VERSION)),
      address,
    ),
  );
}
