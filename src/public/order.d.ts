// DECLARATIONS FOR THE `./order` ENTRY: what a signature commits to, and the quote types it commits under.
//
// src/public/order.mjs only NAMES what the engine already offers; these declarations NAME the same thing for a
// TypeScript consumer. Every signature is copied from the modules the barrel re-exports
// (`../../engine/atomic/orderContext.js`, `../../engine/atomic/orderHalfCommit.js`,
// `../quoteEip712Spec.mjs`), and a symbol the barrel does not re-export is not declared here.

/** The order conditions a context is built from. Numbers may be decimal text, hex text or a bigint: one order. */
export interface OrderContextFields {
  /** The network: the same order on another network is another order. */
  readonly chainId: string | number | bigint;
  /** The factory that creates the escrow. */
  readonly factory: string;
  /** The address that deposits the settlement coin. */
  readonly locker: string;
  /** The address the contract pays. */
  readonly claimer: string;
  /** The amount in wei: the seller's floor on a bid, the exact amount on an ask. */
  readonly amount: string | number | bigint;
  /** The exact XMR in atomic units. Required for a bid; ignored by an ask context. */
  readonly xmrAmount?: string | number | bigint;
  /** The chain order's side in the recovery view: `claimer` is a sale/bid. */
  readonly side?: "locker" | "claimer";
  /** The readiness deadline. */
  readonly readyBy: string | number | bigint;
  /** The settlement deadline. */
  readonly t1: string | number | bigint;
  /** The order salt. */
  readonly salt: string | number | bigint;
}

/**
 * The prefix that separates the order context from any other signature or proof, and the version of its field
 * set. It moves only together with that set, so a proof made under an older prefix never verifies under this one.
 */
export declare const ORDER_CONTEXT_VERSION: string;

/** The bid-only prefix. A bid binds the exact XMR, not the seller's ETH floor. */
export declare const ORDER_CONTEXT_VERSION_BID: string;

/** Which context to build, and the exact XMR a bid must bind. An omitted `side` keeps the ask/v3 behavior unless
 * the chain order itself names the `claimer` side. */
export interface OrderContextOptions {
  readonly side?: "ask" | "bid";
  readonly xmrAmount?: string | number | bigint;
}

/**
 * The canonical context string the DLEQ proof binds to, built from the order fields alone and identically in
 * every implementation, so the proof can be checked from the on-chain order.
 *
 * A bid uses `ninsei-order-v4` and the exact `xmrAmount` in place of `amount`; an ask uses `ninsei-order-v3`.
 * Refuses (throws) an object without the fields: a partial set is not a context.
 */
export declare function orderContextString(order: OrderContextFields, options?: OrderContextOptions): string;

/** The secp256k1 members the half commitment calls: the base point and its uncompressed encoding. */
export interface Secp256k1BasePoint {
  readonly multiply: (scalar: bigint) => { readonly toBytes: (isCompressed: boolean) => Uint8Array };
}

/** The secp256k1 primitive, as the engine and the SDK's own `primitives` module hand it in. */
export interface Secp256k1Primitive {
  readonly Point: { readonly BASE: Secp256k1BasePoint };
}

/** keccak256 over bytes - the same function Solidity's `keccak256` computes. */
export type Keccak256 = (bytes: Uint8Array) => Uint8Array;

/**
 * The commitment to a half: `keccak256(x || y)` of the secp256k1 point `half*G`, taken UNCOMPRESSED (64 bytes,
 * big-byte-first, like Ethereum key coordinates). The chain compares the presented half against the POINT behind
 * this hash, not against a hash of the number, so this formula must match everywhere it is computed.
 */
export declare function halfCommitmentHex(
  half: bigint | string | number,
  secp256k1: Secp256k1Primitive,
  keccak256: Keccak256,
): string;

/**
 * The crypto the quote spec is bound to. The spec signs nothing itself: it is handed keccak256 and secp256k1 -
 * the same two the SDK's `primitives` module exports.
 */
export interface QuoteCrypto {
  readonly keccak256: (bytes: Uint8Array) => Uint8Array;
  readonly secp256k1: {
    /** A signature over the digest, `format: "recovered"`, as 65 bytes [recovery, r, s]. */
    readonly sign: (
      message: Uint8Array,
      privateKey: Uint8Array,
      options?: { readonly format?: string; readonly prehash?: boolean },
    ) => Uint8Array;
    readonly Signature: {
      readonly fromBytes: (bytes: Uint8Array) => {
        readonly addRecoveryBit: (bit: number) => {
          readonly recoverPublicKey: (message: Uint8Array) => {
            readonly toBytes: (isCompressed: boolean) => Uint8Array;
          };
        };
      };
    };
  };
}

/**
 * A signed quote: the fields the provider's signature covers, the factory the EIP-712 domain names, and the
 * signature itself. Field names and values are the protocol's; a missing field is refused, never read as zero.
 */
export interface OrderQuote {
  readonly provider: string;
  readonly quoteKey: string;
  readonly registry: string;
  readonly cashier: string;
  readonly locker: string;
  readonly claimer: string;
  readonly amount: string | number | bigint;
  readonly readyBy: string | number | bigint;
  readonly t1: string | number | bigint;
  readonly salt: string;
  readonly commitHalfClaimer: string;
  readonly edPointClaimer: string;
  readonly chainId: string | number | bigint;
  readonly feeBps: string | number | bigint;
  readonly fee: string | number | bigint;
  readonly feeRecipient: string;
  readonly validUntil: string | number | bigint;
  readonly nonce: string | number | bigint;
  readonly xmrAmount: string | number | bigint;
  /** The tip `claim` pays to a third-party sender out of the payout; zero means none. */
  readonly claimTip: string | number | bigint;
  /** The depositor's half commitment and two Monero points, signed with the quote. */
  readonly commitHalfLocker: string;
  readonly edPointLocker: string;
  readonly edViewPointLocker: string;
  /** The escrow factory the domain names as `verifyingContract`. */
  readonly factory: string;
  /** r || s || v over the digest, 65 bytes, with or without the `0x` prefix; v is normalised to 27/28. */
  readonly signature: string;
}

/** The EIP-712 domain type string, assembled from its parts. */
export declare const EIP712_DOMAIN_TYPE: string;

/** The domain name and its version string: the domain's identity, not the message shape. */
export declare const ORDER_QUOTE_DOMAIN_NAME: string;
export declare const ORDER_QUOTE_DOMAIN_VERSION: string;

/** The request-shape generation label. It moves WITH the signed field set; the domain identity does not. */
export declare const ORDER_QUOTE_VERSION: number;

/** `[name, type]` pairs IN CONTRACT ORDER. The order is the protocol: a rearrangement moves every digest. */
export declare const ORDER_QUOTE_FIELDS: readonly (readonly [string, string])[];

/** The message type string, assembled from `ORDER_QUOTE_FIELDS`. */
export declare const ORDER_QUOTE_TYPE: string;

/**
 * Names of the signed-set fields (`factory` and `signature` included) the quote does not carry. A non-empty
 * answer means the quote is not verifiable at all.
 */
export declare function quoteMissingFields(quote: Partial<OrderQuote> | null | undefined): string[];

/** The EIP-712 domain separator, with `chainId` and the factory taken live from the quote. */
export declare function quoteDomainSeparator(request: {
  readonly crypto: QuoteCrypto;
  readonly quote: OrderQuote;
}): Uint8Array;

/** The hash of the message struct. */
export declare function quoteStructHash(request: {
  readonly crypto: QuoteCrypto;
  readonly quote: OrderQuote;
}): Uint8Array;

/** The digest the provider's key signs: `0x1901` || domain separator || struct hash. */
export declare function quoteDigest(request: { readonly crypto: QuoteCrypto; readonly quote: OrderQuote }): Uint8Array;

/** The signature on the wire: r || s || v with v in {27, 28}, `0x`-prefixed. */
export declare function signQuoteDigest(request: {
  readonly crypto: QuoteCrypto;
  readonly digest: Uint8Array;
  readonly privateKey: string;
}): string;

/**
 * The address that signed the quote, recovered without knowing it beforehand, or null when the quote cannot be
 * verified at all. Null is a refusal for the caller to name, never consent.
 */
export declare function recoverQuoteKey(request: {
  readonly crypto: QuoteCrypto;
  readonly quote: OrderQuote;
}): string | null;

/**
 * Names of the signed-set fields the quote does not carry, bound to the SDK's own primitives: the same answer as
 * `quoteMissingFields`, offered so a verifier does not have to pass crypto it already trusts twice.
 */
export declare function orderQuoteMissingFields(quote: Partial<OrderQuote> | null | undefined): string[];

/**
 * The address that signed the quote, recovered with the SDK's own primitives, or null when the quote cannot be
 * verified at all. Null is a refusal for the caller to name, never consent.
 */
export declare function recoverOrderQuoteKey(quote: OrderQuote): string | null;

/** The verified facts a delivery receipt is built from. `amountAtomic` is decimal text, never a number. */
export interface DeliveryReceiptFacts {
  readonly chainId: number | string | bigint;
  readonly factory: string;
  readonly escrow: string;
  readonly orderId: string;
  readonly txid: string;
  readonly amountAtomic: string;
  readonly blockHeight: string | number | bigint;
  readonly nonce: string | number | bigint;
}

/** The fields a receipt carries after normalisation: uint values are exact decimal text. */
export interface DeliveryReceiptMessage {
  readonly chainId: string;
  readonly factory: string;
  readonly escrow: string;
  readonly orderId: string;
  readonly txid: string;
  readonly amountAtomic: string;
  readonly blockHeight: string;
  readonly nonce: string;
}

/** The typed data a taker signs. The domain version and the field set are the receipt version. */
export interface DeliveryReceiptTypedData {
  readonly types: {
    readonly EIP712Domain: readonly { readonly name: string; readonly type: string }[];
    readonly DeliveryReceipt: readonly { readonly name: string; readonly type: string }[];
  };
  readonly primaryType: "DeliveryReceipt";
  readonly domain: {
    readonly name: string;
    readonly version: string;
    readonly chainId: number;
    readonly verifyingContract: string;
  };
  readonly message: DeliveryReceiptMessage;
}

/** The public scope a session subkey was derived for; the verifier checks it against the receipt. */
export interface DeliveryReceiptSessionBinding {
  readonly chainId: number | string | bigint;
  readonly factory: string;
  readonly order: string;
  readonly role?: string | null;
}

/** A known order key. A string is just the address; an object may carry the binding to return. */
export type DeliveryReceiptOrderKey =
  | string
  | {
      readonly address: string;
      readonly binding?: unknown;
    };

/** A known session key and the public scope it was derived for. */
export interface DeliveryReceiptSessionKey {
  readonly address: string;
  readonly binding?: DeliveryReceiptSessionBinding;
  readonly scope?: DeliveryReceiptSessionBinding;
}

/** A verified receipt names the recovered signer and, when a known key matched, which kind it is. */
export interface DeliveryReceiptVerified {
  readonly ok: true;
  readonly signer: string;
  readonly signerKey: "order" | "session" | null;
  readonly binding: unknown;
}

/** A named receipt refusal: the caller maps the code to its own wording. */
export interface DeliveryReceiptRefused {
  readonly ok: false;
  readonly error: {
    readonly code:
      | "delivery-receipt-bad"
      | "delivery-receipt-field-mismatch"
      | "delivery-receipt-bad-signature"
      | "delivery-receipt-signer-mismatch"
      | "delivery-receipt-session-binding";
    readonly params: Record<string, unknown>;
  };
}

export type DeliveryReceiptVerification = DeliveryReceiptVerified | DeliveryReceiptRefused;

export declare const DELIVERY_RECEIPT_VERSION: number;
export declare const DELIVERY_RECEIPT_DOMAIN_NAME: string;
export declare const DELIVERY_RECEIPT_DOMAIN_VERSION: string;
/** `[name, type]` pairs IN MESSAGE ORDER. A rearrangement moves every receipt digest. */
export declare const DELIVERY_RECEIPT_FIELDS: readonly (readonly [string, string])[];
export declare const DELIVERY_RECEIPT_TYPE: string;

/** Normalise and validate the facts; throws `bad-input` with the field name. */
export declare function deliveryReceiptFacts(facts: DeliveryReceiptFacts): {
  readonly chainId: number;
  readonly factory: string;
  readonly escrow: string;
  readonly orderId: string;
  readonly txid: string;
  readonly amountAtomic: string;
  readonly blockHeight: string;
  readonly nonce: string;
};

/** Build the EIP-712 typed data for a receipt. */
export declare function deliveryReceiptTypedData(facts: DeliveryReceiptFacts): DeliveryReceiptTypedData;

/** The EIP-712 digest of a facts object or of the builder's typed data. */
export declare function deliveryReceiptDigest(input: DeliveryReceiptFacts | DeliveryReceiptTypedData): string;

/** Sign a receipt with a taker key; returns r || s || v, 0x-prefixed. */
export declare function signDeliveryReceipt(request: {
  readonly typedData: DeliveryReceiptFacts | DeliveryReceiptTypedData;
  readonly privateKey: string;
}): string;

/**
 * Recover and check a receipt. A changed field named by `expected` is refused with that field; a malformed
 * signature or a high-s signature never returns an address. The caller decides whether the signer is acceptable.
 */
export declare function verifyDeliveryReceipt(request: {
  readonly typedData: DeliveryReceiptFacts | DeliveryReceiptTypedData;
  readonly signature: string;
  readonly expected?: DeliveryReceiptFacts | null;
  readonly orderKey?: DeliveryReceiptOrderKey | null;
  readonly sessionKey?: DeliveryReceiptSessionKey | null;
}): DeliveryReceiptVerification;
