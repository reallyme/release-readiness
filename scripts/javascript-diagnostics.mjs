// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { boundConstant } from "./javascript-fixtures.mjs";
import { methodCall } from "./javascript-source-slots.mjs";
import { importedFunction } from "./typescript-compiler.mjs";

/** @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {import("typescript-compiler-api").Identifier} Identifier
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 * @typedef {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} Tool
 * @typedef {import("./javascript-evidence.mjs").Sources} Sources
 */

// The lexer represents an interpolated string as a single site. Check every
// interpolation before attributing the token to the failure reporter.
/** @param {Tool} tool @param {Call} call @param {Set<number>} sites @param {Sources | undefined} sources */
export function diagnostic(tool, call, sites, sources) {
  const { ts } = tool;
  const span = call.parent;
  const value = call.arguments[0];
  if (!ts.isTemplateSpan(span) || call.arguments.length !== 1 || !value || !ts.isIdentifier(value)) return;
  const text = span.parent;
  const push = text.parent;
  const [first, last] = text.templateSpans;
  if (text.head.text || text.templateSpans.length !== 2 || !first || !ts.isIdentifier(first.expression) ||
      last !== span || last.literal.text || !printedFailure(tool, push)) return;
  const label = first.literal.text;
  if (value.text === "needle" && [": missing ", ": contains forbidden "].includes(label)) {
    sites.add(text.getStart());
    return;
  }
  if (sources && first.expression.text === "path" && ts.isCallExpression(push)) {
    boundaryDiagnostic(tool, push, value, label, sources, sites, text.getStart());
  }
}

/** @param {Tool} tool @param {Call} push @param {Identifier} value @param {string} label
 * @param {Sources} sources @param {Set<number>} sites @param {number} quote */
function boundaryDiagnostic(tool, push, value, label, sources, sites, quote) {
  const condition = enclosingCheck(tool, push);
  if (!condition || !conditions.get(label)?.includes(condition.expression.getText())) return;
  if (condition.expression.getText() === "source.includes(" + value.text + ")") {
    if (literalMarkers(tool, value)) sites.add(quote);
    return;
  }
  if (value.text === "text" || value.text === "needle") fileCheck(tool, condition, value, sources, sites, quote);
}

const conditions = new Map([
  [": missing required boundary marker ", ["!read(path).includes(text)"]],
  [": missing required marker ", ["!read(path).includes(needle)"]],
  [": contains forbidden boundary text ", ["read(path).includes(text)", "read(path).includes(needle)"]],
  [": direct JSON boundary call ", ["source.includes(text)"]],
  [": deprecated compatibility marker ", ["source.includes(marker)"]],
]);

/** @param {Tool} tool @param {Call} push */
function enclosingCheck({ ts }, push) {
  const block = push.parent.parent;
  if (!ts.isBlock(block) || block.statements.length !== 1) return;
  const check = block.parent;
  if (ts.isIfStatement(check) && check.thenStatement === block && !check.elseStatement) return check;
}

/** @param {Tool} tool @param {Node | undefined} node */
function strings({ ts }, node) {
  return !!node && ts.isArrayLiteralExpression(node) && node.elements.length > 0 &&
    node.elements.every(ts.isStringLiteral);
}

/** @param {Tool} tool @param {Identifier} value */
function literalMarkers(tool, value) {
  const { ts } = tool;
  const item = boundConstant(tool, value);
  if (!item) return false;
  const loop = item.parent.parent;
  if (!ts.isForOfStatement(loop) || loop.initializer !== item.parent || loop.awaitModifier) return false;
  const list = loop.expression;
  if (strings(tool, list)) return true;
  if (!ts.isIdentifier(list)) return false;
  const literal = boundConstant(tool, list);
  if (literal) return strings(tool, literal.initializer) && tool.references(list)?.length === 2 &&
    ts.isVariableStatement(literal.parent.parent) && !literal.parent.parent.modifiers?.length;
  return markerArguments(tool, list);
}

/** @param {Tool} tool @param {Identifier} list */
function markerArguments(tool, list) {
  const { ts, checker } = tool;
  const param = checker.getSymbolAtLocation(list)?.valueDeclaration;
  if (!param || !ts.isParameter(param) || !ts.isArrowFunction(param.parent) ||
      param.parent.parameters.length !== 2 || param.getText() !== list.text || param.parent.parameters[1] !== param ||
      tool.references(list)?.length !== 2) return false;
  const first = param.parent.parameters[0];
  if (!first || !ts.isIdentifier(first.name) || first.name.getText() !== first.getText()) return false;
  const variable = param.parent.parent;
  if (!ts.isVariableDeclaration(variable) || !ts.isIdentifier(variable.name) ||
      privateBinding(tool, variable.name) !== variable) return false;
  const refs = tool.references(variable.name);
  return refs && refs.length > 1 && refs.every(id => id === variable.name ||
    ts.isCallExpression(id.parent) && id.parent.expression === id && id.parent.arguments.length === 2 &&
    !!id.parent.arguments[0] && !ts.isSpreadElement(id.parent.arguments[0]) && strings(tool, id.parent.arguments[1]));
}

/** @param {Tool} tool @param {Node} id */
function privateBinding(tool, id) {
  const binding = boundConstant(tool, id);
  if (binding && tool.ts.isVariableStatement(binding.parent.parent) &&
      binding.parent.parent.parent === tool.file && !binding.parent.parent.modifiers?.length &&
      tool.checker.getSymbolAtLocation(id)?.declarations?.length === 1) return binding;
}

// A local search helper must read UTF-8 directly from the checkout. Match the
// compiler bindings too, since a lookalike loader can consume the search term.
/** @param {Tool} tool */
function checkoutReader(tool) {
  const { checker } = tool;
  /** @type {Map<string,Identifier>} */
  const bindings = new Map();
  for (const id of tool.names) {
    if (["prototype", "__proto__"].includes(id.text)) return false;
    if (!["root", "read", "readFileSync", "resolve", "fileURLToPath", "URL"].includes(id.text)) continue;
    const prior = bindings.get(id.text);
    if (prior && checker.getSymbolAtLocation(prior) !== checker.getSymbolAtLocation(id)) return false;
    bindings.set(id.text, id);
  }
  const read = bindings.get("read"), root = bindings.get("root"), url = bindings.get("URL");
  const fs = bindings.get("readFileSync"), resolve = bindings.get("resolve"), path = bindings.get("fileURLToPath");
  if (!read || !root || !url || !fs || !resolve || !path) return false;
  return privateBinding(tool, read)?.initializer?.getText() === '(path) => readFileSync(resolve(root, path), "utf8")' &&
    privateBinding(tool, root)?.initializer?.getText() === 'resolve(fileURLToPath(new URL("..", import.meta.url)))' &&
    !checker.getSymbolAtLocation(url) && importedFunction(tool, fs, "node:fs", "readFileSync") &&
    importedFunction(tool, resolve, "node:path", "resolve") && importedFunction(tool, path, "node:url", "fileURLToPath");
}

/** @param {Tool} tool @param {import("typescript-compiler-api").IfStatement} check
 * @param {Identifier} value @param {Sources} sources @param {Set<number>} sites @param {number} quote */
function fileCheck(tool, check, value, sources, sites, quote) {
  const { ts } = tool;
  const body = check.parent;
  if (!ts.isBlock(body) || body.statements.length !== 1 || !ts.isArrowFunction(body.parent) ||
      body.parent.parameters.length !== 2 || body.parent.parameters[0]?.getText() !== "path" ||
      body.parent.parameters[1]?.getText() !== value.text ||
      !check.expression.getText().endsWith(".includes(" + value.text + ")") ||
      tool.checker.getSymbolAtLocation(value)?.valueDeclaration !== body.parent.parameters[1] ||
      !checkoutReader(tool)) return;
  const variable = body.parent.parent;
  if (!ts.isVariableDeclaration(variable) || !ts.isIdentifier(variable.name) ||
      privateBinding(tool, variable.name) !== variable) return;
  const calls = searchCalls(tool, variable.name);
  if (!calls) return;
  sites.add(quote);
  if (!check.expression.getText().startsWith("!")) return;
  trackedNeedles(tool, calls, sources, sites);
}

/** @param {Tool} tool @param {readonly Call[]} calls @param {Sources} sources @param {Set<number>} sites */
function trackedNeedles(tool, calls, sources, sites) {
  const { ts } = tool;
  for (const call of calls) {
    if (call.parent.parent !== tool.file) continue;
    const [path, pattern] = call.arguments;
    if (!path || !pattern || !ts.isStringLiteral(path) || !ts.isStringLiteral(pattern) ||
        !/^"[^"\\\r\n]{1,256}"\s*:\s*(?:true|false|null|-?\d+|"[^"\\\r\n]*")$/u.test(pattern.text)) continue;
    if (sources.trackedFiles.has(path.text) && sources.readText(path.text).includes(pattern.text)) sites.add(pattern.getStart());
  }
}

// A generated module name can be surrounded by literal syntax. Prove the
// single substitution is a string before allowing any implicit coercion.
/** @param {Tool} tool @param {Node} term */
function searchTerm(tool, term) {
  const { ts } = tool;
  if (ts.isStringLiteral(term)) return true;
  if (ts.isIdentifier(term)) return literalMarkers(tool, term);
  if (ts.isTemplateExpression(term) && term.templateSpans.length === 1) {
    const item = term.templateSpans[0]?.expression;
    return !!item && ts.isIdentifier(item) && literalMarkers(tool, item);
  }
  if (!ts.isBinaryExpression(term) || term.operatorToken.kind !== ts.SyntaxKind.PlusToken ||
      !ts.isStringLiteral(term.right)) return false;
  const prefix = term.left;
  return ts.isBinaryExpression(prefix) && prefix.operatorToken.kind === ts.SyntaxKind.PlusToken &&
    ts.isStringLiteral(prefix.left) && ts.isIdentifier(prefix.right) && literalMarkers(tool, prefix.right);
}

// Quoting an object would run its serialization hooks. Validate every call.
/** @param {Tool} tool @param {Identifier} name */
function searchCalls(tool, name) {
  const { ts } = tool;
  const calls = [];
  for (const id of tool.references(name) ?? []) {
    if (id === name) continue;
    const call = id.parent;
    if (!ts.isCallExpression(call) || call.expression !== id || call.questionDotToken ||
        call.arguments.length !== 2 || !ts.isExpressionStatement(call.parent)) return;
    const [path, term] = call.arguments;
    if (!path || ts.isSpreadElement(path) || !term || !searchTerm(tool, term)) return;
    calls.push(call);
  }
  return calls.length ? calls : undefined;
}

/** @param {Tool} tool @param {Node} push */
function printedFailure(tool, push) {
  const { ts } = tool;
  if (!ts.isCallExpression(push) || push.arguments.length !== 1 || push.expression.getText() !== "failures.push" ||
      !ts.isExpressionStatement(push.parent) || !ts.isPropertyAccessExpression(push.expression)) return;
  const list = privateBinding(tool, push.expression.expression);
  if (!list || !ts.isIdentifier(list.name) || list.initializer?.getText() !== "[]") return;
  return failureUses(tool, list.name);
}

/** @param {Tool} tool @param {Identifier} name */
function failureUses(tool, name) {
  const { ts } = tool;
  let printed = false;
  for (const ref of tool.references(name) ?? []) {
    if (ref === name) continue;
    const use = ref.parent;
    if (ts.isPropertyAccessExpression(use) && use.expression === ref) {
      const push = methodCall(ts, use, "push");
      if (push && ts.isExpressionStatement(push.parent)) continue;
      const test = use.parent;
      if (ts.isIfStatement(test.parent) && test.parent.expression === test &&
          ["failures.length > 0", "failures.length !== 0"].includes(test.getText())) continue;
    }
    if (!ts.isForOfStatement(use) || use.expression !== ref || use.initializer.getText() !== "const failure" ||
        !/^\{\s*console\.error\(`(?:[a-z -]+: |- )\$\{failure\}`\);\s*\}$/u.test(use.statement.getText())) return;
    printed = true;
  }
  return printed && tool.names.every(id => id.text !== "console" || !tool.checker.getSymbolAtLocation(id) &&
    (methodCall(ts, id.parent, "error") || methodCall(ts, id.parent, "log")));
}
