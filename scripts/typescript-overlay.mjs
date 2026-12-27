// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { posix } from "node:path";
import { compiler } from "./typescript-compiler.mjs";

// These two compilations share an output directory. A name can therefore
// resolve through a declaration emitted by the first compilation. Keep the
// reviewed clean build, lock, both configs and source closure inseparable.
const sdk = "packages/ts/";
const src = sdk + "src/";
const gen = "gen/typescript/";
const build = ["package.json", "package-lock.json", "tsconfig.json", "tsconfig.generated.json", "scripts/clean-dist.mjs"];
const reviewed = "a7b39817f64b9422d5243090e5fdf76233865baa8116d2b3c203e6a139bf6175";

/** @param {{trackedFiles: ReadonlySet<string>, generated: ReadonlySet<string>, readText: (file: string) => string}} sources */
export function compiledOverlay({ trackedFiles, generated, readText }) {
  const inputs = build.map(name => sdk + name);
  if (!inputs.every(file => trackedFiles.has(file))) return;
  const files = new Map();
  for (const file of trackedFiles) {
    if (file.startsWith(sdk + "dist/")) return;
    if (!file.startsWith(src) && !file.startsWith(gen)) continue;
    if (file.startsWith(gen) && !generated.has(file)) return;
    inputs.push(file);
  }
  const hash = createHash("sha256");
  for (const file of inputs.sort()) {
    const text = readText(file);
    hash.update(file).update("\0").update(createHash("sha256").update(text).digest());
    if (file.startsWith(src) || file.startsWith(gen)) files.set(file, text);
  }
  if (hash.digest("hex") !== reviewed) return;
  return namedOverlayExports(files, generated);
}

/**
 * Resolve only explicit, unrenamed lists through a closed virtual source
 * tree. Never consult checkout dist files, ambient typings or node_modules.
 * @param {ReadonlyMap<string,string>} files
 * @param {ReadonlySet<string>} generated
 */
export function namedOverlayExports(files, generated) {
  const ts = compiler();
  const options = {
    strict: true, noLib: true, types: [], noEmit: true,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022, rootDirs: ["/" + src, "/" + gen],
  };
  const host = ts.createCompilerHost(options);
  host.getCurrentDirectory = () => "/";
  host.fileExists = file => file.startsWith("/") && files.has(file.slice(1));
  host.readFile = file => file.startsWith("/") ? files.get(file.slice(1)) : undefined;
  host.getDirectories = () => [];
  host.directoryExists = () => true;
  host.realpath = file => file;
  host.getSourceFile = file => {
    const text = host.readFile(file);
    return text === undefined ? undefined : ts.createSourceFile(file, text, options.target, true);
  };
  const program = ts.createProgram([...files.keys()].map(file => "/" + file), options, host);
  if (program.getSyntacticDiagnostics().length) return;
  const checker = program.getTypeChecker();
  /** @param {string} file @param {string} spec */
  function resolveOverlay(file, spec) {
    if (!/^\.\/[A-Za-z0-9_/-]+\.js$/u.test(spec)) return undefined;
    const local = posix.join(posix.dirname(file), spec.slice(0, -3) + ".ts");
    const output = gen + local.slice(src.length);
    // Reject shadowing even when the compiler prefers one of the two roots.
    if (files.has(local) === files.has(output)) return undefined;
    return files.has(local) ? local : output;
  }

  /** @param {import("typescript-compiler-api").SourceFile} tree @param {string} name */
  function uniqueForward(tree, name) {
    let match;
    for (const node of tree.statements) {
      if (!ts.isExportDeclaration(node)) continue;
      if (!node.exportClause || !ts.isNamedExports(node.exportClause)) return undefined;
      for (const item of node.exportClause.elements) {
        if (item.name.text !== name) continue;
        if (match || item.propertyName || !node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) return undefined;
        match = { spec: node.moduleSpecifier.text, value: !node.isTypeOnly && !item.isTypeOnly };
      }
    }
    return match;
  }

  // The compiler resolves through aliases, including a rename followed by
  // its inverse. Require an explicit unchanged binding at every hop too.
  /** @param {string} file @param {string} name @param {number} depth
   * @param {boolean} hasValue @param {boolean} [needsValue] @returns {string | undefined} */
  function directOwner(file, name, depth, hasValue, needsValue = false) {
    if (depth > 12) return undefined;
    if (file.startsWith(gen)) return generated.has(file) && (!needsValue || hasValue) ? file : undefined;
    const tree = program.getSourceFile("/" + file);
    if (!tree) return undefined;
    const link = uniqueForward(tree, name);
    // Verbatim module emit erases type exports. Following aliases alone
    // can skip that erasure and incorrectly certify a runtime export.
    if (!link || (needsValue && !link.value)) return undefined;
    const next = resolveOverlay(file, link.spec);
    return next ? directOwner(next, name, depth + 1, hasValue, link.value) : undefined;
  }
  const sites = new Map();
  for (const tree of program.getSourceFiles()) {
    const file = tree.fileName.slice(1);
    if (!file.startsWith(src)) continue;
    for (const node of tree.statements) {
      if (!ts.isExportDeclaration(node) || !node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier) ||
          !node.exportClause || !ts.isNamedExports(node.exportClause) || !node.exportClause.elements.length) continue;
      const names = new Set();
      const verified = node.exportClause.elements.every(item => {
        if (item.propertyName || !ts.isIdentifier(item.name) || names.has(item.name.text)) return false;
        names.add(item.name.text);
        const alias = checker.getSymbolAtLocation(item.name);
        if (!alias || !(alias.flags & ts.SymbolFlags.Alias) || alias.declarations?.length !== 1) return false;
        const owner = checker.getAliasedSymbol(alias);
        if (owner.name !== item.name.text || owner.declarations?.length !== 1) return false;
        const path = owner.declarations[0]?.getSourceFile().fileName.slice(1);
        return !!path && directOwner(file, item.name.text, 0, !!(owner.flags & ts.SymbolFlags.Value)) === path;
      });
      if (!verified) continue;
      const offsets = sites.get(file) ?? new Set();
      offsets.add(node.getStart(tree));
      sites.set(file, offsets);
    }
  }
  return sites;
}
