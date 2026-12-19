// THE SDK'S STATIC lint GATE. The check suite owns domain invariants; this file owns the mistakes a parser does
// not see: undefined names, dead code, unused bindings and accidental console output in the library.
//
// `engine` is the browser application shipped beside the library: it has DOM globals and logs on purpose, so the
// first gate covers the library and the checks rather than silently applying Node globals to it. `tools` are
// tests and build scripts; their console output is the result the caller reads. The library in `src` must not
// write to the console.
import js from "@eslint/js";

const nodeGlobals = Object.fromEntries(
  [
    "AbortController",
    "AbortSignal",
    "Buffer",
    "Headers",
    "Request",
    "Response",
    "TextDecoder",
    "TextEncoder",
    "URL",
    "URLSearchParams",
    "atob",
    "btoa",
    "clearImmediate",
    "clearInterval",
    "clearTimeout",
    "console",
    "crypto",
    "fetch",
    "globalThis",
    "localStorage",
    "performance",
    "process",
    "queueMicrotask",
    "setImmediate",
    "setInterval",
    "sessionStorage",
    "setTimeout",
    "structuredClone",
  ].map((name) => [name, "readonly"]),
);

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
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
    rules: {
      ...js.configs.recommended.rules,
      // Defensive initialisation (`let x = null` before a throwing try) is the house style, not a defect. ESLint's
      // flow rule reports it at scale; the lint gate keeps the rules that find real undefined names, dead code and
      // unused bindings instead.
      "no-useless-assignment": "off",
      "no-console": "off",
      "no-unused-vars": [
        "error",
        {
          args: "after-used",
          argsIgnorePattern: "^_",
          caughtErrors: "none",
          varsIgnorePattern: "^_",
        },
      ],
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-var": "error",
      "prefer-const": "error",
      eqeqeq: ["error", "always", { null: "ignore" }],
      "prefer-promise-reject-errors": "error",
      "no-constant-binary-expression": "error",
      "no-unreachable-loop": "error",
      "no-duplicate-imports": "error",
      // ERROR-SHAPED BUGS the recommended set leaves out. These rules catch dead branches, forgotten returns
      // in callbacks, thrown non-errors and accidental assignments that a reader can miss; the existing tree
      // passes all of them without suppressions.
      "array-callback-return": ["error", { checkForEach: false }],
      "default-param-last": "error",
      "no-constructor-return": "error",
      "no-eval": "error",
      "no-implicit-globals": "error",
      "no-implied-eval": "error",
      "no-invalid-this": "error",
      "no-multi-assign": "error",
      "no-new": "error",
      "no-new-func": "error",
      "no-prototype-builtins": "error",
      "no-redeclare": "error",
      "no-return-assign": "error",
      "no-script-url": "error",
      "no-sequences": "error",
      "no-template-curly-in-string": "error",
      "no-throw-literal": "error",
      "no-undef-init": "error",
      "no-unused-expressions": "error",
      "no-useless-call": "error",
      "no-useless-catch": "error",
      "no-useless-rename": "error",
      "no-useless-return": "error",
      "prefer-rest-params": "error",
      "prefer-spread": "error",
      radix: "error",
      // The stricter style set: shadowed names, argument mutation, mixed return shapes, `Object.hasOwn`, closures
      // in loops, redundant concatenation and self-comparison.
      "consistent-return": "error",
      "no-loop-func": "error",
      "no-param-reassign": "error",
      "no-self-compare": "error",
      "no-shadow": "error",
      "no-useless-concat": "error",
      "prefer-object-has-own": "error",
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
      "no-restricted-properties": [
        "error",
        {
          object: "Math",
          property: "random",
          message: "Use the platform CSPRNG for keys, salts and nonces.",
        },
      ],
    },
  },
  {
    // THE BROWSER-EMBEDDABLE SURFACE STAYS FREE OF NODE-ONLY DEPENDENCIES. `src/provider` is the deliberate
    // Node adapter (the package exports it as ./provider); every other src module must run in a browser without
    // a bundler polyfilling Node built-ins or globals.
    files: ["src/**/*.mjs", "src/**/*.js"],
    ignores: ["src/provider/**"],
    rules: {
      "no-restricted-globals": [
        "error",
        { name: "process", message: "src outside src/provider must stay browser-embeddable: do not use process." },
        { name: "Buffer", message: "src outside src/provider must stay browser-embeddable: do not use Buffer." },
        { name: "__dirname", message: "src outside src/provider must stay browser-embeddable: do not use __dirname." },
        {
          name: "__filename",
          message: "src outside src/provider must stay browser-embeddable: do not use __filename.",
        },
        { name: "require", message: "src outside src/provider must stay browser-embeddable: do not use require." },
        { name: "module", message: "src outside src/provider must stay browser-embeddable: do not use module." },
        { name: "exports", message: "src outside src/provider must stay browser-embeddable: do not use exports." },
        { name: "global", message: "src outside src/provider must stay browser-embeddable: do not use global." },
      ],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "node:*",
                "fs",
                "fs/promises",
                "path",
                "crypto",
                "http",
                "https",
                "os",
                "url",
                "worker_threads",
                "child_process",
              ],
              message: "src outside src/provider must stay browser-embeddable: no Node built-ins.",
            },
          ],
        },
      ],
    },
  },
];
