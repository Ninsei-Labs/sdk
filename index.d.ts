// THE SDK CONTRACT: what the protocol and the interface agree on.
//
// This is the SINGLE source of truth about the API shape. The implementation must match it, and this is checked by
// machine (tools/check-sdk.mjs): the list of exports is compared against this file, and the check codes against the
// list that occurs in the engine's guards.
//
// THE RULES THE SDK HOLDS (and which are checked):
//   1) not a single user-facing string: only codes and params. Texts, wording and translations are the interface's;
//   2) not a single DOM access: `document`, `window`, `localStorage` do not occur in the SDK. Storage and the wallet
//      come from outside: as an adapter and an EIP-1193 provider;
//   3) the SDK opens no windows: the interface shows the wallet modal, the SDK accepts a ready provider;
//   4) funds are not locked until the interface has confirmed the one recovery key is saved (onRecoveryKey);
//   5) the guards cannot be bypassed: preflight is part of the same path, not a separate button.
//
// Naming language: the values are data. `step` and `code` are stable strings from the tables below; they are
// translated, shown and coloured as one sees fit. They change only with a package version bump (see CHANGELOG).

/** One log as a node answers it: an emitter, its topics and its data. Only what the decline is read from is named. */
export interface EvmLog {
  readonly address?: string;
  readonly topics?: readonly string[];
  readonly data?: string;
  readonly blockNumber?: string;
  readonly transactionHash?: string;
}

/** The log read a caller may bring: the seam the decline is read through. */
export type EvmLogReader = (request: {
  readonly address: string;
  readonly topics?: readonly string[];
  readonly fromBlock?: string | number;
  readonly toBlock?: string | number;
}) => Promise<readonly EvmLog[]>;

/** Progress reported by the chunked proof builder or verifier. */
export interface ChunkProgress {
  readonly phase?: string;
  readonly done?: number;
  readonly total?: number;
}

/**
 * THE FRAME BUDGET FOR CHUNKED DLEQ WORK. Proof generation and verification yield between chunks so a page can
 * paint. These options tune that work for the device: `chunkBits` / `prepareChunkBits` control proof generation,
 * `verifyChunkBits` controls verification, and `yieldTo` replaces the default turn (`scheduler.yield()`, falling
 * back to `setTimeout(0)`). Invalid shapes are refused with `bad-input`.
 */
export interface ChunkOptions {
  /** Proof bits computed between yields. Positive integer; the engine default is 4. */
  readonly chunkBits?: number;
  /** Preparation steps between yields. Positive integer; the engine default is 8. */
  readonly prepareChunkBits?: number;
  /** Verification steps between yields. Positive integer; the engine default is 2. */
  readonly verifyChunkBits?: number;
  /** The turn handed to the event loop. Default: `scheduler.yield()`, otherwise `setTimeout(0)`. */
  readonly yieldTo?: () => Promise<void> | void;
  /** Progress from proof preparation. */
  readonly onPrepare?: (progress: ChunkProgress) => void;
  /** Progress from proof generation, in bits. */
  readonly onBit?: (bit: number, total: number) => void;
  /** Progress from proof verification. */
  readonly onProgress?: (progress: ChunkProgress) => void;
}

export interface NinseiOptions {
  /**
   * The settlement network. `chain` is an identifier from `sdk.config.chains` (e.g. "arbitrum-sepolia", "solana").
   * `vm` may be omitted: it is taken from the network registry, and a foreign one cannot be substituted - a network
   * without a driver answers with the code `not-implemented`, rather than being assumed EVM by default.
   */
  settlement: {
    chain: string;
    vm?: string;
    /**
     * THE LOCAL ANVIL DEPLOYMENT, WHEN THE CALLER CREATED IT. A local chain's factory address depends on the
     * deployer and nonce, so a client cannot use a constant after a fresh `Deploy.s.sol`. This override is accepted
     * only for `local-anvil`; public network pins remain reviewed configuration. It changes addresses, never a check.
     */
    escrow?: {
      readonly address: string;
      readonly cashier?: string | null;
      readonly registry?: string | null;
      readonly implementationCodeHash?: string | null;
      readonly deploymentBlock?: number | null;
    };
  };
  /**
   * The Monero network. A value from `sdk.config.xmrNetworks`. Besides mainnet/stagenet/testnet it names
   * `fakechain` - the official network name monerod reports in regtest mode, which the withdrawal page picks up
   * from the node on the CI contour.
   */
  xmrNetwork: "mainnet" | "stagenet" | "testnet" | "fakechain";
  /** Where to load the Monero bundles from. Default "/". */
  assetsBase?: string;
  /** Storage for unfinished swaps and sessions. Default - a localStorage adapter, if present. */
  storage?: StorageAdapter;
  /** "live" - real nodes and chain; "sim" - a sandbox (mocks, accelerated time, failure scenarios). */
  mode?: "live" | "sim";
  /** An injected fetch function (SSR, tests, your own transport). It is the client default for relay quotes/claims,
   * Monero height probes and witness checks; per-call `fetchImpl` wins for relay quote/claim and `fetch` wins for
   * arrival/witness checks. An arrival request may override it with its own `fetch`. For arrival and recovery
   * reads the transport must return the raw body as bytes (`arrayBuffer()` or a readable `body` stream), because
   * the default block batch is binary. */
  fetch?: FetchLike;
  /** The clock. In "sim" the SDK uses it to accelerate time. */
  now?: () => number;
  /**
   * Route providers (the DEX/aggregator leg) and the order of preference. An unknown identifier is `bad-input`:
   * the order is set explicitly, not by whoever answered over the network first.
   * A provider's record also DECLARES THE SHAPE OF ITS SWAP: "sync" - the router runs in the user's own
   * transaction, so the swap and the escrow funding are one transaction (Uniswap, SushiSwap); "async" - the
   * settlement arrives later as a separate action, and then the record must also say what ends execution
   * (CoWSwap). A path that assumes "one transaction" refuses an asynchronous provider BY NAME, not silently.
   * The registered identifiers are `declared` (our own router routes, "sync") and `cowswap` (the CoWSwap intent
   * auction, "async") - see `sdk.config.routing.providers`.
   */
  routing?: { prefer?: readonly string[] };
  /**
   * READ-ONLY ADDRESSES SUPPLIED FROM OUTSIDE. The default is our explorers and RPC endpoints; the options are for
   * whoever runs the swap themselves. ADDRESSES ARE CONFIGURABLE, NOT CHECKS: the pre-signature guards stay enabled
   * under any configuration.
   */
  endpoints?: {
    readonly explorer?: {
      readonly evmTx?: string;
      readonly evmAddr?: string;
      readonly evmName?: string;
      readonly xmrTx?: string;
    };
    readonly rpc?: { readonly evm?: string; readonly monero?: string };
  };
  /**
   * READING THE CHAIN FROM OUTSIDE - a seam for whoever runs the SDK outside a browser. By default the chain is read
   * by the page's wallet (the engine's readContract), and in Node there is no such wallet: predict, the order state
   * and the fee cannot be read, so a live run from Node was impossible. Your own function ({ to, data, block, value,
   * from }) -> hex goes both into the lock step and into the swap start; `value` and `from` are present only for the
   * value-only sale-recipient preflight. When `block` is present, answer at that block height (a hex height or a
   * tag); the order and action reads pin one height so the fields belong to the same chain cut. THIS IS A READ, NOT A
   * NODE SUBSTITUTION: the addresses and the
   * network are still taken from the registry and the options, and the pre-signature guards stay enabled under any
   * configuration.
   */
  evmCall?: (request: {
    readonly to: string;
    readonly data: string;
    readonly value?: string;
    readonly from?: string;
    readonly block?: string | number;
  }) => Promise<string>;
  /**
   * READING THE CONTRACT CODE FROM OUTSIDE (issue #103): (address) -> hex code. Needed for the factory-code
   * check - `extcodehash` is keccak256 of this code, and the factory a provider names in its registry record is
   * matched against the interface's known builds. Same rule as evmCall: a read, not a node substitution.
   */
  evmCode?: (address: string) => Promise<string>;
  /**
   * READING THE ESCROW'S LOGS FROM OUTSIDE (issue #40): `({ address, topics, fromBlock, toBlock }) -> logs`, for
   * the MAKER'S DECLINE. The escrow emits `Declined(claimer)` and keeps NO getter that names it, while `status()`
   * reads a decline and an ordinary refund the same way - so the event is the only on-chain fact that tells them
   * apart. By default the logs are read through the page's wallet, the same provider `evmCall` uses, so the wallet
   * that reads is the wallet that signs. Same rule as `evmCall`: a READ, not a node substitution - the address is
   * the order's escrow and the topic is the package's own.
   */
  evmLogs?: EvmLogReader;
  /**
   * READING A SETTLEMENT BLOCK FROM OUTSIDE (`(tag?) => block`): a tag or a concrete height (hex or number). It
   * returns that block's `number`, `hash` and `timestamp`; the action and order reads need all three so a later
   * read can name the same chain cut. The claim-tip check needs the chain's current base and priority fees. A
   * missing seam is `quote-tip-unchecked` when a quote carries a non-zero tip; zero tips (the buy side) never call
   * it. When the same seam is handed to actions through the facade, `hash` is required: the action cut re-reads the
   * block and refuses a block it cannot identify.
   */
  evmBlock?: (tag?: string | number) => Promise<{
    readonly number?: string | number | bigint | null;
    readonly timestamp?: string | number | bigint | null;
    /** The block hash; required when this reader supplies the action cut, optional for a fee-only read. */
    readonly hash?: string | null;
    readonly baseFeePerGas?: string | number | bigint | null;
    readonly baseFeeWei?: string | number | bigint | null;
    readonly priorityFeePerGas?: string | number | bigint | null;
    readonly maxPriorityFeePerGas?: string | number | bigint | null;
    readonly gasPrice?: string | number | bigint | null;
  }>;
  /**
   * THE INTERFACE'S OWN ADMISSION LIST - policy, not proof. The chain (maker registry, providerOf, taken from the
   * quote) proves whose key signed; this says whom THIS interface trades with at all. An array of provider
   * addresses (or providerIds) or a predicate `(provider) => boolean`. A provider the chain confirms but the list
   * excludes is refused with `quote-provider-not-allowed`.
   */
  allowedProviders?: readonly string[] | ((provider: string) => boolean);
  /**
   * THE INTERFACE'S FACTORY POLICY (issue #103) - policy, not proof, and sitting next to allowedProviders. The
   * factory is taken from the provider's REGISTRY RECORD (`factoryOf`), the signed quote must name the same one, and
   * its CODE is matched against this list of build hashes (`extcodehash` = keccak256 of the runtime code). A factory
   * whose code is not on the list is refused with `quote-factory-code-unknown`. An empty/absent list means "no
   * policy": the record's factory must still be named and agree with the quote.
   */
  knownFactoryCodes?: readonly string[];
  /**
   * THE INTERFACE'S ESCROW-IMPLEMENTATION POLICY (issue #114) - policy, not proof, next to knownFactoryCodes and
   * allowedProviders. Since #114 every order's escrow is an EIP-1167 clone of ONE shared implementation, and the
   * factory carries the pair (`implementation()`, `implementationCodeHash()`). The factory checks that pair at
   * creation; the core checks the SAME pair on chain - it reads the pair off the factory, reads the code at the
   * implementation's address, re-hashes it and matches it against this list of known build hashes (`keccak256` of
   * the implementation's runtime code, a protocol constant: the implementation has no immutables). An implementation
   * whose code is not a known build (or has no code at all) is refused with `quote-factory-code-unknown`; a pair
   * that cannot be read at all (an older factory without those getters) is refused with `quote-factory-unchecked`.
   * An empty/absent list means "no policy": the pair is still read and the implementation's code must be non-empty.
   */
  knownImplementationCodes?: readonly string[];
  /**
   * THE INTERFACE'S ADDRESS DENYLIST (issue #16) - policy, not proof, next to allowedProviders. Addresses the
   * interface will not trade to or from, compared WITHOUT CASE. The SDK fetches nothing: the interface brings the
   * list in. An empty/absent list means "no check".
   * Before a relay quote the order's `locker` is checked (on a purchase the claimer is the node's own address, so
   * it is deliberately not checked), and before `swaps.start` the ACTUAL sender - the address the funding will be
   * sent from (`eth_accounts[0]` read from the wallet adapter at the moment of sending on demand; the person may
   * have switched accounts). A barred address is refused with `address-denied` BEFORE any request. A node's own
   * `denied-address` refusal reaches the app under the same code, WITHOUT the node's `why` text and WITHOUT the
   * address: the interface shows its own neutral message.
   */
  denylist?: readonly string[];
  /**
   * POLLING THE MONERO ADDRESS: the rate and the timeout for the XMR arrival. The defaults come from the engine's
   * settings (the page's rate `API.pollMs`; the timeout - `blockTimeReal x confirmTarget`, that is, the time to
   * gather the target's confirmations). Zero and negative values are `bad-input`: "wait zero" is a typo, not a
   * setting.
   */
  watch?: { readonly pollMs?: number; readonly timeoutMs?: number };
  /**
   * RESPONSIVENESS OF THE PROOF WORK. Shared by the quote proof build/verify, the order start, `startSell` and
   * `sweep.fromOrder`, so a slow device can lower the chunk sizes or supply its own `yieldTo` without bypassing
   * the facade. Omitted fields keep the engine defaults.
   */
  chunkOptions?: ChunkOptions;
  /**
   * YOUR OWN SWAP RECORD AND YOUR OWN ORDER SIDE - A CAPABILITY, NOT A REQUIREMENT. By default the core builds the
   * record and the order side (halves, points, the DLEQ proof) ITSELF and ONCE: this same side goes both into the
   * record and into the lock terms. The function is for whoever wants to bring their own side (for example, to know
   * it in advance and predict the escrow address before signing). Then the core does not build the side itself and
   * takes `side` from the result; the lock terms must then carry this side's points and commitments.
   */
  createRecord?: (request: StartRequest) => Promise<SwapRecord> | SwapRecord;
}

/** One durable sender attempt on a sell record, written before the relay POST. This is a diagnostic journal,
 * not a set of senders that must be skipped on a later call. The journal is append-only and is not pruned by the
 * SDK; a host may trim old entries, but must keep the latest `sending`/`unknown` one for its slot wait. */
export interface StoredClaimAttempt {
  readonly sender: string;
  readonly at?: number;
  readonly outcome: "sending" | "refused" | "unknown" | "unconfirmed" | "claimed";
  /**
   * The SDK outcome code. A relay-level answer that leaves the attempt unknown keeps its own code in
   * `params.code`, while this field stays `claim-unknown`.
   */
  readonly code?: string | null;
  readonly params?: Readonly<Record<string, unknown>> | null;
  readonly txid?: string | null;
}

/** The result of assembling the swap record: the record itself, your own side and what is missing. */
export interface SwapRecord {
  readonly swap: Readonly<Record<string, unknown>> & {
    /** The ordered claim attempts; absent on records written before the journal existed. */
    readonly claimAttempts?: readonly StoredClaimAttempt[];
  };
  /** Our side of the order: halves, points, the proof and the encryption key. The shape is set by the builder. */
  readonly side: unknown;
  /** What the record is missing: for a start that is the counterparty's half (`counterparty-half`). */
  readonly missing: readonly string[];
  /** The next step the record names (for a start - `order`). */
  readonly nextStep: string;
}

export interface StorageAdapter {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export interface HttpResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  /**
   * The raw response body stream, when the transport exposes one. Binary block batch reads
   * (`/get_blocks_by_height.bin`) consume this stream or `arrayBuffer()`.
   */
  body?: ReadableStream<Uint8Array> | null;
  json(): Promise<unknown>;
  text(): Promise<string>;
  /**
   * The raw response body as bytes. Required for a `fetch` used by arrival and recovery reads: the default batch
   * block reader requests binary blocks. A JSON-only response fails those reads with `bad-answer`.
   */
  arrayBuffer(): Promise<ArrayBuffer>;
}

/**
 * The injected fetch transport. A transport passed to arrival/recovery reads must return the raw body as bytes
 * through `arrayBuffer()` (or a readable `body` stream) in addition to `json()`/`text()`.
 */
export type FetchLike = (url: string, init?: unknown) => Promise<HttpResponse>;

/** EIP-1193: the minimum the SDK requires of a wallet. */
export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] | object }): Promise<unknown>;
  on?(event: string, handler: (...args: unknown[]) => void): void;
  removeListener?(event: string, handler: (...args: unknown[]) => void): void;
}

export interface Ninsei {
  /** Networks, tokens, limits, thresholds. The interface takes the lists from here, not hardcoded. */
  readonly config: SdkConfig;
  readonly wallet: WalletApi;
  readonly quotes: QuotesApi;
  /** Pre-signature checks. Returns codes, not text: showing is the interface's job. */
  preflight(offer: QuoteLike, options?: PreflightOptions): Promise<PreflightResult>;
  readonly swaps: SwapsApi;
  /** The XMR withdrawal (what the sweep page does): parsing the file, requesting data and the withdrawal itself. */
  readonly sweep: SweepApi;
  /** Order checks: the counterparty's side and the joint address. */
  readonly order: OrderApi;
  /**
   * Actions on an ALREADY created escrow: marking ready, claiming, refunding. They go through the same chain-read
   * seam as the lock. The slot check against the chain stands in them BEFORE the signature, and without
   * expectations (`expect`) they sign nothing.
   */
  readonly actions: ActionsApi;

  readonly recovery: RecoveryApi;
  /** Only in "sim" mode: failure scenarios and sandbox time control. */
  readonly sim: SimApi | null;
}

export interface SdkConfig {
  /** The settlement network chosen in the options, and its virtual machine. */
  readonly settlement: { readonly chain: ChainConfig; readonly vm: string };
  readonly chains: readonly ChainConfig[];
  readonly xmrNetworks: readonly string[];
  /** The witness nodes per Monero network: the built-in defaults merged with the `nodes` and `addNodes` options. */
  readonly xmrNodes: Readonly<Record<string, readonly (XmrNode | string)[]>>;
  /** The witness nodes for one Monero network; a network with no nodes answers an empty list. */
  nodesFor(network: string): readonly (XmrNode | string)[];
  readonly assetsBase: string;
  readonly mode: "live" | "sim";
  /** Addresses already resolved: the default from the network registry, the override from the options. */
  readonly endpoints: {
    readonly explorer: {
      readonly evmTx: string | null;
      readonly evmAddr: string | null;
      readonly evmName: string | null;
      readonly xmrTx: string | null;
    };
    readonly rpc: { readonly evm: string | null; readonly monero: string | null };
  };
  /** The protocol's thresholds (windows, confirmations, limits) - data, not interface constants. */
  readonly limits: {
    readonly minAmount: number | null;
    readonly maxAmount: number | null;
    readonly stepAmount: number | null;
    readonly xmrConfirmTarget: number | null;
    readonly readyLeadWarnSec: number | null;
    /** How often the SDK polls the watch on the Monero address (an engine setting or the `watch` option). */
    readonly watchPollMs: number;
    /** How long the SDK waits for the XMR to arrive before answering with the code `xmr-timeout`. */
    readonly watchTimeoutMs: number;
  };
  /** The available route providers and the order of preference chosen in the options. */
  readonly routing: { readonly providers: readonly string[]; readonly prefer: readonly string[] };
  /** The step, check and error codes the SDK works with: a table for the interface and translations. */
  readonly codes: {
    readonly steps: readonly string[];
    readonly checks: readonly string[];
    readonly errors: readonly string[];
  };
}

export interface ChainConfig {
  readonly id: string;
  /** The network's virtual machine: "evm" today; "tron" and "solana" - when their leg drivers appear. */
  readonly vm: string | null;
  /** What this settlement side looks like. Metadata only: it does not claim that a driver exists. */
  readonly settlementProfile?: {
    readonly vm: string;
    readonly addressFormat: string;
    readonly settlementKind: "contract" | "program" | "utxo-script" | string;
    readonly refKind: "address" | "pda" | "script" | string;
    readonly txRef: "hash" | "signature" | "txid" | string;
  } | null;
  readonly chainId: number;
  readonly name: string;
  readonly nativeSymbol: string;
  readonly tokens: readonly TokenConfig[];
  readonly dex: { readonly routes: readonly unknown[] } | null;
  /**
   * The escrow deployment on this network, when there is one. `deploymentBlock` is the block that holds the
   * factory's creation. `cashier`, `registry` and `implementationCodeHash` are the network's pins, carried here
   * so a client built from a network name alone compares a quote against them; a simulated network has nulls.
   */
  readonly escrow: {
    readonly address: string | null;
    readonly mode: string | null;
    readonly deploymentBlock: number | null;
    readonly registry: string | null;
    readonly cashier: string | null;
    readonly implementationCodeHash: string | null;
  } | null;
}

export interface TokenConfig {
  readonly id: string;
  readonly symbol: string;
  readonly address: string | null;
  readonly decimals: number;
}

// --- The wallet ---------------------------------------------------------------------------------

export interface WalletApi {
  /**
   * Connect a wallet adapter. The SDK opens no windows - the adapter is brought by the interface
   * (`evmWallet(provider)` from `@ninsei-labs/sdk/adapters`; another VM will have its own adapter).
   * The adapter must be for the same vm as the settlement network: otherwise `bad-input`.
   */
  use(adapter: WalletAdapter): void;
  /** Whether a wallet is connected and on which network. */
  status(): WalletStatus;
  connect(options?: { chainId?: number }): Promise<WalletStatus>;
  disconnect(): Promise<void>;
  address(): string | null;
  /** Switch the wallet's network. Returns the state after the attempt. */
  switchChain(chainId: number): Promise<WalletStatus>;
  /**
   * Balances of the settlement network's native and ERC-20 tokens, in minimal units as a string. For a Monero
   * wallet - one XMR balance in atomic units (piconero): it is read by the wallet itself, with the method
   * `unlockedBalance`. What is not read is not replaced with zero: a refusal comes as a code. For an EVM wallet,
   * every row belongs to the account and chain captured before the read; a change during it is `wrong-account`
   * or `wrong-chain`, never a mixed figure.
   */
  balances(tokens?: readonly string[]): Promise<readonly Balance[]>;
  /** Subscribe to wallet changes. Returns an unsubscribe function. */
  subscribe(handler: (status: WalletStatus) => void): () => void;
  /**
   * What the adapter signs and reads the chain with: for EVM - an EIP-1193 provider. Needed by the settlement-leg
   * driver; by the interface - only if it wants to hand it to its own extension. The shape depends on the vm.
   */
  driver(): unknown;
}

/**
 * THE WALLET ADAPTER - the only thing the SDK knows about a wallet. The core knows neither EIP-1193 nor the Solana
 * wallet-standard: it requires this interface and the `vm` matching the settlement network. That is how a new VM's
 * wallet is added by an adapter rather than by editing the core.
 */
export interface WalletAdapter {
  /**
   * The adapter's virtual machine: "evm" (the settlement network) today; "monero" - the wallet of the swap's other
   * side. Any other vm is not accepted: substituting a foreign one means reading the balance and signing on the
   * wrong chain.
   */
  readonly vm: string;
  /** A short name for the interface (not a user-facing text). */
  readonly id?: string;
  connect(options?: { chainId?: number | string }): Promise<void>;
  disconnect(): Promise<void>;
  /** The address or public key: the string this VM uses to name an account. */
  address(): string | null | Promise<string | null>;
  /** What this VM calls the network: for EVM - a chainId number, for others - their identifier. */
  chainId(): number | string | null | Promise<number | string | null>;
  /**
   * THE FREE REMAINDER OF THE MONERO WALLET in atomic units (piconero; 1 XMR = 10^12 - 12 decimal places). The same
   * method the XMR withdrawal calls (on the sweep page - `getUnlockedBalance` in monero-ts), so the adapter sits on
   * top of it without an adapter. Declared only on the Monero adapter: for the others the balance is read by the leg
   * driver.
   */
  unlockedBalance?(): Promise<bigint | number | string>;
  /** Subscribe to wallet changes. Returns an unsubscribe function. */
  subscribe(handler: () => void): () => void;
  /**
   * SYNCING WITH THE NODE, if this wallet can (Monero: `wallet.sync()`, the name from the sweep page). Declared
   * optional: EVM has no syncing - the chain is read by the leg driver. No method - `not-implemented`, not silence.
   * For Monero, after the pass the `subscribe` subscribers are notified.
   */
  sync?(): Promise<void>;
  /**
   * STOP THE WALLET. The name is taken from the page (sweep/sweep.js calls `wallet.close()`); `disconnect` is the
   * interface's name. On the Monero adapter both lead to one: the library wallet is closed. Optional - on EVM there
   * is nothing to stop.
   */
  close?(): Promise<void>;
  /**
   * Send a leg transaction (lock, marking ready, claim, refund). The request shape is what this VM calls a transfer;
   * for EVM it is `{ to, data, value }` and the transaction hash in response. When `gas` is omitted the wallet
   * sizes the request itself.
   */
  send(request: {
    readonly to: string;
    readonly data?: string;
    readonly value?: bigint | number | string;
    readonly gas?: bigint | number | string;
    readonly chainId?: number;
    readonly from?: string;
  }): Promise<string>;
  /**
   * The transaction receipt: asked ONCE, returns the receipt or null (not in a block yet). The waiting policy is set
   * by the caller, not the adapter - otherwise two calls would wait differently.
   */
  receipt(txHash: string): Promise<unknown>;
  /**
   * The transaction behind a hash, when this wallet can read it. Optional: the funding path compares its gas limit
   * with the receipt's gasUsed to tell an out-of-gas deposit from a contract revert; without it a reverted
   * deposit reports the gas reason.
   */
  transaction?(txHash: string): Promise<unknown>;
  /**
   * The account's transaction count, when this wallet can read it. `pending` includes a transaction that is still
   * in a node's mempool; `latest` counts only mined ones. Optional: a wallet without it still funds, but the
   * ambiguous-send recovery loses one piece of evidence.
   */
  nonce?(block?: "latest" | "pending", account?: string): Promise<number | string | null>;
  /**
   * SIGN TYPED DATA (EIP-712). Not a transaction: no gas, no money moves, so a person without their own coin can
   * give it. What is signed is decided by the CALLER (ready typed data arrives here). Optional - a wallet that
   * cannot sign typed data leaves it out, and a caller sees `not-implemented`, not silence.
   */
  signTypedData?(typedData: unknown): Promise<string>;
  /** Switching the network, if this VM can do it from the SDK. No method - `not-implemented`, not silence. */
  switchChain?(chainId: number | string): Promise<void>;
  driver(): unknown;
}

export interface WalletStatus {
  readonly connected: boolean;
  readonly address: string | null;
  readonly chainId: number | null;
  /** Does the wallet's network match the settlement network. */
  readonly chainMatches: boolean;
}

export interface Balance {
  readonly token: string;
  readonly symbol: string;
  readonly decimals: number;
  /**
   * Minimal units as a string: numbers of this size do not fit in a number. For XMR these are atomic units
   * (piconero): 1 XMR = 10^12 at decimals = 12 - the same ones the XMR withdrawal carries; the core does not
   * reconvert them.
   */
  readonly amount: string;
}

// --- Quotes -------------------------------------------------------------------------------------

export interface QuotesApi {
  /**
   * A firm quote through a relay, built from one recovery key. The relay answer is verified against the
   * requested terms and the on-chain registry/factory binding before it is returned.
   */
  firmRelay(request: FirmRelayOffer): Promise<FirmRelayAnswer>;
  /**
   * Place `readyBy` and `t1` inside the signed window for one market, side and Monero network, measured from the
   * chain's `chainNow`. It reads nothing and signs nothing; the caller spreads the deadlines into the order.
   */
  firmRequest(request: FirmRequestInput): FirmRequestResult;
}

export interface FirmRequestInput {
  /** The signed public features that carry `firmWindows`. */
  readonly features: Readonly<Record<string, unknown>>;
  readonly side: "ask" | "bid";
  readonly market: string;
  readonly xmrNetwork: string;
  /** The latest chain block time in Unix seconds. */
  readonly chainNow: number;
}

export interface FirmRequestResult {
  readonly market: string;
  readonly side: "ask" | "bid";
  readonly xmrNetwork: string;
  readonly window: ReadyWindow;
  readonly readyBy: number;
  readonly t1: number;
}

/**
 * Pick the one signed firm window for a market, side and Monero network. This is the same selection rule
 * `quotes.firmRequest` uses, exposed for a price listing that runs before a client or wallet exists.
 */
export declare function firmWindowFor(request: Omit<FirmRequestInput, "chainNow">): ReadyWindow;

/**
 * The lead before `readyBy` at which the SDK's sale send step starts refusing with `deadline-too-close`. It is
 * derived from the node's signed window and returns the same value `startSell` passes to its gate.
 */
export declare function readyLateSec(window: ReadyWindow): number;

/**
 * Every code a route provider of this package refuses with.
 *
 * The providers already name them in their own tables (`COW_REFUSAL_CODES` and its three siblings), and the
 * battery proves each of those is reachable; what was missing was the TYPE, so an interface could enumerate
 * them instead of meeting a string it cannot switch on. `broken` is shared by all four: it is the code for a
 * case a provider could not classify. `RouteRefusalTables` below declares what those tables ARE - each of them a
 * `readonly RouteRefusalCode[]` - so the union is the tables' TYPE and not a comment standing beside them.
 *
 * These are OUR codes, and they are what a person's message should be phrased from. A provider's OWN reason
 * stays opaque on purpose (`QuoteRefusal.why`): that is data the provider sent, not a name of ours, so it is
 * deliberately NOT part of this union.
 */
export type RouteRefusalCode =
  // cow
  | "cow-bad-order"
  | "cow-bad-response"
  | "cow-not-settled"
  | "cow-order-unknown"
  | "cow-refused"
  | "cow-sign-failed"
  | "cow-unknown-network"
  | "cow-unreachable"
  // kyber
  | "kyber-bad-order"
  | "kyber-bad-response"
  | "kyber-not-settled"
  | "kyber-order-unknown"
  | "kyber-refused"
  | "kyber-sign-failed"
  | "kyber-unknown-network"
  | "kyber-unreachable"
  // uniswapx
  | "uniswapx-bad-order"
  | "uniswapx-bad-response"
  | "uniswapx-no-submitter"
  | "uniswapx-not-settled"
  | "uniswapx-order-unknown"
  | "uniswapx-refused"
  | "uniswapx-sign-failed"
  | "uniswapx-unknown-network"
  | "uniswapx-unreachable"
  // uniswap-relay
  | "uniswap-relay-bad-order"
  | "uniswap-relay-bad-response"
  | "uniswap-relay-no-discovery"
  | "uniswap-relay-not-settled"
  | "uniswap-relay-sign-failed"
  | "uniswap-relay-unknown-network"
  | "uniswap-relay-unreachable"
  // shared
  | "broken";

/**
 * WHAT THE FOUR REFUSAL TABLES *ARE*. Each route provider names its own refusals in one table - `COW_REFUSAL_CODES`
 * (src/legs/cow.mjs), `KYBER_REFUSAL_CODES` (src/legs/kyber.mjs), `UNISWAPX_REFUSAL_CODES` (src/legs/uniswapx.mjs) and
 * `UNISWAPRELAY_REFUSAL_CODES` (src/legs/uniswaprelay.mjs) - and every one of those tables is a
 * `readonly RouteRefusalCode[]`. The dependency runs ONE WAY on purpose: a table answers to the union (a code that is
 * not declared above cannot enter a table), while the union answers to no single table, so the same vocabulary is
 * met in four modules.
 *
 * THEY ARE NOT ON THIS ENTRY'S SURFACE, and this is deliberately NOT a value: the package re-exports no provider and
 * no table (src/index.mjs), the tables travel in the shipped source (`files` in package.json) and they are the
 * VOCABULARY, not an API. A `declare const` here that the runtime does not export would be a lie, and the `surface`
 * check refuses exactly that - so the tables are declared as their TYPE. That is what keeps the union from being a
 * comment beside the tables: this declaration says what they are, and the `refusals` check says the same thing from
 * the other side - a table declared here as a plain `readonly string[]` is a named problem there.
 */
export interface RouteRefusalTables {
  readonly COW_REFUSAL_CODES: readonly RouteRefusalCode[];
  readonly KYBER_REFUSAL_CODES: readonly RouteRefusalCode[];
  readonly UNISWAPX_REFUSAL_CODES: readonly RouteRefusalCode[];
  readonly UNISWAPRELAY_REFUSAL_CODES: readonly RouteRefusalCode[];
}

export interface FirmRelayOffer {
  /** Relay origin, without the `/v1/quote` path. */
  readonly relayUrl: string;
  /** The signed public features the relay forwarded; they are verified before anything is sent. */
  readonly features: Readonly<Record<string, unknown>>;
  readonly order: Readonly<Record<string, unknown>>;
  readonly side: "ask" | "bid";
  /** The twelve-word recovery key or an object carrying it. */
  readonly recoveryKey: string | { readonly mnemonic: string };
  /** A fresh salt the client owns; it must equal `order.salt`. Defaults to `order.salt`. */
  readonly recoverySalt?: string;
  /** The market's chain and asset, for example `421614:ETH`. Derived when exactly one window matches. */
  readonly market?: string;
  readonly xmrNetwork?: string;
  readonly xmrAmount: string | number;
  readonly claimTip?: string | number;
  readonly partner?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface FirmRelayAnswer {
  readonly quote: Readonly<Record<string, unknown>>;
  readonly orderQuote: Readonly<Record<string, unknown>>;
  /** The exact order terms the quote is bound to. */
  readonly order: Readonly<Record<string, unknown>>;
  /** The node's signed ready window for this side: the wait, the late boundary and the refund lead. */
  readonly readyWindow: ReadyWindow;
  readonly nodeHalf: Readonly<Record<string, unknown>>;
  /** Ready to pass as `swaps.start({ counterparty })`: proof, claimer commitment and maker view half. */
  readonly counterparty: Readonly<Record<string, unknown>>;
  readonly edViewPointLocker: string;
  readonly edViewPointClaimer: string;
  readonly context: string;
  readonly viewHalfClaimer: string;
  readonly viewHalfPoint: string;
  /** The one-time Monero address assembled from the recovery key and the answer's points. */
  readonly jointAddress: string;
  /** The escrow address predicted from the signed quote and the depositor's half. */
  readonly escrow: string;
  /** Seconds left when the answer was verified; the host may show this next to the confirm button. */
  readonly remainingSec: number;
  /** The last Unix second at which `swaps.start` can still begin this quote. */
  readonly confirmBySec: number;
  readonly recovery: { readonly kind: "salt-v2"; readonly salt: string };
  /** Everything `swaps.start` can take from the relay; the caller adds its wallet, `receiveTo` and height. */
  readonly startRequest: Readonly<{
    quote: Readonly<Record<string, unknown>>;
    order: Readonly<Record<string, unknown>>;
    orderQuote: Readonly<Record<string, unknown>>;
    counterparty: Readonly<Record<string, unknown>>;
    recoveryKey: unknown;
    recoverySalt: string;
    escrow: string;
  }>;
  /** The relay origin that answered. `startSell` stores it for the later no-wallet claim. */
  readonly relayUrl: string;
  /** The sender `GET /v1/relay` publishes for claims; null when the relay did not name one. */
  readonly claimSender: string | null;
  readonly relay: string | null;
  readonly offered: number | null;
  readonly forwarded: Readonly<Record<string, unknown>> | null;
  readonly answer: Readonly<Record<string, unknown>>;
}

// --- Ready windows ------------------------------------------------------------------------------

/**
 * The signed `firmWindows` entry the relay answer came with. `readyMinSeconds` and `readyMaxSeconds` bound the
 * quote's readiness horizon; the SDK derives the late-arrival boundary and the refund lead from them instead of
 * keeping its own 1200 s / 20-minute numbers.
 */
export interface ReadyWindow {
  readonly market: string | null;
  readonly side: string | null;
  readonly xmrNetwork: string | null;
  readonly readyMinSeconds: number;
  readonly readyMaxSeconds: number;
  readonly settlementMinSeconds: number | null;
  readonly settlementMaxSeconds: number | null;
  readonly quoteTtlSeconds: number | null;
}

// --- Pre-signature checks -----------------------------------------------------------------------

export interface PreflightOptions {
  readonly payBalanceWei?: string;
  readonly payAmountWei?: string;
  readonly nativeBalanceWei?: string;
  readonly requiredNativeWei?: string;
  readonly gasReserveWei?: string;
  /** Consent to the token allowance (approve). Without it the allowance check blocks the signature. */
  readonly allowanceConsent?: boolean;
  readonly allowanceWei?: string;
  readonly nowMs?: number;
}

export interface PreflightResult {
  /** Whether it can be signed right now. */
  readonly ok: boolean;
  /** The codes of what stands in the way. Empty if ok. */
  readonly blockedBy: readonly CheckCode[];
  /** What was checked and with what verdict - in the order of passage. */
  readonly checks: readonly Check[];
}

export interface Check {
  /** A stable check code (the table in docs/api.md). */
  readonly code: CheckCode;
  readonly ok: boolean;
  /** Was the check run at all: `false` means "not measured", not "good". */
  readonly checked: boolean;
  /** Does it stand in the way of signing. */
  readonly blocks: boolean;
  /** The check's original name in the engine: for reports and debugging, not for showing the user. */
  readonly kind: string;
  /** The numbers and names the verdict was taken from: need/have/symbol/min/max/at/expiresAt etc. */
  readonly params: Readonly<Record<string, unknown>>;
}

export type CheckCode =
  | "balance"
  | "gas"
  | "allowance"
  | "consent"
  | "network"
  | "settlement-network"
  | "stale"
  | "deadline"
  | "range"
  | "size"
  | "escrow-state"
  | "escrow-points"
  | "counterparty"
  | "slots"
  | "unchecked"
  | "unknown";

/** The same as Quote, but a node response body is allowed too: the SDK does not reassemble the signed fields. */
export type QuoteLike = Readonly<Record<string, unknown>> & { readonly signedPayload?: unknown };

// --- Swaps --------------------------------------------------------------------------------------

export interface SwapsApi {
  /**
   * Start a swap. The SDK holds the step order, not the screen:
   *   1) guards (preflight); 2) the swap record (createSwap); 3) the order - it GENERATES the key halves;
   *   4) the one recovery key and the interface's confirmation that it is saved; 5) locking the funds (signature);
   *   6) saving on the server; 7) opening the watch on the Monero address.
   * HALVES DO NOT EXIST BEFORE THE ORDER: the key's halves and the counterparty's open points are taken from the
   * signed order. The key is shown BEFORE locking the funds.
   * FUNDS ARE NOT LOCKED UNTIL onRecoveryKey ALLOWS IT: a lock without a saved key is a lock with nothing to open
   * the swap with if the browser is lost.
   */
  start(request: StartRequest): Promise<SwapStart>;
  /**
   * READ THE FUNDING RECORD AFTER AN AMBIGUOUS SEND. It never signs or sends: it reads the recorded hash, the
   * predicted escrow and `OrderCreated`, and uses an optional wallet nonce as evidence. A funded escrow recovers
   * the row; an unknown result keeps the pending record for the caller's own decision.
   */
  reconcileFunding(request: ReconcileFundingRequest): Promise<ReconcileFundingResult>;
  /**
   * START A SELL from a verified relay offer. It records the one-time address, the escrow, our half and the
   * order expectations; it sends nothing. The same offer retried yields the same record (`resumed: true`).
   */
  startSell(request: SellStartRequest): Promise<SellStart>;
  /** CLAIM THE ETH on a sell from the record: the half and the expectations are the ones stored by `startSell`.
   * An unmarked claim after `readyBy` also needs the exact arrival verdict; otherwise no transaction is signed. */
  sellClaim(request: SellClaimRequest, wallet: WalletAdapter): Promise<unknown>;
  /**
   * CLAIM THE ETH ON A SELL WITHOUT A WALLET. The seller holds XMR and no ETH, so the signed `claimTip` pays the
   * sender. `claimSenders` is the client's ordered list. The live relay-only model passes the relay's own sender as
   * its only entry; the SDK still walks a provided list one at a time through the relay
   * (`POST /v1/claims/{sender}/{escrow}`). Each sender gets a 15-30 s slot; a
   * refusal moves on, a txid or unknown answer is followed by reading the escrow, and only `claimed` on chain is
   * success. A later call starts from the first sender again; a previous `sending`/`unknown` entry is waited out
   * for its slot and retried, so a temporary refusal or a restart is recoverable. When the list is exhausted the
   * result is `claim-yourself` with the time left before `t1`.
   *
   * The claim window is read with the escrow's chain clock (`evmBlock`), not the device clock. Without a readable
   * clock the result is `claim-window` / `unreadable` and no half leaves the client. The same applies to an escrow
   * read that fails before any POST; after an earlier attempt it remains `claim-unknown`. The deal's maker and its
   * quote-key owner are refused before the half leaves the client. No wallet is created or used and no chain
   * transaction is signed. `relayUrl` may restate the stored origin; a different origin is refused.
   */
  claimViaRelay(request: RelayClaimRequest): Promise<RelayClaimResult>;
  /**
   * WAIT FOR THE XMR TO ARRIVE at the order's joint address. The polling is the client's own `verify` walk; there
   * is no backend status call. The rate and the timeout come from `config.limits` and are overridable here.
   * It arrived - the FACT is returned (the amount, the confirmations, the txid, and the joint Monero address); we did
   * not wait - a refusal with the CODE `xmr-timeout`, separate from the others: "the wait expired" is a state of the
   * money, not a breakdown.
   * XMR ON THE ADDRESS BUT LOCKED BY `unlock_time` is a THIRD answer with its own code `xmr-locked` (the boundary,
   * a height or a date, is in `params.until`): locked funds are NOT an arrival, and nothing is signed under them.
   * IF `expect` AND `wallet` ARE PASSED, then after the arrival the ready mark (actions.markReady) is called with
   * THESE expectations and the EVM escrow: the slot check against the chain stands in it before the signature.
   * Without them the step names the next one (`next: "mark-ready"`) and signs nothing.
   * THE MAKER DECLINED - THE WAIT STOPS AT ONCE (issue #40): the escrow's `Declined` event ends the wait with
   * `SwapDeclinedWatch` instead of running to `xmr-timeout` about an order whose ETH is already back. Nothing is
   * signed, and the decline is written into the record, so every later read of the swap reports the same state.
   */
  watch(request: SwapWatchRequest): Promise<SwapWatch | SwapDeclinedWatch>;
  /**
   * WAIT FOR THE NODE'S SIDE ON A SELL. The escrow is the one predicted by `quotes.firmRelay`; the client sends
   * XMR to the joint address, and this reads the escrow itself until the locker marks it ready, claims it or
   * refunds it. No backend watcher is involved. A wait that expires is `sell-timeout`.
   */
  sellWatch(request: SellWatchRequest): Promise<SellWatchResult>;
  /**
   * THE XMR ARRIVAL CHECK WITHOUT THE WATCH LOOP (issue #85). The client reads the chain itself with its own view
   * key and `ready` opens only when at least two nodes of DIFFERENT operators see the transaction IN THE SAME BLOCK
   * (the block hash matches) with the required confirmations. Refusals come as CODES: `xmr-nodes-disagree` (a synced
   * node has no such transaction there or a different block hash), `xmr-no-nodes` (nothing reachable),
   * `xmr-underpaid`, `xmr-locked`, `xmr-too-late`. A waiting state is RETURNED as `state` (`pending` | `one-node` |
   * `pool` | `confirming` | `locked` | `short` | `over` | `unknown`), never a silent success. `pool` carries the
   * matching txid while the transfer is still in a node's mempool; it is information only and never counts as seen
   * or arrived.
   */
  verifyArrival(request: XmrArrivalRequest): Promise<XmrArrivalVerdict>;
  /** The same arrival decision over one recovery read with the explicit `at-least` or `exact` amount rule. */
  verifyArrivalFromRead(request: XmrArrivalRequest): Promise<XmrArrivalVerdict>;
  /**
   * THE RECOVERY READ. Returns every transfer to the address from `fromHeight` with its verified outputs,
   * confirmations, unlock state and the operators that agreed on the observation. There is no expected amount:
   * a short, overpaid or split payment is data, not a refusal. A transfer still in a node's pool is returned
   * with `pool: true` and `confirmed: false`. `agreed` is false when fewer than the required operators saw the same
   * observation; `complete` is false when a block or pool read failed.
   */
  verifyRecovery(request: XmrRecoveryRequest): Promise<XmrRecoveryVerdict>;
  /**
   * THE PRIMARY READ. One chosen node from `fromHeight` to its head, with a caller-owned checkpoint, progress
   * events and a resume that continues after the verified block. It is not a two-operator decision; a complete
   * range from this node is the history input on which the independent check (or a later confirmation) is built.
   * A short body, a moved anchor or a broken parent link is `complete: false`, never an empty range.
   */
  readRecovery(request: XmrRecoveryReadRequest): Promise<XmrRecoveryReadVerdict>;
  /** Start the recovery worker while the screen is idle; the next read reuses it. `false` means no worker. */
  prepareRecoveryWorker(options?: { readonly workerUrl?: string | URL }): Promise<boolean>;
  /**
   * THE CHECK BEFORE A WITHDRAWAL, WITH NO BLOCK WALK. It answers from the kept arrival verdict's exact outputs and
   * the selected node's live transaction and key-image answers. An unusable record falls back to `readRecovery` when the
   * caller supplies the range. `request.arrival` must be the latest answer marked `keep: true`, or the first arrived
   * answer; a later arrived answer is outside this check. A kept transaction that the node names as missed falls back
   * to the block read, not to `unknown`; that fallback needs `viewSecret` and `fromHeight`.
   */
  readWithdrawalCheck(request: XmrWithdrawalCheckRequest): Promise<XmrWithdrawalCheckVerdict>;
  /**
   * THE WITNESS READ ON A PLAIN MONEROD. It asks for whole fixed windows of the zero-aligned grid, never for the
   * exact start or a payout height, and reads every height and every transaction hash of each window. A matching
   * transfer does not stop the walk. `tipHeight` is the primary read's top; a witness below it is incomplete.
   * The residual privacy leak is the grid bucket that contains the start.
   */
  readRecoveryWitness(request: XmrRecoveryWitnessRequest): Promise<XmrRecoveryWitnessVerdict>;
  /**
   * THE FIRST BLOCK PAST `t1`, read from the trusted primary node. Pass the returned height as `toHeight` only when
   * `beyondTip` is false; an open window returns `toHeight: null` with `beyondTip: true`, so the caller reads to the
   * head. The default two-hour margin covers block timestamps that lag the wall clock.
   */
  recoveryEndHeight(request: XmrRecoveryEndHeightRequest): Promise<XmrRecoveryEndHeightResult>;
  /** Fewer seconds before the ready deadline than the confirmations take - a named refusal (`xmr-too-late`). */
  assertTimeForConfirmations(request: XmrDeadlineRequest): number | null;
  /**
   * THE CLIENT'S OWN EARLY REFUND WHEN THE XMR DID NOT ARRIVE (issue #88). While the interface is open, a depositor
   * who sees no XMR on the joint address takes the ETH back BEFORE `readyBy` - after it the maker may claim even
   * without the ready mark, and the early window is gone. The arrival is decided by THE SAME check as the watch
   * (`verifyArrival`). Only a verdict with `absent: true` refunds; a transaction that is seen (`pending` with a txid or
   * height, `one-node`, `arrived`) does not; a failure to check (no nodes, a disagreement) throws its own code and
   * signs nothing. It fires only when less than the node's refund lead is left before `readyBy` (the headroom of
   * the signed `readyWindow` stored with the record, overridable with `leadSec`).
   */
  refundIfXmrMissing(request: AutoRefundRequest, deps?: AutoRefundDeps): Promise<AutoRefundVerdict>;
  /** Unfinished swaps after a page reload. */
  list(): Promise<readonly SwapState[]>;
  get(id: string): Promise<SwapState | null>;
  /**
   * REMOVE A RECORD FROM THE LOCAL LIST. The record leaves THIS store alone: on the service and in the
   * contract everything stays, so this is a tidy-up of the list, not a cancellation of the swap. `false` means
   * there was no such record.
   */
  forget(id: string): Promise<boolean>;
  /**
   * THE DEAL-PROGRESS SNAPSHOT: the record's own facts, the wallet rebuilt from the halves and the DERIVED deal
   * view (phase, allowed actions, deadlines, steps, the Monero leg, the two amounts). The progress screen draws
   * this snapshot; it does not read the record or derive the state itself, so the deal's rules live in one place.
   * `null` - there is no such record (this is NOT an empty state).
   */
  progress(id: string): Promise<SwapProgress | null>;
  /**
   * THE DEMONSTRATION RECORD'S ACTIONS (mode `sim`): confirm readiness, refund the ETH, sweep the XMR. In a live
   * swap the same steps go through `actions` (a real escrow and the wallet adapter); these are the sandbox's record
   * mutations, kept in the core rather than on the screen.
   */
  confirmReady(id: string): Promise<unknown>;
  refundEth(id: string, by?: string): Promise<unknown>;
  sweepNow(id: string): Promise<unknown>;
  /**
   * WHERE TO WITHDRAW THE XMR: writes the record's `receiveAddress` (it is part of the recovery file). The order
   * and the chain are untouched. `null` - there is no such record.
   */
  setDestination(id: string, address: string): Promise<unknown>;
  /**
   * THE MONERO NETWORK OF AN ADDRESS, BY ITS SHAPE (`mainnet` | `stagenet` | `testnet`), or `null`. The format and
   * the prefixes live in one module - the same one the Monero wallet adapter uses - so no interface keeps its own
   * prefix table.
   */
  addressNetwork(address: string): Promise<string | null>;
}

/**
 * THE DEAL-PROGRESS SNAPSHOT. `swap` carries the record's own fields (what the interface shows and hands back as
 * order expectations); `swapWallet` is the wallet rebuilt from the halves (the recovery file is assembled from it);
 * `view` is the DERIVED deal state. The names in `view` are the engine's derive output: `phase`/`phaseLabel`,
 * `can` (the allowed actions), `deadlines`, `steps`, `xmr`/`xmrAmount`, `sellWindow`, `readyDeadline`, `terminal`.
 */
export interface SwapProgress {
  readonly id: string;
  readonly swap: Readonly<Record<string, unknown>>;
  readonly swapWallet: unknown;
  readonly view: SwapProgressView;
}

/** The derived deal state the progress screen draws. Loose by design: the fields are the engine's derive output. */
export interface SwapProgressView {
  readonly swap: unknown;
  readonly phase: string;
  readonly phaseLabel: string;
  readonly note: string | null;
  readonly sim: number;
  readonly simWallTime: number;
  readonly conf: number;
  readonly confTarget: number;
  readonly confProgress: number;
  readonly can: Readonly<Record<string, unknown>>;
  readonly deadlines: Readonly<Record<string, unknown>>;
  readonly steps: readonly Readonly<Record<string, unknown>>[];
  readonly xmr: Readonly<Record<string, unknown>>;
  /** The amount promised by the quote and the one seen at the address: the interface shows both. */
  readonly xmrAmount: { readonly expected: number | null; readonly seen: number | null };
  readonly sellWindow: unknown;
  readonly readyDeadline: Readonly<Record<string, unknown>>;
  readonly xmrReclaimed: boolean;
  readonly simulated: { readonly evm: boolean; readonly xmr: boolean };
  /** The terminal state (the record's settlement), or null while the swap is live. */
  readonly terminal: unknown;
}

/** ONE MONERO NODE: the address and whose node it is. */
export interface XmrNode {
  readonly url: string;
  readonly operator?: string;
}

/**
 * THE ARRIVAL CHECK'S INPUTS. The joint address, the joint view SECRET and the joint SPEND PUBLIC key - all of them
 * the client has and the backend does not need. `txid` is only a HINT from the maker's node (a fabricated one fails
 * the check); without it blocks are walked from `fromHeight`.
 */
export interface XmrArrivalRequest {
  readonly nodes: readonly (XmrNode | string)[];
  readonly address: string;
  readonly viewSecret: string | bigint;
  /** Optional for arrival: the public spend key is read from the address. A supplied key is checked. */
  readonly spendPub?: string;
  readonly expectedAtomic: string | number | bigint;
  /** `at-least` (buy) or `exact` (sale). The default arrival uses `exact`. */
  readonly amountRule?: "at-least" | "exact" | "sale-105";
  readonly minConfirmations?: number;
  readonly txid?: string | null;
  /** Required: the order's start height. An explicit derived genesis start is still passed as `0`. */
  readonly fromHeight: number;
  /** The first block past the order's `t1` (inclusive); omitted reads to the head. */
  readonly toHeight?: number | null;
  readonly nowSec?: number;
  readonly timeoutMs?: number;
  /** Overrides the network derived from the address; normally left out. */
  readonly network?: string;
  readonly keyImages?: readonly (string | XmrRecoveryKeyImage)[];
  readonly checkpoint?: XmrRecoveryCheckpointStore;
  readonly onProgress?: (event: XmrRecoveryProgress) => void | Promise<void>;
  readonly signal?: AbortSignal;
  /** The transport for node and witness reads; absent - the client's `fetch`, otherwise the global fetch. */
  readonly fetch?: FetchLike;
  /** Block-read strategy: `batch` (default, 20-block binary batches) or `single` (the legacy JSON path). */
  readonly blockRead?: "batch" | "single";
}

/** Inputs for the recovery read: the same watch identity, but NO quoted amount. */
export interface XmrRecoveryRequest {
  readonly nodes: readonly (XmrNode | string)[];
  readonly address: string;
  readonly viewSecret: string | bigint;
  /** Optional: the public spend key is read from the address; a supplied key is checked. */
  readonly spendPub?: string;
  readonly fromHeight: number;
  /** The first block past the order's `t1` (inclusive); omitted reads to the head. */
  readonly toHeight?: number | null;
  /** Omitted: the facade uses `config.limits.xmrConfirmations` (10 by default); an explicit value wins. */
  readonly minConfirmations?: number;
  readonly nowSec?: number;
  readonly idleTimeoutMs?: number;
  readonly timeoutMs?: number;
  readonly fetch?: FetchLike;
  /** Overrides the network derived from the address; normally left out. */
  readonly network?: string;
  /** Key images from `sweep.keyImages`; without them spends and the available remainder are unknown. */
  readonly keyImages?: readonly (string | XmrRecoveryKeyImage)[];
  /** Ask the selected primary node for `/is_key_image_spent`; default true when key images are supplied. */
  readonly spentStatus?: boolean;
  readonly checkpoint?: XmrRecoveryCheckpointStore;
  readonly onProgress?: (event: XmrRecoveryProgress) => void | Promise<void>;
  readonly signal?: AbortSignal;
  /** Block-read strategy: `batch` (default, 20-block binary batches) or `single` (the legacy JSON path). */
  readonly blockRead?: "batch" | "single";
}

/** The caller-owned checkpoint of the primary or witness recovery read. */
export interface XmrRecoveryCheckpoint {
  readonly version: 1;
  /** Absent on records written before the witness read existed; `"witness"` marks a grid-window record. */
  readonly kind?: "primary" | "witness";
  readonly grid?: number;
  readonly network: string;
  readonly address: string;
  readonly fromHeight: number;
  /** The window end this checkpoint was written for, or null for an open read. */
  readonly toHeight?: number | null;
  /** The key images (and their output keys) this checkpoint was written with; a different set replays. */
  readonly keyImages?: readonly { readonly keyImage: string; readonly outputKey: string | null }[];
  readonly through: { readonly height: number; readonly hash: string } | null;
  readonly transfers: readonly XmrRecoveryTransfer[];
  readonly outputs: readonly Record<string, unknown>[];
  readonly spends: readonly XmrRecoverySpend[];
  readonly digest: string;
}

export interface XmrRecoveryCheckpointStore {
  read(): XmrRecoveryCheckpoint | null | undefined;
  save(record: XmrRecoveryCheckpoint): void | Promise<void>;
  discard?(): void | Promise<void>;
}

export interface XmrRecoveryProgress {
  readonly phase: "blocks";
  readonly through: number | null;
  readonly blocksVerified: number;
  readonly blocksTotal: number;
  readonly bytes: number;
  readonly operator: string;
}

/**
 * ONE NODE, FROM `fromHeight` TO ITS HEAD. Unlike `verifyRecovery`, this is a history/progress read, not a
 * two-operator decision: the caller owns the independent check. The checkpoint is stored by the caller; a moved
 * anchor or a digest that does not describe the record makes the SDK replay from `fromHeight`.
 */
/** The trusted node and the settlement deadline for `recoveryEndHeight`. */
export interface XmrRecoveryEndHeightRequest {
  readonly node: XmrNode | string;
  /** The order's settlement deadline in Unix seconds, not milliseconds. */
  readonly t1: number;
  /** Seconds added to `t1`; default 7200. */
  readonly marginSeconds?: number;
  readonly timeoutMs?: number;
  readonly fetch?: FetchLike;
}

export interface XmrRecoveryEndHeightResult {
  /** The first block whose timestamp reaches `t1 + marginSeconds`; null while the window is open. */
  readonly toHeight: number | null;
  readonly tip: number;
  readonly t1: number;
  readonly marginSeconds: number;
  readonly block: { readonly height: number; readonly timestamp: number; readonly hash: string | null } | null;
  readonly beyondTip: boolean;
}

export interface XmrRecoveryReadRequest {
  readonly node: XmrNode | string;
  readonly address: string;
  readonly viewSecret: string | bigint;
  /** Optional: the public spend key is read from the address; a supplied key is checked. */
  readonly spendPub?: string;
  readonly fromHeight: number;
  /** The first block past the order's `t1` (inclusive); omitted reads to the head. */
  readonly toHeight?: number | null;
  /** Omitted: the facade uses `config.limits.xmrConfirmations` (10 by default); an explicit value wins. */
  readonly minConfirmations?: number;
  readonly network?: string;
  readonly nowSec?: number;
  readonly idleTimeoutMs?: number;
  readonly timeoutMs?: number;
  readonly fetch?: FetchLike;
  readonly keyImages?: readonly (string | XmrRecoveryKeyImage)[];
  /** Ask the node for `/is_key_image_spent`; default true when key images are supplied. */
  readonly spentStatus?: boolean;
  /** The signed withdrawal hash to note if this walk meets it in a block or in the pool. */
  readonly txid?: string;
  readonly checkpoint?: XmrRecoveryCheckpointStore;
  /** Optional URL of the built recovery worker. Bundlers that do not copy `new URL` assets must serve a copy. */
  readonly workerUrl?: string | URL;
  readonly onProgress?: (event: XmrRecoveryProgress) => void | Promise<void>;
  readonly signal?: AbortSignal;
  /** Block-read strategy: `batch` (default, 20-block binary batches) or `single` (the legacy JSON path). */
  readonly blockRead?: "batch" | "single";
}

export interface XmrRecoveryTarget {
  readonly txid: string | null;
  readonly height: number | null;
  readonly blockHash: string | null;
  readonly pool: boolean;
}

export interface XmrRecoveryReadVerdict extends XmrRecoveryTotals {
  readonly transfers: readonly XmrRecoveryTransfer[];
  /** The node's last reported tip. It can be above `through` when the top moved during an open-window read; use `through` as the resume bound. */
  readonly tip: number | null;
  readonly fromHeight: number;
  readonly toHeight: number | null;
  readonly minConfirmations: number;
  readonly complete: boolean;
  readonly through: { readonly height: number; readonly hash: string } | null;
  /** The requested `txid`, when the walk met it in a block or in the pool. */
  readonly target?: XmrRecoveryTarget | null;
  /** A pool read that stopped at the shared byte budget; `complete` still describes the block walk. */
  readonly poolIncomplete?: "budget" | null;
  readonly spends?: readonly XmrRecoverySpend[];
  /** Verified, confirmed, unlocked funding outputs minus matched spends. Null when the read is incomplete or a key image has no `outputKey`. */
  readonly availableAtomic?: string | null;
  /** The primary node that supplied `availableAtomic`; available is a one-node claim, not a two-operator agreement. */
  readonly availableSource?: { readonly url: string; readonly operator: string };
  readonly checkpoint: XmrRecoveryCheckpoint | null;
  readonly blocked: boolean;
  /** One-time output keys seen in two transactions; every copy was excluded from the transfers and totals. */
  readonly duplicateOutputKeys?: readonly string[];
  readonly failed: readonly {
    readonly url: string;
    readonly operator: string;
    readonly code?: string;
    readonly why?: string;
    readonly height?: number;
    readonly status?: number;
  }[];
}

/** The arrival record a client keeps between the arrival read and the check before a withdrawal. */
export interface XmrWithdrawalCheckRequest {
  /** The trusted node selected for this check; no other node receives key images. */
  readonly node: XmrNode | string;
  /** The latest arrival verdict marked `keep: true`, or the first arrived answer. It carries the address, network and range it was read for; a verdict differing from the request's fields is not used. A checkpoint, a partial read or a one-node verdict is not that answer. Keep the first arrived answer or the last kept sighting so every accepted output is counted; a later arrived answer is outside this check. */
  readonly arrival?: XmrArrivalVerdict | null;
  readonly keyImages: readonly (string | XmrRecoveryKeyImage)[];
  /** The watched address the arrival verdict must match. */
  readonly address?: string;
  /** The network the arrival verdict must match. */
  readonly network?: string;
  /** Needed for the full-read fallback and for a named `missed_tx` block fallback; without it that fallback refuses `bad-input`. */
  readonly viewSecret?: string | bigint;
  readonly spendPub?: string;
  /** The first height the arrival verdict must match; also required for the full-read fallback. */
  readonly fromHeight?: number;
  /** The closed end the arrival verdict must match; null means the open window. */
  readonly toHeight?: number | null;
  /** Omitted: the facade uses `config.limits.xmrConfirmations` (10 by default); an explicit value wins. */
  readonly minConfirmations?: number;
  readonly nowSec?: number;
  readonly timeoutMs?: number;
  readonly fetch?: FetchLike;
  /** When false, no key images are sent and the check answers unknown: without the live spent status neither the arrival record nor a closed block range can prove availability. */
  readonly spentStatus?: boolean;
  readonly checkpoint?: XmrRecoveryCheckpointStore;
  readonly signal?: AbortSignal;
  /** Block-read strategy for the full-read fallback: `batch` (default) or `single` (legacy JSON). */
  readonly blockRead?: "batch" | "single";
}

export interface XmrWithdrawalCheckVerdict extends XmrRecoveryTotals {
  readonly transfers: readonly XmrRecoveryTransfer[];
  readonly tip: number | null;
  readonly fromHeight: number | null;
  readonly toHeight: number | null;
  readonly complete: boolean;
  /** Null on the no-walk path; the full-read fallback carries its own prefix. */
  readonly through: { readonly height: number; readonly hash: string } | null;
  readonly spends?: readonly XmrRecoverySpend[];
  readonly availableAtomic: string | null;
  readonly availableSource?: { readonly url: string; readonly operator: string };
  readonly checkpoint: XmrRecoveryCheckpoint | null;
  readonly blocked: boolean;
  /** One-time output keys seen in two transactions; every copy was excluded from the transfers and totals. */
  readonly duplicateOutputKeys?: readonly string[];
  readonly failed: readonly {
    readonly url: string;
    readonly operator: string;
    readonly code?: string;
    readonly why?: string;
    readonly height?: number;
    readonly status?: number;
  }[];
  /** False when the supplied arrival record was not usable and the full read ran instead. */
  readonly fromArrival: boolean;
}

export interface XmrRecoveryWitnessProgress {
  readonly phase: "witness";
  readonly through: number | null;
  readonly blocksVerified: number;
  readonly blocksTotal: number;
  readonly bytes: number;
  readonly operator: string;
  readonly window: number;
}

/** One plain-monerod witness, read by whole fixed windows; the exact start is only a local grid selector. */
export interface XmrRecoveryWitnessRequest {
  readonly node: XmrNode | string;
  readonly address: string;
  readonly viewSecret: string | bigint;
  /** Optional: the public spend key is read from the address; a supplied key is checked. */
  readonly spendPub?: string;
  readonly fromHeight: number;
  /** The first block past the order's `t1` (inclusive); omitted reads to the primary top. */
  readonly toHeight?: number | null;
  /** The top the read must reach. A tip above the witness's own top still returns `complete: false`; the arrival
   * caller passes the lower of the primary and witness tops within the two-block propagation tolerance. */
  readonly tipHeight?: number;
  readonly minConfirmations?: number;
  readonly network?: string;
  readonly nowSec?: number;
  readonly idleTimeoutMs?: number;
  readonly timeoutMs?: number;
  readonly fetch?: FetchLike;
  /** Refused: a third-party witness never receives linkable key images. */
  readonly keyImages?: readonly (string | XmrRecoveryKeyImage)[];
  readonly checkpoint?: XmrRecoveryCheckpointStore;
  readonly onProgress?: (event: XmrRecoveryWitnessProgress) => void;
  readonly signal?: AbortSignal;
  /** Block-read strategy: `batch` (default, one 20-block window per request) or `single` (legacy JSON). */
  readonly blockRead?: "batch" | "single";
}

export interface XmrRecoveryWitnessVerdict extends XmrRecoveryTotals {
  readonly transfers: readonly XmrRecoveryTransfer[];
  /** The node's last reported tip. It can be above `through` when the top moved during an open-window read; use `through` as the resume bound. */
  readonly tip: number | null;
  readonly fromHeight: number;
  readonly toHeight: number | null;
  readonly complete: boolean;
  readonly through: { readonly height: number; readonly hash: string } | null;
  readonly spends?: readonly XmrRecoverySpend[];
  /** Verified, confirmed, unlocked funding outputs minus matched spends. Null when the read is incomplete or a key image has no `outputKey`. */
  readonly availableAtomic?: string | null;
  /** The primary node that supplied `availableAtomic`; available is a one-node claim, not a two-operator agreement. */
  readonly availableSource?: { readonly url: string; readonly operator: string };
  readonly checkpoint: XmrRecoveryCheckpoint | null;
  /** Verified checkpoint roots from pinned operator keys, one per fixed slice this read covered. */
  readonly roots?: readonly { readonly slice: number; readonly root: string }[];
  readonly blocked: boolean;
  readonly failed: readonly {
    readonly url: string;
    readonly operator: string;
    readonly code?: string;
    readonly why?: string;
    readonly height?: number;
    readonly status?: number;
  }[];
}

/** One key image supplied by `sweep.keyImages`; `outputKey` is required for the available remainder. */
export interface XmrRecoveryKeyImage {
  readonly keyImage: string;
  readonly outputKey?: string;
}

/** One input whose key image belongs to the funding outputs. */
export interface XmrRecoverySpend {
  readonly keyImage: string;
  readonly outputKey: string | null;
  /**
   * The spending transaction, height and block hash are present only when the spend was found in a block body.
   * A spend supplied by the trusted `is_key_image_spent` answer, including a resumed spent pass, has `null` here;
   * callers must not rely on this provenance after a resume.
   */
  readonly txid: string | null;
  readonly height: number | null;
  readonly blockHash: string | null;
  readonly pool: boolean;
  /** `spent-status` when the selected trusted node supplied this spend; absent for a spend found in block inputs. */
  readonly source?: "spent-status";
}

/** The window's money: verified outputs inside it, and how many of them the trusted node reports spent. */
export interface XmrRecoveryTotals {
  readonly receivedAtomic: string | null;
  readonly spentAtomic: string | null;
  readonly unspentAtomic: string | null;
  readonly withdrawalState: "empty" | "unspent" | "pending" | "partly-withdrawn" | "withdrawn" | "unknown";
}

/** One verified transfer returned by the recovery read. */
export interface XmrRecoveryTransfer {
  readonly txid: string;
  /** null while the transfer is still in a node's pool. */
  readonly height: number | null;
  readonly blockHash: string | null;
  readonly pool: boolean;
  readonly confirmations: number;
  readonly confirmed: boolean;
  readonly amountAtomic: string;
  readonly amountVerified: boolean;
  readonly outputs: readonly {
    readonly index: number;
    readonly key: string;
    readonly amountAtomic: string | null;
    readonly amountVerified: boolean;
    readonly derivation: string;
  }[];
  readonly locked: boolean;
  readonly unlock: {
    readonly locked: boolean;
    readonly untilHeight: number | null;
    readonly untilTime: number | null;
  } | null;
  readonly operators: readonly string[];
  readonly agreed: boolean;
  readonly agreedBy: readonly { readonly url: string; readonly operator: string; readonly confirmations: number }[];
  readonly disagreements: readonly { readonly operators: readonly string[]; readonly amountAtomic: string }[];
}

/** The recovery read's answer. `ready` means the primary answered and an agreed, confirmed, unlocked transfer exists. */
export interface XmrRecoveryVerdict extends XmrRecoveryTotals {
  /** `ready` requires the primary; a witness-only read can be `pending` with agreed transfers. */
  readonly state: "ready" | "pending" | "one-node" | "none";
  readonly transfers: readonly XmrRecoveryTransfer[];
  /** Null only when the read could not pick a tip: no primary and not enough witnesses to read. */
  readonly tip: number | null;
  readonly fromHeight: number;
  readonly toHeight: number | null;
  readonly minConfirmations: number;
  /** The network the primary or a live node reported; null when neither the address nor a node named it. */
  readonly network: string | null;
  /** Complete operators needed for a positive decision: 2 on testnet/stagenet, 3 on mainnet. */
  readonly requiredOperators: number;
  /** False when any read failed; a caller must not treat the list as exhaustive. */
  readonly complete: boolean;
  /** True only when every synchronized checked node reported the same `get_info` height. Absence requires it:
   * a witness one or two blocks from the primary is a valid payment operator but has not read the primary's last block. */
  readonly topsEqual?: boolean;
  /** True when a witness's tip advanced after its pool answer, so the read may have missed a payment. Absence must
   * stay closed; a payment already agreed at its depth may still settle. */
  readonly topMoved?: boolean;
  /** A pool read that stopped at the shared byte budget. The block evidence stays usable, the pool is not complete,
   * and absence stays closed. This is separate from a failed pool read in `failed`. */
  readonly poolIncomplete?: "budget" | null;
  readonly completedOperators?: readonly string[];
  /** Named point refusals. An output-key refusal does not block the range; an uncorroborated derivation refusal does. */
  readonly pointRefusals?: readonly {
    readonly url: string;
    readonly operator: string;
    readonly code: string;
    readonly why?: string | null;
    readonly field?: string | null;
    readonly height?: number | null;
    readonly txid?: string;
  }[];
  readonly spends?: readonly XmrRecoverySpend[];
  /** Spends seen by a witness but not by the primary; the available remainder is withheld when non-empty. */
  readonly spendsDisagreements?: readonly XmrRecoverySpend[];
  /** Verified, confirmed, unlocked funding outputs minus matched spends. Null when the read is incomplete or a key image has no `outputKey`. */
  readonly availableAtomic?: string | null;
  /** The primary node that supplied `availableAtomic`; available is a one-node claim, not a two-operator agreement. */
  readonly availableSource?: { readonly url: string; readonly operator: string } | null;
  /** True when any node's `get_info` answer in this check had `busy` or `busy_syncing` true. */
  readonly busy?: boolean;
  readonly checked: readonly {
    readonly url: string;
    readonly operator: string;
    readonly height: number;
    readonly synchronized: boolean;
    readonly busy?: boolean;
  }[];
  readonly failed: readonly {
    readonly url: string;
    readonly operator: string;
    readonly code?: string;
    readonly why?: string;
    readonly height?: number;
    readonly status?: number;
  }[];
  /** Per-operator raw answers used to build the public arrival rows. */
  readonly operatorReads?: readonly XmrOperatorAnswer[];
}

/** One operator's own answer to the arrival read. The outcome is about that operator, not the combined verdict. */
export interface XmrOperatorAnswer {
  readonly url: string;
  readonly operator: string;
  /** `saw` is a transfer the verdict counts; `saw-differently` is a transfer or amount it does not count. A
   * `failed` row may be a read failure or a derivation refusal the operator could not resolve. */
  readonly outcome: "saw" | "saw-differently" | "saw-nothing" | "failed" | "unknown";
  /** The operator's own transaction, when it named one. */
  readonly txid?: string | null;
  /** The operator's own verified atomic amount; null when it named no transfer or could not verify it. */
  readonly amountAtomic?: string | null;
  /** The operator's own confirmations; 0 for a pool transfer. */
  readonly confirmations?: number | null;
  readonly pool?: boolean;
  readonly locked?: boolean;
  /** A failed operator's code, and the txid it named before it stopped answering. */
  readonly code?: string;
  readonly namedTxid?: string | null;
}

/** The XMR state the watch hands to the interface: the fact, the waiting state, or a refusal with a code. */
export interface XmrArrivalVerdict {
  /** The address this read was bound to. A withdrawal check compares it with its own address. */
  readonly address?: string;
  /** The network this read was bound to. A withdrawal check compares it with its own network. */
  readonly network?: string;
  /** The first height of the read. A withdrawal check compares it with its own start. */
  readonly fromHeight?: number;
  /** The closed end of the read; null while the window was open. A withdrawal check compares it with its own end. */
  readonly toHeight?: number | null;
  /** True when the amount rule is met: `at-least` may settle on the required operator quorum; `exact` needs the complete read and no unagreed transfer. */
  readonly seen: boolean;
  /** True only on an early sighting (pool or confirming): the whole agreed payment is verified and unlocked, so it may be kept for the withdrawal check before the confirmation count. Arrived and over answers keep their existing path. */
  readonly keep?: boolean;
  readonly state: "arrived" | "pending" | "one-node" | "pool" | "confirming" | "locked" | "short" | "over" | "unknown";
  /** True when any node's `get_info` answer in this check had `busy` or `busy_syncing` true. */
  readonly busy?: boolean;
  /** True only when every configured operator's complete read found no matching transaction, in a block or the pool. */
  readonly absent?: boolean;
  /** The operators whose complete read found no matching transaction. */
  readonly completedOperators?: readonly string[];
  /** True when a witness's tip advanced after its pool answer, so the read may have missed a payment. Absence must
   * stay closed; a payment already agreed at its depth may still settle. */
  readonly topMoved?: boolean;
  /** A pool read that stopped at the shared byte budget. The block verdict still answers, the pool is not complete,
   * and `absent` stays false. This is separate from a failed pool read in `failed`. */
  readonly poolIncomplete?: "budget" | null;
  readonly txid: string | null;
  /** A block height; null when the matching transfer is still in a node's pool. */
  readonly height?: number | null;
  readonly blockHash?: string | null;
  readonly amountAtomic?: string | null;
  /** The signed atomic amount the rule compares against; present even when the displayed figures are unknown. */
  readonly signedAtomic?: string | null;
  /** The verified sum of the agreed transfers, even when the whole read is unknown; null when an agreed output's
   * amount is unverified. A consumer uses this to tell a full payment from dust without re-reading the chain. */
  readonly agreedAtomic?: string | null;
  /** Confirmed, unlocked, agreed atomic amount used for the exact rule; null when the read is unknown. */
  readonly countedAtomic?: string | null;
  /** Every transfer the read found, including confirming, pool, locked and one-operator transfers; null when an
   * unverified amount makes the total unknown. */
  readonly seenAtomic?: string | null;
  /** The displayed amount against the signed amount: exact, short or over; null when the read is unknown. */
  readonly amountComparison?: "exact" | "short" | "over" | null;
  readonly shortfallAtomic?: string | null;
  readonly overageAtomic?: string | null;
  /** Present on a pool match: every reported output passed its Pedersen amount check. */
  readonly amountVerified?: boolean;
  readonly confirmations?: number | null;
  readonly needConfirmations?: number;
  readonly tip?: number;
  readonly operators?: readonly string[];
  /** One row per configured operator: what that operator itself answered, including `saw-nothing` and failures. */
  readonly operatorAnswers?: readonly XmrOperatorAnswer[];
  readonly checked?: readonly {
    readonly url: string;
    readonly operator: string;
    readonly height?: number;
    readonly synchronized?: boolean;
    readonly busy?: boolean;
    readonly state?: string;
  }[];
  readonly failed?: readonly {
    readonly url: string;
    readonly operator: string;
    readonly code?: string;
    readonly why?: string;
    readonly status?: number;
  }[];
  /** Named point refusals. An output-key refusal does not block the range; an uncorroborated derivation refusal does. */
  readonly pointRefusals?: readonly {
    readonly url: string;
    readonly operator: string;
    readonly code: string;
    readonly why?: string | null;
    readonly field?: string | null;
    readonly height?: number | null;
    readonly txid?: string;
  }[];
  /** The node that reported the pool match. Present only for `state: "pool"`. */
  readonly poolFrom?: { readonly url: string; readonly operator: string };
  /** Whether the transaction's `unlock_time` bars the outputs at the reported tip. */
  readonly outputs?: readonly {
    readonly index: number;
    readonly key: string;
    readonly amountAtomic: string | null;
    readonly amountVerified: boolean;
    readonly derivation: string;
  }[];
  readonly locked?: boolean;
  readonly unlock?: {
    readonly locked: boolean;
    readonly untilHeight: number | null;
    readonly untilTime: number | null;
  } | null;
  readonly agreedBy?: readonly {
    readonly url: string;
    readonly operator: string;
    readonly blockHash: string;
    readonly confirmations: number;
  }[];
  /** Present when the one-read amount path was selected. */
  readonly amountRule?: "at-least" | "exact" | "sale-105";
  readonly transfers?: readonly XmrRecoveryTransfer[];
}

/** What the client's own check established on the agreed block. */
export interface XmrArrivalFact {
  readonly height: number;
  readonly blockHash: string;
  readonly operators: readonly string[];
  readonly agreedBy: readonly {
    readonly url: string;
    readonly operator: string;
    readonly blockHash: string;
    readonly confirmations: number;
  }[];
}

export interface XmrDeadlineRequest {
  readonly readyBySec?: number | null;
  readonly nowSec?: number;
  readonly minConfirmations?: number;
  readonly blockTimeSec?: number;
}

/**
 * THE INPUTS OF THE CLIENT'S OWN EARLY REFUND. The joint address, the joint view secret, the joint spend public key
 * and the expected sum are taken from `swap` when it is given (the same derivation as the watch), or passed
 * explicitly. `expect` (the order expectations) and a wallet are mandatory: the refund reveals the depositor's half
 * and checks the order's slots before signing.
 */
export interface AutoRefundRequest {
  /** The swap record; the joint address, view secret, spend point, half and XMR amount are read from it. */
  readonly swap?: unknown;
  readonly escrow?: string;
  readonly halfLocker?: string;
  readonly expect?: unknown;
  /** The refund wallet. When it exposes `driver()`, that provider is also used to read the escrow cut if no explicit
   * `orderRead`, `readBlock` or deps `block` is supplied. */
  readonly wallet?: unknown;
  readonly address?: string;
  readonly viewSecret?: string | bigint;
  readonly spendPub?: string;
  readonly expectedAtomic?: string | number | bigint;
  readonly nodes: readonly (XmrNode | string)[];
  readonly readyBySec?: number;
  readonly fromHeight?: number | null;
  readonly txid?: string | null;
  readonly minConfirmations?: number;
  /** Retained for callers that used to derive the lead locally; the refund no longer reads it. */
  readonly blockTimeSec?: number;
  /** The node's signed window, when it is not read from `swap.readyWindow`. */
  readonly readyWindow?: ReadyWindow;
  /** How long before `readyBy` the refund becomes due. Defaults to the window's own headroom. */
  readonly leadSec?: number;
  readonly timeoutMs?: number;
  readonly nowSec?: number;
  /** The EVM block reader used to pin the escrow cut; without it the helper returns `escrow-unknown` and signs nothing. */
  readonly readBlock?: (
    tag: number | string,
  ) => Promise<{ readonly number: number; readonly timestamp: number; readonly hash: string }>;
  readonly blockTag?: number | string | null;
  /** Operators that must agree before an incomplete read may be treated as a payment. */
  readonly requiredOperators?: number;
  readonly onStep?: (step: string) => void;
}

/** The seams the checks substitute; in production they are the real arrival check and the real refund. */
export interface AutoRefundDeps {
  readonly verify?: (request: unknown) => Promise<{ seen: boolean }>;
  readonly refund?: (request: unknown, wallet: unknown) => Promise<{ hash?: string | null }>;
  readonly now?: () => number;
  readonly orderRead?: (request: { escrow: string; request: unknown }) => Promise<unknown>;
  /** The escrow read seam. Without `orderRead`, it is used together with `block`; a caller that passes only `wallet`
   * reads through `wallet.driver()`. */
  readonly call?: (request: {
    readonly to: string;
    readonly data: string;
    readonly from?: string;
    readonly block?: string;
  }) => Promise<string>;
  readonly block?: (
    tag: number | string,
  ) => Promise<{ readonly number: number; readonly timestamp: number; readonly hash: string }>;
}

/** What the client's own refund decided: refunded, waiting, still time, or the XMR is there. */
export interface AutoRefundVerdict {
  readonly refunded: boolean;
  readonly state:
    | "refunded"
    | "waiting"
    | "claim-window"
    | "arrival-pending"
    | "arrived"
    | "arrival-underpaid"
    | "arrival-locked"
    | "escrow-unread"
    | "escrow-unknown"
    | "refund-margin"
    | "no-action";
  readonly hash?: string | null;
  readonly leftSec: number;
  readonly needSec?: number;
  readonly readyBy?: number;
  readonly nowSec?: number;
  readonly reason?: string;
  readonly verdict?: unknown;
  readonly decision?: unknown;
  readonly error?: unknown;
}

/**
 * THE OUTCOME OF A START: funds locked, the swap recorded locally, and the joint address returned.
 * There is NO XMR arrival here YET - the state is named (`step: "xmr-incoming"`), not passed off as completion.
 * No backend watch is opened: the caller watches the chain with `swaps.watch` and its own `verify` inputs.
 */
export interface SwapStart {
  readonly id: string | null;
  /** The escrow address FROM THE RECEIPT, not from a prediction. */
  readonly escrow: string | null;
  /** The order's joint Monero address - the one the XMR arrives at. */
  readonly address: string;
  readonly step: "xmr-incoming";
  /** The named next step: wait for the arrival. */
  readonly next: "watch";
  /** The node's signed window, when the start came from a relay answer. */
  readonly readyWindow?: ReadyWindow | null;
}

export interface SellStartRequest {
  /** The verified `quotes.firmRelay` answer for the bid side. */
  readonly offer: FirmRelayAnswer;
  /**
   * Optional ordered senders stored for a no-ETH claim. An explicit list replaces the relay-published sender;
   * the published sender is used only when no list is passed. The old scalar is retired.
   */
  readonly claimSenders?: readonly string[];
  /** The twelve-word key; required only when no key is stored yet. */
  readonly recoveryKey?: string | { readonly mnemonic: string };
  /** A sighting of the XMR at the joint address. When present, the send gate does not ask for another transfer. */
  readonly arrival?: XmrArrivalVerdict | null;
  /** The recovery file's passphrase. In memory; the interface puts it on disk if it deems fit. */
  readonly passphrase?: string;
  /** Asked when the key is new or not yet confirmed. Returning anything but `true` refuses before `send-xmr`. */
  onRecoveryKey?(file: RecoveryFile): Promise<boolean>;
  /**
   * The EVM wallet whose provider supplies the block number and timestamp for the one-block escrow gate.
   * Optional: without it the gate falls back to `latest` and the facade clock. The same wallet that will claim.
   */
  readonly wallet?: Pick<WalletAdapter, "driver">;
}

export interface SellStart {
  readonly id: string;
  readonly side: "sell";
  readonly escrow: string;
  /** The one-time Monero address the client sends XMR to. */
  readonly address: string;
  readonly xmrAmount: string;
  readonly claimTip: string | null;
  readonly orderQuote: Readonly<Record<string, unknown>> | null;
  /** The ordered senders stored by `startSell`; empty when the client supplies the list at claim time. */
  readonly claimSenders: readonly string[];
  readonly readyWindow: ReadyWindow | null;
  readonly resumed: boolean;
  /** `claim` when the maker already marked the order ready; the record is still stored. */
  readonly next: "send-xmr" | "claim";
}

export interface SellClaimRequest {
  readonly id: string;
  readonly escrow?: string;
  readonly halfClaimer?: string;
  readonly expect?: Readonly<Record<string, unknown>>;
  /** The arrival read for an unmarked sale: after `readyBy` the claim needs the exact proof. */
  readonly arrival?: XmrArrivalVerdict | null;
  readonly onStep?: (step: unknown) => void;
}

/**
 * THE NO-WALLET CLAIM'S INPUTS. `id` names the sell record made by `startSell`; the escrow, half and signed tip
 * come from it. `claimSenders` is the client's ordered list. The live relay-only model passes the relay's own
 * sender as its only entry; the SDK still walks a provided list one at a time.
 * Each entry is checked for the deal's maker and its quote-key owner. The old scalar `claimSender` is retired and
 * refused by name. `relayUrl` is optional and may only repeat the origin stored with the record - a foreign origin
 * is refused. A second call is allowed after a refusal or an unknown answer: the journal is diagnostic and the
 * sender list is walked from the beginning once any previous slot ends.
 */
export interface RelayClaimRequest {
  readonly id: string;
  /** Ordered senders. Tried one at a time; the first that lands a claim on chain wins. */
  readonly claimSenders?: readonly string[];
  readonly relayUrl?: string;
  /** The arrival read for an unmarked sale: after `readyBy` the relay claim needs the exact proof. */
  readonly arrival?: XmrArrivalVerdict | null;
  /** One sender's slot; clamped to 15-30 s. Default 20 s. */
  readonly slotMs?: number;
  /** How often the escrow is read during a slot; clamped to at least 250 ms. Default 2 s. */
  readonly pollMs?: number;
  /** HTTP timeout per sender; capped at 120 s. Default 20 s. */
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

/** One sender's outcome in a list claim. */
export interface RelayClaimAttempt {
  readonly sender: string;
  readonly outcome: "refused" | "unknown" | "unconfirmed";
  /**
   * The SDK outcome code (`claim-unknown`, `quote-refused`, ...). When a relay-level answer
   * (`rate_limited`, `bad_request`, `unsupported_version`, `no_quote`) leaves the outcome unknown,
   * `params.code` keeps the relay's own code; `code` stays `claim-unknown`.
   */
  readonly code?: string | null;
  readonly params?: Readonly<Record<string, unknown>> | null;
  readonly txid?: string | null;
}

/** The claim has landed: the escrow itself reads `claimed`, not merely a txid answer. */
export interface RelayClaimed {
  readonly state: "claimed";
  readonly id: string;
  /** The sender whose slot found the claim; a relay/attempt fact, not a proven `msg.sender`. */
  readonly provider: string | null;
  readonly escrow: string;
  readonly relayUrl: string;
  /** The txid the relay reported; not proof that this transaction is the one that landed. */
  readonly txid: string | null;
  /** The sender the relay named; diagnostic only, not the contract's proven `msg.sender`. */
  readonly from: string | null;
  /** Always null on this path: no claimer fact is proven, so no tip is called paid. */
  readonly tipWei: null;
  /** The tip signed in the order, named so a caller can show it without calling it paid. */
  readonly promisedTipWei: string;
  readonly tried: readonly RelayClaimAttempt[];
}

/** No sender landed the claim. The seller must send `sellClaim` before `t1`. */
export interface RelayClaimYourself {
  readonly state: "claim-yourself";
  readonly reason: "senders-exhausted";
  readonly id: string;
  readonly provider: null;
  readonly escrow: string;
  readonly relayUrl: string;
  readonly txid: null;
  readonly from: null;
  readonly tipWei: null;
  /** The tip signed in the order; no claim was made, so no tip was paid. */
  readonly promisedTipWei: string;
  readonly t1: number | null;
  readonly secondsLeft: number | null;
  readonly tried: readonly RelayClaimAttempt[];
}

/**
 * The half was not handed to any sender because the escrow's own claim window is not open. For a closed,
 * not-ready, margin or unfunded state the state is the answer; `unreadable` can be retried once the chain clock
 * and escrow state are readable again.
 */
export interface RelayClaimWindow {
  readonly state: "claim-window";
  readonly reason:
    | "not-ready"
    | "window-closed"
    | "settlement-margin"
    | "unreadable"
    | "not-funded"
    | "escrow-refused"
    | "escrow-refunded"
    | "arrival-unknown"
    | "claim-not-proven"
    | "confirmations"
    | "claim-margin"
    | "bad-deadlines";
  readonly id: string;
  readonly provider: null;
  readonly escrow: string;
  readonly relayUrl: string;
  readonly txid: null;
  readonly from: null;
  readonly tipWei: null;
  /** The tip signed in the order; no claim was made, so no tip was paid. */
  readonly promisedTipWei: string;
  readonly t1: number | null;
  readonly secondsLeft: number | null;
  readonly tried: readonly RelayClaimAttempt[];
}

/** The half reached a sender, but the escrow could not be read. The relay answer is kept for a later reconcile. */
export interface RelayClaimUnknown {
  readonly state: "claim-unknown";
  readonly reason: "escrow-unread";
  readonly id: string;
  readonly provider: string;
  readonly escrow: string;
  readonly relayUrl: string;
  /** The txid the relay reported; not proof that this transaction is the one that landed. */
  readonly txid: string | null;
  /** The sender the relay named; diagnostic only, not the contract's proven `msg.sender`. */
  readonly from: string | null;
  readonly tipWei: null;
  readonly promisedTipWei: string;
  readonly t1: number | null;
  readonly secondsLeft: number | null;
  readonly tried: readonly RelayClaimAttempt[];
  /** The validated relay body, or null when the POST itself did not return one. */
  readonly relayAnswer: { readonly txid: string; readonly from: string; readonly tipWei: string } | null;
  /** The escrow read that failed after the answer. */
  readonly escrowError: { readonly code: string; readonly why: "escrow-unread"; readonly detail: string | null };
}

export type RelayClaimResult = RelayClaimed | RelayClaimYourself | RelayClaimWindow | RelayClaimUnknown;

export interface SellWatchRequest {
  /** The escrow predicted by the relay adapter. */
  readonly escrow: string;
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  /** The node's window, if the caller does not rely on the record found by `escrow`. */
  readonly readyWindow?: ReadyWindow;
  /** The exact arrival proof used for an unmarked claim after readyBy. */
  readonly arrival?: XmrArrivalVerdict | null;
  /** Reads the arrival for that proof on each poll; takes precedence over `arrival`. */
  readonly verify?: (request: unknown) => Promise<XmrArrivalVerdict>;
  /** Operators that must agree on an incomplete arrival. */
  readonly requiredOperators?: number;
}

export interface SellWatchResult {
  readonly escrow: string;
  readonly state: "ready" | "claim-open" | "claim-not-proven" | "claim-window-closed" | "claimed" | "refunded";
  readonly funded: boolean;
  readonly claimed: boolean;
  readonly refunded: boolean;
  /** `null` for a terminal claim/refund: the ready mark is not part of that answer. */
  readonly ready: boolean | null;
  /** True only when the claim is proven, or the node marked the order ready. */
  readonly claimOpen: boolean;
  /** The order's deadline when the answer is about the claim window. */
  readonly t1?: number | null;
  /** Seconds from the observed clock to t1, when the answer is about the claim window. */
  readonly secondsLeft?: number | null;
  readonly balanceWei: string;
  readonly waitedMs: number;
  readonly reason?: string;
  readonly verdict?: XmrArrivalVerdict | null;
  readonly decision?: ActionDecision | null;
}

export interface SwapWatchRequest {
  /** The local swap record identifier. */
  readonly id: string;
  /** The escrow address for the ready mark. If the record already names an escrow, a different value is refused as
   * `bad-input` / `record-mismatch` rather than watched under the same id. */
  readonly escrow?: string;
  /** How often to ask the state. Default - `config.limits.watchPollMs`. */
  readonly pollMs?: number;
  /** How long to wait for the arrival. Default - `config.limits.watchTimeoutMs`. */
  readonly timeoutMs?: number;
  /** The order expectations for the slot check: passed TOGETHER with `wallet`, or not passed at all. */
  readonly expect?: Readonly<Record<string, unknown>>;
  /** The wallet for the ready mark. */
  readonly wallet?: WalletAdapter;
  /** Messages about the signing stage (codes, not user-facing texts). */
  readonly onStep?: (stage: string, detail?: string) => void;
  /**
   * CLIENT-SIDE ARRIVAL CHECK (issue #85). With this the CLIENT decides: it reads the chain itself and `ready`
   * opens only when two operators agree. The backend's `seen` is then only a notification and does not open the
   * button. `verify` is mandatory: without it the watch refuses with `bad-input`. `verify.address` must match the
   * record's `moneroAddress` when the record has one; a different address is `bad-input` / `record-mismatch`.
   */
  readonly verify?: Omit<XmrArrivalRequest, "minConfirmations">;
  /** The confirmation target before `ready`. Default - `config.limits.xmrConfirmations` (10). */
  readonly minConfirmations?: number;
  /** The ready deadline in unix seconds; with less time left than the confirmations take it refuses with a code. */
  readonly readyBySec?: number;
  /** The node's window, if the record does not carry one. Required for a client-side arrival check. */
  readonly readyWindow?: ReadyWindow;
}

/**
 * THE WATCH'S ANSWER WHEN THE MAKER DECLINED (issue #40). There is no arrival to wait for, so `seen` is false and
 * there is no `marked`, no `next` and no `txids` - and NO field naming a reason, a category or a provider, because
 * the node names none. `code` is the node's own single token, unchanged; `terminal` is the state the interface
 * draws its own neutral sentence from; `source` says WHICH reader saw it (provenance, not a reason).
 */
export interface SwapDeclinedWatch {
  readonly id: string;
  /** The escrow the decline was read on, or null when the record did not know it. */
  readonly escrow: string | null;
  readonly address: string | null;
  /** Never true here: a decline is not an arrival. */
  readonly seen: false;
  readonly declined: true;
  readonly terminal: "declined";
  readonly code: "compliance";
  /** `event` - the escrow's `Declined` log; `status` - the service's status; `record` - already written down. */
  readonly source: "event" | "status" | "record";
  readonly at: number;
  readonly waitedMs: number;
  /**
   * WHAT THE CHAIN READ DID. `checked: false` means the escrow's event could not be read at all (no reader, an
   * unreachable node) - which is NOT "the escrow declined nothing" - and `error` carries the refusal's own code.
   */
  readonly chain: { readonly checked: boolean; readonly error: string | null };
}

/** THE OUTCOME OF THE WATCH: the arrival is seen as a FACT, not assumed. */
export interface SwapWatch {
  readonly seen: true;
  readonly id: string;
  /** The joint Monero address the client checked - never the EVM escrow. */
  readonly address: string | null;
  /** The legacy service status; null because the watch no longer asks a service. */
  readonly status: string | null;
  readonly expectedXmr: number | null;
  readonly receivedXmr: number;
  readonly confirmations: number;
  readonly txids: readonly string[];
  readonly at: number;
  /** What the ready mark returned, if it was passed. */
  readonly marked?: unknown;
  /** The next step, when the mark was not passed. */
  readonly next?: "mark-ready";
  /** THE CLIENT'S OWN EVIDENCE, when the arrival was checked on two nodes (issue #85). */
  readonly verified?: XmrArrivalFact;
  /** Who decided: "client" when the two-node check was used. */
  readonly source?: "client";
}

export interface ReconcileFundingRequest {
  readonly id: string;
  /** Optional wallet seams: receipt for a known hash and nonce for ambiguous sends. */
  readonly wallet?: WalletAdapter;
  /** Optional log seam; without it the SDK uses the instance `evmLogs`, then cannot prove OrderCreated. */
  readonly evmLogs?: EvmLogReader;
  readonly fromBlock?: string | number;
  readonly toBlock?: string | number;
}

/** A read-only funding recovery answer. It never signs or sends. */
export interface ReconcileFundingResult {
  readonly id: string;
  readonly state: "funded" | "pending" | "not-funded" | "not-found" | "unknown";
  readonly escrow: string | null;
  readonly fundTx: string | null;
  readonly blockNumber: number | null;
  readonly evidence: "receipt" | "order-created" | "escrow-status" | null;
  /** The recorded pending nonce before the send, when the adapter supplied one. */
  readonly nonceBefore: number | null;
  /** The current pending nonce, or null when the adapter cannot read it. */
  readonly nonceNow: number | null;
  /** `true`/`false` when both nonces are known; null when the adapter has no nonce or none was recorded. */
  readonly nonceMoved: boolean | null;
  readonly reason: string | null;
}

export interface StartRequest {
  readonly quote: QuoteLike;
  /**
   * THE ORDER TERMS - the context the DLEQ proof and the firm quote's signature are bound to
   * (`orderContext`, fields: chainId, factory, locker, claimer, amount, readyBy, t1, salt). The core ALSO builds our
   * order side from them and takes the points and commitments for the lock terms, so without them the start refuses,
   * naming the field `order`, rather than substituting empty values.
   */
  readonly order: Readonly<Record<string, unknown>>;
  /**
   * THE COUNTERPARTY'S SIDE, if it already exists. In the sandbox the engine builds it as a stand-in (standIn); on a
   * live chain a stand-in would mean money against a non-existent side - there its absence is a refusal. The core's
   * own side does not depend on this: the core builds it.
   */
  readonly counterparty?: unknown;
  /**
   * THE SIGNED ORDER QUOTE - the provider's binding commitment (www/js/sdk/bridge.js, sdkOrderQuote). It is a
   * DIFFERENT thing from `quote`: `quote` is the indicative book quote used by the guards (freshness, deadlines),
   * while this one is the SIGNED SET the factory takes - the fee, its recipient, the registry address and the
   * provider. The lock step reads it as `request.orderQuote` (sdk/src/swaps.mjs → lockRequest.quote) and refuses
   * without it (`bad-input { step: "fund-order" }`): the factory takes a signed quote, not bare order terms.
   */
  readonly orderQuote?: QuoteLike;
  /**
   * OPTIONAL CROSS-CHECK, NOT A REQUIREMENT. A reloaded retry derives this address from the signed quote; when the
   * caller already has it, the value is compared with that prediction and a different value is refused. A request
   * without it resumes the same pending record from the quote alone.
   */
  readonly escrow?: string;
  /** Alias for `escrow` accepted by the same cross-check. */
  readonly predictedEscrow?: string;
  /** The swap direction for the record. Default - `buy`. */
  readonly side?: "buy" | "sell";
  /** Where to receive: for a purchase - the Monero address, for a sale - the EVM address. */
  readonly receiveTo: string;
  /** The recovery file's passphrase. In memory; the interface puts it on disk if it deems fit. */
  readonly passphrase?: string;
  /**
   * The EVM wallet for LOCKING THE FUNDS: an adapter with `send` and `receipt` (the same role as WalletAdapter).
   * It comes from outside and is NOT substituted by default: without it the lock step answers with a code
   * (`bad-input`), rather than going in blind. The recovery key has by now been confirmed by the person.
   */
  readonly wallet?: WalletAdapter;
  /**
   * EXPLICITLY RETRY A SEND WHOSE HASH WAS NOT RECORDED. Only the caller may decide this after reconciliation;
   * without it a `sendAttempted` record stays blocked and `start` returns `hash-unrecorded`.
   */
  readonly retryUnknownSend?: boolean;
  /**
   * THE ONE RECOVERY KEY (sdk#76). A BIP39 mnemonic, or a key object from `@ninsei-labs/sdk/recovery`.
   * The swap's spend and view halves are derived from it; the per-swap recovery file path is gone, and the key is
   * kept through the SDK's storage adapter.
   */
  recoveryKey?: string | { readonly mnemonic: string };
  /** The per-order salt the caller put into the signed quote; it must equal `order.salt`. */
  recoverySalt?: string | number | bigint;
  /** The Monero height the swap starts at. Absent - the SDK asks the configured nodes (`get_info`) and refuses
   * the start if none answers on the swap's network. */
  restoreHeight?: number;
  /** Monero nodes for that one measurement; absent - the configured nodes for the swap's network. */
  xmrNodes?: readonly (string | { readonly url: string })[];
  /** The fetch used for the height measurement (tests); absent - the client's `fetch`, otherwise the global fetch. */
  fetchImpl?: typeof fetch;
  /**
   * Hand the key backup to the interface, ONCE, when this call created the key. `true` - the person saved it;
   * `false` - the swap is not started. A key already in the store is not shown again.
   */
  onRecoveryKey?(file: RecoveryFile): Promise<boolean>;
}

export interface RecoveryFile {
  readonly name: string;
  /** The file's contents as a string: the interface decides how to hand it to the user. */
  readonly contents: string;
}

export interface SwapState {
  readonly id: string;
  readonly direction: "buy" | "sell";
  /**
   * What the user gives: for a purchase the EVM token, for a sale the XMR the seller sends. `amount` is in whole
   * coins of `token`; `atoms` carries the exact atomic units as text when the record keeps the exact digits and
   * is null when an amount is missing or too rounded to be exact.
   */
  readonly pay: { readonly token: string; readonly amount: number | null; readonly atoms: string | null };
  /**
   * What the user receives: for a purchase `xmr` in whole XMR; for a sale `eth` (the EVM payout after the fee and
   * the claim tip) and `xmr` is null. `atoms` carries the exact atomic units as text when they can be established.
   */
  readonly get: { readonly xmr: number | null; readonly eth?: number | null; readonly atoms: string | null };
  /** The current step's code. The texts are the interface's. */
  readonly step: StepCode;
  /** All steps in the order of passage: what is done, what is running now, what failed. */
  readonly steps: readonly StepState[];
  /** The deadlines from the chain, seconds of the epoch. null - the contract has not reported them yet. */
  readonly deadlines: { readonly readyBy: number | null; readonly t1: number | null };
  readonly xmr: {
    readonly confirmations: number;
    readonly target: number;
    readonly txid: string | null;
    /** The amount promised by the quote and the one seen at the address: the interface shows both. */
    readonly amount: { readonly expected: number | null; readonly seen: number | null };
  };
  /**
   * THE COUNTERPARTY'S SETTLEMENT LEG. Named by the role, not the chain: for EVM `leg` is the escrow, for Tron and
   * Solana it will be their contract, for Bitcoin - a script. The field `vm` says what to expect in `leg`.
   */
  readonly counterparty: {
    readonly chain: string;
    readonly vm: string;
    /** The address of whatever secures the leg (the escrow on EVM), null - not created yet or not read. */
    readonly leg: string | null;
    readonly status: string | null;
    readonly txs: readonly string[];
  };
  /** What is currently allowed to be done. The interface draws the buttons by these flags. */
  readonly actions: { readonly markReady: boolean; readonly sweep: boolean; readonly refund: boolean };
  /** What in this state is simulated and what is real. */
  readonly simulated: { readonly evm: boolean; readonly xmr: boolean };
  /**
   * WHERE THIS STATE CAME FROM. `list` and `get` read the stored record, not the chain: a live record therefore
   * reports `record` and is stale until the caller reads the chain. A record made in the simulator reports
   * `simulator`, so simulated progress is never presented as a chain fact.
   */
  readonly source: "record" | "simulator";
  /** `true` when the answer is a stored live record, not a fresh chain read. Simulator records are authoritative
   * for their own sandbox and report `false`. */
  readonly stale: boolean;
  /** The refusal reason, if any: a code and params, no text. */
  readonly error?: { readonly code: ErrorCode; readonly params?: Readonly<Record<string, unknown>> };
  /**
   * The terminal state, if the swap has ended. `declined` (issue #40) is the maker's refusal of a funded order:
   * the ETH, the fee included, is already back in the wallet, every flag in `actions` is OFF, and there is nothing
   * to recover. The interface owes the person a NEUTRAL sentence and no reason, category or provider - the node
   * names none, and the package forwards none.
   */
  readonly terminal: TerminalCode | null;
  /**
   * WHEN THE RECORD WAS CREATED (the record's own `createdAt`, an ISO string). null - an old record without
   * one: the list shows a dash rather than a date it does not have.
   */
  readonly createdAt: string | null;
  /** WHO GAVE THE PRICE. Either field may be absent: an old record or a swap without a provider. */
  readonly maker: { readonly id: string | null; readonly name: string | null };
  /**
   * The engine's phase code and its human name: the list shows the name, the CODE is what an interface branches on.
   * `xmr_reclaimed` is the maker taking the XMR back before the ready mark - a LIVE state, not a terminal: the
   * depositor's ETH is still in the escrow, `terminal` stays null and the swap ends later as `refunded_eth`. It is
   * told apart by that code from the other situation that opens a refund, the maker who never locked the XMR.
   */
  readonly phase: string | null;
  readonly phaseLabel: string | null;
  /** The swap has a settlement record: the list splits live from settled by THIS flag, not by the phase's text. */
  readonly settled: boolean;
  /** WHAT HAS ALREADY MOVED: the sum seen at the address and whether the record holds a sent funding hash, a secret or a funded escrow read. */
  readonly funds: { readonly receivedXmr: number | null; readonly escrowLocked: boolean };
}

export interface StepState {
  readonly code: StepCode;
  readonly done: boolean;
  readonly active: boolean;
  /** The step failed (e.g. the maker did not lock the XMR): the interface draws a failure, not "still running". */
  readonly failed?: boolean;
  readonly at?: number | null;
}

export type StepCode = "awaiting_funding" | "funded" | "maker_locking" | "xmr_locked" | "ready" | "claimed" | "swept";

/**
 * THE ORDER'S TERMINAL STATE. `declined` is THE MAKER'S REFUSAL OF A FUNDED ORDER (issue #40): the whole balance,
 * the fee included, is already back in the depositor's wallet and NO half was revealed, so there is nothing to
 * recover and nothing left to do. It is deliberately NOT `refunded_eth`: that one is the depositor taking the ETH
 * back, and it DOES reveal the depositor's half. The words a person reads are the interface's, not the package's.
 *
 * `xmr_returned` WAS A MEMBER AND IS GONE: it named the maker taking the XMR back, which does NOT end a swap - the
 * depositor's ETH is still in the escrow - so it is a PHASE of a live swap (`SwapState.phase`, the code
 * `xmr_reclaimed`), never a terminal. A member with no writer reads as coverage.
 */
export type TerminalCode = "success" | "refunded_eth" | "closed" | "declined";

// --- The XMR withdrawal (the sweep page) --------------------------------------------------------

/**
 * The XMR withdrawal. Parsing and preparation do not move funds: these are reads. The withdrawal itself requires a
 * Monero wallet, which arrives as an adapter (like the EVM wallet), because syncing and signing live where there is
 * WASM - while the core stays DOM-free.
 */
export interface SweepApi {
  /**
   * BUILD THE WITHDRAWAL WALLET from the caller's monero-ts namespace. The page used to pass a `createWallet`
   * callback that translated the network name into the library's enum; that translation is the package's now, so a
   * caller passes the namespace, the network, the node and the keys.
   */
  wallet(request: SweepWalletRequest): SweepWallet;

  /**
   * COMPARE A DESTINATION WITH THE FILE'S PROMISE. `ok` is "usable address on the file's network", `matches` is
   * "the promised one" and is null when the file named nobody. Sending XMR elsewhere is a different payment, so the
   * comparison is not presentation.
   */
  destination(request: SweepDestinationRequest): Promise<SweepDestination>;
  /** What is known about the withdrawal from the recovery file: the address, the restore height, what we can dispose of. */
  plan(request: SweepPlanRequest): Promise<SweepPlan>;
  /**
   * Build the same withdrawal material from the 12 words and an order found by `findSwaps`, without a recovery file.
   * The checks are the same: the side, the person's points against the key, the joint address.
   */
  fromOrder(request: SweepFromOrderRequest): Promise<SweepFromOrderResult>;
  /**
   * RESTORE THE WALLET FROM A HEIGHT AND REPORT WHAT IT HOLDS. Sets the restore height a little below the one given,
   * rescans, syncs and reads the total and the spendable balance. Coins that exist but are locked get ONE more pass
   * with a spent-status re-check - the page used to decide that itself, and the rule belongs to wallet2, not to an
   * interface. A failed sync is not the verdict: the remainder is.
   */
  restore(request: SweepRestoreRequest): Promise<SweepRestoreResult>;
  /**
   * Assemble the spend and view keys from the revealed half - with the mandatory check `(s_a + s_b)*G` against the
   * order's public key. It did not match - a refusal, not "let us try to send".
   */
  keys(request: SweepPlanRequest): Promise<SweepKeys>;
  /**
   * THE KEY IMAGES OF THE VERIFIED FUNDING OUTPUTS. The page has the spend key and the outputs; a wallet would
   * have to download the block-hash history before it could answer the same question. Every output must be
   * verified and carry its derivation; a malformed or unverified set is refused as a whole.
   */
  keyImages(request: SweepKeyImagesRequest): Promise<readonly SweepKeyImage[]>;
  /**
   * SIGN WITHOUT SENDING. Requires a completed `restore` on the same wallet adapter and the verified unspent
   * `keyImages`: without them the answer is `sweep-scan-incomplete` or `bad-input`. A destination with a bad checksum
   * or another Monero network is refused before the wallet opens; the signed inputs must be exactly the verified set
   * (`sweep-inputs-changed` / `sweep-inputs-unknown`), and a sweep that would need more than one transaction is
   * `sweep-split` before relay.
   */
  sign(request: SweepRunRequest): Promise<SweepSignResult>;
  /** Send what `sign` signed, close the wallet and return the transaction hashes. A fresh `keyImages` list is
   * required and must still match the signed inputs. A lost answer throws `sweep-relay-unknown`; the session token
   * stays valid, and the same signed set is never relayed twice. */
  relay(request: SweepRelayRequest): Promise<SweepRunResult>;
  /**
   * Perform the withdrawal as a whole (`sign` + `relay`). The relay check receives the same verified `keyImages`
   * that were used for signing; when a fresh post-sign read matters, call `sign` and `relay` separately.
   */
  run(request: SweepRunRequest): Promise<SweepRunResult>;
  /**
   * A LATER LOOK AFTER THE TOKEN IS GONE. Asks the trusted node for the saved hash and the spent status of the
   * verified inputs, without walking blocks. `present` and `inputs-spent` never resend; `unknown` keeps the bytes and
   * signs nothing; only `absent` with `resend: true` permits the same bytes, with the same hash, to be sent once.
   */
  reconcile(request: SweepReconcileRequest): Promise<SweepReconcileResult>;
}

/** One block-scan report: `from` is the height the scan started at, `to` is the height it reads to, `at` is the
 * height reached so far and `ratio` is the share done (0..1). Progress below `from`, such as the library's
 * block-hash list, leaves `at` at `from` and `ratio` at zero. The last report of a complete scan has `at === to`
 * and `ratio === 1`. */
export interface SweepRestoreProgress {
  readonly from: number;
  readonly to: number;
  readonly at: number;
  readonly ratio: number;
}

/** What `restore` needs: the withdrawal adapter and the height named by the file. */
export interface SweepRestoreRequest {
  /** The withdrawal adapter: `sync`, `unlockedBalance`, `driver`. The wallet is built by the caller. */
  readonly wallet: {
    sync(): Promise<void>;
    unlockedBalance(): Promise<bigint | number | string>;
    driver(): unknown;
  };
  /** The height from the recovery file. The scan starts `scanBack` blocks below it. */
  readonly fromHeight: number;
  /** How far below the named height the scan starts. Default 10. */
  readonly scanBack?: number;
  /** Run the second pass when coins exist but none is spendable. Default true. */
  readonly rescanWhenLocked?: boolean;
  /**
   * Called as the full scan reads blocks. The report names the start, the node top, the reached height and the share
   * done; progress below the start leaves the reached height at the start and the share at zero. It is called at the
   * start, when the whole percent changes and once at the top. A throwing callback does not change the scan, its
   * balances or `scanComplete`.
   */
  readonly onProgress?: (event: SweepRestoreProgress) => void;

  /**
   * THE BLOCK WINDOW AROUND THE LOCK. When present, the wallet is set at the node tip and only these blocks are
   * scanned. An empty window falls back to the full scan unless `fallback` is false. A window read that fails
   * (429, timeout, 5xx) is retried; if it still fails, the full scan runs and `fallbackWhy` names the read.
   * `txHashes` may be supplied by the caller; otherwise the SDK reads `get_block` from `nodeUrl`.
   */
  readonly window?: {
    readonly nodeUrl?: string;
    readonly txHashes?: readonly string[];
    readonly toHeight: number;
    readonly tipHeight: number;
    readonly fallback?: boolean;
    /**
     * EXPLICIT PERMISSION TO SEND KEY IMAGES TO `nodeUrl` for the spent check. Absent/false: key images never leave
     * the wallet in the window path, and the result names `spentWhy: "untrusted-node"` with an incomplete scan.
     */
    readonly trustedNode?: boolean;
  };
  /** The fetch used for `get_block`; absent - the instance `fetch` from `createNinsei`, then the global fetch. */
  readonly fetchImpl?: typeof fetch;
}

/** What `restore` found. Amounts are atomic units as strings; heights are numbers when the driver can read them. */
export interface SweepRestoreResult {
  readonly total: string;
  readonly unlocked: string;
  /** False when the wallet did not reach the node's height after its sync; a zero balance is then not evidence. */
  readonly scanComplete: boolean;
  /** `sync-failed`, `rescan-failed`, `behind-node`, `no-heights` or `spent-status-unavailable` when `scanComplete` is false. */
  readonly scanIncompleteReason?: string;
  /** The height the scan actually started from. */
  readonly scanHeight: number;
  readonly walletHeight: number | null;
  readonly nodeHeight: number | null;
  /** How many sync passes ran: 1, or 2 when the locked pass ran. */
  readonly passes: number;
  /** Whether the second pass RAN - not whether it helped. */
  readonly lockedPass: boolean;
  /** Present when a window was requested: whether it was used, and why it was skipped. */
  readonly window?: {
    readonly used: boolean;
    /** Whether the full scan ran because the window found nothing, could not scan, or could not be read. */
    readonly fallback: boolean;
    /** Why the fallback ran: `empty-window`, `window-read`, or a named skip. */
    readonly fallbackWhy?: string;
    /** The node's answer when the window read failed; absent when the window was read. */
    readonly error?: {
      readonly code: string;
      readonly surface: string;
      readonly status: number | null;
      readonly height: number | null;
      readonly why: string | null;
    };
    readonly skipped: string | null;
    readonly fromHeight: number;
    readonly toHeight: number;
    readonly blocks: number;
    readonly txs: number;
    readonly spent?: number | null;
    /** Pool spends counted as pending: they leave the spendable remainder but not the total. */
    readonly pending?: number;
    readonly keyImages?: number;
    readonly spentWhy?: string;
  } | null;
}

/** What `wallet` needs: the library namespace and the facts the wallet is built from. */
export interface SweepWalletRequest {
  /** The monero-ts namespace (the browser bundle's default export, or the module in Node). */
  readonly moneroTs: {
    readonly MoneroNetworkType?: Record<string, unknown>;
    readonly createWalletFull: (config: Record<string, unknown>) => Promise<unknown>;
  };
  /** `mainnet`, `stagenet` or `testnet` - what a node says. */
  readonly network: string;
  /** The node (in production - a proxy). */
  readonly serverUri: string;
  readonly password?: string;
  /** `{ seed }` or `{ privateSpendKey, privateViewKey, primaryAddress }`. */
  readonly keys?: Record<string, unknown>;
  readonly restoreHeight?: number;
  /** When set, the derived address must match, or the wallet refuses to open. */
  readonly expectedAddress?: string | null;
}

/** The wallet `sweep.wallet` returns: the SDK wallet adapter with the Monero surface on top. */
export interface SweepWallet {
  readonly vm: "monero";
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  address(): string;
  chainId(): string;
  unlockedBalance(): Promise<bigint | number | string>;
  sync(): Promise<void>;
  /** The withdrawal role: no-op when this wallet is already open on the plan's address. */
  open(plan: SweepPlan): Promise<void>;
  sweepUnlocked(request: { readonly address: string; readonly relay: boolean }): Promise<unknown>;
  relay(signed: unknown): Promise<readonly string[]>;
  fee?(signed: unknown): Promise<string | null>;
  close(): Promise<void>;
  driver(): unknown;
}

export interface SweepFromOrderRequest {
  /** The 12 words of the recovery key. */
  readonly mnemonic: string;
  readonly chainId: number;
  /** The settlement network slug, e.g. `arbitrum-sepolia`. */
  readonly network: string;
  /** The Monero network the joint address belongs to, e.g. `stagenet`. */
  readonly moneroNetwork: string;
  /** One entry from `findSwaps`. */
  readonly order: {
    readonly escrow: string;
    readonly locker: string;
    readonly claimer: string;
    readonly edPointLocker: string;
    readonly edPointClaimer: string;
    readonly edViewPointLocker: string;
    readonly derivation?: "salt-v2";
    readonly factory?: string;
    readonly salt?: string;
    readonly side: "locker" | "claimer";
    readonly saltMatches?: number;
    readonly identified?: boolean;
    readonly makerProof?: unknown;
    readonly startHeight?: number | null;
    readonly blockTime?: number | null;
    readonly readyBy?: number;
    readonly t1?: number;
    readonly [field: string]: unknown;
  };
  /** Optional encryption boundary for the generated file; empty means an unencrypted file. */
  readonly passphrase?: string;
}

/**
 * The order expectations the action's slot check compares against the live escrow. `amount`, `readyBy`, `t1`,
 * `salt` and `factory` travel with the action for the caller's own window and context checks; the slot guard
 * itself compares the points and commitments.
 */
export interface SweepActionExpect {
  readonly chainId: number;
  readonly factory: string;
  readonly locker: string;
  readonly claimer: string;
  /** The native escrow amount in wei, as a decimal string. */
  readonly amount: string;
  readonly readyBy: number;
  readonly t1: number;
  readonly salt: string;
  readonly commitHalfLocker: string;
  readonly commitHalfClaimer: string;
  readonly edPointLocker: string;
  readonly edPointClaimer: string;
  readonly edViewPointLocker: string;
}

export interface SweepFromOrderResult {
  /** The payload `buildPayload` produced; the same fields a recovery file carries. */
  readonly payload: unknown;
  /** The same file `plan`/`keys` accept, so a caller can keep using the file-based API. */
  readonly contents: string;
  /** The joint Monero address built from the key and the order, for the withdrawal wallet and its scan. */
  readonly address: string;
  /**
   * The address that may be shown as a payment instruction, or null when the maker's point was not proved. A buy
   * always has one; a sale has one only after its DLEQ proof verifies. A key-found sale still carries `address` for
   * its claim and withdrawal, but must not display it as the place to send XMR.
   */
  readonly paymentAddress: string | null;
  /**
   * The joint private view key of `address`, 64 hex without `0x`, in Monero byte order. It exists while the swap is
   * open, before any half is revealed; after a claim or refund it equals `sweep.keys(...).privateViewKey`.
   */
  readonly viewSecret: string;
  /** The side of the recovered taker: a locker refunds, a claimer claims. */
  readonly side: "locker" | "claimer";
  /** The ETH action the recovered half authorizes. */
  readonly kind: "refund" | "claim";
  readonly escrow: string;
  /** The recovered taker's spend half, ready for `actions.refund` or `actions.claim`. */
  readonly half: string;
  readonly claimer: string;
  readonly expect: SweepActionExpect;
}

export interface SweepPlanRequest {
  readonly file: { readonly contents: string } | string;
  readonly passphrase: string;
  /**
   * The counterparty's revealed half, already read from `HalfRevealed` or another public source. When present,
   * `plan` and `keys` use it as-is and make no escrow read.
   */
  readonly revealedHalf?: string;
}

export interface SweepPlan {
  readonly swapId: string | null;
  /** The joint Monero address the XMR arrived at. */
  readonly address: string;
  /** The Monero network the recovery file names, or null when it named none. */
  readonly network: string | null;
  /** Whether there is enough data to dispose of the funds (whether our own spend-key half is present). */
  readonly spendable: boolean;
  /** The restore height: 0 - unknown. */
  readonly restoreHeight: number;
  /** The order of the withdrawal steps. The texts are the interface's. */
  readonly steps: readonly SweepStep[];
  /** What is missing for the withdrawal to go. Codes, no texts. */
  readonly missing: readonly SweepMissing[];
  /** The counterparty's revealed half, if the app returned it. This is a public value: it lies on the chain. */
  readonly half: string | null;
  /** Whether a revealed half is available, either supplied by the caller or read from the chain. */
  readonly revealedHalf: boolean;
}

/**
 * The withdrawal keys. THEY ARE COMPUTED HERE AND CHECKED HERE TOO: the contract only makes sure the hash of the
 * revealed half matched the commitment, but cannot check the link "revealed half and the point in the address" -
 * there is no ed25519 in EVM. So we check it, and before any syncing.
 */
export interface SweepKeys {
  /** The spend key: 64 hexadecimal characters, byte order as in Monero (little-endian). */
  readonly privateSpendKey: string;
  readonly privateViewKey: string;
  /** The joint Monero address the keys were assembled for. */
  readonly address: string;
}

/** One verified output as the arrival and recovery reads return it. */
export interface XmrKeyImageOutput {
  readonly index: number;
  readonly key: string;
  readonly amountAtomic: string | null;
  readonly amountVerified: boolean;
  /** The per-output derivation from `scan.js`; required to derive the key image without a wallet. */
  readonly derivation: string;
}

export interface XmrKeyImageArrival {
  readonly outputs?: readonly XmrKeyImageOutput[] | undefined;
}

export interface SweepKeyImagesRequest {
  readonly keys: SweepKeys;
  /** `verifyArrival` or one transfer from `verifyRecovery`. */
  readonly arrival: XmrKeyImageArrival;
}

export interface SweepKeyImage {
  readonly outputKey: string;
  readonly amountAtomic: string;
  readonly keyImage: string;
}

export type SweepStep = "unlock" | "sync" | "sweep" | "relay";
export type SweepMissing = "restore-height" | "spendable" | "revealed-half";

export interface SweepRunRequest extends SweepPlanRequest {
  /** Where to withdraw the XMR to. */
  readonly to: string;
  /**
   * The verified unspent key images for this withdrawal, from `sweep.keyImages`. Signing refuses when the signed
   * transaction's inputs are not exactly this set; the list is required, because an omitted list is not an empty one.
   */
  readonly keyImages: readonly (string | SweepKeyImage)[];
  /** An already opened and synced adapter, the same one `restore` used. */
  readonly wallet?: MoneroWalletAdapter;
  /** Returns a Monero wallet: the core does not drag in WASM. */
  readonly connectWallet?: (plan: SweepPlan) => Promise<MoneroWalletAdapter>;
}

/**
 * THE ROLE OF A MONERO WALLET, not a library. The method names are the ones the sweep page already calls on monero-ts
 * (`sync`, `getUnlockedBalance`, `sweepUnlocked`, `relayTxs`, `close`), so the adapter can be assembled over it or over
 * anything else, and the core needs neither WASM nor a 3.6 MB worker.
 */
export interface MoneroWalletAdapter {
  /** Open the wallet by the withdrawal plan (address, restore). */
  open(plan: SweepPlan): Promise<void>;
  /** Sync with the node. */
  sync(): Promise<void>;
  /** The free remainder in atomic units. */
  unlockedBalance(): Promise<bigint | number | string>;
  /** Prepare the withdrawal: relay: false - sign only, no sending. */
  sweepUnlocked(request: { readonly address: string; readonly relay: boolean }): Promise<unknown>;
  /** Send what was signed. Returns the transaction identifiers. */
  relay(signed: unknown): Promise<readonly string[]>;
  /** Close the wallet. */
  close(): Promise<void>;
}

/** What signing returned: the open session's token and what lies under it. */
/** What `destination` needs: the file, its passphrase, and the address the person typed. */
export interface SweepDestinationRequest {
  readonly file: { readonly contents: string };
  readonly passphrase: string;
  /** The address the person typed. Empty is refused (`bad-input`, field `dest`). */
  readonly dest: string;
}

export interface SweepDestination {
  /** True when the address is usable on the file's network. */
  readonly ok: boolean;
  readonly dest: string;
  /** The recipient the file promised, or null when it named none. */
  readonly promised: string | null;
  /** True/false against the promise; null when the file named nobody. */
  readonly matches: boolean | null;
  /** The file's Monero network (stagenet, mainnet, testnet), or null. */
  readonly network: string | null;
  /** True when the checksum was actually checked; false when the library was not available. */
  readonly verified: boolean;
  /** The library's phrase when the shape or the network is wrong. */
  readonly reason: string | null;
}

export interface SweepSignResult {
  /** The open session's token for `relay`. It contains no keys - they are owned by the library wallet. */
  readonly token: string;
  /** The free remainder at the moment of signing, in atomic units (string). */
  readonly amount: string;
  /**
   * THE FEE OF THE SIGNED TRANSFER, in atomic units, summed over every signed transaction, or null when any of
   * them could not report one. A withdrawal moves the whole remainder, so the fee comes out of it - `receive` is
   * what the recipient gets.
   */
  readonly fee: string | null;
  /** The remainder minus the fee. Null when the fee is unknown, or when a reported fee claims more than the remainder. */
  readonly receive: string | null;
  /** Where the transfer was signed to. */
  readonly to: string;
  /** The address the XMR leaves from (the swap's joint address). */
  readonly swept: string;
}

/** Sending what was signed: the session token `sign` returned. The token stays valid when the answer is unknown. */
export interface SweepRelayRequest {
  readonly token: string;
  /**
   * A fresh unspent set read after signing. Relay refuses `sweep-inputs-changed` unless it is exactly the signed
   * input set; the session stays open for a correct retry.
   */
  readonly keyImages: readonly (string | SweepKeyImage)[];
}

export interface SweepRunResult {
  /** Every signed transaction was relayed. A lost answer throws `sweep-relay-unknown` instead. */
  readonly outcome: "sent";
  readonly txids: readonly string[];
  readonly swept: string;
}

/** The saved signed withdrawal, read later without a session token. */
export interface SweepReconcileRequest {
  /** The trusted node that answers for this withdrawal. */
  readonly node: XmrNode | string;
  /** The hash the signed bytes already have. */
  readonly txid: string;
  /** The same verified unspent set that was used for signing. */
  readonly keyImages: readonly (string | SweepKeyImage)[];
  readonly timeoutMs?: number;
  readonly fetch?: FetchLike;
  readonly signal?: AbortSignal;
  /** @deprecated No block walk is read; kept for callers that still pass the old request. */
  readonly address?: string;
  /** @deprecated No block walk is read; kept for callers that still pass the old request. */
  readonly viewSecret?: string | bigint;
  /** @deprecated No block walk is read; kept for callers that still pass the old request. */
  readonly spendPub?: string;
  /** @deprecated No block walk is read; kept for callers that still pass the old request. */
  readonly fromHeight?: number;
  /** @deprecated No block walk is read; kept for callers that still pass the old request. */
  readonly minConfirmations?: number;
  /** @deprecated No block walk is read; kept for callers that still pass the old request. */
  readonly network?: string;
  /** @deprecated No block walk is read; kept for callers that still pass the old request. */
  readonly nowSec?: number;
}

export interface SweepReconcileResult {
  /**
   * `present` - the hash is in a block or in the pool; `inputs-spent` - the hash is absent but an input moved;
   * `unknown` - the read could not decide; `absent` - the hash is absent and every input is still unspent.
   */
  readonly outcome: "present" | "inputs-spent" | "unknown" | "absent";
  /** True only for `absent`: the same signed bytes, with the same hash, may be sent once. */
  readonly resend: boolean;
  readonly txid: string;
  readonly height: number | null;
  readonly blockHash: string | null;
  readonly pool: boolean;
  /** Whether the node answered both the hash question and, when the hash was absent, every input's status. */
  readonly complete: boolean;
  readonly failed: readonly {
    readonly url: string;
    readonly operator: string;
    readonly code?: string;
    readonly why?: string;
    readonly height?: number;
    readonly status?: number;
  }[];
}

// --- Recovery// --- Recovery ------------------------------------------------------------------------------

/** Order checks and pure order helpers. Checks are BEFORE the signature: after it there is nothing to fix. */
export type EscrowNativeAmount =
  | { readonly ok: true; readonly wei: string; readonly source: "native" }
  | { readonly ok: false; readonly code: "native-amount-unread"; readonly reason: string };

/** Which order context to build: `side` selects v3/v4 and `xmrAmount` is the exact XMR a bid binds. */
export interface OrderContextOptions {
  readonly side?: "ask" | "bid";
  readonly xmrAmount?: string | number | bigint;
}

export interface OrderApi {
  /** The order context string the proof and the quote signature are bound to. `side` and `xmrAmount` select the
   * bid-only v4 context; an omitted side keeps the ask/v3 behavior unless the order names `claimer`. */
  context(terms: Readonly<Record<string, unknown>>, options?: OrderContextOptions): string;
  /** The counterparty's side: the proof in the context of THIS order and the proven ed25519 point matching. */
  verifyCounterparty(request: {
    readonly side: unknown;
    readonly order: Readonly<Record<string, unknown>>;
    readonly sealed?: unknown;
    readonly ownEncPriv?: unknown;
    /** The bid-only v4 context is explicit when the order has no chain role. `xmrAmount` is the exact XMR the proof
     * was made for; without it `side: "bid"` is refused. */
    readonly contextOptions?: OrderContextOptions;
  }): unknown;
  /** The joint Monero address from your own spend half and the other's point. */
  jointAddress(request: {
    readonly ownSpendHalf: string;
    readonly ownViewHalf: string;
    readonly otherSpendPoint: string;
    readonly otherViewPoint: string;
    readonly network?: string;
  }): unknown;
  /**
   * The ONE native amount of a token-funded order: the quote's `payNative` in the network's native decimals.
   * The escrow holds native coin, so the token amount is never used as the escrow amount (a 6-decimal token
   * would be off by 10^12). A quote without a native figure answers `{ ok: false, code: "native-amount-unread" }`;
   * it is never replaced by the payment amount. A canonical decimal string is required: extra significant digits,
   * exponent form and an unsafe `number` are refused rather than rounded.
   */
  escrowNativeWei(request?: {
    readonly quote?: Readonly<Record<string, unknown>> | null;
    readonly nativeDecimals?: number;
  }): EscrowNativeAmount;
  /**
   * The order state, READ FROM THE CHAIN (escrow status()): which of the four states the order is in. The state is
   * read by a call, not guessed from logs. It is read by the same chain-read seam as the actions (`evmCall`), so
   * the wallet that reads is the wallet that will sign.
   */
  status(escrow: string): Promise<OrderStatus>;
  /**
   * ONE BLOCK: state, the ready mark and both deadlines, read at the same tag, plus that block's number, hash
   * and timestamp. A caller that cannot identify the block is refused instead of given a latest block.
   */
  read(escrow: string, deps?: OrderReadDeps): Promise<OrderRead>;
  /**
   * Every escrow's terms and settlement state, from logs. Supply `escrows`, or a recovery key to find them first.
   * A key search uses topic-only log reads and does not name the key's escrows or their blocks to the RPC; an empty
   * key sends the same request shape. Removed logs are dropped. A row whose terms were not read is a named refusal,
   * never an unfunded order. `checkpoint` resumes from an anchored block only when its hash still matches; the
   * resume replays a short window below it so a log answer that lagged the checkpoint does not lose an event.
   */
  history(request: OrderHistoryRequest): Promise<OrderHistoryResult>;
  /**
   * The creation block and terms for one escrow; `found: false` when the creation event is outside the range.
   * With `evmBlock`, both log reads use one fixed end height.
   */
  lookup(escrow: string, request: OrderLookupRequest): Promise<OrderLookupResult>;
  /**
   * `pending`, `landed` or `expired` for a predicted escrow at a named finality. The status and the block
   * timestamp are read at one fixed height; `expired` starts only after `validUntil`, and a missing status answer
   * is a named refusal rather than an expiry.
   */
  funding(request: OrderFundingRequest): Promise<OrderFundingResult>;
  /**
   * The order deadlines from the chain: t1 (the settlement boundary), readyBy (the ready-mark boundary) and the
   * terms hash the recovery file is bound to. The screen uses them to say whether the person is in the dead zone.
   */
  deadlines(escrow: string): Promise<OrderDeadlines>;
  /**
   * THE MAKER'S DECLINE, READ FROM THE ESCROW (issue #40): the `Declined` event THE ESCROW EMITTED. It is a
   * separate read because `status()` cannot answer it - the escrow has no `declined()` getter, and a decline sets
   * the same `refunded` flag an ordinary refund does. Read through the same seam as the state (`evmLogs`, or the
   * `logs` argument), so the wallet that reads is the wallet that signs.
   *
   * THE ANSWER CARRIES THE STATE AND NOTHING ELSE: no reason, no category, no provider. `checked: false` says the
   * chain was NOT read, which is not the same as "the escrow did not decline".
   */
  decline(escrow: string, deps?: OrderDeclineDeps): Promise<OrderDecline>;
}

/**
 * WHAT IS KNOWN ABOUT A DECLINE: exactly these fields, and the SHORTNESS IS THE POINT. Anything else would be a
 * reason, a category or a provider, and the node names none of those on purpose.
 */
export interface OrderDecline {
  readonly declined: boolean;
  /** The state the interface draws from (`declined`), or null when this is not a decline. */
  readonly terminal: "declined" | null;
  /** The node's own single token, UNCHANGED (`compliance`, `no_liquidity` or `no_gas`), or null. It is a token, not a reason. */
  readonly code: "compliance" | "no_liquidity" | "no_gas" | null;
  /** `event` - the escrow's log was read; `status` - the node's status was read; null - neither. */
  readonly source: "event" | "status" | null;
  /** When it was seen (epoch ms), or null. */
  readonly at: number | null;
  /** Whether the reading happened at all: `false` is "not measured", NOT "no decline". */
  readonly checked: boolean;
}

/** The seams of the decline read: the log reader and where the scan starts. */
export interface OrderDeclineDeps {
  readonly logs?: EvmLogReader;
  /** The first block to scan (the escrow's birth height when it is known). Default: the whole chain. */
  readonly fromBlock?: string | number;
  /**
   * The node's status body (`{ status, code }` or `{ userStatus: ... }`) to read when the escrow's log has no
   * `Declined` event. Its code travels unchanged (`compliance`, `no_liquidity` or `no_gas`); the chain answer wins.
   */
  readonly status?: {
    readonly status?: string;
    readonly code?: string;
    readonly userStatus?: { readonly status?: string; readonly code?: string };
  };
}

/** The block a read was made at: number, hash and timestamp, all from the same tag. */
export interface OrderBlock {
  readonly number: number;
  readonly hash: string;
  readonly timestamp: number;
}

export interface OrderReadDeps {
  /** The contract reader. The SDK asks every getter at the resolved block height, as a hex block tag. */
  readonly call?: (request: {
    readonly to: string;
    readonly data: string;
    readonly block?: string | number;
  }) => Promise<string>;
  /** `latest`, `safe`, `finalized` or a height. Default: `latest`. */
  readonly blockTag?: string | number;
  /**
   * `(tag) -> { number, hash, timestamp }`. Called first to fix the height, then again at that height so the answer
   * names the block that is canonical after the calls. The SDK also accepts `evmBlock`; one of the two is required.
   */
  readonly block?: (tag?: string | number) => Promise<OrderBlock | null>;
  readonly evmBlock?: (tag?: string | number) => Promise<OrderBlock | null>;
}

export interface OrderRead {
  readonly status: OrderStatus;
  readonly ready: boolean;
  readonly readyBy: number;
  readonly t1: number;
  readonly block: OrderBlock;
}

/** The action the one decision allows now. `later` is a waiting state, not an action. */
export type SwapActionDecisionAction = "refund" | "claim" | "markReady" | "sendXmr" | "later" | "none" | "unknown";

/** What the escrow and arrival reads established. `unknown` keeps an incomplete read visible to the caller. */
export type SwapActionDecisionRead = "complete" | "unknown";

/**
 * THE ONE ACTION DECISION. The escrow cut, the arrival read and both clocks are inputs; the function is pure and
 * never calls `Date.now()`. `deviceTimeSec` may close a window, never open one.
 */
export interface ActionDecisionRequest {
  readonly side: "buy" | "sale";
  /** The escrow read at one block. `null` means the read failed and the answer is `unknown`. */
  readonly escrow: OrderRead | null;
  /** The #388 swap-address read. Absent means it was not read. */
  readonly arrival?: XmrArrivalVerdict | null;
  /** A caught arrival refusal (`xmr-underpaid`, `xmr-locked`); it maps to the same kind as a verdict. */
  readonly arrivalError?: { readonly code?: string } | null;
  /** The device clock, in epoch seconds. A caller must pass it; the function never reads a clock. */
  readonly deviceTimeSec: number;
  /** Operators that must agree on an incomplete read: 2 on testnet/stagenet, 3 on mainnet. Default 2. */
  readonly requiredOperators?: number;
  /** How long before readyBy the early refund opens. Default 780 s (13 min: the site's 10 min plus the margin). */
  readonly refundLeadSec?: number;
  /** The protective margin that closes the early refund. Default 180 s. */
  readonly refundMarginSec?: number;
  /** The protective margin that closes a claim. Default 60 s. */
  readonly claimMarginSec?: number;
  /** The protective margin that closes the ready mark. Default 60 s. */
  readonly markReadyMarginSec?: number;
  /** The oldest escrow block a closing window may rely on, measured against the device clock. Default 600 s. */
  readonly maxBlockAgeSec?: number;
  /** The lead before readyBy for sending XMR; required only when XMR may still be sent, supplied by the node's signed window. */
  readonly saleLeadSec?: number;
}

export interface ActionDecisionWaiting {
  /** The transfer still short of its confirmation target; null when the read named no txid. */
  readonly txid: string | null;
  /** Its confirmations; 0 for a pool transfer, null when the read did not supply a count. */
  readonly confirmations: number | null;
  /** Confirmations the payment needs; null when the read did not name the target. */
  readonly needConfirmations: number | null;
  /** True while the transfer is only in a node's pool. */
  readonly pool: boolean;
}

export interface ActionDecision {
  readonly action: SwapActionDecisionAction;
  /** A stable token naming why this action is allowed or refused. */
  readonly reason: string;
  /** When this action closes or when a `later` action opens; null when there is no such time. */
  readonly untilSec: number | null;
  /** The timestamp of the one block the escrow was read at; null when the escrow was unreadable. */
  readonly blockTimeSec: number | null;
  /** The device clock the caller supplied. */
  readonly deviceTimeSec: number;
  /** Whether both reads were complete enough to prove the arrival. */
  readonly read: SwapActionDecisionRead;
  /** How a payment on its way was seen, or null when the answer is not about such a payment. */
  readonly payment: "confirming" | "pool" | "partly-confirming" | null;
  /** The lowest confirmation count still waiting; 0 for a pool payment; null when any waiting part has no count. */
  readonly confirmations: number | null;
  /** Confirmations such a payment needs; null when no target is available. */
  readonly needConfirmations: number | null;
  /** Each payment part that is still short of its confirmations; pool parts carry `pool: true`. */
  readonly waiting: readonly ActionDecisionWaiting[];
}

export declare function actionDecision(request: ActionDecisionRequest): ActionDecision;

export declare const ACTION_DECISION_DEFAULTS: Readonly<{
  readonly refundLeadSec: number;
  readonly refundMarginSec: number;
  readonly claimMarginSec: number;
  readonly markReadyMarginSec: number;
  readonly maxBlockAgeSec: number;
}>;

/** Terms are the on-chain OrderTerms event: the fee and claim tip are not in OrderCreated. */
export interface OrderTerms {
  readonly escrow: string;
  readonly locker: string | null;
  readonly claimer: string | null;
  readonly commitHalfLocker: string;
  readonly commitHalfClaimer: string;
  readonly edPointLocker: string;
  readonly edPointClaimer: string;
  readonly edViewPointLocker: string;
  readonly amount: string;
  readonly readyBy: number;
  readonly t1: number;
  readonly registry: string | null;
  readonly provider: string | null;
  readonly quoteKey: string | null;
  readonly feeBps: number;
  readonly fee: string;
  readonly feeRecipient: string | null;
  readonly claimTip: string;
  readonly blockNumber: number | null;
  readonly blockHash: string | null;
  readonly transactionHash: string | null;
  readonly logIndex: number | null;
}

export interface OrderHistoryStatus {
  readonly isFunded: boolean;
  readonly isClaimed: boolean;
  readonly isRefunded: boolean;
  readonly ready: boolean;
  readonly declined: boolean;
}

export interface OrderHistoryEntry {
  readonly escrow: string;
  readonly terms: OrderTerms | null;
  readonly status: OrderHistoryStatus;
  readonly events: readonly OrderHistoryEvent[];
}

export interface OrderHistoryEvent {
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

export interface OrderHistoryRequest {
  /** Either an explicit list, or a key with `mnemonic` and `chainId`/factories. */
  readonly escrows?: readonly string[];
  readonly mnemonic?: string;
  readonly chainId?: number;
  readonly factory?: string | null;
  readonly factories?:
    | readonly (
        string | { readonly address?: string; readonly factory?: string; readonly deploymentBlock?: number | null }
      )[]
    | null;
  readonly address?: string | null;
  readonly evmLogs: (request: {
    address: readonly string[];
    topics: (string | null)[][];
    fromBlock: number | string;
    toBlock: number | string;
  }) => Promise<unknown[]>;
  /** Required with an explicit `escrows` list; a key search derives it from the shared start rule. */
  readonly fromBlock?: number | string;
  readonly toBlock?: number | string;
  readonly deploymentBlock?: number | null;
  readonly madeBlock?: number | null;
  readonly checkpoint?: { readonly number: number; readonly hash: string } | null;
  /** The previous result's `escrows`; applied only when the checkpoint's block hash still matches. */
  readonly previous?: readonly OrderHistoryEntry[] | null;
  /** `(tag) -> { number, hash, timestamp }`; the hash is the checkpoint anchor. */
  readonly evmBlock?: (tag?: string | number) => Promise<OrderBlock | null>;
  /** `(blocks) -> Map<block, seconds>`; asked for every block in the log answer, including every `OrderCreated` block, matched or not. */
  readonly evmBlockTimes?: (blocks: readonly number[]) => Promise<ReadonlyMap<number, number>>;
}

export interface OrderHistoryResult {
  readonly escrows: readonly OrderHistoryEntry[];
  /** The block the read ended at. A resume replays a short window below it, then continues through the range. */
  readonly checkpoint: { readonly number: number; readonly hash: string } | null;
  readonly replayed: boolean;
  readonly fromBlock: number | string;
  readonly toBlock: number | string;
  readonly swaps?: readonly Readonly<Record<string, unknown>>[];
}

export interface OrderLookupRequest {
  readonly factory: string;
  readonly deploymentBlock?: number;
  readonly evmLogs: (request: {
    address: string;
    topics: (string | null)[];
    fromBlock: number | string;
    toBlock: number | string;
  }) => Promise<unknown[]>;
  readonly toBlock?: number | string;
  readonly evmBlock?: (tag?: string | number) => Promise<OrderBlock | null>;
}

export interface OrderLookupResult {
  readonly escrow: string;
  readonly found: boolean;
  readonly creationBlock: number | null;
  readonly creationBlockHash: string | null;
  readonly order?: Readonly<Record<string, unknown>>;
  readonly terms: OrderTerms | null;
  readonly status: OrderHistoryStatus | null;
}

export interface OrderFundingRequest {
  readonly escrow: string;
  readonly validUntil: number;
  /** The settlement network slug; its `finalityFor` policy names the default tag (Arbitrum: `safe`). */
  readonly network?: string;
  readonly finality?: "latest" | "safe" | "finalized";
  readonly blockTag?: string | number;
  readonly call?: (request: {
    readonly to: string;
    readonly data: string;
    readonly block?: string | number;
  }) => Promise<string>;
  /** `(tag) -> { number, hash, timestamp }`; the same block fixes the status call and the expiry boundary. */
  readonly block?: (tag?: string | number) => Promise<OrderBlock | null>;
  readonly evmBlock?: (tag?: string | number) => Promise<OrderBlock | null>;
}

export interface OrderFundingResult {
  readonly state: "pending" | "landed" | "expired";
  readonly escrow: string;
  readonly validUntil: number;
  readonly finality: "latest" | "safe" | "finalized";
  readonly block: OrderBlock;
  readonly status?: OrderStatus;
}

/** THE ORDER STATE, READ FROM THE CHAIN (escrow status()): three flags and the remainder. */
export interface OrderStatus {
  readonly isFunded: boolean;
  readonly isClaimed: boolean;
  readonly isRefunded: boolean;
  readonly balance: bigint;
}

/** THE ORDER DEADLINES FROM THE CHAIN: the settlement boundary t1, the ready-mark boundary readyBy and termsHash. */
export interface OrderDeadlines {
  readonly t1: number;
  readonly readyBy: number;
  readonly termsHash: string;
}

/** Order actions on a ready escrow. The slot check against the chain stands in them BEFORE the signature. */
export interface ActionsApi {
  /** The "I saw the XMR at the joint address" mark. Without it claiming is forbidden by the contract. */
  markReady(request: ActionsRequest, wallet: WalletAdapter): Promise<unknown>;
  /** Claiming: it reveals your own half, so expectations are mandatory. */
  claim(request: ActionsRequest & { readonly halfClaimer: string }, wallet: WalletAdapter): Promise<unknown>;
  /** Refunding: it also reveals a half. */
  refund(request: ActionsRequest & { readonly halfLocker: string }, wallet: WalletAdapter): Promise<unknown>;
}

/** The shared part of an action request: the escrow address and the slot expectations checked against the chain before signing. */
export interface ActionsRequest {
  readonly escrow: string;
  readonly expect: Readonly<Record<string, unknown>>;
  /** The claimer whose half is revealed by `claim`; absent - `expect.claimer` is used. A claim without one is
   * refused: the package sends it only from the claimer's own wallet, never from a third-party sender. */
  readonly claimer?: string;
  /** The arrival verdict for `markReady` or an unmarked `claim`: the watch's proof, or the exact proof a claim
   * after `readyBy` needs. A marked claim inside the mark window needs none; `markReady` needs one and refuses an
   * unread arrival. */
  readonly arrival?: XmrArrivalVerdict | null;
  /** The early-refund lead the caller's decision used. `refundIfXmrMissing` threads its stored window here so the
   * signing path does not re-decide with the default. */
  readonly refundLeadSec?: number | null;
  /** The operator count the caller's arrival verdict used; the signing path repeats it rather than falling back. */
  readonly requiredOperators?: number;
  readonly onStep?: (stage: string, detail?: string) => void;
}

export interface RecoveryApi {
  /** Parse the recovery file. Without the right passphrase - a refusal with a code, not an exception. */
  open(file: { readonly contents: string } | string, passphrase?: string): Promise<RecoveredWallet>;
  /**
   * WHICH HEIGHT TO SCAN FROM. The height written into the file is the only source; no height is a named state -
   * the person can type one.
   */
  restoreHeight(request: RestoreHeightRequest): Promise<RestoreHeightResult>;
}

export interface RestoreHeightRequest {
  readonly file: { readonly contents: string } | string;
  readonly passphrase: string;
}

export interface RestoreHeightResult {
  readonly address: string | null;
  /** 0 when no source knows a height. */
  readonly height: number;
  readonly source: "file" | "none";
  readonly fileHeight: number;
  readonly appHeight: number;
  /** Whether the retired service was asked. Always false: the SDK no longer carries that route. */
  readonly appAsked: boolean;
  /** When `source` is "none": "no-height". Null when a height was found. */
  readonly appProblem: string | null;
}

export interface RecoveredWallet {
  /** The wallet address that is restored from the file. */
  readonly address: string;
  /** Whether there is enough data to dispose of the funds, or this is observation only. */
  readonly spendable: boolean;
  /** The swap the file relates to, if the file names it. */
  readonly swapId: string | null;
}

// --- The sandbox ("sim" mode) -------------------------------------------------------------------

export interface SimApi {
  /** Failure scenarios the interface lays out failure screens for. */
  scenarios(): readonly string[];
  /** Enable a scenario by code. */
  apply(scenario: string): void;
  /** Accelerate the sandbox time: a multiplier to the real one. */
  speed(multiplier: number): void;
  /** Move the sandbox time forward, milliseconds. */
  advance(ms: number): void;
  /** What is chosen now: the scenario, the speed, the time shift. This is NOT the swap state. */
  debug(): { scenario: string | null; speed: number; advancedMs: number };
}

// --- Error codes --------------------------------------------------------------------------------

export type ErrorCode =
  | "not-implemented"
  | "bad-input"
  | "wallet-not-connected"
  | "wallet-rejected"
  /**
   * The caller's own `wallet.send` refused for a reason the SDK does not own. The original string code is in
   * `params.callerCode`; it is not a transport failure and the person should not be told to reconnect.
   */
  | "caller-refused"
  | "wrong-chain"
  | "wrong-account"
  | "quote-unavailable"
  | "quote-refused"
  /**
   * An address on the interface's `denylist` refused BEFORE any request - the order's `locker` before a relay quote,
   * or the actual sender before `swaps.start` (issue #16). Also names the node's own `denied-address` refusal as it
   * reaches the app: WITHOUT the node's `why` text and WITHOUT the address, so the interface shows its own message.
   */
  | "address-denied"
  | "quote-stale"
  /** The order-quote signature (EIP-712, v6) did not recover to any address. */
  | "quote-signature-invalid"
  /** The signature is valid but belongs to a key other than the one the quote names. */
  | "quote-key-mismatch"
  /** A field the signature must cover is absent: the quote is not verifiable at all. */
  | "quote-field-unbound"
  /** The quote's own `validUntil` has passed. */
  | "quote-expired"
  /** The quote arrived with less than the start margin left; ask again before showing a confirmation. */
  | "quote-too-short"
  /** The sale's claimer cannot receive ETH: the payout would revert after the XMR moved. Use another address. */
  | "quote-recipient-unreceivable"
  /** There was no chain read to ask the registry whose key it is: the claim stays unproven. */
  | "quote-registry-unchecked"
  /** The registry has no provider for this key: nobody owns it. */
  | "quote-key-unknown"
  /** The registry maps the key to a different provider than the quote names. */
  | "quote-provider-mismatch"
  /** The chain confirms the provider, but this interface's allow-list does not admit it (policy). */
  | "quote-provider-not-allowed"
  /** There was no way to read the factory or its code: the claim stays unproven (issue #103). */
  | "quote-factory-unchecked"
  /** The provider's registry record names no factory (zero). */
  | "quote-factory-unknown"
  /** The signed quote names a different factory than the registry record. */
  | "quote-factory-mismatch"
  /** The factory's runtime code is not a build this interface knows (`extcodehash`). */
  | "quote-factory-code-unknown"
  /** The signed quote names a cashier other than the network's vault. */
  | "quote-cashier-mismatch"
  | "recovery-declined"
  | "recovery-failed"
  | "storage-unavailable"
  | "server-unavailable"
  /** The service answered and did not accept: the connection got through, the request did not (status and reason in params). */
  | "server-refused"
  /**
   * THE CLAIM WAS POSTED BUT NO REAL ANSWER CAME BACK: a timeout, a reset, or a body without a usable transaction
   * hash. The relay may have sent the claim; the caller must read the escrow before acting again. Never success.
   */
  | "claim-unknown"
  /** The funding transaction was sent, but no status-1 receipt with the expected OrderCreated proves the escrow. */
  | "funding-pending"
  /** The wait for the XMR to arrive expired: a separate code, because this is a state of the money, not a breakdown. */
  | "xmr-timeout"
  /**
   * XMR is on the address but BARRED by the transaction's `unlock_time` (issue #84): the funds cannot be spent
   * until a height or a date, which arrives in `params.until`. Distinct from `xmr-timeout` - money is there, and
   * the ready mark must not be signed under it.
   */
  | "xmr-locked"
  /** A synced witness node disagrees about the block or the transaction (issue #85). */
  | "xmr-nodes-disagree"
  /** Every witness node is unreachable, so nothing can be confirmed. */
  | "xmr-no-nodes"
  /** The amount that arrived is below the expected one. */
  | "xmr-underpaid"
  /** The view key or spend key does not belong to the address being watched. */
  | "xmr-address-mismatch"
  /** The ready deadline cannot fit the confirmations the arrival needs. */
  | "xmr-too-late"
  | "contract-reverted"
  | "insufficient-funds"
  /** A wallet/node reported a withdrawal fee above the SDK's ceiling; the transfer is refused. */
  | "sweep-fee-too-high"
  | "sweep-fee-unknown"
  /** The restore did not complete on the wallet's node, so signing would spend blind. */
  | "sweep-scan-incomplete"
  /** The sweep needed more than one transaction; a swap address is withdrawn in one. */
  | "sweep-split"
  /** The signed transaction's inputs differ from the verified unspent set. */
  | "sweep-inputs-changed"
  /** The signed transaction did not expose readable inputs, so the set cannot be checked. */
  | "sweep-inputs-unknown"
  | "sweep-relay-unknown"
  /** The maker declines to pay the claim gas; the refusal is shown before the deal (issue #78). */
  | "gas-refused-by-maker"
  /** The claim gas was ordered but the recipient's balance did not grow. */
  | "gas-not-arrived"
  /** Gas arrived, but below what a claim costs. */
  | "gas-too-little"
  /** A delivery receipt is malformed, or names a field/domain the verifier cannot read. */
  | "delivery-receipt-bad"
  /** A delivery receipt field differs from the facts the verifier was asked to bind. */
  | "delivery-receipt-field-mismatch"
  /** A delivery receipt signature is malformed or high-s. */
  | "delivery-receipt-bad-signature"
  /** A valid receipt signature came from a key the caller did not name. */
  | "delivery-receipt-signer-mismatch"
  /** A session subkey's public scope names another chain, factory or order than the receipt. */
  | "delivery-receipt-session-binding"
  | "unknown";

/**
 * An SDK refusal or breakdown, raised with a code and params and NO human-facing text: the wording is the
 * interface's. `message` is deliberately equal to `code`, so it reads cleanly in logs.
 */
export declare class SdkError extends Error {
  readonly code: ErrorCode;
  readonly params: Readonly<Record<string, unknown>>;
  constructor(code: ErrorCode, params?: Readonly<Record<string, unknown>>);
  toJSON(): { readonly code: ErrorCode; readonly params: Readonly<Record<string, unknown>> };
}

/** The step codes the SDK works with (`state.step`): the same list as the `StepCode` type. */
export declare const SDK_VERSION: string;
/** The minimum remaining lifetime of a quote when a swap starts, in seconds. */
export declare const LOCK_START_MARGIN_SEC: number;
/** The SDK's own preparation allowance for a buy quote, in addition to the start margin. */
export declare const START_PREP_SEC: number;
/** The default firm quote lifetime, in seconds. A node may override it; the SDK default stays authoritative. */
export declare const DEFAULT_ORDER_QUOTE_TTL_SEC: number;
export declare const STEP_CODES: readonly StepCode[];
/** The check codes a preflight verdict names (`checks[].code`): the same list as the `CheckCode` type. */
export declare const CHECK_CODES: readonly CheckCode[];
/** The error codes the SDK refuses with (`error.code`, `SdkError.code`): the same list as the `ErrorCode` type. */
export declare const ERROR_CODES: readonly ErrorCode[];

/** WHO CAN ACT on a refusal, and whether another attempt has a chance. */
export type ErrorSide = "caller" | "wallet" | "chain" | "provider" | "service" | "unknown";

export interface ErrorMeta {
  /** Whether another attempt has a chance. Not permission to retry a payment. */
  readonly retryable: boolean;
  readonly side: ErrorSide;
}

/** What each refusal means: the interface's advice, kept beside the vocabulary and checked by machine. */
export declare const ERROR_META: Readonly<Record<ErrorCode, ErrorMeta>>;

export declare const ERROR_SIDES: readonly ErrorSide[];

export declare function createNinsei(options: NinseiOptions): Ninsei;

// --- The maker's level set: the level walk the node and the client agree on ------------------------

/**
 * THE LEVEL WALK. A maker publishes a LEVEL SET - chunks of volume with their own prices - and both the node and
 * the client compute a firm price by WALKING it, before anything is signed. `levelsWalkSpec.mjs` is the ONE
 * implementation, taken from the package entry by the node rather than copied, and it is exported so a
 * consumer reaches the same price: the maker's set in, the walk's answer out.
 *
 * NUMBERS ARE INTEGERS, BigInt ONLY. XMR is in atomic units (1 XMR = 1e12); a price is in the asset's atomic units
 * per 1 WHOLE XMR. A refusal comes back as a NAMED `reason` token, never as an exception.
 */

/** One level: the NEXT chunk of volume, not a running total. Amounts are parsed with {@link toBigInt}. */
export interface Level {
  /** The chunk's volume in XMR atomic units. */
  readonly amount: bigint | number | string;
  /** The chunk's price in the asset's atomic units per 1 whole XMR. */
  readonly price: bigint | number | string;
}

/** The orientation of a set: `ask` - the best price is the LOWEST; `bid` - the HIGHEST. */
export type LevelOrientation = "ask" | "bid";

/** The side the taker is on: `buy` pays the asset, `sell` receives it. */
export type LevelRole = "buy" | "sell";

/**
 * A NAMED refusal over a level set (returned, not thrown). `index` is the guilty level in the ORIGINAL numbering.
 * `side-off` is not an error: an empty set means the side is disabled.
 */
export type LevelReason =
  | "levels-not-array"
  | "levels-bad-orientation"
  | "levels-bad-level"
  | "levels-not-integer"
  | "levels-not-positive"
  | "levels-not-best-first"
  | "levels-bad-role"
  | "levels-fee-beyond-budget"
  | "levels-exceed-side"
  | "levels-below-minimum"
  | "side-off";

/** The verdict on a level set: the side off, a valid set with its volume and full cost, or a named refusal. */
export type LevelVerdict =
  | { readonly ok: true; readonly enabled: false; readonly count: 0; readonly minAtomic: 0n; readonly totalAtomic: 0n }
  | {
      readonly ok: true;
      readonly enabled: true;
      readonly count: number;
      readonly minAtomic: bigint;
      readonly totalAtomic: bigint;
    }
  | { readonly ok: false; readonly reason: LevelReason; readonly index?: number };

/** A walk answer: how much XMR and how much asset, or a named refusal. */
export type LevelWalkResult =
  | { readonly ok: true; readonly role: LevelRole; readonly xmrAtomic: bigint; readonly assetWei: bigint }
  | { readonly ok: false; readonly reason: LevelReason; readonly role: LevelRole; readonly index?: number };

/** XMR atomic units per 1 whole XMR. */
export declare const XMR_ATOMIC_PER_ONE: bigint;

/** Parse an integer into BigInt. Fractional / NaN / garbage -> null (the caller names the refusal, it does not guess). */
export declare function toBigInt(value: bigint | number | string): bigint | null;

/** Check a set: the side off, the set valid, or a NAMED reason. Equal prices are allowed; a worse price is not. */
export declare function checkLevels(levels: readonly Level[], orientation?: LevelOrientation): LevelVerdict;

/**
 * DIRECTION 1 - "I give/take ASSET": how much XMR the asset buys or sells. The fee is ADDED for `buy` and
 * SUBTRACTED for `sell`.
 */
export declare function xmrForAsset(request: {
  readonly levels: readonly Level[];
  readonly role: LevelRole;
  readonly feeWei?: bigint | string;
  readonly assetWei: bigint | string;
  readonly orientation?: LevelOrientation;
}): LevelWalkResult;

/**
 * DIRECTION 2 - "I give/want XMR": how much asset the XMR costs. The fee is ADDED for `buy` and SUBTRACTED for
 * `sell`.
 */
export declare function assetForXmr(request: {
  readonly levels: readonly Level[];
  readonly role: LevelRole;
  readonly feeWei?: bigint | string;
  readonly xmrAtomic: bigint | string;
  readonly orientation?: LevelOrientation;
}): LevelWalkResult;
