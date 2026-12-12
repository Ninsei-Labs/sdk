// THE SDK'S STATIC lint GATE. The check suite owns domain invariants; this file owns the mistakes a parser does
// not see: undefined names, dead code, unused bindings and accidental console output in the library.
//
// `engine` is the browser application shipped beside the library: it has DOM globals and logs on purpose, so the
// first gate covers the library and the checks rather than silently applying Node globals to it. `tools` are
// tests and build scripts; their console output is the result the caller reads. The library in `src` must not
// write to the console.
import js from "@eslint/js";

const nodeGlobals = Object.fromEntries([
  "AbortController", "AbortSignal", "Buffer", "Headers", "Request", "Response", "TextDecoder", "TextEncoder",
  "URL", "URLSearchParams", "atob", "btoa", "clearImmediate", "clearInterval", "clearTimeout", "console",
  "crypto", "fetch", "globalThis", "localStorage", "performance", "process", "queueMicrotask", "setImmediate",
  "setInterval", "sessionStorage", "setTimeout", "structuredClone",
].map((name) => [name, "readonly"]));

export default [
  {
    ignores: [
      "assets/vendors/**",
      "deployments/**",
      "docs/**",
      "engine/**",
      "node_modules/**",
      "test/**",
      "tools/fixtures/**",
    ],
  },
  {
    files: ["src/**/*.mjs", "src/**/*.js", "tools/**/*.mjs"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: nodeGlobals,
    },
    rules: {
      ...js.configs.recommended.rules,
      // Defensive initialisation (`let x = null` before a throwing try) is the house style, not a defect. ESLint's
      // flow rule reports it at scale; the lint gate keeps the rules that find real undefined names, dead code and
      // unused bindings instead.
      "no-useless-assignment": "off",
      "no-console": "off",
      "no-unused-vars": ["error", {
        args: "after-used",
        argsIgnorePattern: "^_",
        caughtErrors: "none",
        varsIgnorePattern: "^_",
      }],
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-var": "error",
      "prefer-const": "error",
      "eqeqeq": ["error", "always", { null: "ignore" }],
      "prefer-promise-reject-errors": "error",
      "no-constant-binary-expression": "error",
      "no-unreachable-loop": "error",
      "no-duplicate-imports": "error",
    },
  },
  {
    files: ["src/**/*.mjs", "src/**/*.js"],
    rules: {
      // A LIBRARY WRITES TO ITS CALLER, NEVER TO THE CONSOLE. The browser app and the test tools have their own
      // output; the SDK source must keep the consumer's console clean.
      "no-console": "error",
      // KEYS, SALTS AND NONCES ARE NOT RANDOM ENOUGH FROM Math.random. The cryptographic paths use the platform
      // CSPRNG; this rule keeps a future edit from quietly changing that.
      "no-restricted-properties": ["error", {
        object: "Math",
        property: "random",
        message: "Use the platform CSPRNG for keys, salts and nonces.",
      }],
    },
  },
];
