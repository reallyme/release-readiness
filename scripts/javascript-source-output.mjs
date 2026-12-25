// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { observedQuotes } from "./isolated-regeneration.mjs";
import { MAX_DEPTH } from "./protobuf-lex.mjs";
import { addition, methodCall, projection } from "./javascript-source-slots.mjs";
import { parseTool } from "./typescript-compiler.mjs";
import { rustPatternOutput } from "./javascript-rust-output.mjs";

/** @typedef {NonNullable<ReturnType<typeof parseTool>>} Tool
 * @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {import("typescript-compiler-api").Identifier} Identifier
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 * @typedef {typeof import("typescript-compiler-api")} TS
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: (p:string) => string,
 *  generatorInputs?: ReadonlySet<string>, generated?: ReadonlySet<string>}>} Sources
 * @typedef {"quote" | "list" | "pair" | "table" | "line" | "lines" | "field" | "fields"} Kind
 * @typedef {Readonly<{tool:Tool, path:string, sources:Sources, outputs:Set<string>, seen:Set<Node>, budget:{left:number},
 *  helpers:Map<string,Tool | undefined>, returned?:(kind:Kind) => boolean}>} Flow
 */

// A source map is only a sink when the output exists in the clean rebuild.
// A generator may assemble a relative filename before its caller installs
// the file in the generated tree. Ambiguous destinations stay unresolved.
/** @param {Flow} flow @param {Node} node @param {Kind} kind */
function destination({ tool, outputs }, node, kind) {
  const { ts, checker } = tool;
  const row = node.parent;
  if (kind !== "line" || !ts.isArrayLiteralExpression(row) || row.elements.length !== 2 ||
      row.elements[1] !== node || !ts.isArrayLiteralExpression(row.parent)) return false;
  const name = row.elements[0];
  const map = row.parent.parent;
  if (!name || !ts.isStringLiteral(name) || !/^(?:[\w-]+\/)*[\w-]+\.(?:ts|kt|swift)$/u.test(name.text) ||
      !ts.isNewExpression(map) || !ts.isIdentifier(map.expression) || map.expression.text !== "Map" ||
      checker.getSymbolAtLocation(map.expression) || map.arguments?.length !== 1 ||
      !ts.isReturnStatement(map.parent)) return false;
  outputs.add(name.text);
  return true;
}

/** @param {Tool} tool @param {Identifier} id */
function uses({ references }, id) {
  return references(id)?.filter(ref => ref !== id) ?? [];
}

/** @param {Flow} flow @param {Identifier} id @param {Kind} kind @returns {boolean} */
function readers(flow, id, kind) {
  const refs = uses(flow.tool, id);
  return !!refs.length && refs.every(ref => trace(flow, ref, kind));
}

/** @param {Flow} flow @param {Identifier} id @param {Kind} kind @returns {boolean} */
function accumulator(flow, id, kind) {
  const { ts, checker } = flow.tool;
  const decl = checker.getSymbolAtLocation(id)?.valueDeclaration;
  if (!decl || !ts.isVariableDeclaration(decl) || !ts.isVariableDeclarationList(decl.parent) ||
      !ts.isIdentifier(decl.name) || !decl.initializer || !ts.isVariableStatement(decl.parent.parent) ||
      decl.parent.parent.modifiers || decl.parent.parent.parent === flow.tool.file) return false;
  const string = kind === "line";
  if (!string && (!ts.isArrayLiteralExpression(decl.initializer) || !(decl.parent.flags & ts.NodeFlags.Const))) return false;
  const refs = uses(flow.tool, decl.name).filter(ref => {
    const op = ref.parent;
    if (string) return !(ts.isBinaryExpression(op) && op.left === ref &&
      op.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken && ts.isExpressionStatement(op.parent));
    const push = methodCall(ts, op, "push");
    return !push || !ts.isExpressionStatement(push.parent);
  });
  return !!refs.length && refs.every(ref => trace(flow, ref, kind));
}

/** @param {Flow} flow @param {Node} node @param {Kind} kind @returns {boolean} */
function variable(flow, node, kind) {
  const { ts } = flow.tool;
  const decl = node.parent;
  if (!ts.isVariableDeclaration(decl) || decl.initializer !== node || !ts.isIdentifier(decl.name) ||
      !ts.isVariableDeclarationList(decl.parent) || !ts.isVariableStatement(decl.parent.parent) ||
      decl.parent.parent.modifiers || decl.parent.parent.parent === flow.tool.file) return false;
  return kind === "line" && decl.parent.flags & ts.NodeFlags.Let
    ? accumulator(flow, decl.name, kind) : !!(decl.parent.flags & ts.NodeFlags.Const) && readers(flow, decl.name, kind);
}

// Follow the value column of an entry table. A callback destructuring
// only the key has no access to the quoted column.
/** @param {Flow} flow @param {Node} pattern @returns {boolean} */
function columns(flow, pattern) {
  const { ts } = flow.tool;
  if (!ts.isArrayBindingPattern(pattern) || !pattern.elements.every(item =>
    ts.isBindingElement(item) && !item.initializer && !item.dotDotDotToken && ts.isIdentifier(item.name))) return false;
  const second = pattern.elements[1];
  if (!second) return pattern.elements.length === 1;
  return ts.isBindingElement(second) && ts.isIdentifier(second.name) && readers(flow, second.name, "quote");
}

/** @param {Flow} flow @param {Call} call @param {Kind} kind @returns {boolean} */
function method(flow, call, kind) {
  const { ts } = flow.tool;
  const arg = call.arguments[0];
  if (!arg) return false;
  if (methodCall(ts, call.expression, "join") && call.arguments.length === 1 && ts.isStringLiteral(arg)) {
    if (kind === "list" && [", ", " | "].includes(arg.text)) return trace(flow, call, "quote");
    if (kind === "fields" && [", ", "\n"].includes(arg.text)) return trace(flow, call, "field");
    return kind === "lines" && ["\n", "\n\n"].includes(arg.text) && trace(flow, call, "line");
  }
  if (kind !== "table") return false;
  if (methodCall(ts, call.expression, "slice") && call.arguments.every(n => /^-?\d+$/u.test(n.getText()))) {
    return trace(flow, call, kind);
  }
  if (methodCall(ts, call.expression, "at") && ts.isVariableDeclaration(call.parent)) return columns(flow, call.parent.name);
  if (!ts.isArrowFunction(arg) || !projection(ts, arg.body)) return false;
  const param = arg.parameters[0];
  return !!param && columns(flow, param.name);
}

/** @param {Flow} flow @param {Identifier} name */
function importedBuilder({ tool, path, sources, helpers }, name) {
  const { ts, checker } = tool;
  const entry = checker.getSymbolAtLocation(name)?.declarations?.[0];
  if (!entry || !ts.isImportSpecifier(entry)) return;
  const statement = entry.parent.parent.parent;
  if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return;
  const specifier = statement.moduleSpecifier.text;
  if (!/^\.\.?\/[\w./-]+\.mjs$/u.test(specifier)) return;
  const target = posix.join(posix.dirname(path), specifier);
  if (!sources.generatorInputs?.has(target) || !sources.trackedFiles.has(target)) return;
  if (!helpers.has(target)) helpers.set(target, parseTool(sources.readText(target), MAX_DEPTH));
  const module = helpers.get(target);
  if (!module) return;
  const key = (entry.propertyName ?? entry.name).text;
  const fns = module.file.statements.filter(ts.isFunctionDeclaration).filter(node => node.name?.text === key);
  const fn = fns[0];
  if (!fn || fns.length !== 1 || !fn.body || fn.asteriskToken || fn.modifiers?.length !== 1 ||
      fn.modifiers[0]?.kind !== ts.SyntaxKind.ExportKeyword || module.names.some(id => id.text === "arguments")) return;
  return { tool: module, path: target, fn };
}

/** @param {Flow} flow @param {Node} node @param {Call} call @param {Kind} kind @returns {boolean} */
function argument(flow, node, call, kind) {
  const { ts } = flow.tool;
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
      methodCall(ts, callee, "push") && ts.isExpressionStatement(call.parent)) {
    if (kind === "pair") return accumulator(flow, callee.expression, "table");
    return kind === "line" && accumulator(flow, callee.expression, "lines");
  }
  if (kind !== "table" || !ts.isIdentifier(callee) || call.arguments.some(ts.isSpreadElement)) return false;
  const helper = importedBuilder(flow, callee);
  const param = helper?.fn.parameters[call.arguments.findIndex(arg => arg === node)];
  if (!helper || !param || !ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken) return false;
  return readers({ ...flow, ...helper, returned: output => trace(flow, call, output) }, param.name, kind);
}

/** @param {Flow} flow @param {Node} node @param {Kind} kind @returns {boolean} */
function result(flow, node, kind) {
  const { ts } = flow.tool;
  const body = ts.isReturnStatement(node.parent) ? node.parent.parent : node;
  const mapped = projection(ts, body);
  if (mapped) {
    if (kind === "quote") return trace(flow, mapped.map, "list");
    if (kind === "pair") return trace(flow, mapped.map, "table");
    if (kind === "field") return trace(flow, mapped.map, "fields");
    return kind === "line" && trace(flow, mapped.map, "lines");
  }
  const fn = body.parent;
  if (!ts.isFunctionDeclaration(fn) || !fn.name || fn.asteriskToken) return false;
  if (flow.returned) return flow.returned(kind);
  if (fn.modifiers || kind !== "list") return false;
  const refs = uses(flow.tool, fn.name);
  return !!refs.length && refs.every(ref => ts.isCallExpression(ref.parent) && ref.parent.expression === ref &&
    trace(flow, ref.parent, kind));
}

/** @param {TS} ts @param {Node} node @param {Node} slot @returns {string} */
function shape(ts, node, slot) {
  if (node === slot) return "@";
  if (addition(ts, node)) return shape(ts, node.left, slot) + shape(ts, node.right, slot);
  if (ts.isStringLiteral(node)) return node.text.replace(/[@~]/gu, "!");
  return "~";
}

// A literal must occupy a source-language slot. In particular a fragment
// of a JSON object cannot become source just by being stored under a .ts key.
/** @param {string} layout */
function placement(layout) {
  if (/^(?:~: @|  ~: @;)$/u.test(layout)) return "field";
  if (layout === "Object.freeze([@])") return "quote";
  if (/^(?:  static let ~|    const val ~) = @$/u.test(layout)) return "line";
  if (/^  ~: @,$/u.test(layout)) return "field";
  if (/^export const \w+: ReadonlyArray<string> = Object\.freeze\(\[@\]\);$/u.test(layout)) return "line";
  if (/^  private static let ~: Set<String> = \[@\]$/u.test(layout) ||
      /^    private val ~: Set<String> = setOf\(@\)$/u.test(layout)) return "line";
  if (/^\nenum \w+ \{\n  static let \w+ = ~\n  static let \w+: Set<String> = \[\n    @,\n  \]\n~\n~\n\}\n$/u.test(layout)) return "line";
  if (/^        if \(fields\.~\) result\.addProperty\(@, fields\.~\)$/u.test(layout) ||
      /^        if \(fields\.~ && @ !in \w+\) \w+\(\)$/u.test(layout) ||
      /^                @ -> fields\.~\(value\.asString\)$/u.test(layout)) return "line";
}

/** @param {Flow} flow @param {Node} node @param {Kind} kind @returns {boolean} */
function concatenated(flow, node, kind) {
  const { ts } = flow.tool;
  let line = node;
  while (addition(ts, line.parent)) line = line.parent;
  const layout = shape(ts, line, node);
  if (kind === "field") {
    if (!/^export type ~ = Readonly<\{\n@\n\}>;$/u.test(layout) &&
        !/^export function \w*~\w*\(~\): ~ \{\n  return \{ @ \};\n\}$/u.test(layout) &&
        !/^export const \w+ = Object\.freeze\(\{\n  \w+: ~,\n@\n\}\);$/u.test(layout)) return false;
    return trace(flow, line, "line");
  }
  if (kind === "line") return trace(flow, line, "line");
  if (kind !== "quote") return false;
  if (/^fn \w+\(\w+: &str\) -> bool \{ matches!\(\w+, @\) \}$/u.test(layout)) {
    return rustPatternOutput(flow.tool, flow.sources, flow.path, line, flow.outputs);
  }
  const next = placement(layout);
  return !!next && trace(flow, line, next);
}

/** @param {Flow} flow @param {Node} node @param {Kind} kind @returns {boolean} */
function array(flow, node, kind) {
  const { ts } = flow.tool;
  const row = node.parent;
  if (!ts.isArrayLiteralExpression(row)) return false;
  if (kind === "quote" && row.elements[1] === node && row.elements.length === 2) return trace(flow, row, "pair");
  if (kind === "line" && ts.isVariableDeclaration(row.parent) && ts.isIdentifier(row.parent.name)) {
    return accumulator(flow, row.parent.name, "lines");
  }
  return false;
}

/** @param {Flow} flow @param {Node} node @param {Kind} kind @returns {boolean} */
function container(flow, node, kind) {
  const { ts } = flow.tool;
  const parent = node.parent;
  if (ts.isPropertyAssignment(parent) && parent.initializer === node && ts.isObjectLiteralExpression(parent.parent)) {
    const lookup = parent.parent.parent;
    if (!ts.isElementAccessExpression(lookup) || !ts.isBinaryExpression(lookup.parent) || lookup.parent.left !== lookup ||
        lookup.parent.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken) return false;
    return trace(flow, lookup.parent, kind);
  }
  if (ts.isConditionalExpression(parent) && parent.condition !== node || ts.isParenthesizedExpression(parent)) {
    return trace(flow, parent, kind);
  }
  return false;
}

/** @param {Flow} flow @param {Node} node @param {Kind} kind @returns {boolean} */
function expression(flow, node, kind) {
  const { ts } = flow.tool;
  const parent = node.parent;
  if (ts.isSpreadElement(parent) && ts.isArrayLiteralExpression(parent.parent) &&
      parent.parent.elements.every(item => ts.isSpreadElement(item) || kind === "lines" && ts.isStringLiteral(item))) {
    return trace(flow, parent.parent, kind);
  }
  if (ts.isTemplateSpan(parent) && kind === "line" && ts.isTemplateExpression(parent.parent) &&
      !ts.isTaggedTemplateExpression(parent.parent.parent)) return trace(flow, parent.parent, kind);
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken &&
      parent.right === node && kind === "line" && ts.isIdentifier(parent.left)) return accumulator(flow, parent.left, kind);
  return container(flow, node, kind);
}

/** @param {Flow} flow @param {Node} node @param {Kind} kind @returns {boolean} */
function trace(flow, node, kind) {
  const { ts } = flow.tool;
  if (flow.seen.has(node) || flow.seen.size >= MAX_DEPTH || --flow.budget.left < 0) return false;
  flow.seen.add(node);
  try {
    const parent = node.parent;
    if (ts.isVariableDeclaration(parent)) return variable(flow, node, kind);
    if (ts.isCallExpression(parent)) return argument(flow, node, parent, kind);
    if (ts.isReturnStatement(parent) || ts.isArrowFunction(parent)) return result(flow, node, kind);
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node && ts.isCallExpression(parent.parent)) {
      return method(flow, parent.parent, kind);
    }
    if (addition(ts, parent)) return concatenated(flow, node, kind);
    if (ts.isArrayLiteralExpression(parent)) return destination(flow, node, kind) || array(flow, node, kind);
    return expression(flow, node, kind);
  } finally {
    flow.seen.delete(node);
  }
}

/** @param {Tool} tool @param {Sources} sources @param {string} path
 * @param {Set<number>} sites @param {Set<number>} uncertain */
export function sourceOutputQuotes(tool, sources, path, sites, uncertain) {
  if (!uncertain.size || !sources.generated?.size || !sources.generatorInputs?.has(path)) return;
  const helpers = new Map();
  /** @type {Map<number, Set<string>>} */
  const candidates = new Map();
  for (const id of tool.names) {
    const offset = id.getStart();
    if (!uncertain.has(offset)) continue;
    const call = methodCall(tool.ts, id.parent, "stringify");
    const flow = { tool, path, sources, helpers, outputs: new Set(), seen: new Set(), budget: { left: 1024 } };
    if (!call || !trace(flow, call, "quote") || !flow.outputs.size) continue;
    const files = new Set();
    for (const key of flow.outputs) {
      const parent = posix.dirname(key);
      const matches = [...sources.generated].filter(file => posix.basename(file) === posix.basename(key) &&
        (parent === "." || file === key || posix.dirname(posix.dirname(file)) === parent));
      if (matches.length === 1) files.add(matches[0]);
    }
    if (files.size === flow.outputs.size) candidates.set(offset, files);
  }
  for (const offset of observedQuotes(sources.generatorInputs, path, candidates)) {
    sites.add(offset);
    uncertain.delete(offset);
  }
}
