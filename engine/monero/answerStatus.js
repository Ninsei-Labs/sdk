// ONE STATUS RULE FOR EVERY MONEROD ANSWER USED AS EVIDENCE.
//
// A successful JSON-RPC answer carries `status: "OK"` inside its `result`; a direct endpoint answer carries it at
// the top level. Only the exact string "OK" is accepted. A missing, BUSY or foreign status is a refusal: the
// caller must treat the read as incomplete with the node named, never as an empty block, an empty pool or an
// absent transaction.

/**
 * The status of a daemon answer on the envelope its transport uses.
 *
 * `envelope` is "result" for JSON-RPC (`result.status`) and "direct" for `/get_transactions`,
 * `/get_transaction_pool_hashes` and `/is_key_image_spent` (`status`). A missing or non-string value is `null`.
 */
export function answerStatus(answer, envelope = "direct") {
  if (!answer || typeof answer !== "object") return null;
  const holder = envelope === "result" ? answer.result : answer;
  if (!holder || typeof holder !== "object") return null;
  return typeof holder.status === "string" ? holder.status : null;
}

/**
 * Why an answer may not be used, or null when its status is "OK".
 *
 * A JSON-RPC `{ error: ... }` answer keeps the caller's existing error path; the status gate does not turn it
 * into an empty or missing answer, and existing refusal reasons stay in place. `busy` names the daemon's BUSY
 * status; a missing or foreign status is `rpc-status`.
 */
export function statusRefusal(answer, envelope = "direct") {
  if (envelope === "result" && answer && typeof answer === "object" && answer.error) return null;
  const status = answerStatus(answer, envelope);
  if (status === "OK") return null;
  return { status, why: status === "BUSY" ? "busy" : "rpc-status" };
}
