// ESLint flat config. Carries the build-time mandate rules from
// docs/architecture.md 5.1, 6.1 and 9.4:
//   - no @mistralai/* or any Mistral API SDK;
//   - no credential/keyring modules;
//   - no network client/server modules (http, https, net);
//   - no shell-string execution (spawn with an arg array only);
//   - no reading MISTRAL_API_KEY.
// This file is intentionally not linted by its own restricted-import rules
// (it only contains the rule definitions as strings).

import tsParser from "@typescript-eslint/parser";
import tsPlugin from "@typescript-eslint/eslint-plugin";

const bannedImportPaths = [
  {
    name: "node:child_process",
    importNames: ["exec", "execSync", "execFile", "execFileSync"],
    message:
      "Shell execution is forbidden. Use spawn() with an argument array (docs/architecture.md 9.2).",
  },
  {
    name: "child_process",
    importNames: ["exec", "execSync", "execFile", "execFileSync"],
    message:
      "Shell execution is forbidden. Use spawn() with an argument array (docs/architecture.md 9.2).",
  },
  {
    name: "node:net",
    message: "Network modules are forbidden: this program never opens a socket or a port.",
  },
  {
    name: "net",
    message: "Network modules are forbidden: this program never opens a socket or a port.",
  },
  {
    name: "node:http",
    message: "Network modules are forbidden: this program never serves or calls HTTP.",
  },
  {
    name: "http",
    message: "Network modules are forbidden: this program never serves or calls HTTP.",
  },
  {
    name: "node:https",
    message: "Network modules are forbidden: this program never serves or calls HTTP.",
  },
  {
    name: "https",
    message: "Network modules are forbidden: this program never serves or calls HTTP.",
  },
];

const bannedImportPatterns = [
  {
    group: ["@mistralai", "@mistralai/*"],
    message:
      "Direct Mistral API SDKs are forbidden. The only agent is the vibe-acp subprocess (docs/architecture.md 9.4).",
  },
  {
    group: [
      "keytar",
      "keyring",
      "libsecret",
      "secret-tool",
      "**/keytar",
      "**/keytar/*",
      "**/keyring",
      "**/keyring/*",
      "**/libsecret",
      "**/libsecret/*",
    ],
    message:
      "Credential stores are forbidden: the client never reads or stores Vibe credentials (docs/architecture.md 9.3).",
  },
];

const restrictedSyntax = [
  {
    selector:
      "MemberExpression[object.object.name='process'][object.property.name='env'][property.name='MISTRAL_API_KEY']",
    message:
      "Reading MISTRAL_API_KEY is forbidden. The child inherits env; we never read, copy or log keys.",
  },
  {
    selector: "ImportExpression[source.value=/@mistralai/]",
    message: "Direct Mistral API SDKs are forbidden, including dynamic imports.",
  },
  {
    selector: "CallExpression[callee.name='execSync']",
    message: "Shell execution is forbidden. Use spawn() with an argument array.",
  },
  {
    selector: "CallExpression[callee.name='execFileSync']",
    message: "Synchronous execution is forbidden. Use the async process manager.",
  },
  {
    selector: "CallExpression[callee.property.name='listen']",
    message: "Network servers are forbidden: this program never calls listen().",
  },
];

const sharedRules = {
  "no-restricted-imports": ["error", { paths: bannedImportPaths, patterns: bannedImportPatterns }],
  "no-restricted-syntax": ["error", ...restrictedSyntax],
};

// Phase 3 (R15) bridge exception: the host-tool bridge is local IPC only -
// a Unix socket / Windows named pipe under the temp directory, never a
// network listener. node:net (connect/listen on that pipe) is permitted
// ONLY in the two bridge files and their unit tests; everything else keeps
// the full ban. Mirrored by scripts/audit-mandate.mjs.
const bridgeImportPaths = bannedImportPaths.filter(
  (path) => path.name !== "node:net" && path.name !== "net",
);
const bridgeSyntax = restrictedSyntax.filter(
  (entry) => !entry.selector.includes("'listen'"),
);
const bridgeRules = {
  "no-restricted-imports": ["error", { paths: bridgeImportPaths, patterns: bannedImportPatterns }],
  "no-restricted-syntax": ["error", ...bridgeSyntax],
};

export default [
  {
    ignores: [
      "dist/**",
      "opencode-vibe-provider/dist/**",
      "node_modules/**",
      "coverage/**",
    ],
  },
  {
    files: ["**/*.mjs", "**/*.js"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
    },
    rules: sharedRules,
  },
  {
    files: ["**/*.ts"],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2023,
        sourceType: "module",
      },
    },
    plugins: {
      "@typescript-eslint": tsPlugin,
    },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      ...sharedRules,
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: [
      "opencode-vibe-provider/src/bridge.ts",
      "opencode-vibe-provider/src/bridge.mjs",
      "opencode-vibe-provider/tests/unit/bridge.test.ts",
      "opencode-vibe-provider/tests/unit/bridge-script.test.ts",
    ],
    rules: bridgeRules,
  },
];
