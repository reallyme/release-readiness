// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { constant, methodCall } from "./javascript-source-slots.mjs";
import { fixtureExportMap } from "./javascript-module-scope.mjs";
import { importedFunction } from "./typescript-compiler.mjs";

/** @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {import("typescript-compiler-api").Identifier} Identifier
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 * @typedef {import("./protobuf-lex.mjs").Token} Token
 * @typedef {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} Tool
 */

/** @param {Tool} tool @param {Node} expr */
export function boundConstant({ ts, checker }, expr) {
  const declaration = ts.isIdentifier(expr) && checker.getSymbolAtLocation(expr)?.valueDeclaration;
  return declaration ? constant(ts, declaration) : undefined;
}

/** @param {Tool} tool @param {Identifier} id */
function localExports(tool, id) {
  const { ts } = tool;
  const owner = id.parent;
  if (ts.isPropertyAssignment(owner) && owner.name === id) return true;
  if (ts.isPropertyAccessExpression(owner) && owner.name === id) return owner.expression.getText() !== "module";
  const declaration = boundConstant(tool, id);
  return declaration && (declaration.name === id ||
    (ts.isPropertyAccessExpression(owner) && owner.expression === id && owner.name.text === "get"));
}

/** @param {Tool} tool */
function nodeSuite(tool) {
  const { ts } = tool;
  if (!tool.names.every(id => id.text !== "exports" || localExports(tool, id))) return false;
  return tool.file.statements.some(statement => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
    const fn = statement.expression.expression;
    return importedFunction(tool, fn, "node:test", "default") || importedFunction(tool, fn, "node:test", "test");
  });
}

/** @param {Tool["ts"]} ts @param {Node} node */
function awaitedCall(ts, node) {
  return ts.isAwaitExpression(node) && ts.isCallExpression(node.expression);
}

/** @param {Tool["ts"]} ts @param {Node} actual @param {boolean} nativeObject */
function observation(ts, actual, nativeObject) {
  if (ts.isPropertyAccessExpression(actual) && !actual.questionDotToken &&
      ts.isParenthesizedExpression(actual.expression)) return actual.expression.expression;
  if (nativeObject && ts.isCallExpression(actual) && ts.isPropertyAccessExpression(actual.expression) &&
      methodCall(ts, actual.expression, "hasOwn") && actual.expression.expression.getText() === "Object") {
    const [value, key] = actual.arguments;
    if (!value || !key || actual.arguments.length !== 2 || !ts.isStringLiteral(key)) return;
    return value;
  }
  return actual;
}

/** @param {Tool} tool @param {Node | undefined} actual */
function assertedResponse(tool, actual) {
  const { ts } = tool;
  if (!actual || !ts.isAwaitExpression(actual) || !ts.isCallExpression(actual.expression)) return;
  const read = actual.expression;
  const member = read.expression;
  if (!ts.isPropertyAccessExpression(member) || !methodCall(ts, member, "json") || read.arguments.length) return;
  const receiver = member.expression;
  const source = ts.isParenthesizedExpression(receiver) ? receiver.expression : boundConstant(tool, receiver)?.initializer;
  if (!source) return;
  const branches = ts.isConditionalExpression(source) ? [source.whenTrue, source.whenFalse] : [source];
  if (branches.every(node => awaitedCall(ts, node))) return member.name.getStart();
}

// A conformance helper can observe a response without making the decoded
// value available to its caller. Never authorize the rest of the function.
/** @param {Tool} tool @param {Set<number>} sites @param {boolean} nativeObject */
function responseAssertions(tool, sites, nativeObject) {
  const { ts, file } = tool;
  const imports = file.statements.filter(s => ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) &&
    s.moduleSpecifier.text.startsWith("node:assert"));
  const statement = imports[0];
  if (imports.length !== 1 || !statement || !ts.isImportDeclaration(statement)) return;
  const binding = statement.importClause?.name;
  if (!binding || statement.importClause?.namedBindings || !importedFunction(tool, binding, "node:assert/strict", "default")) return;
  const uses = tool.references(binding);
  if (!uses?.every(id => id === binding || (ts.isPropertyAccessExpression(id.parent) &&
      id.parent.expression === id && methodCall(ts, id.parent, id.parent.name.text)))) return;
  for (const id of uses) {
    const call = methodCall(ts, id.parent, "deepEqual") ?? methodCall(ts, id.parent, "equal");
    if (!call || !ts.isExpressionStatement(call.parent) || call.arguments.length !== 2 || !call.arguments[0]) continue;
    const offset = assertedResponse(tool, observation(ts, call.arguments[0], nativeObject));
    if (offset !== undefined) sites.add(offset);
  }
}

// A local map named exports and a package manifest's exports property are
// not CommonJS exports. Verify the test runner and limit the evidence to
// file and subprocess fixtures. Keep other codecs and contracts in scope.
/** @param {Tool} tool @param {Set<number>} sites @param {string} path @param {readonly Token[]} tokens
 * @param {boolean} nativeObject */
export function testFixtures(tool, sites, path, tokens, nativeObject) {
  responseAssertions(tool, sites, nativeObject);
  if (!/\.(?:spec|test)\.mjs$/u.test(path) || !nodeSuite(tool)) return;
  if (tokens.some((t, i) => t.value === "export" || t.value === "module" && tokens[i + 1]?.value === "[")) return;
  const closed = !tool.names.some(id => ["module", "arguments", "eval"].includes(id.text));
  for (const id of tool.names) {
    if (closed && id.text === "exports" && fixtureExportMap(tool, id)) sites.add(id.getStart());
  }
  fixtureCodecs(tool, sites);
}

/** @param {Tool} tool @param {Set<number>} sites */
function fixtureCodecs(tool, sites) {
  const { ts } = tool;
  for (const id of tool.names) {
    if (id.text !== "JSON") continue;
    const member = id.parent;
    if (!ts.isPropertyAccessExpression(member) || member.expression !== id) continue;
    const call = member.parent;
    if (!ts.isCallExpression(call) || call.arguments.length !== 1) continue;
    const arg = call.arguments[0];
    if (member.name.text === "parse" && arg && ts.isCallExpression(arg) &&
        (importedFunction(tool, arg.expression, "node:fs", "readFileSync") ||
         importedFunction(tool, arg.expression, "node:child_process", "execFileSync"))) sites.add(id.getStart());
    const write = call.parent;
    if (member.name.text === "stringify" && ts.isCallExpression(write) && write.arguments[1] === call &&
        importedFunction(tool, write.expression, "node:fs", "writeFileSync")) sites.add(id.getStart());
  }
}

/** @param {Tool} tool @param {Node | undefined} node @param {string} module @param {string} name @param {number} count
 * @returns {node is Call} */
function builtinCall(tool, node, module, name, count) {
  return !!node && tool.ts.isCallExpression(node) && !node.questionDotToken && node.arguments.length === count &&
    importedFunction(tool, node.expression, "node:" + module, name);
}

// A static private module marker written inside a fresh Node sandbox is
// local loader configuration. Reject even one additional manifest field.
/** @param {Tool} tool @param {Set<number>} sites */
export function temporaryManifests(tool, sites) {
  const { ts } = tool;
  for (const literal of tool.strings) {
    if (!/^\{\s*"private"\s*:\s*true\s*,\s*"type"\s*:\s*"module"\s*\}\s*$/u.test(literal.text)) continue;
    const write = literal.parent;
    if (!builtinCall(tool, write, "fs", "writeFileSync", 2) || write.arguments[1] !== literal) continue;
    const target = write.arguments[0];
    if (!builtinCall(tool, target, "path", "join", 2)) continue;
    const [root, file] = target.arguments;
    if (!root || !file || !ts.isStringLiteral(file) || file.text !== "package.json") continue;
    const make = boundConstant(tool, root)?.initializer;
    if (!builtinCall(tool, make, "fs", "mkdtempSync", 1)) continue;
    const prefix = make.arguments[0];
    if (!builtinCall(tool, prefix, "path", "join", 2)) continue;
    const [temporary, label] = prefix.arguments;
    if (builtinCall(tool, temporary, "os", "tmpdir", 0) && label && ts.isStringLiteral(label) &&
        /^[A-Za-z0-9_-]+$/u.test(label.text)) sites.add(literal.getStart());
  }
}

// A conformance tool may independently compare a digest in a ProtoJSON
// vector against its binary input. The parsed value must have just one
// use and that comparison can only terminate the check on a mismatch.
/** @param {Tool} tool @param {Set<number>} sites */
export function vectorAssertions(tool, sites) {
  const { ts } = tool;
  if (tool.names.some(id => ["eval", "Function"].includes(id.text))) return;
  for (const id of tool.names) {
    if (id.text !== "JSON" || !ts.isPropertyAccessExpression(id.parent) || id.parent.expression !== id) continue;
    const parse = methodCall(ts, id.parent, "parse");
    if (!parse || parse.arguments.length !== 1 || !vectorRead(tool, parse.arguments[0], true)) continue;
    const result = constant(ts, parse.parent);
    if (!result || result.initializer !== parse || !ts.isIdentifier(result.name)) continue;
    const refs = tool.references(result.name);
    if (!refs || refs.length !== 2 || refs[0] !== result.name || !refs[1]) continue;
    if (digestAssertion(tool, refs[1])) sites.add(id.getStart());
  }
}

/** @param {Tool} tool @param {Node | undefined} call @param {boolean} text */
function vectorRead(tool, call, text) {
  if (!builtinCall(tool, call, "fs", "readFileSync", text ? 2 : 1)) return false;
  const [path, encoding] = call.arguments;
  if (text && (!encoding || !tool.ts.isStringLiteral(encoding) || encoding.text !== "utf8")) return false;
  if (!builtinCall(tool, path, "path", "join", 2)) return false;
  const file = path.arguments[1];
  if (!file || !tool.ts.isStringLiteral(file)) return false;
  const pattern = text ? /^(?:[\w-]+\/)*[\w-]+\.protojson$/u : /^(?:[\w-]+\/)*[\w-]+\.binpb$/u;
  return pattern.test(file.text);
}

/** @param {Tool} tool @param {Identifier} result */
function digestAssertion(tool, result) {
  const { ts } = tool;
  const field = result.parent;
  if (!ts.isPropertyAccessExpression(field) || field.expression !== result || field.questionDotToken) return false;
  const compare = field.parent;
  if (!ts.isBinaryExpression(compare) || compare.right !== field ||
      compare.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken) return false;
  const guard = compare.parent;
  if (!ts.isIfStatement(guard) || guard.expression !== compare || guard.elseStatement) return false;
  const block = guard.thenStatement;
  if (!ts.isBlock(block) || block.statements.length !== 1 || !block.statements[0] ||
      !ts.isThrowStatement(block.statements[0])) return false;
  return digestInput(tool, compare.left);
}

/** @param {Tool} tool @param {Node} value */
function digestInput(tool, value) {
  const { ts } = tool;
  if (!ts.isCallExpression(value) || !ts.isPropertyAccessExpression(value.expression) ||
      value.expression.name.text !== "digest" || value.arguments.length !== 1) return false;
  const encoding = value.arguments[0];
  if (!encoding || !ts.isStringLiteral(encoding) || encoding.text !== "base64") return false;
  const update = value.expression.expression;
  if (!ts.isCallExpression(update) || !ts.isPropertyAccessExpression(update.expression) ||
      update.expression.name.text !== "update" || update.arguments.length !== 1) return false;
  const hash = update.expression.expression;
  if (!builtinCall(tool, hash, "crypto", "createHash", 1)) return false;
  const algorithm = hash.arguments[0];
  const input = update.arguments[0];
  return !!algorithm && ts.isStringLiteral(algorithm) && algorithm.text === "sha256" && !!input &&
    vectorRead(tool, boundConstant(tool, input)?.initializer, false);
}
