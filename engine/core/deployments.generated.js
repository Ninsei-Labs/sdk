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
      "tag": "contracts-testnet-2026.12.04-fix",
      "commit": "40b376be873ca3581d13994ab97b09b9441c5707",
      "toolchain": "0.8.38",
      "deployedAt": "2026-12-04T16:05:19.497Z"
    },
    "anchor": {
      "kind": "block",
      "value": "334990793"
    },
    "artifacts": {
      "factory": {
        "role": "factory",
        "kind": "contract",
        "address": "0xe692b3526f79d85f666af4b506999f78e0e016c9",
        "addressFormat": "hex-20",
        "codeHash": "0x26a50544055c36ac71fba341b5b7d29dae30ce3c615860a6da372da4353ff856",
        "hashKind": "keccak256",
        "tx": {
          "kind": "hash",
          "value": "0xc7342b91228a70e03a969a08e00595bc1c531a6cbd126f27b9596a60c69b1dab"
        }
      },
      "cashier": {
        "role": "cashier",
        "kind": "contract",
        "address": "0x61636D67f14de81Bc01495f8b2A1071EA609BF89",
        "addressFormat": "hex-20",
        "tx": {
          "kind": "hash",
          "value": "0xc7342b91228a70e03a969a08e00595bc1c531a6cbd126f27b9596a60c69b1dab"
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
        "address": "0xb4B3eD2Ff200a35D50dd49020f3D81fD8B6f111d",
        "addressFormat": "hex-20",
        "codeHash": "0x9715e61fe70c00dee1cc185e9fc0044aacc1bf94a27edf3db463bc9648e1fefb",
        "hashKind": "keccak256",
        "tx": {
          "kind": "hash",
          "value": "0xc7342b91228a70e03a969a08e00595bc1c531a6cbd126f27b9596a60c69b1dab"
        }
      }
    },
    "escrow": {
      "address": "0xe692b3526f79d85f666af4b506999f78e0e016c9",
      "mode": "live",
      "deploymentBlock": 334990793,
      "cashier": "0x61636D67f14de81Bc01495f8b2A1071EA609BF89",
      "registry": "0x92191dc3517e15db6468628b1a493576728a9798",
      "implementationCodeHash": "0x9715e61fe70c00dee1cc185e9fc0044aacc1bf94a27edf3db463bc9648e1fefb"
    },
    "knownFactoryCodes": [
      "0x26a50544055c36ac71fba341b5b7d29dae30ce3c615860a6da372da4353ff856"
    ]
  }
};
const HISTORY_DATA = {
  "arbitrum-sepolia": [
    {
      "address": "0xe692b3526f79d85f666af4b506999f78e0e016c9",
      "deploymentBlock": 334990793,
      "release": {
        "tag": "contracts-testnet-2026.12.04-fix",
        "commit": "40b376be873ca3581d13994ab97b09b9441c5707",
        "toolchain": "0.8.38",
        "deployedAt": "2026-12-04T16:05:19.497Z"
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
