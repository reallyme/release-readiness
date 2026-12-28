// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { posix } from "node:path";
import { tokenize } from "./protobuf-lex.mjs";
import { sdkGenerationData } from "./javascript-generator-data.mjs";
import { installedGraph } from "./sdk-test-programs.mjs";
import { builtinTargets } from "./javascript-module-scope.mjs";
import { compiler, importedFunction, parseTool } from "./typescript-compiler.mjs";

/** @typedef {NonNullable<ReturnType<typeof parseTool>>} Tool
 * @typedef {Parameters<typeof import("./typescript-overlay.mjs").compiledOverlay>[0] & {generatorInputs?: ReadonlySet<string>,
 * projectedApi?: ReturnType<typeof import("./mixed-projections.mjs").projectedApi>}} Sources */
const src = "packages/ts/src/";

// A local source export makes a function importable inside the package. The
// reviewed package map above admits only the explicit facade roots below,
// plus descriptor-generated subtrees. Count every in-package reference,
// including shorthand captures, before treating any such function as private.
/** @typedef {Map<string, Map<number, string>>} PrivateCalls
 * @typedef {import("typescript-compiler-api").Symbol} TSymbol
 * @typedef {import("typescript-compiler-api").Node} TNode
 * @typedef {import("typescript-compiler-api").Identifier} TName
 * @typedef {import("typescript-compiler-api").TypeChecker} TChecker
 * @typedef {typeof import("typescript-compiler-api")} TApi
 */

// The reviewed build pins both the lock and the literal loader. This edge
// resolves to an external Wasm initializer, never to a local SDK export.
// Computed or attributed imports remain opaque even inside that loader.
/** @param {TApi} ts @param {import("typescript-compiler-api").CallExpression} node */
function externalCodecImport(ts, node) {
  const specifier = node.arguments[0];
  const awaited = node.parent;
  const binding = awaited.parent;
  return (
    node.getSourceFile().fileName === "/" + src + "loadCodec.ts" &&
    node.arguments.length === 1 &&
    !node.typeArguments &&
    specifier &&
    ts.isStringLiteral(specifier) &&
    specifier.getText() === '"@reallyme/codec/wasm/reallyme_codec_wasm.js"' &&
    ts.isAwaitExpression(awaited) &&
    ts.isVariableDeclaration(binding) &&
    binding.initializer === awaited &&
    ts.isIdentifier(binding.name) &&
    binding.name.text === "codecModule" &&
    ts.isVariableDeclarationList(binding.parent) &&
    !!(binding.parent.flags & ts.NodeFlags.Const)
  );
}

/** @param {TApi} ts @param {TNode} node @param {boolean} reviewedBuild */
function opaqueLookup(ts, node, reviewedBuild) {
  if (ts.isIdentifier(node) && /^(require|eval|Function)$/u.test(node.text)) return true;
  if (ts.isNamespaceImport(node) || ts.isWithStatement(node) || ts.isModuleDeclaration(node)) return true;
  if (ts.isImportTypeNode(node) && !node.qualifier) return true;
  if (
    ts.isImportEqualsDeclaration(node) ||
    ts.isExportAssignment(node) ||
    (ts.isExportDeclaration(node) && (!node.exportClause || !ts.isNamedExports(node.exportClause)))
  )
    return true;
  if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword) return false;
  if (reviewedBuild && externalCodecImport(ts, node)) return false;
  const file = node.getSourceFile();
  return !builtinTargets(file.fileName, file.text);
}

/** @typedef {import("typescript-compiler-api").Program} Program
 * @typedef {Map<TSymbol, {name:TName, at:number, file:string, calls:number}>} Candidates */

/** @param {TApi} ts @param {import("typescript-compiler-api").ImportDeclaration | import("typescript-compiler-api").ExportDeclaration} edge */
function erased(ts, edge) {
  if (ts.isExportDeclaration(edge))
    return (
      edge.isTypeOnly ||
      (!!edge.exportClause &&
        ts.isNamedExports(edge.exportClause) &&
        edge.exportClause.elements.every((el) => el.isTypeOnly))
    );
  const clause = edge.importClause;
  return (
    clause?.isTypeOnly ||
    (!clause?.name &&
      clause?.namedBindings &&
      ts.isNamedImports(clause.namedBindings) &&
      clause.namedBindings.elements.length > 0 &&
      clause.namedBindings.elements.every((el) => el.isTypeOnly))
  );
}

/** @param {Program} program @param {ReadonlySet<string>} roots */
function reachableModules(program, roots) {
  const ts = compiler();
  const checker = program.getTypeChecker();
  // Do not grant authority to an unreachable file containing only a test call.
  // Follow compiler-resolved static value edges from the actual package roots.
  const reachable = new Set(roots);
  for (const file of reachable) {
    const tree = program.getSourceFile("/" + file);
    if (!tree) return;
    for (const statement of tree.statements) {
      if (
        !(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) ||
        !statement.moduleSpecifier ||
        !ts.isStringLiteral(statement.moduleSpecifier) ||
        !statement.moduleSpecifier.text.startsWith(".")
      )
        continue;
      if (erased(ts, statement)) continue;
      const target = checker.getSymbolAtLocation(statement.moduleSpecifier)?.declarations;
      if (!target?.[0] || target.length !== 1 || !ts.isSourceFile(target[0])) return;
      reachable.add(target[0].fileName.slice(1));
    }
  }
  return reachable;
}

/** @param {Program} program @param {ReadonlySet<string>} roots @param {ReadonlySet<string>} generated @param {ReadonlySet<string>} reachable */
function functions(program, roots, generated, reachable) {
  const ts = compiler();
  const checker = program.getTypeChecker();
  /** @type {Candidates} */
  const candidates = new Map();
  for (const tree of program.getSourceFiles()) {
    const file = tree.fileName.slice(1);
    if (!reachable.has(file)) continue;
    if (!file.startsWith(src) || generated.has(file) || roots.has(file)) continue;
    for (const node of tree.statements) {
      if (
        !ts.isFunctionDeclaration(node) ||
        !node.name ||
        !node.body ||
        node.asteriskToken ||
        !/^[a-z]\w*$/u.test(node.name.text) ||
        node.modifiers?.[0]?.kind !== ts.SyntaxKind.ExportKeyword ||
        node.modifiers.some((m) => m.kind !== ts.SyntaxKind.ExportKeyword && m.kind !== ts.SyntaxKind.AsyncKeyword)
      )
        continue;
      const symbol = checker.getSymbolAtLocation(node.name);
      if (symbol?.declarations?.length !== 1 || symbol.declarations[0] !== node) continue;
      candidates.set(symbol, { name: node.name, at: node.getStart(tree), file, calls: 0 });
    }
  }
  return candidates;
}

// A reference through a different facade can have the same final symbol.
// Require the named value import to point straight to the declaring file.
/** @param {TSymbol} binding @param {TName} owner @param {TChecker} checker */
function directImport(binding, owner, checker) {
  const ts = compiler();
  const [item] = binding.declarations ?? [];
  if (!item || binding.declarations?.length !== 1 || !ts.isImportSpecifier(item) ||
      item.propertyName || item.isTypeOnly || item.parent.parent.isTypeOnly ||
      item.name.text !== owner.text) return false;
  const statement = item.parent.parent.parent;
  if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
      !statement.moduleSpecifier.text.startsWith(".")) return false;
  const targets = checker.getSymbolAtLocation(statement.moduleSpecifier)?.declarations;
  return targets?.length === 1 && targets[0] === owner.getSourceFile();
}

/** @param {TName} node @param {boolean} used @param {Candidates} candidates @param {TChecker} checker */
function reference(node, used, candidates, checker) {
  const ts = compiler();
  const parent = node.parent;
  const binding =
    ts.isShorthandPropertyAssignment(parent) && parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(parent)
      : checker.getSymbolAtLocation(node);
  if (!binding) return;
  const symbol = binding.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(binding) : binding;
  const candidate = candidates.get(symbol);
  if (!candidate || node === candidate.name) return;
  if (
    ts.isImportSpecifier(parent) &&
    !parent.propertyName &&
    parent.name === node &&
    !parent.isTypeOnly &&
    !parent.parent.parent.isTypeOnly
  )
    return;
  if (
    ts.isCallExpression(parent) &&
    parent.expression === node &&
    !parent.questionDotToken &&
    node.text === candidate.name.text
  ) {
    // Calling a helper in its own module neither exports the function
    // nor proves it has a caller elsewhere in the installed package.
    if (node.getSourceFile() === candidate.name.getSourceFile() && binding === symbol) return;
    if (!directImport(binding, candidate.name, checker)) candidates.delete(symbol);
    else if (used) candidate.calls++;
  } else {
    candidates.delete(symbol);
  }
}

/** @param {Program} program @param {ReadonlySet<string>} reachable @param {Candidates} candidates @param {boolean} reviewedBuild */
function checkUses(program, reachable, candidates, reviewedBuild) {
  const ts = compiler();
  const checker = program.getTypeChecker();
  for (const tree of program.getSourceFiles()) {
    /** @type {TNode[]} */
    const pending = [tree];
    const used = reachable.has(tree.fileName.slice(1));
    for (const node of pending) {
      ts.forEachChild(node, (child) => {
        pending.push(child);
      });
      if (opaqueLookup(ts, node, reviewedBuild)) return false;
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text.startsWith(".") &&
        !checker.getSymbolAtLocation(node.moduleSpecifier)
      )
        return false;
      if (!ts.isIdentifier(node)) continue;
      reference(node, used, candidates, checker);
    }
  }
  return true;
}

/** @param {import("typescript-compiler-api").Program} program @param {ReadonlySet<string>} roots
 * @param {ReadonlySet<string>} generated @param {boolean} [reviewedBuild] @returns {PrivateCalls} */
export function internalCalls(program, roots, generated, reviewedBuild = false) {
  const ts = compiler();
  const checker = program.getTypeChecker();
  if (!roots.size || program.getSyntacticDiagnostics().length) return new Map();
  const reachable = reachableModules(program, roots);
  if (!reachable) return new Map();
  const candidates = functions(program, roots, generated, reachable);
  /** @param {TSymbol} symbol */
  const owner = (symbol) => (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
  for (const file of roots) {
    const tree = program.getSourceFile("/" + file);
    const module = tree && checker.getSymbolAtLocation(tree);
    if (!module) return new Map();
    for (const symbol of checker.getExportsOfModule(module)) candidates.delete(owner(symbol));
  }
  if (!checkUses(program, reachable, candidates, reviewedBuild)) return new Map();
  /** @type {PrivateCalls} */
  const result = new Map();
  for (const { calls, name, at, file } of candidates.values()) {
    if (!calls) continue;
    const sites = result.get(file) ?? new Map();
    sites.set(at, name.text);
    result.set(file, sites);
  }
  return result;
}

// A generation module may export a helper to another step of the same
// build. Follow named imports from the actual driver and require direct
// compiler-resolved calls. Keep publication and runtime codec checks intact.
/** @param {Sources} sources */
export function sdkCompilerCalls(sources) {
  const { generated, generatorInputs, trackedFiles, readText } = sources;
  /** @type {Map<string, ReturnType<typeof import("./typescript-overlay.mjs").compilerSites>>} */
  const result = new Map();
  if (
    !generatorInputs ||
    !verifiedPlan(generatorInputs, generated, trackedFiles) ||
    !installedGraph(trackedFiles, readText)
  )
    return result;
  const entry = "scripts/generation/generate-sdk-views.mjs";
  /** @type {Map<string, Tool>} */
  const modules = new Map();
  /** @type {Map<string, Set<string>>} */
  const calls = new Map();
  const queue = new Set([entry, "scripts/generation/generate-native-views.mjs"]);
  const indirect = new Set();
  for (const path of queue) {
    if (!generatorInputs.has(path)) return result;
    const tool = parseTool(readText(path), 128);
    if (!tool || tool.dynamicImports.length) return result;
    modules.set(path, tool);
    if (!directImports(path, tool, queue, calls, indirect)) return result;
  }
  const verified = viewLiterals(modules.get(entry), sources, reviewedViews);
  if (verified) result.set(entry, { sites: verified, independent: new Set(), uncertain: new Set() });
  for (const [path, tool] of modules) {
    const { ts, file } = tool;
    const independent = new Set();
    for (const item of file.statements) {
      if (!ts.isFunctionDeclaration(item) || !item.name || !item.body || !calls.get(path)?.has(item.name.text))
        continue;
      if (indirect.has(path + ":" + item.name.text)) continue;
      const exported = item.modifiers?.find((mod) => mod.kind === ts.SyntaxKind.ExportKeyword);
      if (exported && item.modifiers?.length === 1) independent.add(exported.getStart(file));
    }
    if (independent.size) {
      const sites = descriptorSites(path, tool, calls.get(path), independent);
      result.set(path, { independent, sites, uncertain: new Set() });
    }
  }
  return withGenerationData(sources, result, modules, calls);
}

/** @param {Sources} sources
 * @param {Map<string, ReturnType<typeof import("./typescript-overlay.mjs").compilerSites>>} result
 * @param {Map<string, Tool>} modules @param {Map<string, Set<string>>} calls */
function withGenerationData(sources, result, modules, calls) {
  const wallet = "scripts/generation/generate-wallet-views.mjs";
  const checked = result.get(wallet)?.independent.size === 1 && calls.get(wallet)?.has("walletViews");
  const data = sdkGenerationData(sources, checked ? modules.get(wallet) : undefined);
  for (const [path, offset] of data) {
    const proof = result.get(path);
    if (proof) proof.sites.add(offset);
    else result.set(path, { sites: new Set([offset]), independent: new Set(), uncertain: new Set() });
  }
  return result;
}

/** @param {string} path @param {Tool} tool @param {Set<string>} queue @param {Map<string,Set<string>>} calls @param {Set<string>} indirect */
function directImports(path, tool, queue, calls, indirect) {
  const { ts, file, references } = tool;
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node)) continue;
    if (!ts.isStringLiteral(node.moduleSpecifier)) return false;
    const spec = node.moduleSpecifier.text;
    if (spec.startsWith("node:")) continue;
    const named = node.importClause?.namedBindings;
    if (!/^\.\/[a-z-]+\.mjs$/u.test(spec) || node.importClause?.name || !named || !ts.isNamedImports(named))
      return false;
    const child = posix.join(posix.dirname(path), spec);
    if (!calls.has(child)) calls.set(child, new Set());
    queue.add(child);
    for (const item of named.elements) {
      const uses = references(item.name);
      if (
        item.propertyName ||
        !uses ||
        uses.length < 2 ||
        !uses.every(
          (id) =>
            id === item.name ||
            (ts.isCallExpression(id.parent) && id.parent.expression === id && !id.parent.questionDotToken),
        )
      ) {
        // One direct import cannot certify other consumers of the same binding.
        indirect.add(child + ":" + (item.propertyName ?? item.name).text);
        continue;
      }
      calls.get(child)?.add(item.name.text);
    }
  }
  return true;
}

/** @param {ReadonlySet<string>} inputs @param {ReadonlySet<string>} outputs @param {ReadonlySet<string>} tracked */
function verifiedPlan(inputs, outputs, tracked) {
  /** @param {ReadonlySet<string>} files */
  const stamp = (files) =>
    createHash("sha256")
      .update([...files].sort().join("\0"))
      .digest("hex");
  return (
    stamp(inputs) === "55e9fcf67f529c1b124d411a223919662691b5a708cf689b93b11e8a256cb44c" &&
    stamp(outputs) === "f2eaaf60ba8a537f5df8cff8d22ac1fb16bc26084a64346ba7a87b0e30b21a91" &&
    [...inputs, ...outputs].every((path) => tracked.has(path))
  );
}

/** @param {string} path @param {Tool} tool @param {ReadonlySet<string>|undefined} callers
 * @param {ReadonlySet<number>} independent */
function descriptorSites(path, tool, callers, independent) {
  /** @type {Set<number>} */
  const sites = new Set();
  if (path !== "scripts/generation/generate-sdk-diagnostics.mjs" ||
      !callers?.has("sdkDiagnostics") || independent.size !== 1) return sites;
  const offset = descriptorHashSite(tool);
  if (offset !== undefined) sites.add(offset);
  return sites;
}

// This one string is consumed by the descriptor compatibility hash. No
// serialized value is retained or written by the SDK. The generation plan
// and installed graph bind the driver, the three outputs and all importers.
/** @param {Tool} tool */
function descriptorHashSite(tool) {
  const { file, ts, references } = tool;
  const functions = file.statements.filter(ts.isFunctionDeclaration);
  const definition = functions.find(fn => fn.name?.text === "definition");
  const block = functions.find(fn => fn.name?.text === "reasons")?.body;
  if (!definition?.name || !block || builtinTargets(file.fileName, file.text)) return;
  const [read, hash, guard] = block.statements;
  if (!read || !hash || !guard || !ts.isVariableStatement(read) || !ts.isVariableStatement(hash) ||
      !ts.isIfStatement(guard)) return;
  if (read.getText(file) !== 'const sdk = definition(files, "reallyme/identity/native/v1/sdk.proto", "reallyme.identity.native.v1", "IdentitySdkErrorReason");' ||
      hash.getText(file) !== 'const digest = createHash("sha256").update(JSON.stringify(sdk)).digest("hex");' ||
      guard.expression.getText(file) !== 'digest !== "3da78dec9b51d134af3591a3ccf940ceaec0f1f38bb83989d8fb1c7aa9965556"' ||
      guard.thenStatement.getText(file).trim() !== "{\n    throw new DiagnosticSchemaError();\n  }") return;
  const init = read.declarationList.declarations[0]?.initializer;
  if (!init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression) ||
      !references(init.expression)?.includes(definition.name)) return;
  return encodedDescriptor(tool, hash);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").VariableStatement} hash */
function encodedDescriptor(tool, hash) {
  const { ts, file } = tool;
  const digest = hash.declarationList.declarations[0]?.initializer;
  if (!digest || !ts.isCallExpression(digest) || !ts.isPropertyAccessExpression(digest.expression)) return;
  const update = digest.expression.expression;
  if (!ts.isCallExpression(update) || !ts.isPropertyAccessExpression(update.expression)) return;
  const sha = update.expression.expression;
  const encoded = update.arguments[0];
  if (ts.isCallExpression(sha) && importedFunction(tool, sha.expression, "node:crypto", "createHash") &&
      encoded && ts.isCallExpression(encoded)) return encoded.getStart(file);
}

// The build reads a bounded Buf image from stdin. It quotes member names,
// a closed array of forbidden keys and status labels into TypeScript source.
// The driver, its two launchers and the descriptor helpers are bound by the
// reviewed graph. Check the actual output bytes independently of the driver.
const viewCalls = new Map([
  ["descriptorFiles", new Set([
    'JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset)))',
  ])],
  ["projectDocumentMembers", new Set([
    "JSON.stringify(id.jsonName)", "JSON.stringify(forbidden)", "JSON.stringify(f.jsonName)",
  ])],
  ["generateHostedResults", new Set(["JSON.stringify(status)"])],
]);

const reviewedViews = Object.freeze({
  document: "8ca7e2cfddf021d2d4c214f458f53f90c04d067e7092d790e2406bdd1197d312",
  driver: "29fdc7956412219ff27a5c9c1db5ee453af1f7fd4bfa7cad344513b55cd6d042",
});

/** @typedef {{document:string, driver:string}} ViewDigests */
/** @param {Sources} sources @param {ViewDigests} expected */
function verifiedViewSinks({ trackedFiles, generated, readText, projectedApi }, expected) {
  const document = src + "documentMembers.ts";
  const host = src + "hostedVerification.ts";
  if (!generated.has(document) || !trackedFiles.has(document) || !trackedFiles.has(host)) return false;
  // This binds every entry, including the exact ordering of the readonly
  // forbidden-key array. The two hosted unions need cold fragment receipts.
  if (createHash("sha256").update(readText(document)).digest("hex") !==
      expected.document) return false;
  const proof = projectedApi?.get(host);
  if (!proof || generated.has(host)) return false;
  const source = readText(host);
  let rejected = false;
  const tokens = tokenize(source, "ts", () => { rejected = true; });
  if (rejected) return false;
  const sites = proof(source, tokens);
  if (!sites || sites.size !== 2) return false;
  const required = ["ReallyMeHostedVerificationResult", "ReallyMeHostedVerificationWaitResult"];
  return [...sites].every((index, order) => tokens[index]?.value === "export" &&
    tokens[index + 1]?.value === "type" && tokens[index + 2]?.value === required[order]);
}

/** @param {Tool|undefined} tool @param {Sources} sources @param {ViewDigests} expected */
export function viewLiterals(tool, sources, expected) {
  if (!tool || !verifiedViewSinks(sources, expected)) return;
  const { file, ts, names, checker } = tool;
  // Recheck the exact 4 MiB read loop, fatal decoder and 1..256 file
  // checks even if the wider suite acquires a new importer fingerprint.
  if (createHash("sha256").update(file.text).digest("hex") !==
      expected.driver) return;
  const builtins = new Set(["JSON", "TextDecoder", "Buffer", "Object", "Array"]);
  if (names.some(id => builtins.has(id.text) && checker.getSymbolAtLocation(id)?.declarations?.length)) return;
  const sites = new Set();
  for (const statement of file.statements) {
    if (!ts.isFunctionDeclaration(statement) || !statement.name || !statement.body) continue;
    const required = viewCalls.get(statement.name.text);
    if (!required) continue;
    const missing = new Set(required);
    /** @param {TNode} node */
    function collect(node) {
      if (ts.isCallExpression(node) && missing.delete(node.getText(file))) sites.add(node.getStart(file));
      ts.forEachChild(node, collect);
    }
    collect(statement.body);
    if (missing.size) return;
  }
  return sites.size === 5 ? sites : undefined;
}
