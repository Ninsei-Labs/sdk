// DECLARATIONS FOR THE `./cow` ENTRY: the permissionless CoW approval path.
//
// The signatures mirror src/legs/cow.mjs and src/legs/cow-spec.mjs. A refund is not declared here; this entry is
// only the permit pre-hook that lets a wallet with no ETH trade through CoW.

/** The CoW vault relayer, identical on every network CoW supports. A permit must name this address. */
export declare const COW_VAULT_RELAYER: string;

/** The gas cap written into the app-data pre-hook. */
export declare const COW_PERMIT_GAS_LIMIT: number;

/** The token's own EIP-2612 domain. */
export interface CowPermitDomain {
  readonly name: string;
  readonly version: string;
  readonly chainId: number;
  readonly verifyingContract: string;
}

/** A signed permit: what the owner signed and what the chain will check. */
export interface CowPermit {
  readonly token: string;
  readonly owner: string;
  readonly spender?: string;
  readonly value: string | number | bigint;
  readonly nonce: string | number | bigint;
  readonly deadline: string | number | bigint;
  readonly signature: string;
  readonly domain?: CowPermitDomain;
}

/** The EIP-712 typed data a token's permit() expects. */
export interface CowPermitTypedData {
  readonly domain: CowPermitDomain;
  readonly types: {
    readonly EIP712Domain: readonly { readonly name: string; readonly type: string }[];
    readonly Permit: readonly { readonly name: string; readonly type: string }[];
  };
  readonly primaryType: "Permit";
  readonly message: {
    readonly owner: string;
    readonly spender: string;
    readonly value: string;
    readonly nonce: string;
    readonly deadline: string;
  };
}

/** A named refusal, the same shape the provider uses. */
export interface CowPermitRefusal {
  readonly ok: false;
  readonly code: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

/** The result of signing the permit. */
export type CowPermitSignature = { readonly ok: true; readonly signature: string } | CowPermitRefusal;

/** One app-data pre-hook. */
export interface CowPermitHook {
  readonly target: string;
  readonly callData: string;
  readonly gasLimit: string;
}

/** The permit pieces the order and the order book need. */
export interface CowPermitAppData {
  readonly ok: true;
  readonly document: Readonly<Record<string, unknown>>;
  readonly hook: CowPermitHook;
  readonly fullAppData: string;
  readonly appDataHash: string;
}

/** The guard's answer: whether a permit may stand in for the on-chain allowance. */
export interface CowPermitVerdict {
  readonly ok: boolean;
  readonly checked: boolean;
  readonly blocks: boolean;
  readonly kind: string;
  readonly reason: string;
  readonly valueWei?: string;
  readonly nonce?: string;
  readonly domainSeparator?: string;
  readonly signer?: string;
}

/** Builds the token-domain typed data. Throws on a shape that cannot be signed. */
export declare function cowPermitTypedData(
  args: Omit<CowPermit, "signature"> & {
    readonly token: string;
    readonly owner: string;
    readonly value: string | number | bigint;
    readonly nonce: string | number | bigint;
    readonly deadline: string | number | bigint;
    readonly chainId?: number;
    readonly name?: string;
    readonly version?: string;
    readonly domain?: CowPermitDomain;
  },
): CowPermitTypedData;

/** Signs the typed data through the wallet adapter. */
export declare function cowSignPermit(
  args: {
    readonly typedData?: CowPermitTypedData;
    readonly wallet?: unknown;
    readonly address?: string | null;
  } & Omit<CowPermit, "signature"> & {
      readonly token: string;
      readonly owner: string;
      readonly value: string | number | bigint;
      readonly nonce: string | number | bigint;
      readonly deadline: string | number | bigint;
      readonly chainId?: number;
      readonly name?: string;
      readonly version?: string;
    },
): Promise<CowPermitSignature>;

/** Builds the app-data pre-hook, or a named refusal for a malformed permit. */
export declare function cowPermitHook(
  args: CowPermit & {
    readonly gasLimit?: string | number;
  },
): { readonly ok: true; readonly hook: CowPermitHook } | CowPermitRefusal;

/** Builds the full app data and its hash. */
export declare function cowPermitAppData(
  args: CowPermit & {
    readonly appCode?: string;
    readonly environment?: string | null;
    readonly gasLimit?: string | number;
  },
): CowPermitAppData | CowPermitRefusal;

/** Whether the signed permit covers the order's allowance, nonce and domain. */
export declare function cowPermitVerdict(args: {
  readonly permit?: CowPermit | null;
  readonly owner?: string | null;
  readonly token?: string | null;
  readonly amountWei?: string | number | bigint | null;
  readonly validTo?: string | number | bigint | null;
  readonly chainId?: number | null;
  readonly expectedNonce?: string | number | bigint | null;
  readonly expectedDomainSeparator?: string | null;
}): CowPermitVerdict;

/** Canonical JSON: sorted keys and no whitespace, the exact bytes CoW hashes. */
export declare function cowCanonicalJson(value: unknown): string;

/** keccak256 of the canonical JSON document. */
export declare function cowAppDataHash(document: unknown): string;

/** The token's EIP-2612 domain separator, recomputed from name, version, chain and token address. */
export declare function cowPermitDomainSeparator(args: {
  readonly token: string;
  readonly name: string;
  readonly version: string;
  readonly chainId: number;
}): Uint8Array;
