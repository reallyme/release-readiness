// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { parseTool } from "./typescript-compiler.mjs";
import { MAX_DEPTH } from "./protobuf-lex.mjs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix } from "node:path";

/** @param {unknown} value @returns {value is Readonly<Record<string, unknown>>} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} target @param {(target: string) => boolean} accepts @param {number} depth @returns {boolean} */
function staticTargets(target, accepts, depth = 0) {
  if (typeof target === "string") return accepts(target);
  return depth < 8 && record(target) && Object.keys(target).length > 0 &&
    Object.values(target).every(value => staticTargets(value, accepts, depth + 1));
}

/** @param {string} target */
function localFile(target) {
  return /^\.\/(?:[\w-]+\/)*[\w.-]+\.[cm]?[jt]sx?$/u.test(target);
}

// Package import conditions can select local implementations without opening a
// package to consumers. Every branch must stay within the same tracked package.
/** @param {unknown} imports @param {string} directory @param {ReadonlySet<string>} files
 * @param {(file:string) => boolean} [allowed] */
export function privateLocalImports(imports, directory, files, allowed = () => true) {
  if (!record(imports) || !directory || posix.normalize(directory) !== directory) return false;
  return Object.entries(imports).every(([key, value]) => /^#[\w-]+$/u.test(key) &&
    staticTargets(value, target => {
      const path = posix.join(directory, target);
      if (!localFile(target) || !files.has(path) || !allowed(path)) return false;
      for (let parent = posix.dirname(path); parent !== directory; parent = posix.dirname(parent)) {
        if (parent === posix.dirname(parent) || files.has(posix.join(parent, "package.json"))) return false;
      }
      return true;
    }));
}

/** @param {unknown} exports @param {string} directory @param {ReadonlySet<string>} generated */
export function generatedPackageExports(exports, directory, generated) {
  return record(exports) && Object.entries(exports).every(([key, value]) =>
    /^(?:\.|\.\/(?:[\w-]+\/)*[\w-]+)$/u.test(key) &&
    staticTargets(value, target => localFile(target) && generated.has(posix.join(directory, target))));
}

/** @param {string} base @param {unknown} pattern */
function aliasTarget(base, pattern) {
  if (typeof pattern !== "string" || !/^(?:\.{1,2}\/)*[\w@.*\/-]+$/u.test(pattern) ||
      pattern.split("*").length > 2 || pattern.includes("//")) return;
  const relative = pattern.replace(/^(?:\.{1,2}\/)+/u, "");
  // Scoped packages are literal path components. Keep malformed or
  // wildcard scope names ambiguous, including any leading absolute path.
  if (pattern.startsWith("/") || relative.split("/").some(part => part.includes("@") && !/^@[\w-]+$/u.test(part))) return;
  if (relative !== "." && relative.split("/").some(part => part === "." || part === "..")) return;
  const normalized = posix.normalize(posix.join(base, pattern));
  if (normalized === ".." || normalized.startsWith("../")) return;
  return normalized;
}

/** @param {string} file @param {string} pattern */
function potentialAlias(file, pattern) {
  // TS can substitute the implementation extension for an import spelled .js.
  const target = pattern.replace(/\.[cm]?[jt]sx?$/u, "");
  const name = file.replace(/\.[cm]?[jt]sx?$/u, "");
  const wildcard = target.indexOf("*");
  if (wildcard < 0) return name === target || name === target + "/index";
  const prefix = target.slice(0, wildcard);
  const suffix = target.slice(wildcard + 1);
  /** @param {string} candidate */
  const matches = candidate => candidate.length >= prefix.length + suffix.length &&
    candidate.startsWith(prefix) && candidate.endsWith(suffix);
  return matches(name) || (posix.basename(name) === "index" && matches(posix.dirname(name)));
}

// Alias targets are ambiguous only within their resolved local paths. Treat
// every matching target as exposed even if the alias is unused. Language
// service plugins do not select the compiler's import targets.
/** @param {string} config @param {string} source @param {ReadonlySet<string>} candidates */
export function aliasExposures(config, source, candidates) {
  try {
    const parsed = JSON.parse(source);
    const options = parsed?.compilerOptions;
    if (!record(parsed) || parsed.extends !== undefined || !record(options)) return candidates;
    const directory = posix.dirname(config);
    const hasBase = Object.hasOwn(options, "baseUrl");
    const base = hasBase ? aliasTarget(directory, options.baseUrl) : directory;
    if (base === undefined || base.includes("*")) return candidates;
    if (hasBase && base === ".") return candidates;
    const result = new Set([...candidates].filter(file => hasBase && file.startsWith(base + "/")));
    if (!Object.hasOwn(options, "paths")) return result;
    if (!record(options.paths)) return candidates;
    for (const targets of Object.values(options.paths)) {
      if (!Array.isArray(targets) || !targets.length) return candidates;
      for (const target of targets) {
        const normalized = aliasTarget(base, target);
        if (normalized === undefined) return candidates;
        for (const file of candidates) {
          if (potentialAlias(file, normalized)) result.add(file);
        }
      }
    }
    return result;
  } catch {
    return candidates;
  }
}

/** @typedef {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} Tool
 * @typedef {typeof import("typescript-compiler-api")} TS
 * @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {import("typescript-compiler-api").Identifier} Identifier
 * @typedef {import("typescript-compiler-api").VariableDeclaration} Variable
 * @typedef {{trackedFiles: ReadonlySet<string>, readText: (name: string) => string}} Sources
 */

// A historical pair covers the entire loader, including its release-specific
// package table, and its one local dependency. Never accept the table alone.
const reviewedLoaderPairs = [
  "6fe613c5fa3a65ccda10a3f657d70500038189143f0304d379f0bba1fdd7ada3",
  // Crypto pins release-readiness c493a43b743d8a6439a7eb5a2776cab0fafb6410.
  "5de538afd6a0391db9ad9f7b24872561a93d0b7ddb46b658134546337618b44c",
];

/** @param {string} loader @param {string} reader @param {readonly string[]} digests */
export function matchesLoaderPair(loader, reader, digests) {
  return digests.includes(createHash("sha256").update(loader).update("\0").update(reader).digest("hex"));
}

// Pin the loader and its only non-builtin import. For the current loader,
// reconstruct its table from this distribution to avoid a circular hash.
// Its own table, a version string or the loader's filename cannot attest it.
/** @param {Sources} sources @param {string} specifier */
function pinnedLoader({ trackedFiles, readText }, specifier) {
  if (!/^\.\/[\w-]+\.mjs$/u.test(specifier)) return false;
  const loader = posix.join("scripts", specifier);
  const reader = "scripts/read_bounded_file.mjs";
  if (!trackedFiles.has(loader) || !trackedFiles.has(reader)) return false;
  const source = readText(loader);
  const boundedReader = readText(reader);
  if (matchesLoaderPair(source, boundedReader, reviewedLoaderPairs)) return true;
  try {
    const base = new URL("../", import.meta.url);
    const manifest = readFileSync(new URL("package.json", base));
    /** @type {unknown} */
    const pkg = JSON.parse(manifest.toString("utf8"));
    if (!record(pkg) || !Array.isArray(pkg.files) || !pkg.files.every(f => typeof f === "string")) return false;
    const files = ["templates/cla.yaml", "core.mjs", "package.json", ...pkg.files.filter(f => f.startsWith("scripts/")).sort()];
    const rows = files.map(file => {
      const hash = createHash("sha256").update(readFileSync(new URL(file, base))).digest("hex");
      return '  ["' + file + '", "' + hash + '"],';
    });
    const table = "const packageFiles = [\n" + rows.join("\n") + "\n];";
    return source.includes(table) && matchesLoaderPair(
      source.replace(table, "const packageFiles = [];"), boundedReader,
      ["eee29db69b4504b8e0f2cddccc738a57265a02e881ebe25841fc63dab62008b7"],
    );
  } catch {
    return false;
  }
}

/** @param {Tool} tool @param {Node | undefined} value */
export function managedUrl({ ts, checker }, value) {
  if (!value) return false;
  if (!ts.isIdentifier(value)) return value.getText() === "process.env.RELEASE_READINESS_CORE_URL";
  const binding = checker.getSymbolAtLocation(value)?.valueDeclaration;
  return !!binding && ts.isVariableDeclaration(binding) && ts.isVariableDeclarationList(binding.parent) &&
    !!(binding.parent.flags & ts.NodeFlags.Const) && binding.parent.parent.parent === value.getSourceFile() &&
    binding.initializer?.getText() === "process.env.RELEASE_READINESS_CORE_URL";
}

// A failed import may terminate with a fixed diagnostic. Never accept a
// fallback loader, a returned module, or forwarding the rejected value.
/** @param {Tool} tool @param {Node} expression */
function managedFailure({ ts, checker }, expression) {
  if (!ts.isPropertyAccessExpression(expression) || expression.questionDotToken ||
      expression.name.text !== "catch") return;
  const call = expression.parent;
  if (!ts.isCallExpression(call) || call.questionDotToken || call.arguments.length !== 1) return;
  const handler = call.arguments[0];
  if (!handler || !ts.isArrowFunction(handler) || handler.modifiers?.length ||
      handler.parameters.length || !ts.isBlock(handler.body) || handler.body.statements.length !== 2) return;
  if (failureStatements({ ts, checker }, handler.body.statements)) return call.parent;
}

/** @param {Pick<Tool, "ts" | "checker">} tool @param {readonly Node[]} statements */
function failureStatements({ ts, checker }, statements) {
  const [log, exit] = statements;
  if (!log || !ts.isExpressionStatement(log) || !ts.isCallExpression(log.expression) ||
      !exit || !ts.isExpressionStatement(exit) || !ts.isCallExpression(exit.expression)) return false;
  const report = log.expression, stop = exit.expression;
  const message = report.arguments[0];
  return ts.isPropertyAccessExpression(report.expression) && !checker.getSymbolAtLocation(report.expression.expression) &&
    report.expression.getText() === "console.error" && !report.questionDotToken && report.arguments.length === 1 &&
    !!message && ts.isStringLiteral(message) && message.text === "release readiness core unavailable" &&
    stop.expression.getText() === "process.exit" && !stop.questionDotToken &&
    stop.arguments.length === 1 && stop.arguments[0]?.getText() === "1";
}

// Reading the core version alongside its factory does not add a module
// dependency. Keep the factory unaliased and the version binding explicit.
/** @param {Tool} tool @param {boolean} [entry] */
export function managedRunnerImport(tool, entry = false) {
  const { ts, dynamicImports, file } = tool;
  const [call] = dynamicImports;
  if (!call || dynamicImports.length !== 1 || call.arguments.length !== 1 ||
      !managedUrl(tool, call.arguments[0])) return false;
  const awaited = ts.isAwaitExpression(call.parent) ? call.parent : managedFailure(tool, call.parent);
  if (!awaited || !ts.isAwaitExpression(awaited)) return false;
  const declaration = awaited.parent;
  if (!ts.isVariableDeclaration(declaration) || declaration.initializer !== awaited ||
      !ts.isVariableDeclarationList(declaration.parent) || !(declaration.parent.flags & ts.NodeFlags.Const) ||
      declaration.parent.parent.parent !== file || !ts.isObjectBindingPattern(declaration.name)) return false;
  const names = declaration.name.elements.map(item => item.getText());
  if (names[0] !== "createReleaseReadinessContext" || !(names.length === 1 || names.length === 2 &&
      (names[1] === "RELEASE_READINESS_VERSION" || names[1] === "RELEASE_READINESS_VERSION: runnerVersion"))) return false;
  if (!entry) return true;
  return trackedContext(tool, declaration, declaration.name.elements[0]?.name);
}

/** @param {Tool} tool @param {Variable} declaration @param {Node | undefined} factory */
function trackedContext(tool, declaration, factory) {
  const { ts, file } = tool;

  // The shared command invokes one fixed consumer file. Only promote its
  // private dependencies when that file actually constructs a tracked context
  // at module scope. A nested or unused import cannot establish a command.
  if (!factory || !ts.isIdentifier(factory)) return false;
  const uses = tool.references(factory);
  const caller = uses?.find(ref => ref !== factory);
  if (!caller || uses?.length !== 2) return false;
  const create = caller.parent;
  if (!ts.isCallExpression(create) || create.expression !== caller || create.questionDotToken ||
      create.arguments.length !== 1 || !trackedOptions(ts, create.arguments[0])) return false;
  const binding = create.parent;
  return ts.isVariableDeclaration(binding) && ts.isIdentifier(binding.name) && binding.initializer === create &&
    ts.isVariableDeclarationList(binding.parent) && !!(binding.parent.flags & ts.NodeFlags.Const) &&
    binding.parent.parent.parent === file && binding.pos > declaration.end;
}

/** @param {Tool} tool @param {Identifier} core @param {Sources} sources */
function loadedCore(tool, core, sources) {
  const { ts, references, checker } = tool;
  const uses = references(core);
  const declaration = checker.getSymbolAtLocation(core)?.valueDeclaration;
  if (!declaration || !ts.isVariableDeclaration(declaration) || declaration.initializer ||
      declaration.parent.parent.parent !== tool.file || uses?.length !== 3) return false;
  const assignment = uses.find(ref => ref !== core && ref !== declaration.name);
  const write = assignment?.parent;
  if (!write || !ts.isBinaryExpression(write) || write.left !== assignment || write.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
      !ts.isAwaitExpression(write.right) || !ts.isCallExpression(write.right.expression)) return false;
  const call = write.right.expression;
  if (!ts.isIdentifier(call.expression) || call.expression.text !== "loadReleaseReadinessCore" ||
      references(call.expression)?.length !== 2 || call.arguments.length !== 1) return false;
  if (!managedUrl(tool, call.arguments[0])) return false;
  const path = importedFrom(tool, call.expression, true);
  return !!path && ts.isStringLiteral(path) && pinnedLoader(sources, path.text);
}

/** @param {Tool} tool @param {Node} init */
function localImport({ ts }, init) {
  if (!ts.isAwaitExpression(init) || !ts.isCallExpression(init.expression)) return;
  const { expression, arguments: args } = init.expression;
  const arg = args[0];
  if (expression.kind !== ts.SyntaxKind.ImportKeyword || args.length !== 1 || !arg) return;
  return arg;
}

/** @param {Tool} tool @param {Identifier} name @param {boolean} [sole] */
export function importedFrom(tool, name, sole = false) {
  const { ts, checker } = tool;
  const decl = checker.getSymbolAtLocation(name)?.valueDeclaration;
  if (!decl || !ts.isBindingElement(decl) || decl.propertyName || decl.initializer || decl.dotDotDotToken) return;
  const variable = decl.parent.parent;
  if (!ts.isVariableDeclaration(variable) || !variable.initializer || !ts.isObjectBindingPattern(variable.name)) return;
  if (sole && variable.name.elements.length !== 1) return;
  if (!ts.isVariableDeclarationList(variable.parent) || !(variable.parent.flags & ts.NodeFlags.Const) ||
      variable.parent.parent.parent !== tool.file) return;
  return localImport(tool, variable.initializer);
}

/** @param {TS} ts @param {Node} name */
export function destructured(ts, name) {
  return ts.isObjectBindingPattern(name) && name.elements.every(element =>
    !element.dotDotDotToken && !element.initializer && !element.propertyName && ts.isIdentifier(element.name));
}

/** @param {Tool} tool */
export function boundAssertions({ ts, names, checker }) {
  let binding;
  for (const id of names) {
    if (id.text !== "assertContains") continue;
    const owner = id.parent;
    if (ts.isBindingElement(owner) && !binding) binding = owner;
    else if (!ts.isCallExpression(owner) || owner.expression !== id ||
        checker.getSymbolAtLocation(id)?.valueDeclaration !== binding) return false;
  }
  return !!binding;
}

/** @param {Tool} tool @param {Identifier} name */
export function contextBinding(tool, name) {
  const { ts, checker } = tool;
  const binding = checker.getSymbolAtLocation(name)?.valueDeclaration;
  if (!binding || !ts.isBindingElement(binding) || !destructured(ts, binding.parent)) return;
  const variable = binding.parent.parent;
  if (!ts.isVariableDeclaration(variable) || !ts.isVariableDeclarationList(variable.parent) ||
    !(variable.parent.flags & ts.NodeFlags.Const) || variable.parent.parent.parent !== tool.file) return;
  return variable;
}

/** @param {TS} ts @param {Node | undefined} options */
function trackedOptions(ts, options) {
  if (!options || !ts.isObjectLiteralExpression(options) || options.properties.length !== 2) return false;
  const values = new Map();
  for (const property of options.properties) {
    if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) return false;
    values.set(property.name.text, property.initializer.getText());
  }
  return values.get("scriptUrl") === "import.meta.url" && values.get("requireTrackedFiles") === "true";
}

// No helper can replace the method between creating the context and binding
// the assertion. Later calls receive the context only after destructuring.
/** @param {Tool} tool @param {Variable} variable @param {Sources} sources */
export function verifiedAssertion(tool, variable, sources) {
  const { ts, checker } = tool;
  const context = variable.initializer;
  if (!context || !ts.isIdentifier(context)) return false;
  const declaration = checker.getSymbolAtLocation(context)?.valueDeclaration;
  if (!declaration || !ts.isVariableDeclaration(declaration) || !ts.isVariableDeclarationList(declaration.parent) ||
      !(declaration.parent.flags & ts.NodeFlags.Const) || declaration.parent.declarations.length !== 1 ||
      declaration.parent.parent.end !== variable.parent.parent.pos ||
      !ts.isVariableDeclarationList(variable.parent) || variable.parent.declarations.length !== 1) return false;
  const init = declaration.initializer;
  if (!init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression) ||
      init.expression.text !== "createReleaseReadinessContext" || init.arguments.length !== 1) return false;
  if (!trackedOptions(ts, init.arguments[0])) return false;
  const imported = importedFrom(tool, init.expression);
  if (imported) return managedUrl(tool, imported);
  const source = contextBinding(tool, init.expression)?.initializer;
  return !!source && ts.isIdentifier(source) && loadedCore(tool, source, sources);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").PropertyAccessExpression} options */
export function exclusivePolicy(tool, options) {
  const { ts, checker } = tool;
  if (!ts.isIdentifier(options.expression) || options.questionDotToken) return false;
  return tool.references(options.expression)?.every(ref => {
    const parent = ref.parent;
    if (ref === options.expression || ts.isVariableDeclaration(parent) && parent.name === ref) return true;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === ref) return parent.name.text !== options.name.text;
    if (!ts.isCallExpression(parent) || parent.arguments.length !== 1 || parent.arguments[0] !== ref ||
        !ts.isIdentifier(parent.expression) || parent.expression.text !== "assertNoTemplateMarkers") return false;
    const decl = checker.getSymbolAtLocation(parent.expression)?.valueDeclaration;
    // The published template walks the entire policy for unresolved markers.
    if (!decl || !ts.isVariableDeclaration(decl) || !ts.isVariableDeclarationList(decl.parent) ||
        !(decl.parent.flags & ts.NodeFlags.Const)) return false;
    return createHash("sha256").update(decl.parent.parent.getText() + "\n").digest("hex") ===
      "cb49198e59f3baed5076a8613ad38a295cd7f4d5e476faf7c367e6b502294837";
  });
}

// A test can deliberately replace the exports map on a package fixture.
// Only an object with its own data property proves that the write cannot
// replace CommonJS exports. Do not infer ownership from a variable name.
/** @param {Tool} tool @param {Identifier} id */
export function fixtureExportMap(tool, id) {
  const { ts, checker } = tool;
  const member = id.parent;
  if (!ts.isPropertyAccessExpression(member) || member.name !== id || !ts.isIdentifier(member.expression)) return false;
  const owner = member.parent;
  const write = ts.isBinaryExpression(owner) && owner.left === member && owner.operatorToken.kind === ts.SyntaxKind.EqualsToken;
  const value = ts.isPropertyAssignment(owner) && owner.initializer === member;
  if (!write && !value) return false;
  const receiver = member.expression;
  const declaration = checker.getSymbolAtLocation(receiver)?.valueDeclaration;
  if (!declaration) return false;
  if (ts.isVariableDeclaration(declaration)) return ownsExportMap(ts, declaration);
  if (!ts.isBindingElement(declaration)) return false;
  const call = fixtureCallback(tool, receiver, declaration);
  const helper = call && boundHelper(tool, call);
  const payload = helper && fixturePayload(tool, helper);
  return !!payload && fixtureField(tool, payload, receiver.text);
}

/** @param {Tool} tool @param {Identifier} receiver @param {import("typescript-compiler-api").BindingElement} declaration */
function fixtureCallback(tool, receiver, declaration) {
  const { ts } = tool;
  if (!destructured(ts, declaration.parent)) return;
  const parameter = declaration.parent.parent;
  if (!ts.isParameter(parameter) || parameter.initializer || parameter.dotDotDotToken) return;
  const arrow = parameter.parent;
  if (!ts.isArrowFunction(arrow) || arrow.parameters.length !== 1 || !tool.references(receiver)?.every(ref =>
    ref === declaration.name || ts.isPropertyAccessExpression(ref.parent) && ref.parent.expression === ref ||
    ts.isCallExpression(ref.parent) && ref.parent.arguments[0] === ref && ref.parent.arguments.length === 1 &&
    ref.parent.expression.getText() === "JSON.stringify")) return;
  const call = arrow.parent;
  if (ts.isCallExpression(call) && call.arguments.length === 1) return call;
}

/** @param {Tool} tool @param {import("typescript-compiler-api").CallExpression} call */
export function boundHelper(tool, call) {
  const { ts, checker } = tool;
  if (!ts.isIdentifier(call.expression)) return;
  const helper = checker.getSymbolAtLocation(call.expression)?.valueDeclaration;
  if (!helper || !ts.isFunctionDeclaration(helper) || !helper.name || helper.parent !== tool.file ||
      !tool.references(helper.name)?.every(ref => ref === helper.name || ts.isCallExpression(ref.parent) &&
        ref.parent.expression === ref)) return;
  return helper;
}

// The callback must have a single, statically known invocation. A second
// invocation could supply an unrelated object to the same property write.
/** @param {Tool} tool @param {import("typescript-compiler-api").FunctionDeclaration} helper */
function fixturePayload(tool, helper) {
  const { ts } = tool;
  const callback = helper.parameters[0];
  if (!callback || helper.parameters.length !== 1 || !ts.isIdentifier(callback.name) ||
      callback.initializer || callback.dotDotDotToken) return;
  const uses = tool.references(callback.name)?.filter(ref => ref !== callback.name);
  const invocation = uses?.[0]?.parent;
  if (!invocation || uses?.length !== 1 || !ts.isCallExpression(invocation) || invocation.expression !== uses[0]) return;
  return invocation.arguments[0];
}

/** @param {Tool} tool @param {Node} payload @param {string} name */
function fixtureField({ts, checker}, payload, name) {
  if (!ts.isObjectLiteralExpression(payload)) return false;
  let origin;
  for (const item of payload.properties) {
    if (!(ts.isShorthandPropertyAssignment(item) || ts.isPropertyAssignment(item)) || !ts.isIdentifier(item.name)) return false;
    if (item.name.text !== name) continue;
    if (origin || !ts.isShorthandPropertyAssignment(item) || item.objectAssignmentInitializer) return false;
    origin = checker.getShorthandAssignmentValueSymbol(item)?.valueDeclaration;
    if (!origin) return false;
  }
  return !!origin && ts.isVariableDeclaration(origin) && ownsExportMap(ts, origin);
}

/** @param {TS} ts @param {Variable} declaration */
function ownsExportMap(ts, declaration) {
  const value = declaration.initializer;
  return ts.isIdentifier(declaration.name) && ts.isVariableDeclarationList(declaration.parent) &&
    !!(declaration.parent.flags & ts.NodeFlags.Const) && !!value && ts.isObjectLiteralExpression(value) &&
    value.properties.every(prop => ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) &&
    value.properties.some(field => ts.isPropertyAssignment(field) && ts.isIdentifier(field.name) && field.name.text === "exports" && ts.isObjectLiteralExpression(field.initializer));
}

/** @param {Tool["ts"]} ts @param {Tool["checker"]} checker @param {import("typescript-compiler-api").Identifier} target */
function fileSystemConstant(ts, checker, target) {
  const declarations = checker.getSymbolAtLocation(target)?.declarations;
  const binding = declarations?.[0];
  if (declarations?.length !== 1 || !binding || !ts.isVariableDeclaration(binding) ||
      !ts.isIdentifier(binding.name) || !binding.initializer || !ts.isStringLiteral(binding.initializer) ||
      binding.initializer.text !== "node:fs/promises" ||
      !ts.isVariableDeclarationList(binding.parent) || !(binding.parent.flags & ts.NodeFlags.Const) ||
      !ts.isVariableStatement(binding.parent.parent) || binding.parent.parent.modifiers?.length ||
      !ts.isBlock(binding.parent.parent.parent) || binding.end >= target.pos) return;
  return { name: binding.name, block: binding.parent.parent.parent };
}

// Only an immutable primitive bound to the Node built-in can be ruled out
// as a local module edge. Never follow an arbitrary URL or an environment
// variable, even when the importer is a test entry point.
/** @param {Tool} tool */
function fixedFileSystemImport({ ts, checker, names, references, dynamicImports }) {
  if (dynamicImports.length !== 1 ||
      names.some(id => ["require", "eval", "Function", "globalThis", "global", "window", "self"].includes(id.text))) return false;
  const call = dynamicImports[0];
  const target = call?.arguments[0];
  if (!call || call.typeArguments || call.arguments.length !== 1 || !target || !ts.isIdentifier(target)) return false;
  const binding = fileSystemConstant(ts, checker, target);
  if (!binding) return false;
  // A dynamic lookup in a with statement need not use the lexical
  // binding selected by the compiler. Require the same statement block.
  const { block, name } = binding;
  if (!ts.isAwaitExpression(call.parent)) return false;
  const result = call.parent.parent;
  if (!ts.isVariableDeclaration(result) || !ts.isVariableDeclarationList(result.parent) ||
      !ts.isVariableStatement(result.parent.parent) || result.parent.parent.parent !== block) return false;
  const uses = references(target);
  return names.filter(id => id.text === target.text).length === 2 &&
    uses?.length === 2 && uses.includes(name) && uses.includes(target);
}

/** @param {string} path @param {string} source @returns {Set<string> | undefined} */
export function builtinTargets(path, source) {
  if (!path.endsWith(".ts") || !source.includes("node:fs/promises")) return undefined;
  const tool = parseTool(source, MAX_DEPTH, true);
  return tool && fixedFileSystemImport(tool) ? new Set() : undefined;
}
