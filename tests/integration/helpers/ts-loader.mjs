// Minimal ESM loader that lets a plain `node` child process import the
// TypeScript sources directly (used only by helpers/client-runner.mjs).
//
// The repository has no tsx/ts-node runtime and dist/ is gitignored, so the
// client-crash test cannot rely on a build step. Two hooks are enough:
//   - resolve: map a relative "./x.js" specifier onto "./x.ts"/".tsx" when that
//     file exists (NodeNext writes .js but the source of truth is .ts);
//   - load:    transpile .ts/.tsx with the TypeScript API, types erased.
// This file is intentionally plain .mjs: tsconfig.json does not include it and
// it must run before any TypeScript compiler exists in the child process.

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const TRY_EXTENSIONS = [".ts", ".tsx"];

function candidateUrl(specifier, parentUrl, extension) {
  const base = specifier.slice(0, -3);
  const url = new URL(`${base}${extension}`, parentUrl);
  return existsSync(fileURLToPath(url)) ? url.href : null;
}

export async function resolve(specifier, context, next) {
  const relative = specifier.startsWith("./") || specifier.startsWith("../");
  if (relative && specifier.endsWith(".js") && context.parentURL !== undefined) {
    for (const extension of TRY_EXTENSIONS) {
      const url = candidateUrl(specifier, context.parentURL, extension);
      if (url !== null) return { url, shortCircuit: true };
    }
  }
  return next(specifier, context);
}

export async function load(url, context, next) {
  if (!url.endsWith(".ts") && !url.endsWith(".tsx")) {
    return next(url, context);
  }
  const source = readFileSync(new URL(url), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
      verbatimModuleSyntax: false,
    },
    fileName: new URL(url).pathname,
  }).outputText;
  return { format: "module", source: output, shortCircuit: true };
}
