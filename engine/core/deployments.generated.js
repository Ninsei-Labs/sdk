// GENERATED FILE - do not edit. Run: node tools/gen-deployment-pins.mjs --write
// Source: deployments/<vm>/<network>.json, copied from the reviewed contract release manifest.
// Factory history: deployments/history/<vm>/<network>.json, mainnet-only retired factories for recovery.
const freeze = (value) => {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
};

const DATA = {
  "arbitrum-sepolia": {
    "vm": "evm",
    "network": "arbitrum-sepolia",
    "caip2": "eip155:421614",
    "chainRef": "421614",
    "status": "live",
    "release": {
      "tag": "contracts-testnet-2026.12.31",
      "commit": "3b5c97a8ceb7391e8f4ea9f7c667dd996e98a064",
      "toolchain": "0.8.39",
      "deployedAt": "2026-12-31T11:24:00.128Z"
    },
    "anchor": {
      "kind": "block",
      "value": "342797441"
    },
    "artifacts": {
      "factory": {
        "role": "factory",
        "kind": "contract",
        "address": "0x30d91b6121faaf335b502350adda94675cf3a778",
        "addressFormat": "hex-20",
        "codeHash": "0x913885afd08d2df7c755cbca7081f0997a5b7cb134b50c82eeb016396e36ee47",
        "hashKind": "keccak256",
        "tx": {
          "kind": "hash",
          "value": "0x8f5f3401c728d15ff3c0d6736884878c5fb590a3f5b7b88c9de71e957fc303b3"
        }
      },
      "cashier": {
        "role": "cashier",
        "kind": "contract",
        "address": "0x44f676ac93ace3ef2b786c6b2ec133e0fafba5eb",
        "addressFormat": "hex-20",
        "tx": {
          "kind": "hash",
          "value": "0x8f5f3401c728d15ff3c0d6736884878c5fb590a3f5b7b88c9de71e957fc303b3"
        }
      },
      "registry": {
        "role": "registry",
        "kind": "contract",
        "address": "0x92191dc3517e15db6468628b1a493576728a9798",
        "addressFormat": "hex-20",
        "tx": {
          "kind": "hash",
          "value": "0x8f60792dac889008ec5678c6f30790730d278518d512a3b19657829896391adf"
        }
      },
      "implementation": {
        "role": "implementation",
        "kind": "contract",
        "address": "0x2a03696cc00b812cffa4e43f9c1fe0ad0027ce8e",
        "addressFormat": "hex-20",
        "codeHash": "0x898ecff1a210d694f3f9b9f8e0c20280189c323be4e2e548b2da04c56b99ea45",
        "hashKind": "keccak256",
        "tx": {
          "kind": "hash",
          "value": "0x8f5f3401c728d15ff3c0d6736884878c5fb590a3f5b7b88c9de71e957fc303b3"
        }
      }
    },
    "escrow": {
      "address": "0x30d91b6121faaf335b502350adda94675cf3a778",
      "mode": "live",
      "deploymentBlock": 342797441,
      "cashier": "0x44f676ac93ace3ef2b786c6b2ec133e0fafba5eb",
      "registry": "0x92191dc3517e15db6468628b1a493576728a9798",
      "implementationCodeHash": "0x898ecff1a210d694f3f9b9f8e0c20280189c323be4e2e548b2da04c56b99ea45"
    },
    "knownFactoryCodes": [
      "0x913885afd08d2df7c755cbca7081f0997a5b7cb134b50c82eeb016396e36ee47"
    ]
  }
};
const HISTORY_DATA = {
  "arbitrum-sepolia": [
    {
      "address": "0x30d91b6121faaf335b502350adda94675cf3a778",
      "deploymentBlock": 342797441,
      "release": {
        "tag": "contracts-testnet-2026.12.31",
        "commit": "3b5c97a8ceb7391e8f4ea9f7c667dd996e98a064",
        "toolchain": "0.8.39",
        "deployedAt": "2026-12-31T11:24:00.128Z"
      },
      "status": "live"
    }
  ]
};

export const DEPLOYMENTS = freeze(DATA);
export const DEPLOYMENT_CHAINS = freeze(Object.keys(DATA).sort());
export const DEPLOYMENT_VMS = freeze([...new Set(Object.values(DATA).map((d) => d.vm))].sort());
export const FACTORY_HISTORY = freeze(HISTORY_DATA);

// Accept a network id, a CAIP-2, or an EVM chain id. No fallback to another network: an unknown deployment is null.
export function deploymentFor(chainOrId) {
  if (chainOrId === null || chainOrId === undefined) return null;
  const value = typeof chainOrId === "object"
    ? chainOrId.id ?? chainOrId.network ?? chainOrId.caip2
    : chainOrId;
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || /^[0-9]+$/.test(String(value))) {
    return Object.values(DEPLOYMENTS).find((d) => Number(d.chainRef) === Number(value)) ?? null;
  }
  return DEPLOYMENTS[value] ?? Object.values(DEPLOYMENTS).find((d) => d.caip2 === value) ?? null;
}
