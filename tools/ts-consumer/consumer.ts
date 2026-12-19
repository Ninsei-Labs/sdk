// A MINIMAL CONSUMER: the declarations must be usable, not only parseable.
//
// This file is type-checked with `tsc --noEmit` against the package's own `exports` map. It deliberately touches
// the root, the XMR subpath and the recovery subpath, and it assigns concrete values to the public interfaces.
import { createNinsei, type Ninsei, type NinseiOptions, type StartRequest, type SwapsApi } from "@ninsei-labs/sdk";
import { moneroFeeEstimate, type FeeEstimateOk, type FeeEstimateRefusal } from "@ninsei-labs/sdk/xmr";
import {
  deliveryReceiptTypedData,
  signDeliveryReceipt,
  verifyDeliveryReceipt,
  type DeliveryReceiptFacts,
  type DeliveryReceiptTypedData,
  type DeliveryReceiptVerification,
} from "@ninsei-labs/sdk/order";
import {
  createRecoveryKey,
  findSwaps,
  recoverySubkey,
  type RecoveryKey,
  type RecoverySubkey,
} from "@ninsei-labs/sdk/recovery";
import {
  evmWallet,
  localStorageAdapter,
  memoryAdapter,
  moneroWallet,
  moneroWalletAdapter,
  type EvmWalletOptions,
  type MoneroWalletAdapterOptions,
} from "@ninsei-labs/sdk/adapters";
import type { Eip1193Provider, OrderContextOptions, StorageAdapter, WalletAdapter } from "@ninsei-labs/sdk";

const options: NinseiOptions = {
  settlement: { chain: "arbitrum-sepolia" },
  xmrNetwork: "stagenet",
};
const WORDS = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const sdk: Ninsei = createNinsei(options);
const swaps: SwapsApi = sdk.swaps;

export async function startOne(request: StartRequest) {
  return swaps.start(request);
}

export async function fee(url: string): Promise<FeeEstimateOk | FeeEstimateRefusal> {
  return moneroFeeEstimate({ url });
}

export function recoveryKey(): RecoveryKey {
  return createRecoveryKey({ createdAt: "2026-10-26" });
}

export function orderSubkey(escrow: string): RecoverySubkey {
  return recoverySubkey({
    mnemonic: WORDS,
    purpose: "session",
    chainId: 421614,
    factory: "0x" + "dd".repeat(20),
    order: escrow,
  });
}

const provider: Eip1193Provider = { request: async () => null };
const walletOptions: EvmWalletOptions = { id: "typed-consumer" };
export const evm: WalletAdapter = evmWallet(provider, walletOptions);
export const browserStorage: StorageAdapter = localStorageAdapter("typed");
export const testStorage: StorageAdapter = memoryAdapter();
export const withdrawal = moneroWallet({ networkType: "stagenet", serverUri: "http://127.0.0.1:38081" });
const moneroOptions: MoneroWalletAdapterOptions = { network: null, serverUri: null };
export const monero: WalletAdapter = moneroWalletAdapter(moneroOptions);

// The optional bulk timestamp seam accepts a readonly block list and preserves named per-item failures.
export const findSwapsWithBulkTimes = (request: Parameters<typeof findSwaps>[0]) =>
  findSwaps({
    ...request,
    evmBlockTimes: async (blocks) => new Map(blocks.map((block) => [block, block === 0 ? 0 : new Error("unreadable")])),
  });

// The receipt's facts are text at the boundary; the typed data and verifier are part of the public order entry.
export function receipt(): DeliveryReceiptTypedData {
  const facts: DeliveryReceiptFacts = {
    chainId: 421614,
    factory: "0x" + "11".repeat(20),
    escrow: "0x" + "22".repeat(20),
    orderId: "oq_typed",
    txid: "0x" + "33".repeat(32),
    amountAtomic: "123456789012",
    blockHeight: "123456",
    nonce: "1",
  };
  return deliveryReceiptTypedData(facts);
}

export function verifyReceipt(typedData: DeliveryReceiptTypedData): DeliveryReceiptVerification {
  const signature: string = signDeliveryReceipt({ typedData, privateKey: "0x" + "11".repeat(32) });
  return verifyDeliveryReceipt({ typedData, signature });
}

// A firm bid can carry no chain role; the explicit v4 context is part of the public type.
const firmBidContext: OrderContextOptions = { side: "bid", xmrAmount: "1000000000000" };

export function verifyFirmBid(side: unknown, order: Readonly<Record<string, unknown>>) {
  return sdk.order.verifyCounterparty({
    side,
    order,
    contextOptions: firmBidContext,
  });
}
