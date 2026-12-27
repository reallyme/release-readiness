// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { importedFunction, parseTool } from "./typescript-compiler.mjs";

/** @typedef {NonNullable<ReturnType<typeof parseTool>>} Tool */

// A caller graph, not an export-name allow list. Only invoke after checking
// the full catalog digest, including workflow, manifests and non-TS callers.
const commands = new Map([
  ["credential-localhost", ["credential-client", "credential-input"]],
  ["presentation-localhost", ["presentation-input"]],
  ["issuer-status-localhost", ["issuer-status-input"]],
  ["issuer-trust-localhost", ["issuer-trust-input"]],
  ["verification-session-localhost", ["verification-resources", "verification-client", "verification-input"]],
]);

/** @param {CommandTool} module @param {import("typescript-compiler-api").VariableStatement} statement */
function constant({ ts }, statement) {
  const list = statement.declarationList;
  if (!(list.flags & ts.NodeFlags.Const) || list.declarations.length !== 1) return;
  const declaration = list.declarations[0];
  if (!declaration?.initializer) return;
  const callable = ts.isFunctionExpression(declaration.initializer) || ts.isArrowFunction(declaration.initializer);
  return { name: declaration.name, kind: callable ? "call" : "value" };
}

/** @param {CommandTool} module */
function privateExports(module) {
  const { ts, file } = module;
  /** @type {Map<string, {offset:number, kind:string}>} */
  const items = new Map();
  for (const s of file.statements) {
    if (ts.isExportAssignment(s) || ts.isExportDeclaration(s) || ts.isModuleDeclaration(s)) return;
    const modifiers = ts.canHaveModifiers(s) ? ts.getModifiers(s) : undefined;
    const marker = modifiers?.find(m => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!marker) continue;
    if (modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) return;
    let kind = "call";
    let name;
    if (ts.isVariableStatement(s)) {
      const declaration = constant(module, s);
      if (!declaration) return;
      ({ name, kind } = declaration);
    } else if (ts.isFunctionDeclaration(s)) name = s.name;
    else if (ts.isClassDeclaration(s)) {
      name = s.name;
      kind = "class";
    } else if (ts.isTypeAliasDeclaration(s)) {
      name = s.name;
      kind = "type";
    } else return;
    if (!name || !ts.isIdentifier(name) || items.has(name.text)) return;
    if (kind === "value" && module.incoming.get(name.text)?.has("type") &&
        localArgument(module, name)) kind = "type";
    items.set(name.text, { offset: marker.getStart(file), kind });
  }
  return items;
}

/** @typedef {import("typescript-compiler-api").Identifier} CommandName
 * @typedef {Map<string,Set<string>>} CommandUses
 * @typedef {Tool & {incoming:CommandUses, name:string, bindings:import("node:crypto").Hash}} CommandTool */

// Bind the private commands and the compiler's resolution of every local
// import separately. A matching layout, identifier or call expression is
// insufficient. A new command, changed caller or different symbol resolution
// must be reviewed before any declaration in this graph can be attributed.
const commandDigest = "c7180a0556b0e719ffbf3fae7e9f499926353e94fa316a654759fc3206ca7504";
const bindingDigest = "19533eeb8c9d0686eb21c11e2b97a63ed3cc7d23a3b5bbff62371a33b7196298";

/** @param {ReadonlySet<string>} files @param {(file:string)=>string} read */
function reviewedCommands(files, read) {
  const programs = ["conformance/package.json", "crates/application/src/adapters/issuer_credential_status_tests.rs"];
  for (const [command, helpers] of commands) {
    for (const name of [command, ...helpers]) programs.push("conformance/" + name + ".ts");
  }
  /** @type {Map<string,string>} */
  const sources = new Map();
  const digest = createHash("sha256");
  for (const path of programs.sort()) {
    if (!files.has(path)) return;
    const source = read(path);
    sources.set(path, source);
    digest.update(path).update("\0").update(createHash("sha256").update(source).digest());
  }
  return digest.digest("hex") === commandDigest ? sources : undefined;
}

/** @param {Tool} module @param {CommandName} node */
function commandReference(module, node) {
  const { ts } = module;
  for (let p = node.parent; !ts.isSourceFile(p); p = p.parent) {
    if (ts.isTypeNode(p)) return "type";
    if (ts.isImportDeclaration(p)) return;
  }
  const parent = node.parent;
  if (ts.isNewExpression(parent) && parent.expression === node) return "class";
  if (ts.isBinaryExpression(parent) && parent.right === node &&
      parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) return "class";
  if (ts.isCallExpression(parent) && parent.expression === node && !parent.questionDotToken) return "call";
  if (ts.isExpressionStatement(node.parent) || ts.isVoidExpression(node.parent)) return;
  return "value";
}

// A schema used by an importing command only for inference also needs
// a real local consumer. A type query by itself never proves this edge.
/** @param {CommandTool} module @param {CommandName} name */
function localArgument(module, name) {
  const { ts } = module;
  for (const id of module.references(name) ?? []) {
    const parent = id.parent;
    if (id === name) continue;
    const member = module.name + "." + name.text;
    if (member !== "verification-client.completedOutcome" && member !== "verification-input.fixtureSchema") continue;
    const call = ts.isArrayLiteralExpression(parent) ? parent.parent : parent;
    if (!ts.isCallExpression(call) || call.questionDotToken) continue;
    if (member === "verification-input.fixtureSchema" && call.arguments[0] === id &&
        ts.isIdentifier(call.expression) && call.expression.text === "parse") return true;
    if (member === "verification-client.completedOutcome" && ts.isArrayLiteralExpression(parent) &&
        call.arguments[0] === parent && call.expression.getText(module.file) === "z.union") return true;
  }
  return false;
}

/** @param {Tool} module @param {import("typescript-compiler-api").ImportSpecifier} item */
export function commandImportUses(module, item) {
  if (item.propertyName) return;
  const symbol = module.checker.getSymbolAtLocation(item.name);
  if (!symbol || symbol.declarations?.length !== 1 || symbol.declarations[0] !== item) return;
  /** @type {Array<readonly [number, string]>} */
  const uses = [];
  const erased = item.isTypeOnly || item.parent.parent.isTypeOnly;
  for (const ref of module.references(item.name) ?? []) {
    if (ref === item.name) continue;
    const kind = commandReference(module, ref);
    if (!kind || (erased && kind !== "type")) continue;
    uses.push([ref.getStart(module.file), kind]);
  }
  return uses;
}

// The SDK loaded for a probe is an input, never the owner of a command
// export. Only the reviewed local imports supply evidence. Keep dynamic
// namespaces confined to the validation call in the pinned programs.
/** @param {Tool} tool */
export function validatedImports(tool) {
  const { ts } = tool;
  for (const load of tool.dynamicImports) {
    const [url] = load.arguments;
    if (load.arguments.length !== 1 || !url || !ts.isPropertyAccessExpression(url) ||
        url.questionDotToken || url.name.text !== "href") return false;
    const path = url.expression;
    if (!ts.isCallExpression(path) || path.questionDotToken || path.arguments.length !== 1 ||
        !importedFunction(tool, path.expression, "node:url", "pathToFileURL")) return false;
    const awaited = load.parent;
    const call = awaited.parent;
    if (!ts.isAwaitExpression(awaited) || !ts.isCallExpression(call) || call.questionDotToken ||
        call.arguments.length !== 3 || call.arguments[1] !== awaited ||
        !ts.isIdentifier(call.expression) || call.expression.text !== "parse") return false;
  }
  return true;
}

/** @param {ReadonlySet<string>} files @param {(file:string)=>string} readText */
export function cloudCommandGraph(files, readText) {
  const reviewed = reviewedCommands(files, readText);
  if (!reviewed) return;
  /** @param {string} path */
  const source = path => reviewed.get(path) ?? "";
  let packageJson;
  try {
    packageJson = JSON.parse(source("conformance/package.json"));
  } catch {
    return;
  }
  if (packageJson?.private !== true || packageJson.type !== "module" ||
      ["main", "bin", "exports", "imports", "types", "module"].some(k => Object.hasOwn(packageJson, k))) return;
  /** @type {Map<string, Set<number>>} */
  const sites = new Map();
  const bindings = createHash("sha256");
  for (const [command, helpers] of commands) {
    if (command === "issuer-status-localhost") {
      const fixture = source("crates/application/src/adapters/issuer_credential_status_tests.rs");
      if (!fixture.includes('.join("../../conformance/issuer-status-localhost.ts");') ||
          !fixture.includes('Command::new("node")') || !fixture.includes('.arg(&probe)')) return;
    } else {
      const script = "smoke:" + command.replace(/-localhost$/u, "");
      if (packageJson.scripts?.[script] !== "node " + command + ".ts") return;
    }
    if (!collectCommand(command, helpers, files, source, sites, bindings)) return;
  }
  return bindings.digest("hex") === bindingDigest ? sites : undefined;
}

/** @param {string} command @param {readonly string[]} helpers
 * @param {ReadonlySet<string>} files @param {(file:string)=>string} readText
 * @param {Map<string, Set<number>>} sites @param {import("node:crypto").Hash} bindings */
function collectCommand(command, helpers, files, readText, sites, bindings) {
  const pending = new Set([command]);
  /** @type {Map<string, CommandUses>} */
  const references = new Map();
  for (const name of [command, ...helpers]) {
    const path = "conformance/" + name + ".ts";
    if (!files.has(path) || !pending.has(name)) return;
    const tool = parseTool(readText(path), 128, true);
    if (!tool || !validatedImports(tool)) return;
    const incoming = references.get(name) ?? new Map();
    const module = { ...tool, incoming, name, bindings };
    const items = privateExports(module);
    if (!items || (name === command) !== (items.size === 0) || incoming.size !== items.size) return;
    if (!resolveImports(module, helpers, name, pending, references)) return;
    if (name === command) continue;
    const proved = new Set();
    for (const [key, item] of items) {
      if (!incoming.get(key)?.has(item.kind)) return;
      bindings.update(JSON.stringify([name, key, item.kind, item.offset]));
      proved.add(item.offset);
    }
    if (!proved.size) return;
    sites.set(path, proved);
  }
  return true;
}

/** @param {CommandTool} module @param {readonly string[]} helpers @param {string} name
 * @param {Set<string>} pending @param {Map<string, CommandUses>} references */
function resolveImports(module, helpers, name, pending, references) {
  for (const s of module.file.statements) {
    if (!module.ts.isImportDeclaration(s)) continue;
    if (!module.ts.isStringLiteral(s.moduleSpecifier)) return;
    const path = s.moduleSpecifier.text;
    if (!path.startsWith(".")) continue;
    const child = path.slice(2, -3);
    if (!helpers.includes(child)) continue;
    if (path !== "./" + child + ".ts" || helpers.indexOf(child) <= helpers.indexOf(name)) return;
    pending.add(child);
    const list = s.importClause?.namedBindings;
    if (!list || s.importClause.name || !module.ts.isNamedImports(list)) return;
    const selected = references.get(child) ?? new Map();
    for (const specifier of list.elements) {
      const uses = commandImportUses(module, specifier);
      if (!uses?.length) return;
      const key = specifier.name.text;
      module.bindings.update(JSON.stringify([name, child, key, uses]));
      const roles = selected.get(key) ?? new Set();
      for (const [, kind] of uses) {
        if (kind === "call") roles.add("value");
        roles.add(kind);
      }
      selected.set(key, roles);
    }
    references.set(child, selected);
  }
  return true;
}
