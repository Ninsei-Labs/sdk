// DECLARATIONS FOR THE `./recovery` ENTRY: the recovery file as it travels - the envelope a wallet writes and a
// sweep page reads back.
//
// src/public/recovery.mjs only NAMES what the engine already offers; these declarations NAME the same thing for a
// TypeScript consumer. Every signature is copied from the module the barrel re-exports
// (`engine/recovery/recoveryFile.js`, the SDK's engine source for the recovery envelope), and a symbol
// the barrel does not re-export is not declared here.
//
// NO DOM AND NO ARGUMENTS: the module touches WebCrypto (`crypto.subtle`), `btoa`/`atob` and the text encoders,
// so the environment hands those in and nothing has to be passed as a parameter here.

/**
 * The envelope version (encryption) - NOT the payload version inside it. 1 is a file written without AAD, 2 is a
 * file whose header is authenticated. Both stay readable: people hold version-1 files, and a recovery file is the
 * only way to claim their XMR.
 */
export declare const ENVELOPE_VERSION: number;

/** The payload version (deal content), raised independently of the envelope: 1 keys as fields, 2 the mnemonic, 3 halves. */
export declare const PAYLOAD_VERSION: number;

/** The envelope version of a file written WITHOUT a passphrase: the payload travels in the clear and the header says so. */
export declare const UNENCRYPTED_ENVELOPE_VERSION: number;

/** The algorithm identifier of an unencrypted envelope. */
export declare const ALG_NONE: string;

/** The mark every Ninsei recovery file carries in its payload, so a foreign file is refused by name. */
export declare const FILE_MAGIC: string;

/** The deal fields of the envelope header that sit under authentication (`meta`). Each one is optional: a header without `meta` is still a header. */
export interface RecoveryEnvelopeMeta {
  /** The deal id the file belongs to. */
  readonly id?: string | null;
  /** The side of the deal the file was issued for. */
  readonly side?: string | null;
  /** When the file was written, as the deal record carries it. */
  readonly createdAt?: string | number | null;
  /** The order terms hash from the contract: the file's tie to the chain. */
  readonly termsHash?: string | null;
}

/** The envelope header BEFORE encryption: the same fields also form the AAD of the ciphertext, which is why the writer and the reader build them from one place. */
export interface RecoveryEnvelopeHeader {
  readonly v: number;
  /** The algorithm identifier: one string for the whole module. */
  readonly alg: string;
  /** The PBKDF2 iteration count, read FROM THE FILE on decryption so it can be raised without losing already issued files. */
  readonly iter: number;
  /** The PBKDF2 salt, base64. */
  readonly salt: string;
  /** The AES-GCM IV, base64. */
  readonly iv: string;
}

/** An encrypted recovery file object as it is written (`ninsei-<id>.json.enc`) and read back. */
export interface RecoveryEnvelope extends RecoveryEnvelopeHeader {
  /** The AES-GCM ciphertext of the payload, base64. */
  readonly ciphertext: string;
  /** The authenticated deal fields of the header. */
  readonly meta?: RecoveryEnvelopeMeta | null;
}

/** A recovery file written WITHOUT a passphrase: the payload is readable, the envelope says so, and no key is derived. */
export interface RecoveryPlainEnvelope {
  readonly v: number;
  readonly alg: string;
  readonly meta?: RecoveryEnvelopeMeta | null;
  readonly payload: RecoveryPayload;
}

/**
 * The AAD string: the header fields, in one FIXED order, that AES-GCM authenticates beside the ciphertext.
 *
 * Exported on purpose - the string is part of the format, so a check builds it with this same code instead of its
 * own copy. An absent `meta` contributes nulls; any edit to a header field changes the string and decryption is
 * refused.
 */
export declare function envelopeAad(envelope: RecoveryEnvelope): string;

/** The heights a recovery scan may start from. All three are optional; a source that did not answer is simply not a source. */
export interface RecoveryScanHeightRequest {
  /** The escrow's birth height, from the creation receipt. */
  readonly escrowBirthHeight?: string | number | null;
  /** The height the application stored when it registered the watch - the source that survives a deal record without one. */
  readonly serverRestoreHeight?: string | number | null;
  /** The Monero node's current height. */
  readonly nodeHeight?: string | number | null;
}

/**
 * The height to start the recovery scan from: the smallest KNOWN height, one block lower and never below 1, or null
 * when no source answered. A scan that starts below the money finds it; one that starts above never does.
 */
export declare function scanStartHeight(request?: RecoveryScanHeightRequest): number | null;

/** One side of the payment the payload carries. */
export interface RecoveryPayment {
  readonly token?: string | null;
  readonly amount?: string | number | null;
}

/** What the deal receives: XMR, at the address the file was issued for. */
export interface RecoveryReceive {
  readonly token?: string | null;
  readonly amount?: string | number | null;
  readonly address?: string | null;
}

/** The signed quote as the payload carries it: the signature, and the last eight characters of it as the nonce. */
export interface RecoveryQuote {
  readonly signature?: string | null;
  readonly nonce?: string | null;
}

/** The escrow of the deal, as the deal record carries it. Fields beyond these travel through unchanged. */
export interface RecoveryEscrow {
  readonly address?: string | null;
  readonly termsHash?: string | null;
  readonly [key: string]: unknown;
}

/** A wallet built from HALVES (payload v3): no full spend key exists for anyone, so there is no mnemonic here. */
export interface RecoveryWalletHalves {
  readonly source?: string | null;
  readonly library?: string | null;
  readonly network?: string | null;
  readonly address?: string | null;
  readonly subaddress?: string | null;
  /** MY half of the spend key. */
  readonly spendHalf?: string | null;
  /** MY half of the view key. */
  readonly viewHalf?: string | null;
  /** The counterparty's public spend point. */
  readonly otherSpendPoint?: string | null;
  /** The counterparty's public view point. */
  readonly otherViewPoint?: string | null;
  /** The counterparty's view HALF - not a secret: the full view key sees funds and cannot spend them. */
  readonly otherViewHalf?: string | null;
  /** The escrow address the revealed half is read from. */
  readonly escrowAddress?: string | null;
  readonly restoreHeight?: number | null;
}

/** A wallet built from a MNEMONIC (payload v1/v2): the phrase is the single source of both keys. */
export interface RecoveryWalletMnemonic {
  readonly source?: string | null;
  readonly library?: string | null;
  readonly network?: string | null;
  readonly address?: string | null;
  readonly subaddress?: string | null;
  readonly mnemonic?: string | null;
  readonly publicSpendKey?: string | null;
  readonly publicViewKey?: string | null;
  readonly restoreHeight?: number | null;
}

/** The Monero wallet data of the payload. Which shape it is follows the payload version. */
export type RecoveryWallet = RecoveryWalletHalves | RecoveryWalletMnemonic;

/**
 * The payload inside the ciphertext: everything needed to complete or roll back the deal without the site.
 *
 * The fields are OPTIONAL on purpose - a file issued earlier carries fewer of them and must still read, and an
 * unknown extra key is tolerated rather than refused. `magic`, `swapId`, `moneroWallet` and a supported `version`
 * are what validation requires, and it names the one that is missing.
 */
export interface RecoveryPayload {
  readonly magic?: string;
  readonly version?: number;
  readonly swapId?: string;
  readonly termsHash?: string | null;
  readonly side?: string | null;
  readonly network?: string | null;
  readonly moneroNetwork?: string | null;
  readonly createdAt?: string | number | null;
  readonly pay?: RecoveryPayment | null;
  readonly receive?: RecoveryReceive | null;
  readonly rate?: string | number | null;
  readonly maker?: string | null;
  readonly quote?: RecoveryQuote | null;
  readonly escrow?: RecoveryEscrow | null;
  readonly moneroWallet?: RecoveryWallet | null;
  /** The deal's timeline, taken from the record unchanged. */
  readonly deadlines?: unknown;
  readonly recoveryClient?: string;
  readonly [key: string]: unknown;
}

/** The deal record the payload is built from. Only the fields `buildPayload` reads are named here. */
export interface RecoverySwapRecord {
  readonly id: string;
  readonly side?: string | null;
  readonly network?: string | null;
  readonly moneroNetwork?: string | null;
  readonly createdAt?: string | number | null;
  readonly payToken?: string | null;
  readonly payAmount?: string | number | null;
  readonly xmrAmount?: string | number | null;
  readonly rate?: string | number | null;
  readonly maker?: string | null;
  readonly quoteSignature?: string | null;
  readonly escrow?: RecoveryEscrow | null;
  readonly timeline?: unknown;
  readonly [key: string]: unknown;
}

/** Everything `buildPayload` assembles the payload from. `escrow` is the sender's COPY, not necessarily the one on the deal. */
export interface RecoveryBuildRequest {
  readonly swap: RecoverySwapRecord;
  /** The wallet the file is issued for; without it no wallet block is written at all. */
  readonly swapWallet?: RecoveryWallet | null;
  readonly escrow?: RecoveryEscrow | null;
  readonly receiveAddress?: string | null;
  readonly restoreHeight?: number | null;
}

/**
 * The payload of one deal: the deal fields, the escrow, the wallet data and the deadlines.
 *
 * The version tells the truth about the CONTENT, not about the module: a halves wallet is 3 and a mnemonic wallet
 * is 2, whatever version this build happens to be.
 */
export declare function buildPayload(request: RecoveryBuildRequest): RecoveryPayload;

/** The verdict of a successful validation: the warnings a sweep page should show, each one naming what is missing. */
export interface RecoveryValidation {
  readonly warnings: readonly string[];
}

/**
 * Validates a payload AFTER decryption: garbage can decrypt too, so the magic, the version, the deal id and the
 * wallet fields are each checked, and a refusal throws with a clear cause - and never with a secret in its text.
 */
export declare function validatePayload(payload: RecoveryPayload): RecoveryValidation;

/**
 * Writes one payload into a recovery file envelope. A non-empty passphrase derives a key from a fresh salt and IV
 * and authenticates the header as AAD; a passphrase shorter than 12 characters is refused. An EMPTY passphrase
 * writes the payload in the clear, with the envelope naming that fact.
 */
export declare function encryptPayload(
  payload: RecoveryPayload,
  passphrase: string,
): Promise<RecoveryEnvelope | RecoveryPlainEnvelope>;

/** Whether the file asks for a passphrase. False for an unencrypted envelope. */
export declare function isEncrypted(fileObject: unknown): boolean;

/**
 * Decrypts a recovery file: the envelope version, the algorithm, the required fields and the iteration count are
 * checked BEFORE the key is derived, a version-1 file is read without AAD, and the payload is validated before it
 * is returned. A wrong password and an altered file are both named refusals, never a silent failure.
 */
export declare function decryptFile(fileObject: unknown, passphrase: string): Promise<RecoveryPayload>;

/** The whole file as TEXT, ready to be written: the envelope, pretty-printed, with BigInt key halves as hex strings. */
export declare function createRecoveryFile(payload: RecoveryPayload, passphrase: string): Promise<string>;

/**
 * The name the file is written under: lowercase, tied to the deal, `ninsei-pending.json.enc` while there is no id
 * yet. Stable, so a repeated download shows up as a second copy of one name rather than a new random file.
 */
export declare function recoveryFileName(swapId?: string | null): string;

// ---------------------------------------------------------------------------------------------------
// ONE RECOVERY KEY PER BROWSER
// ---------------------------------------------------------------------------------------------------

/** The version of the stored/backup key record. */
export declare const RECOVERY_KEY_VERSION: number;
/** Twelve words, by the BIP39 rules. */
export declare const RECOVERY_KEY_WORDS: number;
/** The store key a browser adapter keeps the key under. */
export declare const RECOVERY_KEY_STORE: string;
/** The first line of a plain backup file. */
export declare const RECOVERY_KEY_FILE_MAGIC: string;
/** The salt-based derivation domain; the chain, factory, role and order salt join it. */
export declare const RECOVERY_KEY_DOMAIN_V2: string;
/** The domain of the counterparty's view half, derived from the same one key. */
export declare const MAKER_VIEW_HALF_DOMAIN: string;
/** The domain-separated subkey rule; purpose, chain, factory, order and role join it. */
export declare const RECOVERY_SUBKEY_DOMAIN: string;
/** The three purposes a recovery-root subkey may have. */
export declare const RECOVERY_SUBKEY_PURPOSES: readonly ["order", "session", "authorization"];
/** The encrypted backup envelope version. */
export declare const RECOVERY_KEY_ENVELOPE_VERSION: number;
/** The encrypted backup algorithm identifier. */
export declare const RECOVERY_KEY_ALG: string;
/** The PBKDF2 iteration count written into an encrypted backup. */
export declare const RECOVERY_KEY_ITER: number;

/** A key as it is kept: the words are the secret, the fingerprint is its short public name. */
export interface RecoveryKey {
  readonly version: number;
  readonly mnemonic: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  /** True only after the person confirmed that the key is saved; a key in storage is not proof of that. */
  readonly backupConfirmed?: boolean;
}

/** A derived swap number: the halves cross JSON as hex scalars. */
export interface TakerHalves {
  readonly binding: string;
  readonly spendHalf: string;
  readonly viewHalf: string;
  readonly spendPoint: string;
  readonly viewPoint: string;
  readonly makerViewHalf: string;
  readonly makerViewPoint: string;
  readonly spendCommitment: string;
}

/** A salt-based derivation: the public order salt is the input. */
export interface TakerHalvesV2 extends TakerHalves {
  readonly derivation: "salt-v2";
  readonly factory: string;
  readonly role: string;
  readonly salt: string;
}

/** The public scope a recovery-root subkey is bound to; none of these values is a secret. */
export interface RecoverySubkeyScope {
  readonly chainId: number;
  readonly factory: string;
  /** The public escrow/order address; a shareable order link may carry this value, never the derived key. */
  readonly order: string;
  readonly role: string;
}

/** A domain-separated key derived from the one recovery root. `key` is a 32-byte secret, not a curve scalar: do not use it directly as an ed25519/secp256k1 private key without independent reduction. */
export interface RecoverySubkey {
  readonly purpose: "order" | "session" | "authorization";
  readonly scope: RecoverySubkeyScope;
  readonly key: string;
}

/** One order found by the key's commitments. */
export interface FoundSwap {
  readonly escrow: string;
  readonly locker: string;
  readonly claimer: string;
  readonly commitHalfLocker: string;
  readonly commitHalfClaimer: string;
  readonly edPointLocker: string;
  readonly edPointClaimer: string;
  readonly edViewPointLocker: string;
  readonly amount: string;
  readonly readyBy: number;
  readonly t1: number;
  readonly salt: string;
  readonly registry: string;
  readonly provider: string;
  readonly quoteKey: string;
  readonly transactionHash: string | null;
  readonly blockNumber: number | null;
  readonly logIndex: number | null;
  /** The settlement block timestamp in seconds, when read through `evmBlockTime` or `evmBlockTimes`; null otherwise. */
  readonly blockTime: number | null;
  /** The settlement asset of the escrow. Current contracts are native-only. */
  readonly settlementToken: "native";
  /** The asset the person actually paid before the DEX leg. Not on the settlement chain, so `null` for a found order. */
  readonly payToken: string | null;
  /** Why `payToken` is absent. `not-on-chain` means the order event and clone carry no token; do not infer one. */
  readonly payTokenReason: "not-on-chain";
  /** The XMR side of the order in atomic units. The current factory emits it in `OrderCreated`; for an older event
   * it is read from the clone's condition word 18, and null when no code reader was passed or the contract is not
   * the expected clone. */
  readonly xmrAmount: string | null;
  readonly xmrAmountReason: "event" | "no-code-reader" | "code" | "not-clone" | null;
  /** The derivation that found this order. */
  readonly derivation: "salt-v2";
  /** The factory the order was read from; the v2 binding needs it. */
  readonly factory: string;
  readonly side: "locker" | "claimer";
  /** How many distinct escrows the search found under this factory, locker and salt. More than one is ambiguous. */
  readonly saltMatches?: number;
  /** True only when the factory's namespaced `escrowBySaltFor(locker, salt)` (or the legacy `escrowBySalt(salt)`
   * fallback) names this escrow; a key match alone is not identity. */
  readonly identified?: boolean;
  readonly identifiedReason?: "ambiguous-salt" | "not-read" | "factory-read" | "salt-owner" | null;
  /** The maker's DLEQ proof, when an offer supplied it. Never present on a log-only search. */
  readonly makerProof?: unknown;
  /** The Monero height a withdrawal may start from, derived from the order's block time. Null when the caller did
   * not pass the readers; `startHeightReason` then names why. */
  readonly startHeight: number | null;
  readonly startHeightReason:
    | "no-block-number"
    | "no-height-readers"
    | "monero-nodes-unreachable"
    | "monero-network-mismatch"
    | "no-block-time"
    | "block-time-read"
    | "monero-header"
    | null;
}

/** A storage adapter: the same shape the SDK store takes. */
export interface RecoveryKeyStorage {
  get(key: string): string | null;
  set(key: string, value: string): unknown;
  remove(key: string): unknown;
}

/** Makes a new 12-word key. The caller saves it; nothing is stored here. */
export declare function createRecoveryKey(options?: { createdAt?: string | Date }): RecoveryKey;
/** Imports and validates words. */
export declare function importRecoveryKey(mnemonic: string, options?: { createdAt?: string | Date }): RecoveryKey;
/** The short public fingerprint (four hex characters) of the words. */
export declare function fingerprintOf(mnemonic: string): string;
/** The salt-based binding: `ninsei-taker-v2|<chainId>|<factory>|<role>|<salt>`. */
export declare function recoveryBindingV2(request: {
  chainId: number;
  factory: string;
  role?: string;
  salt: string;
}): string;
/** Normalises a 32-byte salt from an event word, a hex string, a bigint or a safe integer. */
export declare function recoverySaltOf(value: string | number | bigint): string;
/** A fresh 32-byte public salt for one salt-based order. */
export declare function newRecoverySalt(): string;
/** Derives the taker halves from a public per-order salt; no index is reserved. */
export declare function takerHalvesV2(request: {
  mnemonic: string;
  chainId: number;
  factory: string;
  role?: string;
  salt: string;
}): TakerHalvesV2;
/**
 * Derives a 32-byte key from the one recovery root, bound to a purpose and a public order scope. The same words
 * and scope reproduce the same key; another purpose, chain, factory, order or role produces a different key.
 * `order` is the public escrow/order address. The returned `key` is secret: never place it in a URL, referrer,
 * log or request body; an order link carries `order` only.
 */
export declare function recoverySubkey(request: {
  mnemonic: string;
  purpose: "order" | "session" | "authorization";
  chainId: number;
  factory: string;
  order: string;
  role?: string;
}): RecoverySubkey;
/** The stable backup name, with `DO-NOT-DELETE` in it on purpose. */
export declare function recoveryKeyFileName(request: {
  mnemonic?: string;
  fingerprint?: string;
  createdAt?: string | Date;
}): string;
/** A plain backup file: readable header above the words. */
export declare function recoveryKeyText(request: { mnemonic: string; createdAt?: string | Date }): string;
/** A backup file, optionally encrypted with a passphrase of at least 12 characters. */
export declare function createRecoveryKeyFile(request: {
  mnemonic: string;
  createdAt?: string | Date;
  passphrase?: string;
}): Promise<string>;
/** Reads a plain or encrypted backup file and validates the words. `createdAt` is the file's date: the plain
 *  header day at 00:00 UTC, the password envelope's sealed time. */
export declare function openRecoveryKeyFile(contents: string, passphrase?: string): Promise<RecoveryKey>;
/** Saves the key through a storage adapter. */
export declare function saveRecoveryKey(
  storage: RecoveryKeyStorage,
  key: RecoveryKey & { backupConfirmed?: boolean },
): RecoveryKey;
/** Reads the key from a storage adapter, or null. */
export declare function loadRecoveryKey(
  storage: RecoveryKeyStorage,
): (RecoveryKey & { backupConfirmed?: boolean }) | null;

/** One settlement event read in bulk; the escrow is named by its address. */
export interface EscrowEvent {
  readonly escrow: string;
  readonly event: "HalfRevealed" | "Ready" | "Declined";
  readonly blockNumber: number | string | null;
  readonly transactionHash: string | null;
  readonly logIndex: number | string | null;
  readonly half?: string;
  readonly byClaimer?: boolean;
  readonly by?: string;
  /** The block header's time, or null when it was not read. */
  readonly blockTime: number | null;
  /** Why `blockTime` is null; null when the time was read. */
  readonly blockTimeReason: string | null;
}

/** The three settlement event topics; exported so a caller does not copy the signatures. */
export declare const ESCROW_EVENT_TOPICS: {
  readonly halfRevealed: string;
  readonly ready: string;
  readonly declined: string;
};

/** Read HalfRevealed, Ready and Declined for a list of escrows in one log request. Only the requested escrows and
 * current (non-removed) logs are returned. */
export declare function readEscrowEvents(request: {
  escrows: readonly string[];
  evmLogs: (request: {
    address: readonly string[];
    topics: (string | null)[][];
    fromBlock: number | string;
    toBlock: number | string;
    onSpan?: (fromBlock: number, toBlock: number) => void;
  }) => Promise<unknown[]>;
  evmBlockTimes?: (blocks: readonly number[]) => Promise<ReadonlyMap<number, number>>;
  fromBlock?: number | string;
  toBlock?: number | string;
  /** Called for every successfully read span, for a progress bar. */
  onSpan?: (fromBlock: number, toBlock: number) => void;
}): Promise<EscrowEvent[]>;

/**
 * Read the same three settlement events without naming any escrow to the RPC.
 *
 * The request carries only the event topics and the block range; the caller filters the returned events by
 * `escrow`. This is the privacy-preserving path for a recovery page.
 */
export declare function readEscrowEventsByTopic(request: {
  evmLogs: (request: {
    topics: (string | null)[][];
    fromBlock: number | string;
    toBlock: number | string;
    onSpan?: (fromBlock: number, toBlock: number) => void;
  }) => Promise<unknown[]>;
  evmBlockTimes?: (blocks: readonly number[]) => Promise<ReadonlyMap<number, number>>;
  fromBlock?: number | string;
  toBlock?: number | string;
  /** Called for every successfully read span, for a progress bar. */
  onSpan?: (fromBlock: number, toBlock: number) => void;
}): Promise<EscrowEvent[]>;

/** The largest span allowed for one address and one topic; other filter shapes use smaller provider limits. */
export declare const SETTLEMENT_LOG_WINDOW: number;
/** The default per-RPC timeout, in milliseconds. */
export declare const SETTLEMENT_LOG_TIMEOUT_MS: number;

/** One address-free settlement log request. `address` is optional: when omitted, the RPC learns only the topics. */
export interface SettlementLogRequest {
  readonly address?: string | readonly string[];
  readonly topics: readonly (string | readonly string[] | null)[];
  readonly fromBlock?: number | string;
  readonly toBlock?: number | string;
  /** Called for every successfully read span, for a progress bar. */
  onSpan?: (fromBlock: number, toBlock: number) => void;
}

/** The transport inputs. The caller owns the RPC list and may inject fetch and the limits. */
export interface SettlementLogReaderOptions {
  readonly rpcs: readonly string[];
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  /** A lower span than the shape limit; it cannot raise the provider limit. */
  readonly maxWindow?: number;
  /** The smallest span the reader may split to. Defaults to 1000 blocks. */
  readonly minWindow?: number;
  /** Spans asked at once. Defaults to six. */
  readonly concurrency?: number;
  /** Retries for a busy or timed-out provider. Defaults to two. */
  readonly retries?: number;
  /** A hard cap on the `eth_getLogs` requests one read may send. By default it follows the initial span and widens when a smaller provider limit is adopted. */
  readonly maxRequests?: number;
  /** The pause between busy retries; an injected clock keeps tests deterministic. */
  readonly pause?: (ms: number) => Promise<void>;
}

/**
 * Build the `evmLogs` seam for the recovery readers.
 *
 * Providers are tried in order. The span follows the filter shape (10M for one address and one topic, 100k for one
 * address and two topics or several addresses, 30k without an address), and spans are asked in parallel. A refused
 * range is split; a single block refused by every provider is read through `eth_getBlockReceipts` without an address
 * filter and filtered locally. A busy answer is retried. If the evidence cannot be completed, the reader throws
 * `recovery-failed` with `stage: "logs"` and the provider answers in `params.providers`; it never returns an empty
 * list as a complete answer.
 */
export declare function createSettlementLogReader(
  options: SettlementLogReaderOptions,
): (request: SettlementLogRequest) => Promise<unknown[]>;

export type FactoryEscrowResult =
  | { readonly ok: true; readonly address: string; readonly reason: null }
  | { readonly ok: false; readonly address: null; readonly reason: "unreadable" | "shape" };

/**
 * Read the escrow for a salt from one factory through the caller's reader. With a `locker`, the namespaced
 * `escrowBySaltFor(address,bytes32)` is asked first, falling back to `escrowBySalt(bytes32)` for older factories.
 * The reader is the trust boundary: a public RPC that served the logs can forge both the log and this answer. A
 * caller that needs an authenticated binding must pass a reader from a different trust root (for example the
 * connected wallet provider) and compare the returned address with the found order. Malformed inputs reject with
 * `bad-input`; a reader failure or a bad answer shape returns `{ ok: false, address: null, reason: "unreadable" |
 * "shape" }`.
 */
export declare function factoryEscrow(request: {
  factory: string;
  salt: string;
  locker?: string | null;
  evmCall: (request: { to: string; data: string }) => Promise<string>;
}): Promise<FactoryEscrowResult>;

/** Finds orders whose commitment was made from the key's halves. */
export declare function findSwaps(request: {
  mnemonic: string;
  chainId: number;
  /** One factory. When omitted, `factories` must name the chain's history. */
  factory?: string | null;
  /** Every factory of the chain, with its own deployment block; older orders stay searchable. */
  factories?:
    | readonly (
        string | { readonly address?: string; readonly factory?: string; readonly deploymentBlock?: number | null }
      )[]
    | null;
  address?: string | null;
  evmLogs: (request: {
    address: string;
    topics: (string | null)[];
    fromBlock: number | string;
    toBlock: number | string;
    onSpan?: (fromBlock: number, toBlock: number) => void;
  }) => Promise<unknown[]>;
  fromBlock?: number | string;
  /** The factory's deployment block from the chain registry; used when `fromBlock` is omitted. */
  deploymentBlock?: number | null;
  /** The block where this key was made; the shared day-grid search start is derived from it. */
  madeBlock?: number | null;
  /** The UTC month's first instant less one day, for the month fallback. */
  startAt?: number | null;
  /** The current head, used to decide whether the day-grid line is readable. */
  head?: number | null;
  /** (startAt, head) -> the first block at or after the time, or null. */
  blockAt?: ((startAt: number, head: number | null) => Promise<number | null>) | null;
  toBlock?: number | string;
  /** Reads the settlement block timestamp, in seconds: (blockNumber) -> seconds. */
  evmBlockTime?: (blockNumber: number) => Promise<number>;
  /** Reads timestamps once for the unique `OrderCreated` block numbers in the answer, matched or not, in
   * first-seen order. Takes precedence over `evmBlockTime`; never falls back to it. Missing/null entries mean
   * `no-block-time`; Error entries or a rejected batch mean `block-time-read`. Each matched order is retained,
   * including items whose timestamp failed. */
  evmBlockTimes?: (blockNumbers: readonly number[]) => Promise<ReadonlyMap<number, number | null | Error>>;
  /** Reads contract code: (address) -> 0x-hex. Used to read the XMR amount from an order clone. */
  evmCode?: (address: string) => Promise<string>;
  /** Reads the factory's `escrowBySaltFor(address, bytes32)` (falling back to `escrowBySalt(bytes32)` for older
   * factories): ({ to, data }) -> 0x-hex. It is asked for every distinct factory, locker and salt in the
   * `OrderCreated` answer, not only the matched orders, so the request list does not name the key's match. */
  evmCall?: (request: { to: string; data: string }) => Promise<string>;
  /** The Monero tip at the time of the search: () -> height. */
  moneroTip?: () => Promise<number>;
  /** A Monero block header timestamp, in seconds: (height) -> seconds. */
  moneroBlockTimestamp?: (height: number) => Promise<number>;
  /** A full Monero header, including the hash: (height) -> { height, timestamp, hash }. The hash is kept with a
   * cached start height; without this reader the search still works, but the cache cannot validate a block. */
  moneroHeader?: (
    height: number,
  ) => Promise<{ readonly height: number; readonly timestamp: number; readonly hash: string | null }>;
  /** A range of headers, one request: (fromHeight, toHeight) -> headers. A range request counts as one round trip;
   * the SDK uses it when the range covers the target. A timestamp that goes backwards is handled by a conservative
   * crossing, not by discarding the range. */
  moneroHeaderRange?: (
    fromHeight: number,
    toHeight: number,
  ) => Promise<
    readonly {
      readonly height: number;
      readonly timestamp: number;
      readonly hash: string | null;
    }[]
  >;
  /** The caller's store for the start height of each found order. The same adapter shape as the recovery-key store;
   * a missing, corrupt or differently-keyed record falls back to the search. */
  storage?: RecoveryKeyStorage | null;
  /** Called for every successfully read order range, once per range, for a progress bar. */
  onSpan?: (fromBlock: number, toBlock: number) => void;
  /** Convenience: the node URLs the caller already probed. When the two Monero readers above are absent, the SDK
   * asks these for `get_info` and `get_block_header_by_height` itself. */
  xmrNodes?: readonly (string | { readonly url: string })[];
  /** The Monero network those nodes must name (mainnet, stagenet, testnet). */
  moneroNetwork?: string | null;
  /** The fetch used for those node requests; absent - the global fetch. */
  fetchImpl?: typeof fetch;
}): Promise<{
  swaps: FoundSwap[];
  /** True when every order in the logs was read. There is no index range to exhaust. */
  complete: boolean;
}>;

/** The day-grid line for a key made at `madeBlock`; never below deployment. */
export declare function recoverySearchStart(request?: { madeBlock?: number | null; deploymentBlock?: number }): number;

/** The full start rule: the day grid when the node reached it, otherwise the month's block, otherwise deployment. */
export declare function recoveryStartBlock(request: {
  madeBlock?: number | null;
  deploymentBlock?: number;
  /** The UTC month's first instant less one day, in seconds. */
  startAt?: number | null;
  /** The current head, used to decide whether the day-grid line is readable. */
  head?: number | null;
  /** (startAt, head) -> the first block at or after the time, or null. */
  blockAt?: ((startAt: number, head: number | null) => Promise<number | null>) | null;
}): Promise<{ block: number; source: "made" | "month" | "deployment" }>;

/** Terms decoded from an OrderTerms event. */
export interface EscrowHistoryTerms {
  readonly escrow: string;
  readonly locker: string | null;
  readonly claimer: string | null;
  readonly amount: string;
  readonly readyBy: number;
  readonly t1: number;
  readonly feeBps: number;
  readonly fee: string;
  readonly feeRecipient: string | null;
  readonly claimTip: string;
  readonly blockNumber: number | null;
  readonly blockHash: string | null;
  readonly transactionHash: string | null;
  readonly logIndex: number | null;
  readonly [field: string]: unknown;
}

export interface EscrowHistoryEntry {
  readonly escrow: string;
  readonly terms: EscrowHistoryTerms | null;
  readonly status: {
    readonly isFunded: boolean;
    readonly isClaimed: boolean;
    readonly isRefunded: boolean;
    readonly ready: boolean;
    readonly declined: boolean;
  };
  readonly events: readonly EscrowEvent[];
}

/** Terms and settlement state for a set of escrows, with a resumable block checkpoint. */
export declare function readEscrowHistory(request: {
  escrows: readonly string[];
  evmLogs: (request: {
    address: readonly string[];
    topics: (string | null)[][];
    fromBlock: number | string;
    toBlock: number | string;
  }) => Promise<unknown[]>;
  fromBlock?: number | string;
  toBlock?: number | string;
  checkpoint?: { readonly number: number; readonly hash: string } | null;
  /** The previous result's `escrows`; ignored when the checkpoint hash no longer matches. */
  previous?: readonly EscrowHistoryEntry[] | null;
  evmBlock?: (tag?: string | number) => Promise<{
    readonly number?: number | string;
    readonly hash?: string;
    readonly timestamp?: number | string;
  } | null>;
  evmBlockTimes?: (blocks: readonly number[]) => Promise<ReadonlyMap<number, number>>;
}): Promise<{
  escrows: EscrowHistoryEntry[];
  checkpoint: { number: number; hash: string } | null;
  replayed: boolean;
  fromBlock: number | string;
  toBlock: number | string;
}>;

/** The creation event and block for one escrow, or null when it is outside the range. */
export declare function findOrderByEscrow(request: {
  escrow: string;
  factory: string;
  deploymentBlock?: number;
  evmLogs: (request: {
    address: string;
    topics: (string | null)[];
    fromBlock: number | string;
    toBlock: number | string;
  }) => Promise<unknown[]>;
  toBlock?: number | string;
}): Promise<{ order: FoundSwap; creationBlock: number | null; creationBlockHash: string | null } | null>;
