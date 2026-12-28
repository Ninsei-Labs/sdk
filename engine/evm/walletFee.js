// THE WALLET FEE LIMIT: one SDK rule for every send that goes through a signing wallet.
//
// The wallet sizes gas itself and the person may change the fee in the wallet. The SDK still names the EIP-1559
// limits so a small base-fee rise between the request and the block does not reject the transaction: the limit is
// 2 x baseFee + tip (the same rule as claimMaxFeePerGasWei). The tip is eth_gasPrice - baseFee; MetaMask does not
// answer eth_maxPriorityFeePerGas, and a missing answer means tip 0, never a missing maxPriorityFeePerGas (a wallet
// fills a missing tip with the whole gas price).
//
// Reads are bounded by one deadline so a hanging provider cannot hold the send request. When the base fee cannot
// be read, or the network has no EIP-1559 base fee, no fee fields are sent and the wallet decides.
import { claimMaxFeePerGasWei } from "./claimGas.js";

export const WALLET_FEE_READ_TIMEOUT_MS = 2000;

const toBig = (value) => {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "bigint") return value >= 0n ? value : null;
  if (typeof value === "string" && /^0x[0-9a-fA-F]+$/.test(value)) {
    try {
      return BigInt(value);
    } catch {
      return null;
    }
  }
  if (typeof value === "string" && /^[0-9]+$/.test(value)) {
    try {
      return BigInt(value);
    } catch {
      return null;
    }
  }
  return null;
};

const hexQuantity = (value) => "0x" + value.toString(16);

// The transaction fee fields for a known base fee and gas price. The result is null when there is no positive base
// fee (no EIP-1559): the caller then leaves both fields out. A missing, invalid or non-positive tip is 0.
export function walletFeeFields({ baseFeeWei, gasPriceWei = null, minTipWei = 0n } = {}) {
  const baseFee = toBig(baseFeeWei);
  if (baseFee === null || baseFee <= 0n) return null;
  const gasPrice = toBig(gasPriceWei);
  const priorityFee = gasPrice !== null && gasPrice > baseFee ? gasPrice - baseFee : 0n;
  const maxFee = claimMaxFeePerGasWei({ baseFeeWei: baseFee, priorityFeeWei: priorityFee, minTipWei });
  if (maxFee === null) return null;
  const priority = maxFee - baseFee * 2n;
  return {
    maxFeePerGas: hexQuantity(maxFee),
    maxPriorityFeePerGas: hexQuantity(priority),
    maxFeePerGasWei: maxFee,
    maxPriorityFeePerGasWei: priority,
  };
}

const boundedRequest = async (request, deadline, method, params) => {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return null;
  let timer = null;
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), remaining);
    });
    const answer = await Promise.race([Promise.resolve().then(() => request(method, params)), timeout]);
    return answer === undefined ? null : answer;
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
};

// Read the current block's base fee and the provider's gas price, then build the fields. A failed or hanging base
// read gives null (no fields). A failed, hanging or absent gas price still gives the known base limit with tip 0.
export async function readWalletFeeFields({ request, timeoutMs = WALLET_FEE_READ_TIMEOUT_MS, minTipWei = 0n } = {}) {
  if (typeof request !== "function") return null;
  const budget = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
  if (!budget) return null;
  const deadline = Date.now() + budget;
  const latest = await boundedRequest(request, deadline, "eth_getBlockByNumber", ["latest", false]);
  if (!latest || typeof latest !== "object") return null;
  const baseFee = toBig(latest.baseFeePerGas);
  if (baseFee === null || baseFee <= 0n) return null;
  const gasPrice = await boundedRequest(request, deadline, "eth_gasPrice", []);
  return walletFeeFields({ baseFeeWei: baseFee, gasPriceWei: gasPrice, minTipWei });
}
