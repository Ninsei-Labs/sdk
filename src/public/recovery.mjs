// THE RECOVERY FILE AS IT TRAVELS: the envelope a wallet writes and a sweep page reads back.
//
// A sweep page opens a file the user was given earlier and has to prove it is the file this protocol wrote, take
// the keys out of it and start scanning from the right height. Those rules live in the engine next to this file;
// this entry only NAMES them, so the page does not keep a copy of them to stay in step with the package.

export {
  ENVELOPE_VERSION,
  FILE_MAGIC,
  PAYLOAD_VERSION,
  buildPayload,
  createRecoveryFile,
  decryptFile,
  encryptPayload,
  envelopeAad,
  isEncrypted,
  ALG_NONE,
  UNENCRYPTED_ENVELOPE_VERSION,
  recoveryFileName,
  scanStartHeight,
  validatePayload,
} from "../../engine/recovery/recoveryFile.js";

// ONE RECOVERY KEY FOR EVERY SWAP: the taker's key, its derivation, its file and the on-chain search.
export {
  RECOVERY_KEY_ALG,
  RECOVERY_KEY_DOMAIN_V2,
  RECOVERY_KEY_ENVELOPE_VERSION,
  RECOVERY_KEY_FILE_MAGIC,
  RECOVERY_KEY_ITER,
  RECOVERY_KEY_STORE,
  RECOVERY_KEY_VERSION,
  MAKER_VIEW_HALF_DOMAIN,
  RECOVERY_SUBKEY_DOMAIN,
  RECOVERY_SUBKEY_PURPOSES,
  RECOVERY_KEY_WORDS,
  createRecoveryKey,
  createRecoveryKeyFile,
  findSwaps,
  findOrderByEscrow,
  factoryEscrow,
  readEscrowEvents,
  readEscrowEventsByTopic,
  readEscrowHistory,
  recoverySearchStart,
  recoveryStartBlock,
  ESCROW_EVENT_TOPICS,
  fingerprintOf,
  importRecoveryKey,
  loadRecoveryKey,
  newRecoverySalt,
  openRecoveryKeyFile,
  recoveryBindingV2,
  recoverySubkey,
  recoverySaltOf,
  recoveryKeyFileName,
  recoveryKeyText,
  saveRecoveryKey,
  takerHalvesV2,
} from "../recovery-key.mjs";

// THE NETWORK BOUNDARY OF THE RECOVERY READ. The page owns its CORS-checked RPC list; this reader owns the range
// split, provider fallthrough and the block-receipts fallback. It is exported for a console tool or another client
// that needs the same "unknown, never empty" rule without copying the transport.
export {
  SETTLEMENT_LOG_TIMEOUT_MS,
  SETTLEMENT_LOG_WINDOW,
  createSettlementLogReader,
} from "../recovery-logs.mjs";
