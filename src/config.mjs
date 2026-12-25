// SDK CONFIGURATION: networks, tokens, thresholds - the engine's data, not the interface's constants.
//
// THE SETTLEMENT NETWORK IS NAMED BY THE PAIR "network + virtual machine": vm already lives in the engine's
// network registry (`vm: "evm" | "bitcoin" | "solana" | "tron"`), and the SDK does not invent it anew. If there
// is no leg driver for a vm, the call does not "quietly assume EVM" - it answers with a code naming what is
// already supported: so adding Tron or Solana will not require edits in the quotes, the Monero leg and the state
// machine.
import * as engine from "./engine.mjs";
import { CHECK_CODES, ERROR_CODES, STEP_CODES } from "./codes.mjs";
import { fail } from "./errors.mjs";
import { implementedVms, legFor, profileOfChain } from "./legs/index.mjs";
import { routeProviders } from "./legs/evm.mjs";

// TOKENS ARE TAKEN BY AN ENGINE FUNCTION, NOT FROM A NETWORK FIELD: `tokensOf` returns the native coin first,
// followed by the declared tokens - exactly the list the interface should show. The identifier is the lowercase
// symbol ("usdc"), the same one used in quotes and in API paths.
// TOKENS ARE TAKEN BY NETWORK IDENTIFIER AND WITHOUT A SILENT DEFAULT.
//
// The engine's `tokensOf` looks the network up by slug (`chainById`), and when it does not find it, it SILENTLY
// returns the default network (`DEFAULT_CHAIN`). For the interface that makes sense: showing the default network
// is better than showing emptiness. The core must not do that. A call `tokensOf(chain.chainId)` once stood here -
// a NUMBER where a slug is expected: the network was never found, and the answer was assigned the tokens of
// ANOTHER network, while the `id` field held the correct network identifier. The error was invisible: the list
// looked plausible on an unknown network too.
//
// So the network is looked up by number honestly, absence is a refusal, and additionally it is VERIFIED that the
// list belongs to exactly this network: if the engine ever substitutes the default network again, this will show
// up here, not in a swap that went to the wrong network.
const tokensOfNetwork = (chainId) => {
  const network = typeof engine.config.chainByChainId === "function" ? engine.config.chainByChainId(chainId) : null;
  if (!network) fail("bad-input", { field: "chain.chainId", unknown: chainId, why: "no-network-with-this-chainId" });
  const got = engine.config.tokensOf(network.id);
  const own = [network.native, ...(network.tokens || [])].filter(Boolean);
  const asId = (t) => String(t.symbol).toLowerCase();
  if (got.map(asId).join("|") !== own.map(asId).join("|")) {
    fail("bad-input", { field: "chain.tokens", unknown: chainId, why: "tokens-belong-to-another-network" });
  }
  return got;
};

const chainConfig = (chain) => ({
  id: chain.id,
  name: chain.name,
  vm: chain.vm || null,
  // WHAT THIS SETTLEMENT SIDE LOOKS LIKE: address format, contract/program/UTXO and ref kind. It is metadata and
  // does not claim a driver exists; `implementedVms` and `legFor` decide that. Finality belongs to a chain.
  settlementProfile: profileOfChain(chain.id),
  chainId: chain.chainId,
  nativeSymbol: chain.native && chain.native.symbol ? chain.native.symbol : null,
  tokens: tokensOfNetwork(chain.chainId).map((t) => ({
    id: String(t.symbol).toLowerCase(),
    symbol: String(t.symbol),
    address: t.address || null,
    decimals: Number(t.decimals),
  })),
  dex: chain.dex ? { routes: chain.dex.routes || [] } : null,
  // THE ESCROW'S BIRTH HEIGHT, when the network has an escrow. A caller can hand it to findSwaps instead of
  // inventing a start block or asking from genesis, which public RPCs refuse.
  //
  // THE VAULT AND THE IMPLEMENTATION PIN TRAVEL WITH THE NETWORK, not only with the deployment record. `quotes`
  // refuses an answer whose `cashier` is not this network's vault, and the funding path fills the order terms
  // from the same projection. A projection that drops the field leaves a client built from a network NAME with
  // no vault at all, so every relay quote ends as `no-pinned-cashier` - a defect in the profile, not in the
  // answer. Nothing else fills these fields: the projection is the one place both facades read.
  escrow: chain.escrow
    ? {
        address: chain.escrow.address || null,
        mode: chain.escrow.mode || null,
        registry: chain.escrow.registry || null,
        cashier: chain.escrow.cashier || null,
        implementationCodeHash: chain.escrow.implementationCodeHash || null,
        deploymentBlock: Number.isSafeInteger(chain.escrow.deploymentBlock) ? chain.escrow.deploymentBlock : null,
      }
    : null,
});

// --- ADDRESSES AND PATHS THAT ARE SUPPLIED FROM OUTSIDE ------------------------------------
//
// The default is OUR service and our explorers: everything the engine already knows. Options can name others:
// your own API, your own node, a third-party explorer, a different set of paths. This matters to whoever runs
// the swap for themselves, not to whoever uses it, so it lives in options, not in the interface.
//
// A RULE THAT IS NOT UP FOR DISCUSSION: ADDRESSES are configurable, not CHECKS. Your own API, your own node,
// your own explorer - fine. But the pre-signature guards (the price is not market, the amount is covered, the
// token allowance, the deadlines from the chain) stay enabled under any configuration: otherwise "maximum
// configurability" would become a way to switch the checks off with a single field, which is exactly what the
// core exists to prevent.
//
// THE SDK TALKS TO A MAKER THROUGH A RELAY AND READS THE CHAIN THROUGH THE SEAMS THE CALLER BRINGS. It does not
// carry a client for the old node's HTTP surface: those routes were retired, and a client that still names them
// would silently make every request against a service that no longer exists.

// THE MONERO NODES THE ARRIVAL IS CHECKED AGAINST. Defaults are the list verified on 2026-12-25:
// mainnet - three public nodes of named operators; stagenet - our node and the one independent public node.
// `ready` opens only when two nodes of DIFFERENT operators agree on the block (see sdk/src/xmr-arrival.mjs), so
// the list is a list of WITNESSES, not of equal endpoints. A browser node must also answer CORS and the routes
// the SDK calls; run `pnpm run check:public-nodes -- --live` to re-check the defaults.
//
// OVERRIDABLE BY THE INTERFACE AND THE USER: `options.nodes` replaces the list (an array for the chosen network,
// or an object keyed by network) and `options.addNodes` appends to the defaults (that is how a user adds their
// own node). The checks themselves are not configurable - only the addresses.
export const DEFAULT_XMR_NODES = Object.freeze({
  mainnet: [
    // A later change adds an operator only when it says who it is and its node passes `check:public-nodes --live`.
    { url: "https://xmr-node.cakewallet.com:18081", operator: "Cake Wallet" },
    { url: "https://xmr.cryptostorm.is", operator: "cryptostorm" },
    { url: "https://xmr.triplebit.org", operator: "Triplebit" },
  ],
  stagenet: [
    { url: "https://xmr-stagenet.ninsei.finance", operator: "Ninsei" },
    { url: "https://stagenet.xmr.kernal.eu:38089", operator: "kernal.eu" },
  ],
  // TESTNET AND REGTEST HAVE NO PUBLIC NODES OF OURS. The network is accepted, and the map is present but empty:
  // a caller can name its own list through `nodes` or `addNodes`; an empty list is not a typo and not a fallback to
  // stagenet. Without this key, even a valid testnet node list was refused as `unknown`.
  testnet: [],
  fakechain: [],
});

const nodeEntryOk = (raw) =>
  (typeof raw === "string" && raw) || (raw && typeof raw === "object" && typeof raw.url === "string" && raw.url);
const nodesArrayOk = (a) => Array.isArray(a) && a.every(nodeEntryOk);

// The resolved node map: the defaults, then the overrides. An unknown network key is a typo, not a silent no-op.
const nodesOf = (options, selected) => {
  const custom = options && options.nodes;
  const extra = options && options.addNodes;
  const out = {
    mainnet: [...DEFAULT_XMR_NODES.mainnet],
    stagenet: [...DEFAULT_XMR_NODES.stagenet],
    testnet: [...DEFAULT_XMR_NODES.testnet],
    fakechain: [...DEFAULT_XMR_NODES.fakechain],
  };
  if (custom !== undefined && custom !== null) {
    if (nodesArrayOk(custom)) {
      if (!(selected in out)) fail("bad-input", { field: "nodes", network: selected });
      out[selected] = [...custom];
    } else if (custom && typeof custom === "object" && !Array.isArray(custom)) {
      for (const name of Object.keys(custom)) {
        if (!(name in out)) fail("bad-input", { field: "nodes", unknown: name, known: Object.keys(out) });
        if (!nodesArrayOk(custom[name])) fail("bad-input", { field: "nodes." + name });
        out[name] = [...custom[name]];
      }
    } else fail("bad-input", { field: "nodes" });
  }
  if (extra !== undefined && extra !== null) {
    if (!nodesArrayOk(extra)) fail("bad-input", { field: "addNodes" });
    if (!(selected in out)) fail("bad-input", { field: "addNodes", network: selected });
    out[selected] = [...out[selected], ...extra];
  }
  return out;
};

// THE POLL RATE AND TIMEOUT FOR WATCHING THE MONERO ADDRESS. The defaults come from the engine's settings, not
// from numbers in the code: the rate is the same as the page's and the timeout is blockTimeReal x confirmTarget,
// so the wait is never declared expired before the target's confirmations can gather. Both are overridable by
// the `watch` option.
const positive = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
const watchOf = (options) => {
  const w = (options && options.watch) || {};
  const pollMs =
    w.pollMs === undefined ? positive(engine.config.API && engine.config.API.pollMs) || 5000 : Number(w.pollMs);
  if (!Number.isFinite(pollMs) || pollMs <= 0) fail("bad-input", { field: "watch.pollMs" });
  const monero = engine.config.MONERO || {};
  const fallback = (positive(monero.blockTimeReal) || 120000) * (positive(monero.confirmTarget) || 10);
  const timeoutMs = w.timeoutMs === undefined ? fallback : Number(w.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) fail("bad-input", { field: "watch.timeoutMs" });
  return { pollMs, timeoutMs };
};

const endpointsOf = (raw, options) => {
  const e = (options && options.endpoints) || {};
  const explorer = e.explorer || {};
  const rpc = e.rpc || {};
  const text = (v) => (typeof v === "string" && v ? v : null);
  return {
    explorer: {
      evmTx: text(explorer.evmTx) || text(raw.explorerTx),
      evmAddr: text(explorer.evmAddr) || text(raw.explorerAddr),
      evmName: text(explorer.evmName) || text(raw.explorerName),
      // The engine builds the Monero explorer from the swap's network; here you can supply your own template with `{tx}`.
      xmrTx: text(explorer.xmrTx),
    },
    rpc: {
      // The EVM node: for the engine it serves as a parameter for wallet_addEthereumChain, for the core as the
      // read address if the leg driver talks to it itself. Overriding is allowed, but the network and the
      // contract addresses must change together: changing the node without the network produces refusals that
      // look like a code error (that is why chainId is checked separately and that check is not configurable).
      evm: text(rpc.evm) || text(raw.rpcUrl),
      monero: text(rpc.monero),
    },
  };
};

export function escrowOverrideOf(settlement) {
  const raw = settlement && settlement.escrow;
  if (raw === undefined || raw === null) return null;
  if (!settlement || settlement.chain !== "local-anvil") {
    fail("bad-input", { field: "settlement.escrow", why: "only-local-anvil" });
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("bad-input", { field: "settlement.escrow" });
  const address = String(raw.address || "");
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    fail("bad-input", { field: "settlement.escrow.address" });
  }
  const text = (field) => {
    if (raw[field] === undefined || raw[field] === null) return null;
    if (typeof raw[field] !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(raw[field])) {
      fail("bad-input", { field: "settlement.escrow." + field });
    }
    return raw[field];
  };
  if (raw.implementationCodeHash !== undefined && raw.implementationCodeHash !== null) {
    if (typeof raw.implementationCodeHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(raw.implementationCodeHash)) {
      fail("bad-input", { field: "settlement.escrow.implementationCodeHash" });
    }
  }
  if (
    raw.deploymentBlock !== undefined &&
    raw.deploymentBlock !== null &&
    (typeof raw.deploymentBlock !== "number" || !Number.isSafeInteger(raw.deploymentBlock) || raw.deploymentBlock < 0)
  ) {
    fail("bad-input", { field: "settlement.escrow.deploymentBlock" });
  }
  return {
    address,
    cashier: text("cashier"),
    registry: text("registry"),
    implementationCodeHash: raw.implementationCodeHash === undefined ? null : raw.implementationCodeHash,
    deploymentBlock: raw.deploymentBlock === undefined || raw.deploymentBlock === null ? null : raw.deploymentBlock,
  };
}

export function buildConfig(options) {
  const chains = engine.config.CHAINS.map(chainConfig);
  const chosen = chains.find((c) => c.id === options.settlement.chain) || null;
  if (!chosen) fail("bad-input", { field: "settlement.chain", known: chains.map((c) => c.id) });
  // A LOCAL CHAIN'S ADDRESSES ARE CREATED, NOT CONSTANT. The caller may hand the deployment that its own anvil
  // just produced; the address, cashier and implementation pin then travel with the network into quotes, funding and
  // the arrival read. The override is deliberately local-anvil only: a public network's pins stay reviewed data.
  const override = escrowOverrideOf(options.settlement);
  if (override) {
    chosen.escrow = { ...(chosen.escrow || {}), ...override };
  }
  const rawChain = engine.config.CHAINS.find((c) => c.id === options.settlement.chain) || {};
  const watch = watchOf(options);
  const endpoints = endpointsOf(rawChain, options);
  const nodes = nodesOf(options, options.xmrNetwork);
  const vm = options.settlement.vm || chosen.vm;
  if (!vm) fail("bad-input", { field: "settlement.vm" });
  if (vm !== chosen.vm) fail("bad-input", { field: "settlement.vm", chain: chosen.id, vm: chosen.vm, got: vm });
  const leg = legFor(vm);
  if (!leg) fail("not-implemented", { surface: "settlement.vm", vm, implemented: implementedVms() });

  // ROUTE PROVIDERS: our declared routes today, an external aggregator when it arrives. The choice comes through
  // options and is checked against the registry: an unknown provider is a typo, not "we'll try and see".
  // One beating another is decided by an explicit order, not by response speed: otherwise the price would change
  // based on who made it over the network first.
  const known = routeProviders();
  const prefer =
    Array.isArray(options.routing && options.routing.prefer) && options.routing.prefer.length
      ? options.routing.prefer.map((id) => String(id))
      : known.filter((id) => id === "declared");
  for (const id of prefer) {
    if (!known.includes(id)) fail("bad-input", { field: "routing.prefer", unknown: id, known });
  }

  // MONERO NETWORKS THE CORE KNOWS. The engine's registry declares only the ones the demo is configured for
  // (XMR_NETWORKS). But the SDK contract (index.d.ts, xmrNetwork) names the STANDARD ones - mainnet/stagenet/
  // testnet - and that is not about the demo: the withdrawal page takes the network FROM THE NODE, and on a
  // production network its network is mainnet, not a typo.
  // REGTEST JOINS THEM BY ITS OFFICIAL NAME. monerod in regtest mode reports its network as `fakechain`, and the
  // withdrawal page builds the facade from the network the node hands it - so the CI contour (a regtest node)
  // hands out `fakechain`. Without that name the core refuses its OWN recovery file and the withdrawal never
  // starts. This is a KNOWN name, not a wildcard: anything else is still a refusal with the known list below.
  const STANDARD_XMR_NETWORKS = ["mainnet", "stagenet", "testnet", "fakechain"];
  const xmrNetworks = [...new Set([...Object.values(engine.config.XMR_NETWORKS || {}), ...STANDARD_XMR_NETWORKS])];
  if (!xmrNetworks.includes(options.xmrNetwork)) {
    fail("bad-input", { field: "xmrNetwork", known: xmrNetworks });
  }
  const guards = engine.config.SIGNING_GUARDS || {};
  return {
    settlement: { chain: chosen, vm },
    chains,
    xmrNetworks,
    assetsBase: options.assetsBase,
    mode: options.mode,
    limits: {
      // SIZE LIMITS COME WITH THE LIVE QUOTE, NOT FROM A FILE: the provider node declares them, and different
      // nodes have different ones. While there is no quote, the honest value is null, not an invented number.
      minAmount: null,
      maxAmount: null,
      stepAmount: null,
      xmrConfirmTarget: engine.config.MONERO.confirmTarget ?? null,
      // WATCH POLLING: the values above (engine settings or the `watch` option).
      watchPollMs: watch.pollMs,
      watchTimeoutMs: watch.timeoutMs,
      // HOW MANY CONFIRMATIONS BEFORE `ready` - a NUMBER IN THE CONFIGURATION so it changes in one place. The
      // default is the engine's target (10 blocks ~ 20 minutes at 2-minute blocks, the owner's decision). The
      // confirmation window must fit before the ready deadline, or a hopeless trade would start - see
      // xmr-arrival.mjs (assertTimeForConfirmations) and SIGNING_GUARDS.minReadyLeadSec under www/js.
      xmrConfirmations: engine.config.MONERO.confirmTarget ?? 10,
      xmrBlockTimeSec: Math.round((engine.config.MONERO.blockTimeReal ?? 120000) / 1000),
      readyLeadWarnSec: guards.readyLeadWarnSec ?? null,
    },
    routing: { providers: known, prefer },
    // NAMED ADDRESSES: `endpoints` carries the already-resolved values (the default from the registry, the
    // override from the options).
    endpoints,
    // THE NODES THE XMR ARRIVAL IS CHECKED AGAINST - by network, with the defaults from the verified list and any
    // overrides the caller (or the user) brought. `nodesFor` is the pick for one network.
    xmrNodes: nodes,
    nodesFor: (network) => (nodes && nodes[network] ? nodes[network] : []),
    codes: { steps: STEP_CODES, checks: CHECK_CODES, errors: ERROR_CODES },
  };
}
