// THE SDK ENTRY POINT. Assembles the facades and holds rules common to all: no DOM, no texts, no windows.
import { buildConfig, escrowOverrideOf } from "./config.mjs";
import { factoryCodesForChain, implementationCodesForChain } from "./factoryPolicy.mjs";
import { createQuotes } from "./quotes.mjs";
import { createPreflight } from "./preflight.mjs";
import { createRecovery } from "./recovery.mjs";
import { createSim } from "./sim.mjs";
import { createWallet } from "./wallet.mjs";
import { legFor } from "./legs/index.mjs";
import * as engine from "./engine.mjs";
import { createSwaps } from "./swaps.mjs";
// Order actions run on the facade through the same chain-read seam as the lock.
import { createActions } from "./actions.mjs";
import { contextOf, verifyCounterparty, jointAddress } from "./order.mjs";
// The order reads (state and deadlines) share that chain-read seam.
import * as orderFlow from "./swap-flow.mjs";
import { orderHistory, orderLookup, orderFunding } from "./order-read.mjs";
import { createSweep } from "./sweep.mjs";
import { SdkError, fail } from "./errors.mjs";
import { ERROR_CODES, ERROR_META, ERROR_SIDES, STEP_CODES, CHECK_CODES } from "./codes.mjs";

// A surface declared by the contract but answering with a code: that is more honest than returning an empty
// value that looks like data. The stage number is named so the interface understands what to expect
// (docs/integration.md, "Support matrix").
const normalizeOptions = (options) => {
  const o = options && typeof options === "object" ? options : {};
  const settlement = o.settlement && typeof o.settlement === "object" ? o.settlement : null;
  if (!settlement || typeof settlement.chain !== "string" || !settlement.chain) {
    fail("bad-input", { field: "settlement.chain" });
  }
  if (settlement.vm !== undefined && (typeof settlement.vm !== "string" || !settlement.vm)) {
    fail("bad-input", { field: "settlement.vm" });
  }
  const escrowOverride = escrowOverrideOf(settlement);
  if (typeof o.xmrNetwork !== "string" || !o.xmrNetwork) fail("bad-input", { field: "xmrNetwork" });
  const mode = o.mode === undefined ? "live" : o.mode;
  if (mode !== "live" && mode !== "sim") fail("bad-input", { field: "mode", known: ["live", "sim"] });
  if (o.storage !== undefined) {
    const s = o.storage;
    if (!(s && typeof s.get === "function" && typeof s.set === "function" && typeof s.remove === "function")) {
      fail("bad-input", { field: "storage" });
    }
  }
  if (o.fetch !== undefined && typeof o.fetch !== "function") fail("bad-input", { field: "fetch" });
  if (o.now !== undefined && typeof o.now !== "function") fail("bad-input", { field: "now" });
  // THE DIRECT-NODE OPTIONS ARE RETIRED, NOT SILENTLY IGNORED. A caller that still brings `apiBase`, `routes` or
  // `serverAuth` is asking for a surface this release no longer carries; ignoring the field would make the old
  // configuration look accepted while the request never happens.
  for (const retired of ["apiBase", "routes", "serverAuth"]) {
    if (o[retired] !== undefined) fail("bad-input", { field: retired, why: "retired" });
  }
  if (o.routing !== undefined) {
    const r = o.routing;
    if (!r || typeof r !== "object" || (r.prefer !== undefined && !Array.isArray(r.prefer)))
      fail("bad-input", { field: "routing" });
  }
  // PATHS AND ADDRESSES: only ADDRESSES remain configurable. The retired node routes are not part of the SDK any
  // more; `endpoints` is checked here and resolved in the configuration.
  if (o.endpoints !== undefined && (!o.endpoints || typeof o.endpoints !== "object" || Array.isArray(o.endpoints))) {
    fail("bad-input", { field: "endpoints" });
  }
  // THE WITNESS NODES FOR THE ARRIVAL CHECK: the list the interface or the user brings. A shape check only - the
  // meaning (defaults, per-network) is worked out when the configuration is built. An array replaces the list for
  // the chosen network, an object replaces per network, and `addNodes` appends (that is how a user adds their own).
  if (o.nodes !== undefined && !Array.isArray(o.nodes) && (!o.nodes || typeof o.nodes !== "object")) {
    fail("bad-input", { field: "nodes" });
  }
  if (o.addNodes !== undefined && !Array.isArray(o.addNodes)) fail("bad-input", { field: "addNodes" });
  // THE CHAIN-READ SEAM. By default the core reads the chain through the page's wallet (the engine's
  // readContract), and in Node there is no such wallet: a live run from Node was impossible because there was
  // nothing to read predict/status/fee with. From outside you can bring your own reader - a READ, not a node
  // substitution: the calls go to the network whose address the registry returned. The shape is the same as the
  // lock seam: ({to, data}) -> hex.
  if (o.evmCall !== undefined && typeof o.evmCall !== "function") fail("bad-input", { field: "evmCall" });
  // THE CODE-READ SEAM: ({address}) -> hex code, for the extcodehash check of the factory. Same
  // rule as evmCall - a read brought from outside, not a substitution of the chain.
  if (o.evmCode !== undefined && typeof o.evmCode !== "function") fail("bad-input", { field: "evmCode" });
  // THE LOG-READ SEAM: ({ address, topics, fromBlock, toBlock }) -> logs. Needed for the maker's
  // decline, which is the escrow's `Declined` EVENT - the escrow has no getter that names it, and `status()` reads
  // a decline and an ordinary refund the same way. By default the logs are read through the page's wallet, the
  // same provider the chain read uses. Same rule as evmCall: a READ of the escrow's own event, not a node
  // substitution.
  if (o.evmLogs !== undefined && typeof o.evmLogs !== "function") fail("bad-input", { field: "evmLogs" });
  // THE BLOCK-READ SEAM: the claim tip is checked against the chain's current base fee, and that is a block read,
  // not an `eth_call`. Same rule as evmCall - brought from outside, refused when it is not a function.
  if (o.evmBlock !== undefined && typeof o.evmBlock !== "function") fail("bad-input", { field: "evmBlock" });
  // THE INTERFACE'S ALLOW-LIST (POLICY, NOT PROOF): an array of provider addresses (or providerIds) OR a
  // predicate. It is NOT the check itself - that is `providerOf` on chain, taken from the quote - but the
  // interface's own decision about whom it trades with. A wrong shape is a typo, not a silent no-op.
  if (o.allowedProviders !== undefined && o.allowedProviders !== null) {
    const a = o.allowedProviders;
    if (!Array.isArray(a) && typeof a !== "function") fail("bad-input", { field: "allowedProviders" });
  }
  // THE INTERFACE'S FACTORY POLICY: an array of code hashes (extcodehash) the interface accepts.
  // Like allowedProviders - a POLICY list, not proof; empty/absent means "no policy".
  if (o.knownFactoryCodes !== undefined && o.knownFactoryCodes !== null && !Array.isArray(o.knownFactoryCodes)) {
    fail("bad-input", { field: "knownFactoryCodes" });
  }
  // THE INTERFACE'S ESCROW-IMPLEMENTATION POLICY: an array of code hashes of known implementations
  // of the escrow - the code every order's clone delegatecalls. The client checks the pair (implementation,
  // implementationCodeHash) the factory carries, exactly as the factory does at creation; this list pins WHICH
  // builds the interface accepts. Same rule as knownFactoryCodes: a POLICY list, empty/absent means "no policy"
  // (then the pair is still read and the code at the implementation's address must be non-empty).
  if (
    o.knownImplementationCodes !== undefined &&
    o.knownImplementationCodes !== null &&
    !Array.isArray(o.knownImplementationCodes)
  ) {
    fail("bad-input", { field: "knownImplementationCodes" });
  }
  // THE INTERFACE'S ADDRESS DENYLIST: policy, like allowedProviders - addresses the interface will not
  // trade to or from. An empty/absent list means "no check"; an entry that is not a string is a typo, not a silent
  // no-op. The SDK fetches nothing: the interface brings the list in.
  if (o.denylist !== undefined && o.denylist !== null) {
    if (!Array.isArray(o.denylist) || o.denylist.some((a) => typeof a !== "string"))
      fail("bad-input", { field: "denylist" });
  }
  // YOUR OWN SWAP RECORD - A CAPABILITY, NOT A REQUIREMENT. By default the core builds the record and the order
  // side itself (record.mjs + order.mjs) and uses that side both for the record and for the lock terms. The
  // function is for whoever wants to bring THEIR OWN side; it must be a function, otherwise it is a typo, not a
  // setting.
  if (o.createRecord !== undefined && typeof o.createRecord !== "function")
    fail("bad-input", { field: "createRecord" });
  // WATCHING THE MONERO ADDRESS: the rate and the timeout. They are checked here by shape, and their meaning is
  // worked out when the configuration is built (where the engine settings' defaults live).
  if (o.watch !== undefined) {
    const w = o.watch;
    if (!w || typeof w !== "object" || Array.isArray(w)) fail("bad-input", { field: "watch" });
    for (const name of ["pollMs", "timeoutMs"]) {
      if (w[name] !== undefined && !(Number.isFinite(Number(w[name])) && Number(w[name]) > 0))
        fail("bad-input", { field: "watch." + name });
    }
  }
  // THE CHUNKED PROOF WORK: the frame budget and progress callbacks for the DLEQ proof generation and verification.
  // The engine has safe defaults; a caller only tunes them when the device needs more turns.
  if (o.chunkOptions !== undefined && o.chunkOptions !== null) {
    const c = o.chunkOptions;
    if (!c || typeof c !== "object" || Array.isArray(c)) fail("bad-input", { field: "chunkOptions" });
    for (const name of ["yieldTo", "onPrepare", "onBit", "onProgress"]) {
      if (c[name] !== undefined && typeof c[name] !== "function") {
        fail("bad-input", { field: "chunkOptions." + name });
      }
    }
    for (const name of ["chunkBits", "prepareChunkBits", "verifyChunkBits"]) {
      if (c[name] !== undefined && !(Number.isSafeInteger(Number(c[name])) && Number(c[name]) > 0)) {
        fail("bad-input", { field: "chunkOptions." + name });
      }
    }
  }
  return {
    settlement: { chain: settlement.chain, vm: settlement.vm, escrow: escrowOverride },
    xmrNetwork: o.xmrNetwork,
    assetsBase: typeof o.assetsBase === "string" && o.assetsBase ? o.assetsBase : "/",
    mode,
    storage: o.storage || null,
    fetch: o.fetch || null,
    now: o.now || null,
    routing: o.routing || null,
    endpoints: o.endpoints || null,
    nodes: o.nodes === undefined ? null : o.nodes,
    addNodes: o.addNodes === undefined ? null : o.addNodes,
    evmCall: o.evmCall || null,
    evmCode: o.evmCode || null,
    evmLogs: o.evmLogs || null,
    evmBlock: o.evmBlock || null,
    allowedProviders: o.allowedProviders === undefined ? null : o.allowedProviders,
    knownFactoryCodes: o.knownFactoryCodes === undefined ? null : o.knownFactoryCodes,
    knownImplementationCodes: o.knownImplementationCodes === undefined ? null : o.knownImplementationCodes,
    denylist: o.denylist === undefined ? null : o.denylist,
    watch: o.watch || null,
    chunkOptions: o.chunkOptions || null,
    createRecord: o.createRecord || null,
  };
};

export function createNinsei(options) {
  const o = normalizeOptions(options);
  const config = buildConfig({
    settlement: o.settlement,
    xmrNetwork: o.xmrNetwork,
    assetsBase: o.assetsBase,
    mode: o.mode,
    routing: o.routing,
    endpoints: o.endpoints,
    watch: o.watch,
    nodes: o.nodes,
    addNodes: o.addNodes,
  });
  // The network pins reach the core. An explicit caller list wins.
  const knownFactoryCodes = factoryCodesForChain({
    chain: config.settlement.chain,
    knownFactoryCodes: o.knownFactoryCodes,
  });
  const knownImplementationCodes = implementationCodesForChain({
    chain: config.settlement.chain,
    knownImplementationCodes: o.knownImplementationCodes,
  });
  const leg = legFor(config.settlement.vm);
  const wallet = createWallet({ settlement: config.settlement.chain, leg });
  // The guards read the network as evmNetwork. Pass the same network under both names.
  const preflight = createPreflight({
    config: { ...config, evmNetwork: config.settlement.chain },
    wallet,
    limits: config.limits,
  });
  const sim = o.mode === "sim" ? createSim() : null;
  // The storage option becomes the core's storage. Without it the core uses web storage or memory.
  // One client, one store: each facade gets a store over its own adapter.
  const store = engine.store.createStore(o.storage || engine.store.storage());
  // THE CHAIN READ AND THE ALLOW-LIST GO INTO THE QUOTE CHECK: without the read the signature certifies itself,
  // so the same evmCall seam the lock and the actions use is handed to the quotes too.
  const providerAllowed = (() => {
    const a = o.allowedProviders;
    if (a === null || a === undefined) return null;
    if (typeof a === "function") return (provider) => a(provider) === true;
    const set = new Set(a.map((v) => String(v).toLowerCase()));
    return (provider) => set.has(String(provider).toLowerCase());
  })();
  // THE DENYLIST IS LOWER-CASED ONCE HERE, so the comparison rule (case-insensitive membership) lives in ONE
  // place and BOTH the quote check (`firmRelay`) and the lock check (`swaps.start`) use it. An empty list is
  // "no policy" (null), not an empty check.
  const denylist =
    Array.isArray(o.denylist) && o.denylist.length ? new Set(o.denylist.map((a) => String(a).toLowerCase())) : null;
  const quotes = createQuotes({
    config,
    now: o.now || (() => Date.now()),
    evmCall: o.evmCall || null,
    evmCode: o.evmCode || null,
    evmBlock: o.evmBlock || null,
    providerAllowed,
    knownFactoryCodes,
    knownImplementationCodes,
    denylist,
    fetchImpl: o.fetch || null,
    chunkOptions: o.chunkOptions || null,
  });
  // THE SAME CHAIN-READ SEAM AS THE LOCK AND THE CORE: checking the slots and signing must go one way, otherwise
  // part of the check goes past the wallet and part does not.
  const actions = createActions({ call: o.evmCall, block: o.evmBlock });
  // THE SAME CHAIN-READ SEAM FOR THE ORDER READS: state and deadlines must be read by the wallet that will sign,
  // not by a second provider. Without a caller reader the module keeps its engine default.
  const orderDeps = {
    ...(typeof o.evmCall === "function" ? { call: o.evmCall } : {}),
    ...(typeof o.evmBlock === "function" ? { block: o.evmBlock } : {}),
  };
  // THE LOG SEAM GOES WITH THE ORDER READS: the decline is read by the same caller-brought reader as the state,
  // for the same reason (the wallet that reads must be the wallet that signs), and it is the READER that is
  // substituted - the addresses and the topic stay the core's.
  const logDeps = typeof o.evmLogs === "function" ? { logs: o.evmLogs } : {};

  return Object.freeze({
    config,
    wallet,
    preflight,
    recovery: createRecovery(),

    // THE ORDER: checking the counterparty's side and the joint address. Both checks - BEFORE signing: after it
    // there is nothing to fix.
    // ORDER ACTIONS ON THE ESCROW: marking ready, claiming, refunding. Expectations (expect) are mandatory -
    // without them there is nothing to check against, and the signature does not go out.
    actions,
    order: {
      context: (terms, contextOptions = {}) => contextOf(terms, contextOptions),
      verifyCounterparty: (request) => verifyCounterparty(request),
      jointAddress: (request) => jointAddress(request),
      // THE ONE NATIVE AMOUNT OF A TOKEN-FUNDED ORDER. The escrow holds native coin, while a stablecoin quote
      // carries a different number in the token; this reads the quote's native figure. A quote without it is a
      // named refusal (`native-amount-unread`), never a rescale of the payment amount.
      escrowNativeWei: (request) => engine.evm.escrowNativeWei(request),
      // ORDER STATE FROM THE CHAIN (escrow slot 3): which of the four states the order is in. Read, not guessed
      // from logs - the very call the engine used to make from www/js/core/swap-flow.js.
      status: (escrow) => orderFlow.orderStatus(escrow, orderDeps),
      // ONE BLOCK: state, ready mark and both deadlines together with the block's identity.
      read: (escrow, deps = {}) => orderFlow.orderRead(escrow, { ...orderDeps, ...(deps || {}) }),
      // THE HISTORY AND THE LOOKUP read terms and settlement events from logs; funding is a verdict at one finality.
      history: (request = {}) =>
        orderHistory({
          ...request,
          evmLogs: typeof request.evmLogs === "function" ? request.evmLogs : o.evmLogs || undefined,
          evmBlock: typeof request.evmBlock === "function" ? request.evmBlock : o.evmBlock || undefined,
        }),
      lookup: (escrow, request = {}) =>
        orderLookup(escrow, {
          ...request,
          evmLogs: typeof request.evmLogs === "function" ? request.evmLogs : o.evmLogs || undefined,
          evmBlock: typeof request.evmBlock === "function" ? request.evmBlock : o.evmBlock || undefined,
        }),
      funding: (request = {}) =>
        orderFunding({
          ...request,
          network: request.network || config.settlement.chain,
          call: typeof request.call === "function" ? request.call : o.evmCall || undefined,
          block: typeof request.block === "function" ? request.block : o.evmBlock || undefined,
        }),
      // THE ORDER DEADLINES (t1, readyBy, termsHash) from the chain: the screen needs them to say whether the
      // person is in the dead zone.
      deadlines: (escrow) => orderFlow.orderDeadlines(escrow, orderDeps),
      // THE MAKER'S DECLINE, READ FROM THE ESCROW: the `Declined` event, which is the on-chain fact
      // that tells a decline apart from an ordinary refund. The answer carries the state and the node's own token
      // and NOTHING ELSE - no reason, no category, no provider. `checked: false` means the chain was not read,
      // which is NOT the same as "the escrow did not decline".
      decline: (escrow, deps = {}) => orderFlow.orderDecline(escrow, { ...logDeps, ...(deps || {}) }),
    },
    sim,
    quotes: {
      // THE ONLY QUOTE PATH: one recovery key in, a signed orderQuote and the maker's view half out.
      firmRelay: (request) => quotes.firmRelay(request),
      // The deadlines for one signed firm window, by market, side and Monero network on the chain's clock.
      firmRequest: (request) => quotes.firmRequest(request),
    },
    // READING STATE WORKS, STARTING IS NAMED HONESTLY: list/get raise swaps from storage after a page reload;
    // start holds the step order and runs into the step that creates the record (stage 2).
    // THE MODE AND THE MONERO NETWORK GO INTO THE SWAP START: in the sandbox the counterparty's side is built by
    // a stand-in, on a live chain - only from the quote (a stand-in there would mean money against a
    // non-existent side), and the network is needed to build the shared Monero address.
    // The chain reader goes into the swap start. It checks the escrow address, the order state and the fee before
    // signing. The Monero watch uses the same seam; there is no backend watcher.
    swaps: createSwaps({
      preflight,
      mode: o.mode,
      xmrNetwork: o.xmrNetwork,
      call: o.evmCall,
      fetchImpl: o.fetch || null,
      now: o.now || null,
      evmBlock: o.evmBlock || null,
      store,
      // THE LOG SEAM FOR THE DECLINE CHECK: the watch asks the escrow for its `Declined` event on every tick, so
      // a declined order stops the wait at once instead of running to `xmr-timeout`.
      logs: o.evmLogs || null,
      config,
      denylist,
      watch: o.watch,
      chunkOptions: o.chunkOptions || null,
      // THE RECORD IS BUILT HERE ITSELF, and one brought from outside is only the caller's preference.
      createRecord: o.createRecord,
    }),
    // XMR WITHDRAWAL: parsing the file and requesting data work; the withdrawal itself is named (the Monero
    // wallet as an adapter).
    sweep: createSweep({ call: o.evmCall, fetchImpl: o.fetch || null, chunkOptions: o.chunkOptions || null }),
  });
}

export { SdkError, ERROR_CODES, ERROR_META, ERROR_SIDES, STEP_CODES, CHECK_CODES };
export { SDK_VERSION } from "./version.mjs";
// THE FIRM-WINDOW SELECTOR IS PUBLIC: a price listing needs the same market/side/network rule before a wallet is
// connected, not only through `quotes.firmRequest` on an assembled client.
export { firmWindowFor } from "./firmRequest.mjs";
// THE SEND LEAD IS PUBLIC. A caller that shows "send by" must use the same node-signed boundary the send gate
// enforces; keeping a local lead makes the displayed deadline disagree with the SDK. `startSell` returns and stores
// the signed `readyWindow`, so this function can be applied before the sale and from a resumed record.
export { readyLateSec } from "./readyWindow.mjs";
// THE QUOTE LIFETIME AND THE START MARGIN ARE ONE PUBLIC DEFAULT. A node imports the lifetime, so its signed quote
// cannot be shorter than the margin the SDK enforces before it opens the wallet.
export { LOCK_START_MARGIN_SEC, START_PREP_SEC, DEFAULT_ORDER_QUOTE_TTL_SEC } from "./quotePolicy.mjs";

// THE LEVEL WALK IS ON THE PACKAGE SURFACE. A maker publishes a level set (chunks of volume with their own prices)
// and both the node and the client compute a firm price by WALKING it - the client must reach the SAME price before
// signing. `levelsWalkSpec.mjs` is the ONE implementation, which the node takes from the package entry rather than
// copying, and it is exported so a consumer can run the same walk: the set in, the answer out. Answers are values
// with a `reason` token on refusal, never exceptions.
export { checkLevels, xmrForAsset, assetForXmr, toBigInt, XMR_ATOMIC_PER_ONE } from "./levelsWalkSpec.mjs";

// ONE PURE DECISION FOR EVERY SWAP ACTION. The site, the recovery page and the signing paths ask this function
// instead of each carrying its own clock, margin or ready-mark rule. It receives the escrow cut, the arrival read and
// both times as data, so the answer is reproducible and does not depend on when a screen happened to render.
export { actionDecision, ACTION_DECISION_DEFAULTS } from "./action-decision.mjs";
