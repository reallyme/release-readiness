// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { constant, methodCall } from "./javascript-source-slots.mjs";
import { importedFunction } from "./typescript-compiler.mjs";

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
  if (typeof pattern !== "string" || !/^(?:\.{1,2}\/)*[\w.*\/-]+$/u.test(pattern) ||
      pattern.split("*").length > 2 || pattern.includes("//")) return;
  const relative = pattern.replace(/^(?:\.{1,2}\/)+/u, "");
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
  /** @param {string} code */
  const digest = code => createHash("sha256").update(code).update("\0").update(readText(reader)).digest("hex");
  if (digest(source) === "6fe613c5fa3a65ccda10a3f657d70500038189143f0304d379f0bba1fdd7ada3") return true;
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
    return source.includes(table) && digest(source.replace(table, "const packageFiles = [];")) ===
      "eee29db69b4504b8e0f2cddccc738a57265a02e881ebe25841fc63dab62008b7";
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
function boundHelper(tool, call) {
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

// Cargo accepts TOML assignments after --config. Quoting the result of
// node:path.join here encodes one filesystem path, never a message. Since the
// lexer reports a template as one site, account for every interpolation.
/** @param {Tool} tool @param {Set<number>} sites */
export function cargoPathQuotes(tool, sites) {
  const { ts } = tool;
  if (tool.strings.filter(s => /^(?:node:)?path(?:\/(?:posix|win32))?$/u.test(s.text)).length !== 1 ||
      tool.names.some(id => ["getBuiltinModule", "arguments", "require"].includes(id.text))) return;
  for (const id of tool.names) {
    if (id.text !== "JSON") continue;
    const quote = methodCall(ts, id.parent, "stringify");
    if (!quote || quote.arguments.length !== 1 || !ts.isTemplateSpan(quote.parent)) continue;
    const template = quote.parent.parent;
    if (ts.isTemplateExpression(template) && cargoAssignment(ts, template) &&
        joinedPath(tool, quote.arguments[0]) && patchArguments(tool, template)) sites.add(template.getStart());
  }
}

/** @param {TS} ts @param {import("typescript-compiler-api").TemplateExpression} template */
function cargoAssignment(ts, template) {
  const [key, path] = template.templateSpans;
  if (!key || !path || template.templateSpans.length !== 2 || template.head.text !== "patch.crates-io.'" ||
      key.literal.text !== "'.path=" || path.literal.text !== "") return false;
  const name = key.expression;
  return ts.isPropertyAccessExpression(name) && ts.isIdentifier(name.expression) &&
    name.expression.text !== "JSON" && name.name.text === "name" && !name.questionDotToken;
}

/** @param {Tool} tool @param {Node | undefined} argument */
function joinedPath(tool, argument) {
  const { ts, checker } = tool;
  if (!argument || !ts.isIdentifier(argument)) return false;
  const declaration = checker.getSymbolAtLocation(argument)?.valueDeclaration;
  const init = declaration && constant(ts, declaration)?.initializer;
  if (!init || !ts.isCallExpression(init) || !ts.isPropertyAccessExpression(init.expression) ||
      methodCall(ts, init.expression, "join") !== init) return false;
  const path = init.expression.expression;
  return ts.isIdentifier(path) && importedFunction(tool, path, "node:path", "default") &&
    tool.references(path)?.every(ref => ts.isImportClause(ref.parent) ||
      ts.isPropertyAccessExpression(ref.parent) && ref.parent.expression === ref &&
      ts.isCallExpression(ref.parent.parent) && ref.parent.parent.expression === ref.parent);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").TemplateExpression} template */
function patchArguments(tool, template) {
  const { ts, checker } = tool;
  const push = template.parent;
  if (!ts.isCallExpression(push) || !ts.isPropertyAccessExpression(push.expression) ||
      methodCall(ts, push.expression, "push") !== push || push.arguments.length !== 2 || push.arguments[1] !== template) return false;
  const flag = push.arguments[0];
  const args = push.expression.expression;
  if (!flag || !ts.isStringLiteral(flag) || flag.text !== "--config" || !ts.isIdentifier(args)) return false;
  const binding = checker.getSymbolAtLocation(args)?.valueDeclaration;
  const declaration = binding && constant(ts, binding);
  const init = declaration?.initializer;
  return !!init && ts.isArrayLiteralExpression(init) && !init.elements.length &&
    patchUses(tool, args, declaration.name);
}

// A private function may return its argv to a single, direct caller.
/** @param {Tool} tool @param {import("typescript-compiler-api").ReturnStatement} use @returns {boolean} */
function returnedPatch(tool, use) {
  const { ts } = tool;
  const fn = use.parent.parent;
  if (!ts.isFunctionDeclaration(fn) || !fn.name || fn.modifiers?.length || fn.asteriskToken) return false;
  const refs = tool.references(fn.name)?.filter(id => id !== fn.name);
  const call = refs?.[0]?.parent;
  if (refs?.length !== 1 || !call || !ts.isCallExpression(call) || boundHelper(tool, call) !== fn) return false;
  const result = constant(ts, call.parent);
  return !!result && ts.isIdentifier(result.name) && patchUses(tool, result.name, result.name, false);
}

/** @param {Tool} tool @param {Identifier} args @param {Node} name @returns {boolean} */
function patchUses(tool, args, name, forward = true) {
  const { ts } = tool;
  let used = false;
  for (const ref of tool.references(args) ?? []) {
    if (ref === name || ref === args) continue;
    const use = ref.parent;
    if (ts.isPropertyAccessExpression(use) && use.name.text === "length") continue;
    if (forward && ts.isReturnStatement(use) && returnedPatch(tool, use)) { used = true; continue; }
    if (!ts.isSpreadElement(use) || !ts.isArrayLiteralExpression(use.parent)) return false;
    const command = use.parent.elements[0];
    if (!command || !ts.isStringLiteral(command) || !["fetch", "check"].includes(command.text)) return false;
    if (!cargoCommand(tool, use.parent)) return false;
    used = true;
  }
  return used;
}

/** @param {Tool} tool @param {import("typescript-compiler-api").ArrayLiteralExpression} list */
function cargoCommand(tool, list) {
  const { ts } = tool;
  if (ts.isCallExpression(list.parent)) return cargoInvocation(tool, list);
  const binding = constant(ts, list.parent);
  if (!binding || !ts.isIdentifier(binding.name)) return false;
  let invoked = false;
  for (const ref of tool.references(binding.name) ?? []) {
    if (ref === binding.name) continue;
    const push = methodCall(ts, ref.parent, "push");
    const flag = push?.arguments[0];
    if (push?.arguments.length === 1 && flag && ts.isStringLiteral(flag) && flag.text === "--locked") continue;
    if (!cargoInvocation(tool, ref)) return false;
    invoked = true;
  }
  return invoked;
}

/** @param {Tool} tool @param {Node} args */
function cargoInvocation(tool, args) {
  const { ts } = tool;
  const call = args.parent;
  if (!ts.isCallExpression(call) || call.arguments[1] !== args || !ts.isIdentifier(call.expression)) return false;
  const command = call.arguments[0];
  if (!command || !ts.isStringLiteral(command) || command.text !== "cargo") return false;
  if (importedFunction(tool, call.expression, "node:child_process", "spawnSync")) return true;
  const wrapper = boundHelper(tool, call);
  if (!wrapper) return false;
  const executable = forwardedParameter(tool, wrapper.parameters[0]);
  const argv = forwardedParameter(tool, wrapper.parameters[1]);
  const spawn = executable?.parent;
  return !!spawn && ts.isCallExpression(spawn) && spawn.arguments[0] === executable && !!argv &&
    spawn.arguments[1] === argv && importedFunction(tool, spawn.expression, "node:child_process", "spawnSync");
}

/** @param {Tool} tool @param {import("typescript-compiler-api").ParameterDeclaration | undefined} parameter */
function forwardedParameter(tool, parameter) {
  if (!parameter || parameter.initializer || parameter.dotDotDotToken || !tool.ts.isIdentifier(parameter.name)) return;
  const uses = tool.references(parameter.name)?.filter(ref => ref !== parameter.name);
  if (uses?.length === 1) return uses[0];
}
