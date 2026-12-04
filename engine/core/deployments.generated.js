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
      "tag": "contracts-testnet-2026.12.04",
      "commit": "8b66dea8c84116dcbd9016c7a18dac9dfcd63542",
      "toolchain": "0.8.38",
      "deployedAt": "2026-12-04T15:36:06.370Z"
    },
    "anchor": {
      "kind": "block",
      "value": "334985675"
    },
    "artifacts": {
      "factory": {
        "role": "factory",
        "kind": "contract",
        "address": "0xa7f6931ab502eed2f33797d29f872324104e149b",
        "addressFormat": "hex-20",
        "codeHash": "0x26a50544055c36ac71fba341b5b7d29dae30ce3c615860a6da372da4353ff856",
        "hashKind": "keccak256",
        "tx": {
          "kind": "hash",
          "value": "0x5a19f7937bf14efa93004c0d38558ed38c24a6d59ffd60bf15d3eb65d7c26aeb"
        }
      },
      "cashier": {
        "role": "cashier",
        "kind": "contract",
        "address": "0xF41E49f90687B6eCCb2CB2887BA9805DE5eE4f3a",
        "addressFormat": "hex-20",
        "tx": {
          "kind": "hash",
          "value": "0x5a19f7937bf14efa93004c0d38558ed38c24a6d59ffd60bf15d3eb65d7c26aeb"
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
        "address": "0x0c2d166BedfE69b1895aE6236B9158Eb1Af89fB8",
        "addressFormat": "hex-20",
        "codeHash": "0x9715e61fe70c00dee1cc185e9fc0044aacc1bf94a27edf3db463bc9648e1fefb",
        "hashKind": "keccak256",
        "tx": {
          "kind": "hash",
          "value": "0x5a19f7937bf14efa93004c0d38558ed38c24a6d59ffd60bf15d3eb65d7c26aeb"
        }
      }
    },
    "escrow": {
      "address": "0xa7f6931ab502eed2f33797d29f872324104e149b",
      "mode": "live",
      "deploymentBlock": 334985675,
      "cashier": "0xF41E49f90687B6eCCb2CB2887BA9805DE5eE4f3a",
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
      "address": "0xa7f6931ab502eed2f33797d29f872324104e149b",
      "deploymentBlock": 334985675,
      "release": {
        "tag": "contracts-testnet-2026.12.04",
        "commit": "8b66dea8c84116dcbd9016c7a18dac9dfcd63542",
        "toolchain": "0.8.38",
        "deployedAt": "2026-12-04T15:36:06.370Z"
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
