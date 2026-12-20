// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createRequire } from "node:module";
import { posix } from "node:path";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

/** @returns {never} */
function invalidInventory() {
  throw new PolicyError(POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY,
    "TypeScript inventory requires a resolvable, closed package surface and the pinned compiler");
}

/** @returns {typeof import("typescript")} */
function compiler() {
  // Consumers running only the source gate do not need a compiler installed.
  try {
    const require = createRequire(import.meta.url);
    if (require("typescript/package.json").version !== "6.0.3") return invalidInventory();
    return require("typescript");
  } catch {
    return invalidInventory();
  }
}

/** @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {string} target */
function normalizeExportPath(target) {
  const local = target.replace(/^\.\//u, "");
  if (/[\\:*\x00-\x1f]/u.test(local) || local.split("/").some(p => ["", ".", ".."].includes(p))) {
    invalidInventory();
  }
  return local;
}

/** @param {Record<string, unknown>} manifest */
function entrypoints(manifest) {
  const entries = new Set();
  /** @param {unknown} target @param {number} depth */
  function visit(target, depth) {
    if (depth > 32) invalidInventory();
    if (target === null) return;
    if (Array.isArray(target)) {
      for (const child of target) visit(child, depth + 1);
      return;
    }
    if (record(target)) {
      // When a conditional export pairs `types` (.d.ts) with runtime JS, validate
      // every sibling path for safety and inspect `types` as the authoritative API surface.
      if (typeof target.types === "string") {
        for (const child of Object.values(target)) {
          if (typeof child === "string") {
            if (!/\.(?:[cm]?[jt]sx?|wasm)$/u.test(child)) invalidInventory();
            normalizeExportPath(child);
          } else {
            visit(child, depth + 1);
          }
        }
        visit(target.types, depth + 1);
        return;
      }
      for (const child of Object.values(target)) visit(child, depth + 1);
      return;
    }
    if (typeof target !== "string" || !/\.(?:[cm]?[jt]sx?|wasm)$/u.test(target)) invalidInventory();
    const local = normalizeExportPath(target);
    if (!local.endsWith(".wasm")) entries.add(local);
  }
  const hasTopLevelTypes = typeof manifest.types === "string" || typeof manifest.typings === "string";
  for (const key of ["types", "typings", "exports", "main", "module"]) {
    if (!Object.hasOwn(manifest, key)) continue;
    if (hasTopLevelTypes && (key === "main" || key === "module")) {
      if (typeof manifest[key] !== "string" || !/\.[cm]?[jt]sx?$/u.test(manifest[key])) invalidInventory();
      normalizeExportPath(manifest[key]);
      continue;
    }
    visit(manifest[key], 0);
  }
  if (!entries.size || manifest.typesVersions !== undefined) invalidInventory();
  return [...entries].sort();
}

/**
 * Limit resolution to the package under inspection. Compiler host defaults
 * would otherwise allow aliases to resolve into an unrelated installation.
 * @param {typeof import("typescript")} ts
 * @param {(path: string) => string | undefined} readText
 * @param {string} packageDir
 * @param {ReadonlySet<string> | undefined} tracked
 */
function packageHost(ts, readText, packageDir, tracked) {
  /** @type {Map<string, string | undefined>} */
  const sources = new Map();
  /** @param {string} file */
  function read(file) {
    const path = posix.normalize(file);
    if (!path.startsWith("/pkg/")) return undefined;
    if (sources.has(path)) return sources.get(path);
    const relative = posix.join(packageDir, path.slice(5));
    if (tracked && !tracked.has(relative)) return undefined;
    const text = readText(relative);
    if (text !== undefined && (typeof text !== "string" || Buffer.byteLength(text) > 8 * 1024 * 1024)) {
      invalidInventory();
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

/**
 * @param {Readonly<{packageJson: unknown, readText: (path: string) => string | undefined,
 * packageDir?: string, trackedFiles?: ReadonlySet<string>}>} input
 */
export function extractTypeScriptPublishedApi({ packageJson, readText, packageDir = ".", trackedFiles }) {
  if (!record(packageJson) || posix.isAbsolute(packageDir) || packageDir.split("/").includes("..")) invalidInventory();
  const ts = compiler();
  const names = entrypoints(packageJson);
  const host = packageHost(ts, readText, packageDir, trackedFiles);
  const roots = names.map(name => "/pkg/" + name);
  const program = ts.createProgram(roots, {
    noEmit: true, noLib: true, strict: true, allowJs: true, types: [],
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  }, host);
  if (program.getSyntacticDiagnostics().length) invalidInventory();
  const checker = program.getTypeChecker();
  const symbols = [];
  for (const source of program.getSourceFiles()) {
    for (const statement of source.statements) {
      if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier) continue;
      if (!checker.getSymbolAtLocation(statement.moduleSpecifier)) invalidInventory();
    }
  }
  for (const root of roots) {
    const source = program.getSourceFile(root);
    const module = source && checker.getSymbolAtLocation(source);
    if (!module) invalidInventory();
    const exports = checker.getExportsOfModule(module);
    if (!exports.length) invalidInventory();
    for (const item of exports) {
      const target = item.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(item) : item;
      const declaration = target.declarations?.[0];
      if (!declaration) invalidInventory();
      const origin = declaration.getSourceFile();
      symbols.push({
        name: item.getName(), kind: ts.SyntaxKind[declaration.kind],
        file: posix.join(packageDir, origin.fileName.slice(5)),
        line: origin.getLineAndCharacterOfPosition(declaration.getStart()).line + 1,
        reexport: source !== origin, originalName: target.getName(),
      });
    }
  }
  return { packageName: packageJson.name, entrypoints: names, symbols };
}

/**
 * Parse implementation modules with the same compiler used for public exports.
 * Nested callbacks have their own control flow, independent of their callers.
 * @param {string} path
 * @param {string} text
 */
export function inspectJavaScript(path, text) {
  const ts = compiler();
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  /** @type {Set<string>} */
  const imports = new Set();
  /** @type {Array<Readonly<{name: string, complexity: number, nesting: number}>>} */
  const functions = [];
  /** @param {import("typescript").Node} node */
  function inspect(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)) imports.add(node.moduleSpecifier.text);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] && ts.isStringLiteral(node.arguments[0])) imports.add(node.arguments[0].text);
    if (ts.isFunctionLike(node)) {
      const name = node.name?.getText(source) ??
        (ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(source) : "<callback>");
      let complexity = 1;
      let nesting = 0;
      /** @param {import("typescript").Node} part @param {number} depth */
      function measure(part, depth) {
        if (ts.isFunctionLike(part)) return;
        if (ts.isIfStatement(part) || ts.isIterationStatement(part, false) ||
            ts.isSwitchStatement(part) || ts.isCatchClause(part) || ts.isConditionalExpression(part)) {
          if (!(ts.isIfStatement(part.parent) && part.parent.elseStatement === part)) depth++;
          nesting = Math.max(depth, nesting);
          if (!ts.isSwitchStatement(part)) complexity++;
        }
        if (ts.isCaseClause(part) || part.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
            part.kind === ts.SyntaxKind.BarBarToken) complexity++;
        ts.forEachChild(part, child => measure(child, depth));
      }
      ts.forEachChild(node, child => measure(child, 0));
      functions.push({ name, complexity, nesting });
    }
    ts.forEachChild(node, inspect);
  }
  inspect(source);
  return { imports: [...imports], functions };
}
