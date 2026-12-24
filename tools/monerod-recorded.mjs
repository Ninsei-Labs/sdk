// RECORDED MONEROD ANSWERS FOR THE NODE-ANSWER GUARDS.
//
// Every file in tools/fixtures/monerod-reconcile is a raw response captured from a running monerod; its README
// records the node, the request and the date. This helper serves the recorded answer for the exact request it
// proves and records every request so a guard can assert the SDK sent the parameters a real node requires.
import { readFileSync } from "node:fs";

const DIR = new URL("./fixtures/monerod-reconcile/", import.meta.url);
const cache = new Map();

export const RECORDED = Object.freeze({
  blockHeight: 2227758,
  blockHash: "dac78b230a8b8d706f06f6a6fbc33764c80b5a6ead7d118b4d9c56554ec39568",
  blockTxid: "fe8e3c3a10d65933fb50bb7fd3e1e67dbaba67b8e44ccf1244f9f320e0b6a933",
  blockKeyImage: "eb7337c52cd9afbb629e0c3727087ea139b556611e82d791ca9c57e492b90fe9",
  poolTxid: "1dad4034717215aa1fbbace7d7d0b8f72f9d894a207137c5102c04eb95de7610",
  poolKeyImage: "b30beaa080ceadb6382ac38b98f9f43e3ddf4b5969e8b0f7c9b81349e605500b",
  unknownTxid: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  unspentKeyImage: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
});

export function recorded(name) {
  if (!cache.has(name)) {
    cache.set(name, JSON.parse(readFileSync(new URL(`${name}.json`, DIR), "utf8")));
  }
  return structuredClone(cache.get(name));
}

export function assertDecodeAsJson(request) {
  if (!request || request.decode_as_json !== true) {
    throw new Error("/get_transactions must ask decode_as_json: true");
  }
}

// A node that answers only the recorded requests. `mutate` receives a clone of the raw answer and can change one
// field for a refusal case; the positive path returns the recorded bytes' JSON unchanged.
export function recordedWireDaemon({ mutate = null } = {}) {
  const requests = [];
  const served = [];
  const answer = (name, route, request) => {
    const body = recorded(name);
    if (mutate) mutate({ name, route, body, request });
    served.push(name);
    return { ok: true, status: 200, json: async () => structuredClone(body) };
  };
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const request = typeof init.body === "string" && init.body ? JSON.parse(init.body) : {};
    requests.push({ path, request });
    if (path.endsWith("/json_rpc")) {
      if (request.method === "get_info") return answer("get-info", "info", request);
      if (request.method === "get_block") {
        if (Number(request.params && request.params.height) !== RECORDED.blockHeight) {
          return { ok: false, status: 404 };
        }
        return answer("get-block-2227758", "block", request);
      }
      if (request.method === "get_block_header_by_height") {
        if (Number(request.params && request.params.height) !== RECORDED.blockHeight) {
          return { ok: false, status: 404 };
        }
        return answer("header-2227758", "header", request);
      }
      return { ok: false, status: 404 };
    }
    if (path.endsWith("/get_transactions")) {
      assertDecodeAsJson(request);
      const hashes = (request.txs_hashes || []).map((hash) => String(hash).toLowerCase());
      if (hashes.length === 1 && hashes[0] === RECORDED.blockTxid) {
        return answer("present-block", "transactions", request);
      }
      if (hashes.length === 1 && hashes[0] === RECORDED.poolTxid) {
        return answer("present-pool", "transactions", request);
      }
      if (hashes.length === 1 && hashes[0] === RECORDED.unknownTxid) {
        return answer("unknown", "transactions", request);
      }
      return { ok: false, status: 404 };
    }
    if (path.endsWith("/is_key_image_spent")) {
      const images = (request.key_images || []).map((image) => String(image).toLowerCase());
      if (images.length === 1 && images[0] === RECORDED.blockKeyImage) {
        return answer("spent-block", "spent", request);
      }
      if (images.length === 1 && images[0] === RECORDED.poolKeyImage) {
        return answer("spent-pool", "spent", request);
      }
      if (images.length === 1 && images[0] === RECORDED.unspentKeyImage) {
        return answer("unspent", "spent", request);
      }
      return { ok: false, status: 404 };
    }
    return { ok: false, status: 404 };
  };
  return { fetch, requests, served };
}
