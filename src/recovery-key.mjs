// ONE RECOVERY KEY FOR EVERY SWAP: THE TAKER'S KEY, ITS HALVES, ITS FILE, AND THE SEARCH.
//
// One BIP39 key, made once and saved once, is the only source of the taker's halves. The spend and view halves
// for an order come from halfFromSeed with a v2 binding that names the chain, role, public order salt and
// factory; a different factory or role therefore produces different halves, and recovery reads the factory the
// order names.
//
// THE KEY NEVER LEAVES THE CLIENT. The search sends an address and the OrderCreated topic to a log reader; it
// never sends the words, the seed, a half or a commitment.

import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { createHalves } from "../engine/atomic/halves.js";
import { halfCommitmentHex } from "../engine/atomic/orderHalfCommit.js";
import { RECOVERY_SUBKEY_DOMAIN, RECOVERY_SUBKEY_PURPOSES, recoverySubkeyBinding } from "./recovery-subkey.mjs";
export { RECOVERY_SUBKEY_DOMAIN, RECOVERY_SUBKEY_PURPOSES };
import { ORDER_CREATED_TOPIC, ORDER_CREATED_TOPICS } from "../engine/evm/factory.js";
import { ORDER_TERMS_TOPIC } from "../engine/evm/escrow.js";
import { SdkError } from "./errors.mjs";
import { probeMoneroNode } from "./probes.mjs";
import { heightAtOrBefore, secondsOf } from "./monero-height.mjs";
import { statusRefusal } from "../engine/monero/answerStatus.js";
import { ed25519, keccak256, randomBytes, secp256k1 } from "./primitives.mjs";

const halves = createHalves({ ed25519, secp256k1, keccak256, randomBytes });

/** A BIP39 mnemonic with 128 bits of entropy: twelve words. */
export const RECOVERY_KEY_VERSION = 1;
export const RECOVERY_KEY_WORDS = 12;
export const RECOVERY_KEY_STORE = "ninsei.recovery.key.v1";
export const RECOVERY_KEY_FILE_MAGIC = "NINSEI RECOVERY KEY";
// ONE DERIVATION: the binding names the fresh order salt, the factory and the role, so two orders cannot share a
// taker half even when the words are restored elsewhere. The salt is already public in `OrderCreated`; recovery
// reads it back instead of reserving a number.
export const RECOVERY_KEY_DOMAIN_V2 = "ninsei-taker-v2";
// The counterparty's view half is derived from the SAME ONE KEY, in a domain of its own. The taker sends this
// number to the maker (the node), which uses it as its own view half; the taker keeps it, so the joint view key
// can be rebuilt from the twelve words without any server.
export const MAKER_VIEW_HALF_DOMAIN = "ninsei-maker-view-v1";
export const RECOVERY_KEY_ENVELOPE_VERSION = 1;
export const RECOVERY_KEY_ALG = "AES-GCM-256/PBKDF2-SHA256";
export const RECOVERY_KEY_ITER = 600000;
const ITER_MIN = 600000;
const ITER_MAX = 6000000;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const te = new TextEncoder();
const td = new TextDecoder();

const hex32 = (value) => "0x" + BigInt(value).toString(16).padStart(64, "0");
const pad32 = (value) => "0x" + String(value).toLowerCase().replace(/^0x/, "").padStart(64, "0");
const b64 = (bytes) => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
};
const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

const bad = (field, why = null) => new SdkError("bad-input", why ? { field, why } : { field });
const failed = (stage) => new SdkError("recovery-failed", { stage });

function normalizeWords(value) {
  if (typeof value !== "string") throw bad("mnemonic");
  const mnemonic = value.trim().toLowerCase().replace(/\s+/g, " ");
  if (!mnemonic || mnemonic.split(" ").length !== RECOVERY_KEY_WORDS) throw bad("mnemonic");
  if (!validateMnemonic(mnemonic, wordlist)) throw bad("mnemonic");
  return mnemonic;
}

function createdAtOf(value) {
  const date = value instanceof Date ? value : value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) throw bad("createdAt");
  return date.toISOString();
}

/** A new 12-word key. The caller stores it; this function keeps nothing. */
export function createRecoveryKey({ createdAt } = {}) {
  const mnemonic = generateMnemonic(wordlist, 128);
  return recoveryKeyOf(mnemonic, createdAt);
}

/** A key imported from words. Validation happens here, once. */
export function importRecoveryKey(mnemonic, { createdAt } = {}) {
  return recoveryKeyOf(mnemonic, createdAt);
}

function recoveryKeyOf(mnemonic, createdAt) {
  const words = normalizeWords(mnemonic);
  return {
    version: RECOVERY_KEY_VERSION,
    mnemonic: words,
    fingerprint: fingerprintOf(words),
    createdAt: createdAtOf(createdAt),
  };
}

/** The first four hex characters of the key's hash: a name a person can compare, not a secret. */
export function fingerprintOf(mnemonic) {
  const words = typeof mnemonic === "string" ? mnemonic.trim().toLowerCase().replace(/\s+/g, " ") : "";
  if (!words) throw bad("mnemonic");
  return Array.from(keccak256(te.encode(words)), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 4);
}

function seedOf(mnemonic) {
  // BIP39 defines the seed; no wallet password is used here. A wallet password is a DIFFERENT feature and would
  // silently produce different halves.
  return mnemonicToSeedSync(normalizeWords(mnemonic));
}

function numberField(value, field) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw bad(field);
  return n;
}

// THE SAME KEY, A PUBLIC PER-ORDER SALT. The factory and role are in the binding, so the same words, chain and
// salt at another factory produce another half. `role` is fixed for the taker's side; the maker's view half is
// separated by its own domain. Salt is the `salt` word from `OrderCreated`, never a secret.
export function recoveryBindingV2({ chainId, factory, role = "taker", salt } = {}) {
  if (typeof factory !== "string" || !ADDRESS_RE.test(factory)) throw bad("factory");
  if (typeof role !== "string" || !/^[a-z0-9-]{1,32}$/.test(role)) throw bad("role");
  return `${RECOVERY_KEY_DOMAIN_V2}|${numberField(chainId, "chainId")}|${factory.toLowerCase()}|${role}|${recoverySaltOf(salt)}`;
}

export function takerHalvesV2({ mnemonic, chainId, factory, role = "taker", salt } = {}) {
  const normalized = recoverySaltOf(salt);
  const binding = recoveryBindingV2({ chainId, factory, role, salt: normalized });
  return {
    ...halvesFromBinding(seedOf(mnemonic), binding),
    derivation: "salt-v2",
    factory: factory.toLowerCase(),
    role,
    salt: normalized,
  };
}

/**
 * A key derived from the one recovery root for a purpose and a public order scope. The same words and the same
 * scope reproduce the same key; another purpose, chain, factory, order or role reproduces a different one.
 *
 * `order` is the public escrow/order identifier, never a secret. The returned `key` is secret: keep it in client
 * memory or a local store, never in a URL, referrer, log or request body. A shareable order link carries `order`
 * only.
 */
export function recoverySubkey({ mnemonic, purpose, chainId, factory, order, role = "taker" } = {}) {
  const binding = recoverySubkeyBinding({ purpose, chainId, factory, order, role });
  const bytes = halves.subkeyFromSeed(seedOf(mnemonic), binding);
  return {
    purpose,
    scope: Object.freeze({
      chainId: Number(chainId),
      factory: factory.toLowerCase(),
      order: order.toLowerCase(),
      role,
    }),
    key: "0x" + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""),
  };
}

function halvesFromBinding(seed, binding) {
  const spendHalf = halves.halfFromSeed(seed, binding, halves.HALF_DOMAIN);
  const viewHalf = halves.halfFromSeed(seed, binding, halves.VIEW_HALF_DOMAIN);
  // THE OTHER SIDE'S VIEW HALF. The same key, a third domain: the taker gives this number to the maker, so the
  // maker's view half no longer comes from a seed the taker cannot reproduce.
  const makerViewHalf = halves.halfFromSeed(seed, binding, MAKER_VIEW_HALF_DOMAIN);
  const spend = halves.publicHalves(spendHalf);
  const view = halves.publicHalves(viewHalf);
  const makerView = halves.publicHalves(makerViewHalf);
  return {
    binding,
    spendHalf: hex32(spendHalf),
    viewHalf: hex32(viewHalf),
    spendPoint: spend.ed,
    viewPoint: view.ed,
    makerViewHalf: hex32(makerViewHalf),
    makerViewPoint: makerView.ed,
    spendCommitment: halfCommitmentHex(spendHalf, secp256k1, keccak256),
  };
}

function spendCommitmentFromSeedV2(seed, { chainId, factory, role = "taker", salt }) {
  const binding = recoveryBindingV2({ chainId, factory, role, salt });
  const spendHalf = halves.halfFromSeed(seed, binding, halves.HALF_DOMAIN);
  return halfCommitmentHex(spendHalf, secp256k1, keccak256).toLowerCase();
}

// The salt is the 32-byte word from the order, not a secret and not a tag. Lower-case it so the binding is stable
// across an event decoder and a caller that hand-wrote the value.
/** A fresh public salt for one v2 order. The client owns it; a maker must not hand the same value back twice. */
export function newRecoverySalt() {
  return "0x" + Array.from(randomBytes(32), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function recoverySaltOf(value) {
  if (typeof value === "bigint") return saltField("0x" + value.toString(16).padStart(64, "0"));
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return saltField("0x" + BigInt(value).toString(16).padStart(64, "0"));
  }
  return saltField(value);
}

function saltField(value) {
  const salt = String(value == null ? "" : value)
    .trim()
    .toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(salt)) throw bad("salt");
  return salt;
}

// ---------------------------------------------------------------------------------------------------
// THE BACKUP FILE
// ---------------------------------------------------------------------------------------------------

const stampOf = (createdAt) => createdAtOf(createdAt).slice(0, 10);

/** The stable name a person can search for. `DO-NOT-DELETE` is part of the name on purpose. */
export function recoveryKeyFileName({ mnemonic, fingerprint, createdAt } = {}) {
  const fp = fingerprint || fingerprintOf(mnemonic);
  return `ninsei-recovery-key-DO-NOT-DELETE-${stampOf(createdAt)}-${fp}.txt`;
}

function headerOf({ fingerprint, createdAt }) {
  return [
    RECOVERY_KEY_FILE_MAGIC,
    "This file restores every swap made with this key.",
    "Restore at https://ninsei.finance",
    "Never share it with anyone, not even Ninsei.",
    "This is not a wallet seed. Do not import it into a wallet.",
    `Key ${fingerprint}, created ${stampOf(createdAt)}`,
  ].join("\n");
}

/** The plain file: a readable header above the words. */
export function recoveryKeyText({ mnemonic, createdAt } = {}) {
  const key = recoveryKeyOf(mnemonic, createdAt);
  return `${headerOf(key)}\n\n${key.mnemonic}\n`;
}

async function deriveKey(passphrase, salt, iter) {
  if (!globalThis.crypto || !globalThis.crypto.subtle) throw failed("crypto-unavailable");
  const material = await crypto.subtle.importKey("raw", te.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: iter, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const aadOf = (header) =>
  JSON.stringify({
    kind: "ninsei-recovery-key",
    v: header.v,
    alg: header.alg,
    iter: header.iter,
    salt: header.salt,
    iv: header.iv,
    meta: header.meta,
  });

/**
 * The backup file, optionally protected by a password. An empty password is a choice, not an omission: the
 * file then says so in plain text, as the unencrypted recovery envelope does.
 */
export async function createRecoveryKeyFile({ mnemonic, createdAt, passphrase = "" } = {}) {
  const key = recoveryKeyOf(mnemonic, createdAt);
  if (typeof passphrase !== "string") throw bad("passphrase");
  if (passphrase === "") return recoveryKeyText(key);
  if (passphrase.length < 12) throw bad("passphrase");
  if (!globalThis.crypto || !globalThis.crypto.subtle) throw failed("crypto-unavailable");

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const header = {
    // THE ENCRYPTED FILE NAMES ITSELF TOO. The plain file has its magic line; without a `kind` the JSON backup was
    // indistinguishable from any other ciphertext object. It is outside the AAD (which carries the same constant),
    // so older files without it still open.
    kind: "ninsei-recovery-key",
    v: RECOVERY_KEY_ENVELOPE_VERSION,
    alg: RECOVERY_KEY_ALG,
    iter: RECOVERY_KEY_ITER,
    salt: b64(salt),
    iv: b64(iv),
    meta: { fingerprint: key.fingerprint, createdAt: key.createdAt },
  };
  const aes = await deriveKey(passphrase, salt, RECOVERY_KEY_ITER);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, tagLength: 128, additionalData: te.encode(aadOf(header)) },
    aes,
    te.encode(JSON.stringify({ mnemonic: key.mnemonic })),
  );
  return JSON.stringify({ ...header, ciphertext: b64(new Uint8Array(ciphertext)) }, null, 2);
}

/** Read a plain or an encrypted key file. The returned key is always validated. */
export async function openRecoveryKeyFile(contents, passphrase = "") {
  if (typeof contents !== "string" || !contents.trim()) throw bad("file");
  if (typeof passphrase !== "string") throw bad("passphrase");
  const text = contents.trim();

  if (!text.startsWith("{")) {
    // THE PLAIN FILE. The header is checked by its first line, not by a loose search: a random text file must
    // not be mistaken for a key.
    const lines = text.split(/\r?\n/);
    if (lines[0].trim() !== RECOVERY_KEY_FILE_MAGIC) throw failed("parse");
    const words = lines
      .slice(1)
      .map((line) => line.trim())
      .find((line) => line && validateMnemonic(line.toLowerCase(), wordlist));
    if (!words) throw failed("parse");
    // THE HEADER DATE IS PART OF THE FILE. The header carries a day, not a time, so the opened key gets that day
    // at 00:00 UTC; a caller can then search from the key's creation instead of parsing the file itself.
    const stamp = lines
      .map((line) => line.trim())
      .find((line) => /^Key [0-9a-f]{4}, created \d{4}-\d{2}-\d{2}$/.test(line));
    const createdAt = stamp ? stamp.slice(stamp.lastIndexOf(" ") + 1) : undefined;
    return recoveryKeyOf(words, createdAt);
  }

  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch {
    throw failed("parse");
  }
  if (
    !envelope ||
    (envelope.kind !== undefined && envelope.kind !== "ninsei-recovery-key") ||
    envelope.v !== RECOVERY_KEY_ENVELOPE_VERSION ||
    envelope.alg !== RECOVERY_KEY_ALG
  )
    throw failed("parse");
  for (const field of ["salt", "iv", "ciphertext"])
    if (typeof envelope[field] !== "string" || !envelope[field]) throw failed("parse");
  let iter = null;
  try {
    iter = Number(envelope.iter);
  } catch {
    iter = null;
  }
  if (!Number.isInteger(iter) || iter < ITER_MIN || iter > ITER_MAX) throw failed("parse");
  if (passphrase.length < 12) throw failed("passphrase");

  let payload;
  try {
    const aes = await deriveKey(passphrase, unb64(envelope.salt), iter);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64(envelope.iv), tagLength: 128, additionalData: te.encode(aadOf(envelope)) },
      aes,
      unb64(envelope.ciphertext),
    );
    payload = JSON.parse(td.decode(plain));
  } catch {
    throw failed("decrypt");
  }
  // THE SEALED METADATA IS AUTHENTICATED BY THE AAD. Keep its full creation time; the password file promised
  // more precision than the plain header and the opener must not replace it with the time of opening.
  let key;
  try {
    key = recoveryKeyOf(payload && payload.mnemonic, envelope.meta && envelope.meta.createdAt);
  } catch {
    throw failed("parse");
  }
  if (envelope.meta && envelope.meta.fingerprint && envelope.meta.fingerprint !== key.fingerprint)
    throw failed("fingerprint");
  return key;
}

// ---------------------------------------------------------------------------------------------------
// RESERVATION
// ---------------------------------------------------------------------------------------------------

const storageFailure = (step) => new SdkError("storage-unavailable", { step });
const readStore = (storage) => {
  if (
    !storage ||
    typeof storage.get !== "function" ||
    typeof storage.set !== "function" ||
    typeof storage.remove !== "function"
  )
    throw bad("storage");
  let raw;
  try {
    raw = storage.get(RECOVERY_KEY_STORE);
  } catch {
    throw storageFailure("read");
  }
  // NOTHING STORED IS NOT AN UNREADABLE STORE. `null`/absent means no key yet; a throwing read or a corrupt
  // record must be named, because the next start would otherwise overwrite a key it could not read.
  if (raw === undefined || raw === null || raw === "") return null;
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw storageFailure("parse");
  }
  if (!value || value.version !== RECOVERY_KEY_VERSION || typeof value.mnemonic !== "string")
    throw storageFailure("parse");
  return value;
};

const writeStore = (storage, value) => {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    throw storageFailure("serialize");
  }
  try {
    storage.set(RECOVERY_KEY_STORE, text);
  } catch {
    throw storageFailure("write");
  }
};

/** Save the key next to the swap records. The words are the secret; the store is the caller's. */
export function saveRecoveryKey(storage, key) {
  const checked = recoveryKeyOf(key && key.mnemonic, key && key.createdAt);
  writeStore(storage, { ...checked, backupConfirmed: key.backupConfirmed === true });
  return checked;
}

export function loadRecoveryKey(storage) {
  const value = readStore(storage);
  if (!value) return null;
  return { ...value, fingerprint: value.fingerprint || fingerprintOf(value.mnemonic) };
}

// ---------------------------------------------------------------------------------------------------
// THE SEARCH
// ---------------------------------------------------------------------------------------------------

function topicAddress(address) {
  if (typeof address !== "string" || !ADDRESS_RE.test(address)) throw bad("address");
  return pad32(address);
}

function decodeOrderLog(log, factory = null) {
  if (!log || typeof log !== "object") return null;
  if (factory !== null && factory !== undefined) {
    if (typeof factory !== "string" || !ADDRESS_RE.test(factory)) throw bad("factory");
    if (typeof log.address === "string" && log.address.toLowerCase() !== factory.toLowerCase()) return null;
  }
  const topics = Array.isArray(log.topics) ? log.topics : [];
  if (topics.length < 4 || topics.some((topic) => typeof topic !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(topic)))
    return null;
  const topic0 = topics[0].toLowerCase();
  if (!ORDER_CREATED_TOPICS.includes(topic0)) return null;
  if (typeof log.data !== "string" || !/^0x[0-9a-fA-F]*$/.test(log.data)) return null;
  const data = log.data.slice(2);
  const modern = topic0 === ORDER_CREATED_TOPIC;
  if (data.length < 64 * (modern ? 13 : 12) || data.length % 64 !== 0) return null;
  if (log.transactionHash !== undefined && log.transactionHash !== null && typeof log.transactionHash !== "string")
    return null;
  if (
    log.blockNumber !== undefined &&
    log.blockNumber !== null &&
    typeof log.blockNumber !== "number" &&
    typeof log.blockNumber !== "string"
  )
    return null;
  if (
    log.logIndex !== undefined &&
    log.logIndex !== null &&
    typeof log.logIndex !== "number" &&
    typeof log.logIndex !== "string"
  )
    return null;
  const word = (i) => "0x" + data.slice(i * 64, (i + 1) * 64).toLowerCase();
  // THE FIELD OFFSETS MOVED WHEN `xmrAmount` JOINED THE EVENT. The old topic has no XMR amount; its orders fall
  // back to the clone read, and a caller can still tell why from `xmrAmountReason`.
  const shift = modern ? 1 : 0;
  return {
    escrow: "0x" + String(topics[1]).slice(26).toLowerCase(),
    locker: "0x" + String(topics[2]).slice(26).toLowerCase(),
    claimer: "0x" + String(topics[3]).slice(26).toLowerCase(),
    commitHalfLocker: word(0),
    commitHalfClaimer: word(1),
    edPointLocker: word(2),
    edPointClaimer: word(3),
    edViewPointLocker: word(4),
    amount: BigInt(word(5)).toString(),
    xmrAmount: modern ? BigInt(word(6)).toString() : null,
    readyBy: Number(BigInt(word(6 + shift))),
    t1: Number(BigInt(word(7 + shift))),
    salt: word(8 + shift),
    registry: "0x" + data.slice((9 + shift) * 64 + 24, (10 + shift) * 64),
    provider: "0x" + data.slice((10 + shift) * 64 + 24, (11 + shift) * 64),
    quoteKey: "0x" + data.slice((11 + shift) * 64 + 24, (12 + shift) * 64),
    transactionHash: typeof log.transactionHash === "string" ? log.transactionHash : null,
    blockNumber: log.blockNumber != null ? Number(log.blockNumber) : null,
    logIndex: log.logIndex != null ? Number(log.logIndex) : null,
  };
}

// THE CLONE CARRIES THE ORDER, INCLUDING THE XMR AMOUNT. The legacy OrderCreated has no `xmrAmount`; the modern
// event carries it, while a clone has no getter, but word 18 of the condition blob is in its code. Read the clone
// only from the exact shape: a contract of another size is not this order and must not yield a guessed number.
const CLONE_CODE_BYTES = 877;
const XMR_AMOUNT_WORD = 18;
const CLONE_PROXY_BYTES = 45;
const XMR_AMOUNT_OFFSET = CLONE_PROXY_BYTES + XMR_AMOUNT_WORD * 32;

function xmrAmountFromClone(code) {
  if (typeof code !== "string" || !/^0x[0-9a-fA-F]+$/.test(code)) return { value: null, reason: "code" };
  const bytes = (code.length - 2) / 2;
  if (!Number.isInteger(bytes) || bytes !== CLONE_CODE_BYTES) return { value: null, reason: "not-clone" };
  const word = code.slice(2 + XMR_AMOUNT_OFFSET * 2, 2 + (XMR_AMOUNT_OFFSET + 32) * 2);
  if (word.length !== 64) return { value: null, reason: "not-clone" };
  try {
    return { value: BigInt("0x" + word).toString(), reason: null };
  } catch {
    return { value: null, reason: "code" };
  }
}

async function readLogs(evmLogs, request) {
  if (typeof evmLogs !== "function") throw bad("evmLogs");
  let logs;
  try {
    logs = await evmLogs(request);
  } catch (error) {
    // THE TRANSPORT'S NODE REPORT IS PART OF THE ANSWER. Wrapping every failure in a bare `logs` error would
    // hide which providers were asked and how each answered, which is exactly what a recovery screen needs.
    if (
      error instanceof SdkError &&
      error.code === "recovery-failed" &&
      error.params &&
      error.params.stage === "logs"
    ) {
      throw error;
    }
    throw failed("logs");
  }
  if (!Array.isArray(logs)) throw failed("logs");
  return logs;
}

// THE SETTLEMENT EVENTS A RECOVERY PAGE NEEDS, READ IN ONE RPC. Asking status() and revealedHalf() per order
// names every escrow to the public RPC operator next to the visitor's IP. One eth_getLogs with an address list and
// the three event topics returns the same facts without the per-order calls.
const eventTopic = (signature) =>
  "0x" +
  Array.from(keccak256(new TextEncoder().encode(signature)), (byte) => byte.toString(16).padStart(2, "0")).join("");
export const ESCROW_EVENT_TOPICS = Object.freeze({
  halfRevealed: eventTopic("HalfRevealed(bytes32,bool)"),
  ready: eventTopic("Ready(address)"),
  declined: eventTopic("Declined(address)"),
});
const ESCROW_EVENT_NAMES = new Map([
  [ESCROW_EVENT_TOPICS.halfRevealed, "HalfRevealed"],
  [ESCROW_EVENT_TOPICS.ready, "Ready"],
  [ESCROW_EVENT_TOPICS.declined, "Declined"],
]);
const wordOf = (data, index) => {
  const body = String(data || "").replace(/^0x/, "");
  return body.length >= (index + 1) * 64 ? body.slice(index * 64, (index + 1) * 64) : null;
};
const addressTopic = (topic) => {
  const body = String(topic || "").replace(/^0x/, "");
  return body.length === 64 ? "0x" + body.slice(24).toLowerCase() : null;
};

/**
 * Attach the time of each block that holds a settlement event. The batch reader is called with EVERY block in
 * the log answer, including a foreign escrow and a removed log: the request then looks the same whichever events
 * the caller keeps, so the RPC cannot infer which swap a person matched. A block whose time was not read keeps
 * `null` and a named reason; the event itself stays.
 */
async function withEventBlockTimes(events, logs, evmBlockTimes) {
  const blocks = [
    ...new Set(
      logs.filter((log) => log && Number.isSafeInteger(Number(log.blockNumber))).map((log) => Number(log.blockNumber)),
    ),
  ].sort((a, b) => a - b);
  const attach = (blockTime, blockTimeReason) => (event) => ({ ...event, blockTime, blockTimeReason });
  if (typeof evmBlockTimes !== "function") return events.map(attach(null, "no-block-reader"));
  if (!blocks.length) return events.map(attach(null, "no-block-number"));
  let times = null;
  let blockTimesFailed = false;
  try {
    times = await evmBlockTimes(blocks);
    if (!times || typeof times.get !== "function") blockTimesFailed = true;
  } catch {
    blockTimesFailed = true;
  }
  if (blockTimesFailed) return events.map(attach(null, "block-time-read"));
  return events.map((event) => {
    const block = Number(event.blockNumber);
    if (!Number.isSafeInteger(block)) return attach(null, "no-block-number")(event);
    const value = times.get(block);
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return attach(value, null)(event);
    return attach(null, value === undefined || value === null ? "block-time-missing" : "block-time-read")(event);
  });
}

/**
 * Read settlement events for a list of escrows in one `eth_getLogs` call.
 *
 * `evmLogs` is the caller's seam and must accept an address array, a topic array and a block range. A page can
 * use the result to rebuild the revealed half, the ready mark and a decline without asking the public RPC about
 * each order separately. An unreadable request is a named `recovery-failed { step: "logs" }`, not an empty list.
 * `evmBlockTimes` is an optional batch reader `(blocks) => Map<block, seconds>`; it is asked for every block in
 * the log answer, not only the events this call returns.
 */
export async function readEscrowEvents({
  escrows,
  evmLogs,
  evmBlockTimes = null,
  fromBlock = "earliest",
  toBlock = "latest",
  onSpan = null,
} = {}) {
  if (!Array.isArray(escrows) || !escrows.length) throw bad("escrows");
  for (const escrow of escrows) {
    if (typeof escrow !== "string" || !ADDRESS_RE.test(escrow)) throw bad("escrows");
  }
  const logs = await readLogs(evmLogs, {
    address: [...new Set(escrows.map((escrow) => escrow.toLowerCase()))],
    topics: [[ESCROW_EVENT_TOPICS.halfRevealed, ESCROW_EVENT_TOPICS.ready, ESCROW_EVENT_TOPICS.declined]],
    fromBlock,
    toBlock,
    ...(typeof onSpan === "function" ? { onSpan } : {}),
  });
  // The address filter is a request, not a guarantee. Keep only the escrows this call asked for.
  return withEventBlockTimes(
    decodeEscrowEvents(logs, new Set(escrows.map((escrow) => escrow.toLowerCase()))),
    logs,
    evmBlockTimes,
  );
}

/**
 * Read the same settlement events WITHOUT naming any escrow to the RPC.
 *
 * The three events carry the escrow in `log.address`, so a client that must not disclose which swaps belong to a
 * visitor can ask for the topics over a block range and filter the returned events locally by `escrow`. The
 * decoder is the same one `readEscrowEvents` uses; this function only builds a request without an address filter.
 */
export async function readEscrowEventsByTopic({
  evmLogs,
  evmBlockTimes = null,
  fromBlock = "earliest",
  toBlock = "latest",
  onSpan = null,
} = {}) {
  const logs = await readLogs(evmLogs, {
    topics: [[ESCROW_EVENT_TOPICS.halfRevealed, ESCROW_EVENT_TOPICS.ready, ESCROW_EVENT_TOPICS.declined]],
    fromBlock,
    toBlock,
    ...(typeof onSpan === "function" ? { onSpan } : {}),
  });
  return withEventBlockTimes(decodeEscrowEvents(logs), logs, evmBlockTimes);
}

function decodeEscrowEvents(logs, allowedEscrows = null) {
  const events = [];
  for (const log of logs) {
    if (!log || typeof log !== "object") continue;
    // A removed log is not current state. It may describe an event that a reorg took back.
    if (log.removed === true) continue;
    const topics = Array.isArray(log.topics) ? log.topics : [];
    const topic0 = String(topics[0] || "").toLowerCase();
    const name = ESCROW_EVENT_NAMES.get(topic0);
    if (!name) continue;
    const escrow = String(log.address || "").toLowerCase();
    if (!ADDRESS_RE.test(escrow)) continue;
    if (allowedEscrows !== null && !allowedEscrows.has(escrow)) continue;
    const common = {
      escrow,
      event: name,
      blockNumber: log.blockNumber ?? null,
      blockHash: typeof log.blockHash === "string" ? log.blockHash.toLowerCase() : null,
      transactionHash: log.transactionHash || null,
      logIndex: log.logIndex ?? null,
    };
    if (name === "HalfRevealed") {
      const half = wordOf(log.data, 0);
      const flag = wordOf(log.data, 1);
      if (!half || !flag) continue;
      events.push({ ...common, half: "0x" + half.toLowerCase(), byClaimer: BigInt("0x" + flag) !== 0n });
    } else {
      const by = addressTopic(topics[1]);
      if (by) events.push({ ...common, by });
    }
  }
  return events.sort(
    (a, b) =>
      Number(a.blockNumber || 0) - Number(b.blockNumber || 0) || Number(a.logIndex || 0) - Number(b.logIndex || 0),
  );
}

// TWO LOGS WITHOUT RPC IDENTIFIERS ARE NOT THE SAME LOG. A standard `eth_getLogs` answer carries
// `transactionHash` and `logIndex`; a provider that omits either must not make every event share the key `"|"`.
// The fallback names the block and the event's own fields, so a Ready and a HalfRevealed in one answer stay two
// events while a replay of the same event still deduplicates on resume. It deliberately does not use `blockHash`:
// an older `previous` row may not carry one, and the same event must keep one key across SDK versions.
function escrowEventKey(event) {
  const tx = String(event.transactionHash || "").toLowerCase();
  const index = event.logIndex === null || event.logIndex === undefined ? "" : String(event.logIndex);
  if (tx && index !== "") return `tx:${tx}:${index}`;
  const block = event.blockNumber === null || event.blockNumber === undefined ? "" : String(event.blockNumber);
  const payload =
    event.event === "HalfRevealed"
      ? `${event.half || ""}:${event.byClaimer === true ? "1" : "0"}`
      : String(event.by || "").toLowerCase();
  return `log:${tx}:${index}:${block}:${event.event}:${payload}`;
}

const ORDER_TERMS_WORDS = 15;
// A RESUMED HISTORY REPLAYS THE CALLER RANGE. An RPC can answer logs only up to a block below the head it just named,
// and nothing in the checkpoint says how far behind that answer was. A fixed replay window therefore loses an event
// for good once the lag is larger; replaying from `fromBlock` and deduplicating the previous events is the only
// answer that keeps a resumed read equal to a full one for every lag.
const searchStartBlock = (madeBlock, deploymentBlock) => {
  const made = Number(madeBlock);
  const deployment = Number(deploymentBlock);
  if (!Number.isSafeInteger(made) || made < 0)
    return Number.isSafeInteger(deployment) && deployment > 0 ? deployment : 0;
  // THE DAY GRID IS A PRIVACY BOUNDARY, NOT AN OPTIMISATION. Every key made in one window starts at the same
  // line, so the RPC cannot infer the key's creation block from the range a client asks for. The margin below the
  // line covers a reorganisation that moved the creation block.
  const grid = 360_000;
  const margin = 15_000;
  return Math.max(
    Number.isSafeInteger(deployment) && deployment > 0 ? deployment : 0,
    Math.floor(Math.max(0, made - margin) / grid) * grid,
  );
};

/** The day-grid line for a key made at `madeBlock`; never below the deployment. */
export function recoverySearchStart({ madeBlock = null, deploymentBlock = 0 } = {}) {
  return searchStartBlock(madeBlock, deploymentBlock);
}

/**
 * THE ONE SEARCH-START RULE, INCLUDING THE MONTH FALLBACK. A key made here starts at its day-grid line when the
 * node's head has reached that line. A node below it, or a key with no block of its own, starts at the first block
 * at or after `startAt` (the UTC month's first instant less one day, in seconds), never below the deployment. With
 * neither, the factory deployment is the floor. `blockAt` is the caller's block-by-time reader; its failure is a
 * deployment floor, not a made-up block.
 */
export async function recoveryStartBlock({
  madeBlock = null,
  deploymentBlock = 0,
  startAt = null,
  head = null,
  blockAt = null,
} = {}) {
  const deployment =
    Number.isSafeInteger(Number(deploymentBlock)) && Number(deploymentBlock) > 0 ? Number(deploymentBlock) : 0;
  const made =
    madeBlock !== null && madeBlock !== undefined && Number.isSafeInteger(Number(madeBlock)) && Number(madeBlock) >= 0
      ? Number(madeBlock)
      : null;
  const hasHead = head !== null && head !== undefined && Number.isSafeInteger(Number(head));
  if (made !== null) {
    const floor = searchStartBlock(made, deployment);
    // A key's own line is used only when the node has reached it. Without a head the line is the best available
    // answer, unless the caller also supplied a start date: then the site's month rule is the safer floor.
    if (hasHead ? floor <= Number(head) : startAt === null || startAt === undefined)
      return { block: floor, source: "made" };
  }
  if (startAt !== null && startAt !== undefined && typeof blockAt === "function") {
    try {
      const at = Number(await blockAt(Number(startAt), hasHead ? Number(head) : null));
      if (Number.isSafeInteger(at) && at >= 0) return { block: Math.max(deployment, at), source: "month" };
    } catch {
      /* the deployment is the floor when the time cannot be placed */
    }
  }
  return { block: deployment, source: "deployment" };
}

function decodeOrderTerms(log) {
  if (!log || typeof log !== "object" || log.removed === true) return null;
  const topics = Array.isArray(log.topics) ? log.topics : [];
  if (topics.length < 4 || String(topics[0] || "").toLowerCase() !== ORDER_TERMS_TOPIC) return null;
  if (typeof log.data !== "string" || !/^0x[0-9a-fA-F]*$/.test(log.data)) return null;
  const data = log.data.slice(2);
  if (data.length < ORDER_TERMS_WORDS * 64 || data.length % 64 !== 0) return null;
  const word = (i) => "0x" + data.slice(i * 64, (i + 1) * 64).toLowerCase();
  const escrow = addressTopic(topics[1]);
  if (!escrow) return null;
  let amount, fee, claimTip;
  try {
    amount = BigInt(word(5)).toString();
    fee = BigInt(word(12)).toString();
    claimTip = BigInt(word(14)).toString();
  } catch {
    return null;
  }
  return {
    escrow,
    locker: addressTopic(topics[2]),
    claimer: addressTopic(topics[3]),
    commitHalfLocker: word(0),
    commitHalfClaimer: word(1),
    edPointLocker: word(2),
    edPointClaimer: word(3),
    edViewPointLocker: word(4),
    amount,
    readyBy: Number(BigInt(word(6))),
    t1: Number(BigInt(word(7))),
    registry: addressTopic(word(8)),
    provider: addressTopic(word(9)),
    quoteKey: addressTopic(word(10)),
    feeBps: Number(BigInt(word(11))),
    fee,
    feeRecipient: addressTopic(word(13)),
    claimTip,
    blockNumber: log.blockNumber == null ? null : Number(log.blockNumber),
    blockHash: typeof log.blockHash === "string" ? log.blockHash.toLowerCase() : null,
    transactionHash: typeof log.transactionHash === "string" ? log.transactionHash : null,
    logIndex: log.logIndex == null ? null : Number(log.logIndex),
  };
}

/**
 * ONE HISTORY READ FOR A SET OF ESCROWS. The terms and the settlement events come from logs, so a caller does not
 * ask the RPC about each escrow separately. Removed logs are dropped. `checkpoint` is `{ number, hash }`; when the
 * anchored block has changed, the read starts again from `fromBlock` instead of continuing from a moved chain.
 * With `privateRead`, the log request carries no address filter and the answer is filtered locally; an empty set
 * still sends the request so a key with no orders is indistinguishable from one with orders.
 */
export async function readEscrowHistory({
  escrows,
  evmLogs,
  fromBlock = 0,
  toBlock = "latest",
  checkpoint = null,
  previous = null,
  evmBlock = null,
  evmBlockTimes = null,
  privateRead = false,
} = {}) {
  if (!Array.isArray(escrows)) throw bad("escrows");
  const addresses = [
    ...new Set(
      escrows.map((escrow) => {
        if (typeof escrow !== "string" || !ADDRESS_RE.test(escrow)) throw bad("escrows");
        return escrow.toLowerCase();
      }),
    ),
  ];
  let effectiveFrom = fromBlock;
  let effectiveTo = toBlock;
  let replayed = false;
  let endBlock = null;
  if (typeof evmBlock === "function") {
    try {
      endBlock = await evmBlock(effectiveTo);
      if (endBlock && endBlock.number !== undefined) effectiveTo = Number(endBlock.number);
    } catch {
      endBlock = null;
    }
    if (checkpoint && Number.isSafeInteger(Number(checkpoint.number)) && typeof checkpoint.hash === "string") {
      try {
        const anchored = await evmBlock(Number(checkpoint.number));
        const expected = String(checkpoint.hash).replace(/^0x/i, "").toLowerCase();
        const got = String((anchored && anchored.hash) || "")
          .replace(/^0x/i, "")
          .toLowerCase();
        if (anchored && got && got === expected) {
          // Replay the whole caller range: the previous answer may have lagged the block it anchored by any
          // distance. The previous rows are merged below and the event keys deduplicate the replay.
          const floor = Number(fromBlock);
          effectiveFrom = Number.isSafeInteger(floor) ? Math.max(0, floor) : 0;
        } else replayed = true;
      } catch {
        replayed = true;
      }
    }
  } else if (checkpoint) replayed = true;
  // An empty set is a valid history: a key with no orders must get an empty answer, not a refusal. It still resolves
  // and returns a block checkpoint so the caller can resume the next read. A private key history still sends its
  // topic-only request when the key has no escrows, so the RPC sees the same sequence for an empty key.
  const request = {
    topics: [
      [ORDER_TERMS_TOPIC, ESCROW_EVENT_TOPICS.halfRevealed, ESCROW_EVENT_TOPICS.ready, ESCROW_EVENT_TOPICS.declined],
    ],
    fromBlock: effectiveFrom,
    toBlock: effectiveTo,
  };
  if (!privateRead) request.address = addresses;
  const logs = privateRead || addresses.length ? await readLogs(evmLogs, request) : [];
  const terms = new Map();
  for (const log of logs) {
    const decoded = decodeOrderTerms(log);
    if (decoded && !terms.has(decoded.escrow)) terms.set(decoded.escrow, decoded);
  }
  // A VALID CHECKPOINT WITH THE CALLER'S PREVIOUS RESULT IS A RESUME, NOT A FRESH PARTIAL READ. The previous row is
  // the state below the checkpoint; this range adds the events above it. A moved checkpoint discards `previous`, so
  // the answer is the full range rather than a mixture of two chains.
  const resumed = !replayed && Array.isArray(previous);
  const previousRows = new Map();
  if (resumed) {
    for (const row of previous) {
      if (!row || typeof row !== "object" || typeof row.escrow !== "string") continue;
      const escrow = row.escrow.toLowerCase();
      if (!addresses.includes(escrow)) continue;
      previousRows.set(escrow, {
        escrow,
        terms: row.terms && typeof row.terms === "object" ? { ...row.terms } : null,
        status: {
          isFunded: false,
          isClaimed: false,
          isRefunded: false,
          ready: false,
          declined: false,
          ...(row.status && typeof row.status === "object" ? row.status : {}),
        },
        events: Array.isArray(row.events)
          ? row.events
              .filter((event) => event && typeof event === "object")
              .map((event) => ({
                ...event,
                blockTime: event.blockTime === undefined ? null : event.blockTime,
                blockTimeReason: event.blockTimeReason === undefined ? "no-block-reader" : event.blockTimeReason,
              }))
          : [],
      });
    }
  }
  const byEscrow = new Map(
    addresses.map((escrow) => {
      const old = previousRows.get(escrow);
      if (old) return [escrow, old];
      return [
        escrow,
        {
          escrow,
          terms: terms.get(escrow) || null,
          status: { isFunded: terms.has(escrow), isClaimed: false, isRefunded: false, ready: false, declined: false },
          events: [],
        },
      ];
    }),
  );
  for (const [escrow, row] of byEscrow) {
    if (row.terms) continue;
    const decoded = terms.get(escrow);
    if (decoded) {
      row.terms = decoded;
      row.status.isFunded = true;
    }
  }
  // AN UNREAD ORDER IS NOT AN UNFUNDED ONE. A range above the creation block, a resume without the previous row,
  // or an answer that omitted OrderTerms leaves the row without terms. Reporting `isFunded: false` there would hide
  // an order that exists; name the missing read instead.
  for (const row of byEscrow.values()) {
    if (!row.terms) throw bad("terms", "unread");
  }
  const settlement = await withEventBlockTimes(decodeEscrowEvents(logs, new Set(addresses)), logs, evmBlockTimes);
  const seen = new Map([...byEscrow].map(([escrow, row]) => [escrow, new Set(row.events.map(escrowEventKey))]));
  for (const event of settlement) {
    const row = byEscrow.get(event.escrow);
    if (!row) continue;
    const key = escrowEventKey(event);
    if (seen.get(event.escrow).has(key)) continue;
    seen.get(event.escrow).add(key);
    row.events.push(event);
    if (event.event === "HalfRevealed") {
      if (event.byClaimer) row.status.isClaimed = true;
      else row.status.isRefunded = true;
    } else if (event.event === "Ready") {
      // THE DEPOSIT ALSO EMITS `Ready(address(0))`. It marks the deposit, not the locker's readiness: `ready()` stays
      // false until the locker calls markReady(), which emits `Ready(locker)`. Only a non-zero marker is a ready mark.
      if (event.by && BigInt(event.by) !== 0n) row.status.ready = true;
    } else if (event.event === "Declined") {
      row.status.isRefunded = true;
      row.status.declined = true;
    }
  }
  for (const row of byEscrow.values()) {
    row.events.sort(
      (a, b) =>
        Number(a.blockNumber || 0) - Number(b.blockNumber || 0) || Number(a.logIndex || 0) - Number(b.logIndex || 0),
    );
  }
  let checkpointOut = null;
  if (
    endBlock &&
    Number.isSafeInteger(Number(endBlock.number)) &&
    /^[0-9a-f]{64}$/i.test(String(endBlock.hash || "").replace(/^0x/i, ""))
  ) {
    checkpointOut = {
      number: Number(endBlock.number),
      hash: "0x" + String(endBlock.hash).replace(/^0x/i, "").toLowerCase(),
    };
  } else {
    const last = logs
      .filter(
        (log) =>
          log &&
          log.removed !== true &&
          Number.isSafeInteger(Number(log.blockNumber)) &&
          typeof log.blockHash === "string",
      )
      .sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber))
      .at(-1);
    if (last)
      checkpointOut = {
        number: Number(last.blockNumber),
        hash: "0x" + last.blockHash.replace(/^0x/i, "").toLowerCase(),
      };
  }
  return {
    escrows: [...byEscrow.values()],
    checkpoint: checkpointOut,
    replayed,
    fromBlock: effectiveFrom,
    toBlock: effectiveTo,
  };
}

/** One escrow's creation event, for a lookup that starts from the escrow address rather than a key. */
export async function findOrderByEscrow({ escrow, factory, deploymentBlock = 0, evmLogs, toBlock = "latest" } = {}) {
  if (typeof escrow !== "string" || !ADDRESS_RE.test(escrow)) throw bad("escrow");
  if (typeof factory !== "string" || !ADDRESS_RE.test(factory)) throw bad("factory");
  const logs = await readLogs(evmLogs, {
    address: factory,
    topics: [ORDER_CREATED_TOPICS, pad32(escrow)],
    fromBlock: deploymentBlock,
    toBlock,
  });
  for (const log of logs) {
    if (!log || typeof log !== "object" || log.removed === true) continue;
    const order = decodeOrderLog(log, factory);
    if (order && order.escrow.toLowerCase() === escrow.toLowerCase()) {
      return {
        order,
        creationBlock: order.blockNumber,
        creationBlockHash: typeof log.blockHash === "string" ? log.blockHash : null,
      };
    }
  }
  return null;
}

const MONERO_HEIGHT_SAFETY_BLOCKS = 60;

function headerFromRpc(result, height) {
  const raw = result && result.block_header;
  const actualHeight = Number(raw && raw.height);
  const timestamp = Number(raw && raw.timestamp);
  // GENESIS HAS TIMESTAMP 0. A `<= 0` refusal turned a legitimate genesis answer into "monero-header" and every
  // old order lost its height.
  if (
    !raw ||
    raw.orphan_status === true ||
    !Number.isSafeInteger(actualHeight) ||
    actualHeight !== Number(height) ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0
  ) {
    const error = new Error("monero-header");
    error.answerInvalid = true;
    throw error;
  }
  const hash =
    typeof raw.hash === "string" && /^[0-9a-f]{64}$/i.test(raw.hash.replace(/^0x/i, ""))
      ? raw.hash.replace(/^0x/i, "").toLowerCase()
      : null;
  return { height: actualHeight, timestamp, hash };
}

// THE MONERO HEIGHT A RECOVERED ORDER STARTED AT. With one key there is no per-swap file to carry it, so it is
// derived from the settlement chain: the timestamp of the block that holds OrderCreated, then the last Monero
// block at or before it. The search module owns the range shortcut and the exact fallback; this function adds the
// safety margin and the cache.

// THE READERS A CALLER SHOULD NOT HAVE TO BUILD. A page already holds the node URLs it probed; these wrap
// `get_info`, `get_block_header_by_height` and `get_block_headers_range` over one of them. The SDK still owns the
// search rule and its exact fallback; only the transport is borrowed.
async function moneroReadersFromNodes({ nodes = [], network = null, fetchImpl = globalThis.fetch } = {}) {
  const urls = (Array.isArray(nodes) ? nodes : [])
    .map((entry) => (typeof entry === "string" ? entry : entry && entry.url))
    .filter(Boolean);
  if (!urls.length) return { readers: null, reason: "no-height-readers" };
  // ONLY THE NODE THE CALLER NAMED AS TRUSTED MAY ANSWER THE HEADER SEARCH. A third-party witness must never learn
  // the exact start height; if the first node is down the search is unavailable, not moved to another operator.
  const url = urls[0];
  let node;
  try {
    node = { ...(await probeMoneroNode({ url, fetchImpl })), url };
  } catch {
    node = { ok: false, why: "unreachable", url };
  }
  if (node.ok !== true || (network && node.network !== network)) {
    // TWO DIFFERENT FAILURES, TWO DIFFERENT REASONS. A node that answered but runs another network is not the
    // same as no node answering at all; a page must be able to tell the person which one to fix.
    const answered = node.ok === true;
    return { readers: null, reason: answered ? "monero-network-mismatch" : "monero-nodes-unreachable" };
  }
  const call = async (method, params) => {
    let response;
    try {
      response = await fetchImpl(node.url + "/json_rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params }),
        signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      });
    } catch {
      throw new Error("monero-unreachable");
    }
    if (!response || response.ok !== true) throw new Error("monero-http");
    let body = null;
    try {
      body = await response.json();
    } catch {
      throw new Error("monero-json");
    }
    if (!body || body.error || !body.result) throw new Error("monero-rpc");
    if (body.untrusted === true || (body.result && body.result.untrusted === true)) {
      throw new Error("monero-untrusted");
    }
    if (statusRefusal(body, "result")) throw new Error("monero-rpc");
    return body.result;
  };
  return {
    reason: null,
    readers: {
      network: node.network || null,
      // `get_info.height` is the block COUNT, one past the top block. Asking a real node for a header at that height
      // answers "greater than current top block"; the tip reader must name the top block itself.
      tip: async () => Math.max(0, Number(node.height) - 1),
      header: async (height) => headerFromRpc(await call("get_block_header_by_height", { height }), height),
      headerTimestamp: async (height) =>
        (await headerFromRpc(await call("get_block_header_by_height", { height }), height)).timestamp,
      // ONE RANGE REQUEST INSTEAD OF TWO DOZEN HEADER REQUESTS. The hashes stay available for the start-height cache.
      range: async (from, to) => {
        const result = await call("get_block_headers_range", { start_height: from, end_height: to });
        const headers = result && Array.isArray(result.headers) ? result.headers : null;
        if (!headers) throw new Error("monero-header");
        return headers.map((entry, index) => headerFromRpc({ block_header: entry }, from + index));
      },
    },
  };
}

// THE START HEIGHT IS A PROPERTY OF AN ORDER, NOT OF A PAGE. A store is optional because a console caller may not
// have one; when it is absent, or the record is unreadable, the search runs exactly as before.
const START_HEIGHT_STORE = "ninsei.recovery.start-height.v1";
const startHeightStoreKey = ({ chainId, network, factory, escrow }) =>
  `${START_HEIGHT_STORE}:${chainId}:${String(network || "unknown").toLowerCase()}:${String(factory || "").toLowerCase()}:${String(escrow || "").toLowerCase()}`;

function readStartHeightRecord(storage, key) {
  if (!storage || typeof storage.get !== "function") return null;
  let raw;
  try {
    raw = storage.get(key);
  } catch {
    return null;
  }
  if (raw === null || raw === undefined || raw === "") return null;
  let value;
  try {
    value = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (
    !value ||
    value.version !== 1 ||
    !Number.isSafeInteger(Number(value.height)) ||
    Number(value.height) < 0 ||
    typeof value.hash !== "string" ||
    !/^[0-9a-f]{64}$/i.test(value.hash.replace(/^0x/i, ""))
  ) {
    return null;
  }
  return { height: Number(value.height), hash: value.hash.replace(/^0x/i, "").toLowerCase() };
}

function writeStartHeightRecord(storage, key, record) {
  if (!storage || typeof storage.set !== "function" || !record || record.height === null || !record.hash) return;
  try {
    storage.set(key, JSON.stringify({ version: 1, height: record.height, hash: record.hash }));
  } catch {
    /* a cache is not a reason to fail a search */
  }
}

async function cachedStartHeight({ storage, key, timestamp, header }) {
  if (typeof header !== "function") return null;
  const record = readStartHeightRecord(storage, key);
  if (!record) return null;
  let block;
  try {
    block = await header(record.height);
  } catch {
    return null;
  }
  if (
    !block ||
    Number(block.height) !== record.height ||
    typeof block.hash !== "string" ||
    block.hash.replace(/^0x/i, "").toLowerCase() !== record.hash ||
    !Number.isSafeInteger(Number(block.timestamp)) ||
    Number(block.timestamp) > timestamp
  ) {
    return null;
  }
  return { startHeight: record.height, startHeightReason: null, blockTime: timestamp };
}

async function recoveredStartHeight(
  order,
  {
    evmBlockTime,
    moneroTip,
    moneroBlockTimestamp,
    moneroHeader,
    moneroHeaderRange,
    cache,
    storage = null,
    network = null,
    chainId = null,
    readersReason = "no-height-readers",
  },
) {
  if (order.blockNumber === null || order.blockNumber === undefined) {
    return { startHeight: null, startHeightReason: "no-block-number", blockTime: null };
  }
  // NOTHING TO READ WITH: no settlement block time and no Monero readers. That is a missing seam, not a missing date.
  if (
    typeof evmBlockTime !== "function" &&
    typeof moneroTip !== "function" &&
    typeof moneroBlockTimestamp !== "function" &&
    typeof moneroHeader !== "function"
  ) {
    return { startHeight: null, startHeightReason: readersReason || "no-height-readers", blockTime: null };
  }
  // THE BLOCK TIME IS PART OF THE FOUND ORDER: it is needed for the Monero height and returned with it.
  let timestamp = cache.get(order.blockNumber);
  if (timestamp === undefined) {
    // ONE UNREADABLE BLOCK TIME MUST NOT THROW AWAY THE ORDERS ALREADY MATCHED. The order is still a fact from
    // its log; only the start height is unknown, and the reason says which read failed.
    try {
      timestamp = typeof evmBlockTime === "function" ? secondsOf(await evmBlockTime(order.blockNumber)) : null;
    } catch {
      return { startHeight: null, startHeightReason: "block-time-read", blockTime: null };
    }
    if (timestamp === null) return { startHeight: null, startHeightReason: "no-block-time", blockTime: null };
    cache.set(order.blockNumber, timestamp);
  }
  if (
    typeof moneroTip !== "function" ||
    (typeof moneroHeader !== "function" && typeof moneroBlockTimestamp !== "function")
  ) {
    return { startHeight: null, startHeightReason: readersReason || "no-height-readers", blockTime: timestamp };
  }
  const key = startHeightStoreKey({ chainId, network, factory: order.factory, escrow: order.escrow });
  const cached = await cachedStartHeight({ storage, key, timestamp, header: moneroHeader });
  if (cached) return cached;
  try {
    const searched = await heightAtOrBefore(timestamp, {
      tip: moneroTip,
      header: moneroHeader,
      headerTimestamp: moneroBlockTimestamp,
      range: moneroHeaderRange,
    });
    const startHeight = Math.max(0, searched.height - MONERO_HEIGHT_SAFETY_BLOCKS);
    let block = searched.block;
    // THE CACHE KEEPS THE HEIGHT THE SCAN USES, NOT THE EXACT TRANSITION. If the safety margin moved the height,
    // read that header once; the range answer usually carries it already when the margin is zero.
    if (block && block.height !== startHeight && typeof moneroHeader === "function") {
      try {
        block = await moneroHeader(startHeight);
      } catch {
        block = null;
      }
    }
    if (block && block.height !== startHeight) block = null;
    writeStartHeightRecord(storage, key, block ? { height: startHeight, hash: block.hash } : null);
    return { startHeight, startHeightReason: null, blockTime: timestamp };
  } catch {
    return { startHeight: null, startHeightReason: "monero-header", blockTime: timestamp };
  }
}

const FACTORY_ESCROW_SELECTOR = "0xacfa990d";
const FACTORY_ESCROW_FOR_SELECTOR = "0xf9f40303";
const SALT_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * Read the escrow for a salt from a factory through the reader the caller supplies.
 *
 * With a `locker`, the namespaced `escrowBySaltFor(address, bytes32)` is asked first. Older factories that do
 * not have it fall back to the legacy `escrowBySalt(bytes32)`. Without a locker the legacy lookup is used.
 *
 * The reader is part of the trust boundary: a public RPC that also served the logs can answer both with the same
 * forged address. A caller that needs an authenticated binding must pass a reader from a different trust root (for
 * example the connected wallet's provider) and compare the returned address with the order.
 *
 * Returns `{ ok: true, address, reason: null }` for a 32-byte answer, or `{ ok: false, address: null, reason }`
 * where `reason` is `"unreadable"` (the reader threw) or `"shape"` (the answer is not one 32-byte word). Malformed
 * inputs are refused with `bad-input` before any read.
 */
export async function factoryEscrow({ factory, salt, locker = null, evmCall } = {}) {
  if (typeof factory !== "string" || !ADDRESS_RE.test(factory)) throw bad("factory");
  if (typeof salt !== "string" || !SALT_RE.test(salt)) throw bad("salt");
  if (locker !== null && locker !== undefined && (typeof locker !== "string" || !ADDRESS_RE.test(locker))) {
    throw bad("locker");
  }
  if (typeof evmCall !== "function") throw bad("evmCall");
  const readWord = (raw) => {
    const text = String(raw || "").replace(/^0x/, "");
    if (!/^[0-9a-fA-F]{64}$/.test(text)) return null;
    return "0x" + text.slice(-40).toLowerCase();
  };
  if (locker !== null && locker !== undefined) {
    const data =
      FACTORY_ESCROW_FOR_SELECTOR + "0".repeat(24) + locker.slice(2).toLowerCase() + salt.slice(2).toLowerCase();
    let raw;
    try {
      raw = await evmCall({ to: factory.toLowerCase(), data });
    } catch {
      raw = undefined;
    }
    if (raw !== undefined && raw !== null && raw !== "" && raw !== "0x") {
      const address = readWord(raw);
      if (address === null) return { ok: false, address: null, reason: "shape" };
      return { ok: true, address, reason: null };
    }
  }
  let raw;
  try {
    raw = await evmCall({ to: factory.toLowerCase(), data: FACTORY_ESCROW_SELECTOR + salt.slice(2).toLowerCase() });
  } catch {
    return { ok: false, address: null, reason: "unreadable" };
  }
  const address = readWord(raw);
  if (address === null) return { ok: false, address: null, reason: "shape" };
  return { ok: true, address, reason: null };
}

/**
 * Find orders made with this key.
 *
 * `evmLogs` is the caller's read seam: ({ address, topics, fromBlock, toBlock }) -> logs. With an address, each
 * OrderCreated form is asked as the locker and as the claimer (four queries; the RPC topic filter cannot say OR
 * across two positions). Without one, every OrderCreated of the factory is read and matched locally. The two forms
 * are separate requests so a provider's one-topic span is not reduced to its two-topic span.
 */
export async function findSwaps({
  mnemonic,
  chainId,
  factory = null,
  factories = null,
  address = null,
  evmLogs,
  fromBlock = null,
  deploymentBlock = null,
  madeBlock = null,
  startAt = null,
  head = null,
  blockAt = null,
  toBlock = "latest",
  evmBlockTime = null,
  evmBlockTimes = null,
  evmCode = null,
  evmCall = null,
  moneroTip = null,
  moneroBlockTimestamp = null,
  moneroHeader = null,
  moneroHeaderRange = null,
  storage = null,
  onSpan = null,
  xmrNodes = null,
  moneroNetwork = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  // FACTORY HISTORY IS PART OF THE SEARCH. A chain can have more than one factory after a contract change;
  // searching only the newest one hides every older order. Callers may pass `factories` as addresses or as
  // `{ address|factory, deploymentBlock }`; a single `factory`/`deploymentBlock` remains the compatible form.
  let targets = [];
  if (Array.isArray(factories) && factories.length) {
    targets = factories.map((entry) => {
      const target = typeof entry === "string" ? entry : entry && (entry.factory || entry.address);
      if (typeof target !== "string" || !ADDRESS_RE.test(target)) throw bad("factories");
      const block = typeof entry === "object" && entry ? entry.deploymentBlock : null;
      if (block !== null && block !== undefined && !Number.isSafeInteger(Number(block)))
        throw bad("factories.deploymentBlock");
      return { factory: target, deploymentBlock: block === null || block === undefined ? null : Number(block) };
    });
  } else {
    if (typeof factory !== "string" || !ADDRESS_RE.test(factory)) throw bad("factory");
    if (deploymentBlock !== null && deploymentBlock !== undefined && !Number.isSafeInteger(Number(deploymentBlock))) {
      throw bad("deploymentBlock");
    }
    targets = [
      {
        factory,
        deploymentBlock: deploymentBlock === null || deploymentBlock === undefined ? null : Number(deploymentBlock),
      },
    ];
  }
  const chain = numberField(chainId, "chainId");
  const orders = [];
  const seenLogs = new Set();
  // ONE BLOCK IS REPORTED ONCE, even when the two OrderCreated forms are read separately or when factories share
  // part of their range. A screen that adds span lengths must not count an overlap twice.
  let covered = [];
  const reportSpan =
    typeof onSpan === "function"
      ? (from, at) => {
          let pieces = [[from, at]];
          for (const [coveredFrom, coveredTo] of covered) {
            const next = [];
            for (const [pieceFrom, pieceTo] of pieces) {
              if (coveredTo < pieceFrom || coveredFrom > pieceTo) next.push([pieceFrom, pieceTo]);
              else {
                if (pieceFrom < coveredFrom) next.push([pieceFrom, coveredFrom - 1]);
                if (coveredTo < pieceTo) next.push([coveredTo + 1, pieceTo]);
              }
            }
            pieces = next;
          }
          covered.push([from, at]);
          covered.sort((a, b) => a[0] - b[0]);
          const merged = [];
          for (const interval of covered) {
            const last = merged[merged.length - 1];
            if (last && interval[0] <= last[1] + 1) last[1] = Math.max(last[1], interval[1]);
            else merged.push([interval[0], interval[1]]);
          }
          covered = merged;
          for (const [pieceFrom, pieceTo] of pieces) {
            try {
              onSpan(pieceFrom, pieceTo);
            } catch {
              /* progress is presentation, not correctness */
            }
          }
        }
      : null;
  for (const target of targets) {
    // THE CHAIN SAYS WHERE ITS ORDERS CAN START. An explicit fromBlock wins; otherwise the factory's own
    // deployment block is used. Zero remains the last resort for a caller that knows the factory existed at genesis.
    const startBlock =
      fromBlock === null || fromBlock === undefined
        ? (
            await recoveryStartBlock({
              madeBlock,
              deploymentBlock: target.deploymentBlock === null ? 0 : target.deploymentBlock,
              startAt,
              head,
              blockAt,
            })
          ).block
        : fromBlock;
    const base = {
      address: target.factory,
      fromBlock: startBlock,
      toBlock,
      ...(reportSpan ? { onSpan: reportSpan } : {}),
    };
    let logs = [];
    // TWO EVENT FORMS ARE TWO REQUEST SHAPES. A topic array with both forms in one position turns a provider's
    // 10-million-block limit into its 100-thousand-block limit. Asking for one form at a time keeps the larger
    // span and still returns the same orders.
    if (address) {
      const padded = topicAddress(address);
      const reads = [];
      for (const topic of ORDER_CREATED_TOPICS) {
        reads.push(readLogs(evmLogs, { ...base, topics: [topic, null, padded, null] }));
        reads.push(readLogs(evmLogs, { ...base, topics: [topic, null, null, padded] }));
      }
      logs = (await Promise.all(reads)).flat();
    } else {
      const reads = ORDER_CREATED_TOPICS.map((topic) => readLogs(evmLogs, { ...base, topics: [topic] }));
      logs = (await Promise.all(reads)).flat();
    }
    for (const log of logs) {
      if (!log || typeof log !== "object") continue;
      // A REMOVED CREATION LOG IS NOT AN ORDER. The site already drops removed settlement logs; the creation
      // search must do the same, or a reorged OrderCreated can resurrect an escrow that never existed.
      if (log.removed === true) continue;
      let order = null;
      try {
        order = decodeOrderLog(log, target.factory);
      } catch {
        order = null;
      }
      if (!order) continue;
      // THE ESCROW IS THE ORDER'S IDENTITY. `transactionHash`/`logIndex` are optional in a log object; when a
      // provider omits them, the old `factory:tx:index` key made every creation log the same order. An escrow can
      // be created once per factory, so this key still collapses the same log returned by both topic queries.
      const id = `${target.factory}:${order.escrow}`;
      if (seenLogs.has(id)) continue;
      seenLogs.add(id);
      orders.push({ ...order, factory: target.factory });
    }
  }
  const orderKey = (order) => `${order.factory || ""}:${order.escrow || ""}`;
  const seed = seedOf(mnemonic);
  const found = [];
  const foundKeys = new Set();

  // A V2 ORDER IS FOUND FROM ITS OWN SALT. No index is reserved and no range is scanned: the binding names the
  // factory, the role and the public `OrderCreated` salt, so the same words on another device or at another
  // factory produce a different half.
  for (const order of orders) {
    let commitment;
    try {
      commitment = spendCommitmentFromSeedV2(seed, {
        chainId: chain,
        factory: order.factory,
        role: "taker",
        salt: order.salt,
      });
    } catch {
      continue;
    }
    const locker = order.commitHalfLocker.toLowerCase();
    const claimer = order.commitHalfClaimer.toLowerCase();
    const side = commitment === locker ? "locker" : commitment === claimer ? "claimer" : null;
    if (!side) continue;
    const key = orderKey(order);
    if (foundKeys.has(key)) continue;
    foundKeys.add(key);
    found.push({ ...order, derivation: "salt-v2", side });
  }
  // ONE SALT, AT MOST ONE ORDER PER LOCKER. The event carries no DLEQ proof and no factory-generation marker, so
  // a key match alone is grouped by (factory, locker, salt). Each locker's namespace is independent: a second
  // locker using the same salt does not make the first order ambiguous. An order is identified when the factory
  // answers for its (locker, salt) with it; older factories fall back to the legacy `escrowBySalt(salt)`.
  // The optional `evmCall` is the same read seam as the rest of the SDK; without it the row stays unproven.
  const saltGroups = new Map();
  for (const order of found) {
    const key =
      String(order.factory).toLowerCase() +
      ":" +
      String(order.locker).toLowerCase() +
      ":" +
      String(order.salt).toLowerCase();
    if (!saltGroups.has(key)) saltGroups.set(key, []);
    saltGroups.get(key).push(order);
  }
  // THE IDENTITY READ IS OVER EVERY ORDER CREATION, NOT ONLY THE MATCHED ONES. A read for each matched salt
  // would tell the provider which salt this key matched. Asking for every order in the answer makes the request
  // list the same whatever the key matches, including nothing; the local group and owner decide what is returned.
  const saltOwners = new Map();
  if (typeof evmCall === "function") {
    for (const order of orders) {
      const key =
        String(order.factory).toLowerCase() +
        ":" +
        String(order.locker).toLowerCase() +
        ":" +
        String(order.salt).toLowerCase();
      if (saltOwners.has(key)) continue;
      let owner = null;
      try {
        const read = await factoryEscrow({ factory: order.factory, salt: order.salt, locker: order.locker, evmCall });
        owner = read.ok ? read.address : null;
      } catch {
        owner = null;
      }
      saltOwners.set(key, owner);
    }
  }
  for (const order of found) {
    const key =
      String(order.factory).toLowerCase() +
      ":" +
      String(order.locker).toLowerCase() +
      ":" +
      String(order.salt).toLowerCase();
    const group = saltGroups.get(key);
    order.saltMatches = group.length;
    order.identified = false;
    order.identifiedReason = group.length > 1 ? "ambiguous-salt" : "not-read";
    if (group.length !== 1 || typeof evmCall !== "function") continue;
    const owner = saltOwners.get(key);
    if (owner !== null && owner !== undefined) {
      order.identified = owner === String(order.escrow).toLowerCase();
      order.identifiedReason = order.identified ? null : "salt-owner";
    } else {
      order.identifiedReason = "factory-read";
    }
  }

  // EACH FOUND ORDER CARRIES THE MONERO HEIGHT ITS WITHDRAWAL MAY START FROM. The rule lives here, not in a
  // page: a widget and the recovery page must not derive two different answers from one chain.
  const cache = new Map();
  let readBlockTime = evmBlockTime;
  if (typeof evmBlockTimes === "function") {
    // THE BATCH ASKS FOR EVERY ORDER CREATION IN THE ANSWER, NOT ONLY THE ONES THIS KEY MATCHED. The request
    // then looks the same for a key with no orders and one with many; only the local match decides what is returned.
    const blocks = [
      ...new Set(orders.map((order) => order.blockNumber).filter((block) => block !== null && block !== undefined)),
    ];
    let timestamps;
    try {
      timestamps = blocks.length ? await evmBlockTimes(blocks) : new Map();
      if (!timestamps || typeof timestamps.get !== "function") throw new Error("block-time-read");
    } catch {
      timestamps = new Map(blocks.map((block) => [block, new Error("block-time-read")]));
    }
    // Never fall back to per-order RPC after the caller chose a batch, including failed or missing items.
    readBlockTime = async (block) => {
      const value = timestamps.get(block);
      if (value !== null && value !== undefined && typeof value !== "number") throw new Error("block-time-read");
      return value;
    };
  }
  let tip = moneroTip;
  let header = moneroBlockTimestamp;
  let headerInfo = moneroHeader;
  let range = moneroHeaderRange;
  let network = moneroNetwork;
  let readersReason = "no-height-readers";
  if (
    (typeof tip !== "function" || (typeof header !== "function" && typeof headerInfo !== "function")) &&
    Array.isArray(xmrNodes) &&
    xmrNodes.length
  ) {
    const probed = await moneroReadersFromNodes({ nodes: xmrNodes, network: moneroNetwork, fetchImpl });
    if (probed.readers) {
      tip = tip || probed.readers.tip;
      header = header || probed.readers.headerTimestamp;
      headerInfo = headerInfo || probed.readers.header;
      range = range || probed.readers.range;
      network = network || probed.readers.network;
    } else readersReason = probed.reason || "no-height-readers";
  }
  // THE ORDER IS NATIVE, AND THE PAYING TOKEN IS NOT ON THE CHAIN. The escrow receives the settlement network's
  // native coin (`amount` is wei); which token the person swapped into it (USDC, USDT,...) belongs to the DEX/quote
  // record, not to OrderCreated or the clone. `payToken: null` plus a reason is the honest answer here; an invented
  // "USDC" would be a claim the chain does not support.
  for (const order of found) {
    order.settlementToken = "native";
    order.payToken = null;
    order.payTokenReason = "not-on-chain";
  }
  for (const order of found) {
    Object.assign(
      order,
      await recoveredStartHeight(order, {
        evmBlockTime: readBlockTime,
        moneroTip: tip,
        moneroBlockTimestamp: header,
        moneroHeader: headerInfo,
        moneroHeaderRange: range,
        cache,
        storage,
        network,
        chainId,
        readersReason,
      }),
    );
  }
  // THE XMR AMOUNT COMES FROM THE EVENT IN THE CURRENT FACTORY. The previous event has no field; those orders fall
  // back to the clone read, where word 18 is read only from a clone of the exact shape. This is data, not a
  // withdrawal verdict.
  for (const order of found) {
    if (order.xmrAmount !== null && order.xmrAmount !== undefined) {
      order.xmrAmountReason = "event";
      continue;
    }
    if (typeof evmCode !== "function") {
      order.xmrAmount = null;
      order.xmrAmountReason = "no-code-reader";
      continue;
    }
    let code;
    try {
      code = await evmCode(order.escrow);
    } catch {
      order.xmrAmount = null;
      order.xmrAmountReason = "code";
      continue;
    }
    const read = xmrAmountFromClone(code);
    order.xmrAmount = read.value;
    order.xmrAmountReason = read.reason;
  }
  return {
    swaps: found,
    // EVERY ORDER IN THE LOGS WAS READ. There is no index range to exhaust, so a result cannot be partial by
    // construction; an unreadable log request is a refusal from `readLogs`, not an incomplete answer.
    complete: true,
  };
}
