// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { posix, resolve } from "node:path";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

/** @returns {never} */
export function invalidInventory(message = "TypeScript inventory requires a resolvable, closed package surface and the pinned compiler") {
  throw new PolicyError(POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY, message);
}

// Digest of lib/typescript.js in the distribution pinned by package-lock.json.
const COMPILER_SHA256 = "569177652966bd528c319171c7dd22860dbf72bde116cbc4f644f1d02bb12e39";
const MAX_COMPILER_BYTES = 16 * 1024 * 1024;

/** @type {typeof import("typescript") | undefined} */
let pinned;
/** @returns {typeof import("typescript")} */
export function compiler() {
  if (pinned) return pinned;
  try {
    // A nested runner can resolve a hoisted compiler in the checkout. Verify
    // the locked distribution's entry point before executing any of its code.
    const require = createRequire(import.meta.url);
    const path = require.resolve("typescript");
    const info = statSync(path);
    if (!info.isFile() || info.size > MAX_COMPILER_BYTES) return invalidInventory();
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (digest !== COMPILER_SHA256) return invalidInventory();
    const manifest = resolve(path, "../../package.json");
    if (require.resolve("typescript/package.json") !== manifest || require(manifest).version !== "6.0.3") {
      return invalidInventory();
    }
    const ts = require(path);
    if (ts.version !== "6.0.3") return invalidInventory();
    pinned = ts;
    return ts;
  } catch {
    return invalidInventory();
  }
}

/**
 * Limit resolution to the package under inspection. Compiler host defaults
 * would otherwise allow aliases to resolve into an unrelated installation.
 * @param {typeof import("typescript")} ts
 * @param {(path: string) => string | undefined} readText
 * @param {string} packageDir
 * @param {ReadonlySet<string> | undefined} tracked
 * @param {boolean} runtime
 */
export function packageHost(ts, readText, packageDir, tracked, runtime) {
  /** @type {Map<string, string | undefined>} */
  const sources = new Map();
  let totalBytes = 0;
  /** @param {string} file */
  function read(file) {
    const path = posix.normalize(file);
    if (!path.startsWith("/pkg/") || (runtime && /\.[cm]?tsx?$/u.test(path))) return undefined;
    if (path.split("/").includes("node_modules")) return undefined;
    if (sources.has(path)) return sources.get(path);
    const relative = posix.join(packageDir, path.slice(5));
    if (tracked && !tracked.has(relative)) return undefined;
    const text = readText(relative);
    if (text !== undefined) {
      if (typeof text !== "string") invalidInventory();
      const bytes = Buffer.byteLength(text);
      totalBytes += bytes;
      if (bytes > 8 * 1024 * 1024 || totalBytes > 64 * 1024 * 1024) invalidInventory();
    }
    sources.set(path, text);
    return text;
  }
  /** @type {import("typescript").CompilerHost} */
  const host = {
    fileExists: file => read(file) !== undefined,
    readFile: read,
    getSourceFile(file, version) {
      const source = read(file);
      return source === undefined ? undefined : ts.createSourceFile(file, source, version, true);
    },
    getCurrentDirectory: () => "/pkg",
    getDefaultLibFileName: () => "lib.d.ts",
    getCanonicalFileName: file => file,
    getNewLine: () => "\n",
    useCaseSensitiveFileNames: () => true,
    writeFile: invalidInventory,
  };
  return host;
}

/** @typedef {import("typescript").Node} Node
 * @typedef {import("typescript").Identifier} Identifier
 */

// Use the compiler's bindings without loading imports, ambient declarations
// or tsconfig plugins. Tool reachability has already been established by the
// module graph. A parse failure must leave the ordinary wire checks in force.
/** @param {string} source @param {number} maxDepth */
export function parseTool(source, maxDepth, typed = false) {
  const ts = compiler();
  const path = typed ? "/pkg/tool.ts" : "/pkg/tool.mjs";
  const host = packageHost(ts, () => source, "", new Set([path.slice(5)]), !typed);
  const program = ts.createProgram([path], {
    allowJs: true, noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest,
  }, host);
  const file = program.getSourceFile(path);
  if (!file || program.getSyntacticDiagnostics().length) return;
  const checker = program.getTypeChecker();
  /** @type {Map<import("typescript").Symbol, Identifier[]>} */
  const uses = new Map();
  /** @type {import("typescript").CallExpression[]} */
  const dynamicImports = [];
  /** @type {Identifier[]} */
  const names = [];
  /** @type {import("typescript").StringLiteral[]} */
  const strings = [];
  /** @param {Node} node @param {number} depth */
  function visit(node, depth) {
    if (depth > maxDepth) invalidInventory("tool nesting limit exceeded");
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) dynamicImports.push(node);
    if (ts.isStringLiteral(node)) strings.push(node);
    if (ts.isIdentifier(node)) {
      names.push(node);
      let symbol = checker.getSymbolAtLocation(node);
      if (ts.isShorthandPropertyAssignment(node.parent)) symbol = checker.getShorthandAssignmentValueSymbol(node.parent);
      if (ts.isExportSpecifier(node.parent)) symbol = checker.getExportSpecifierLocalTargetSymbol(node.parent);
      if (symbol) {
        if (!uses.has(symbol)) uses.set(symbol, []);
        uses.get(symbol)?.push(node);
      }
    }
    ts.forEachChild(node, child => visit(child, depth + 1));
  }
  visit(file, 0);
  /** @param {Identifier} name */
  function references(name) {
    const symbol = checker.getSymbolAtLocation(name);
    return symbol && uses.get(symbol);
  }
  return { ts, file, checker, names, strings, references, dynamicImports };
}

/** @param {NonNullable<ReturnType<typeof parseTool>>} tool @param {import("typescript").Node} node @param {string} module @param {string} name */
export function importedFunction({ ts, checker }, node, module, name) {
  if (!ts.isIdentifier(node)) return false;
  const declarations = checker.getSymbolAtLocation(node)?.declarations;
  const declaration = declarations?.[0];
  if (!declaration || declarations?.length !== 1) return false;
  const named = ts.isImportSpecifier(declaration);
  const clause = named ? declaration.parent.parent : declaration;
  if (!ts.isImportClause(clause) || !ts.isImportDeclaration(clause.parent)) return false;
  const specifier = clause.parent.moduleSpecifier;
  if (!ts.isStringLiteral(specifier) || specifier.text !== module) return false;
  return named ? (declaration.propertyName ?? declaration.name).text === name : name === "default";
}
