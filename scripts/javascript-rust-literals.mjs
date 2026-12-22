// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { addition, constant, joined, methodCall, projection, sameBinding } from "./javascript-source-slots.mjs";

/** @typedef {import("typescript").Node} Node
 * @typedef {import("typescript").Identifier} Identifier
 * @typedef {import("typescript").CallExpression} Call
 * @typedef {typeof import("typescript")} TS
 * @typedef {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} Tool
 */

/** @param {Tool} tool @param {Node | undefined} parameter @param {Node | undefined} value */
export function projectedField({ ts, references }, parameter, value) {
  if (!parameter || !ts.isObjectBindingPattern(parameter) || !value || !ts.isIdentifier(value)) return false;
  return parameter.elements.some(item => !item.dotDotDotToken && !item.initializer &&
    ts.isIdentifier(item.name) && references(item.name)?.includes(value));
}

// The reverse lookup quotes the match pattern. The fallback arm and
// result must belong to the same generated match as the quoted key.
/** @param {Tool} tool @param {import("typescript").TemplateExpression} template @param {Call} call */
export function reverseArm(tool, template, call) {
  const { ts } = tool;
  const [key, result] = template.templateSpans;
  if (template.templateSpans.length !== 2 || key?.expression !== call || !result ||
      key.literal.text !== " => Some(Self::" || result.literal.text !== "),") return;
  const row = projection(ts, template);
  const arg = call.arguments[0];
  if (!row || !arg || !ts.isPropertyAccessExpression(arg) || arg.questionDotToken ||
      !projectedField(tool, row.parameter, arg.expression) || !projectedField(tool, row.parameter, result.expression)) return;
  const list = joined(ts, row.map, "\n");
  if (list && matchBlock(ts, list)) return template.getStart();
}

/** @param {TS} ts @param {Call} list */
function matchBlock(ts, list, fallback = "None") {
  if (!addition(ts, list.parent) || list.parent.right !== list) return false;
  const start = list.parent.left;
  const end = list.parent.parent;
  const last = addition(ts, end) && ts.isStringLiteral(end.right) && /^\s*_ => (\w+),\s*\}/u.exec(end.right.text);
  const pattern = fallback === "None" ? /match \w+ \{\s*$/u : /match \(self, key\) \{\s*$/u;
  return !!last && last[1] === fallback && ts.isTemplateExpression(start) &&
    pattern.test(start.templateSpans.at(-1)?.literal.text ?? "") && !!accumulator(ts, end);
}

/** @param {Tool} tool @param {Node} name */
function reads({ ts, references }, name) {
  return ts.isIdentifier(name) ? references(name)?.filter(site => site !== name) : undefined;
}

/** @param {Tool} tool @param {Node} name */
function initializer({ ts, checker }, name) {
  const decl = ts.isIdentifier(name) && checker.getSymbolAtLocation(name)?.valueDeclaration;
  return decl && constant(ts, decl)?.initializer;
}

/** @param {TS} ts @param {Node} expression */
function accumulator(ts, expression) {
  const assignment = expression.parent;
  if (ts.isBinaryExpression(assignment) && assignment.right === expression &&
      assignment.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken && ts.isIdentifier(assignment.left) &&
      ts.isExpressionStatement(assignment.parent)) return assignment.left;
}

/** @param {TS} ts @param {Node} value */
function mappedResult(ts, value) {
  const result = value.parent;
  if (!ts.isReturnStatement(result) || !ts.isBlock(result.parent) || result.parent.statements.at(-1) !== result) return;
  const row = projection(ts, result.parent);
  const list = row && joined(ts, row.map, "\n");
  if (row && list) return { ...row, list, block: result.parent };
}

/** @param {Tool} tool @param {Node} param @param {Node | undefined} node */
function rowMember(tool, param, node) {
  const { ts } = tool;
  return !!node && ts.isPropertyAccessExpression(node) && !node.questionDotToken &&
    projectedField(tool, param, node.expression);
}

// A Serde rename is Rust attribute syntax. The optional attribute must
// decorate the same mapped variant and have no separate consumer.
/** @param {Tool} tool @param {Call} call @param {import("typescript").TemplateExpression} template */
function variantRename(tool, call, template) {
  const { ts } = tool;
  const [slot] = template.templateSpans;
  if (template.head.text.trim() !== "#[serde(rename =" || template.templateSpans.length !== 1 ||
      slot?.expression !== call || slot.literal.text.trim() !== ")]") return false;
  const choice = template.parent;
  if (!ts.isConditionalExpression(choice) || choice.whenTrue !== template ||
      !ts.isStringLiteral(choice.whenFalse) || choice.whenFalse.text !== "") return false;
  const decl = constant(ts, choice.parent);
  if (!decl || decl.initializer !== choice) return false;
  const uses = reads(tool, decl.name);
  const span = uses?.[0]?.parent;
  if (!span || uses?.length !== 1 || !ts.isTemplateSpan(span) || !ts.isTemplateExpression(span.parent)) return false;
  return mappedVariant(tool, span.parent, span, decl, call);
}

/** @param {Tool} tool @param {import("typescript").TemplateExpression} variant @param {import("typescript").TemplateSpan} span
 * @param {import("typescript").VariableDeclaration} decl @param {Call} call */
function mappedVariant(tool, variant, span, decl, call) {
  const { ts } = tool;
  const last = variant.templateSpans.at(-1);
  if (variant.templateSpans.at(-2) !== span || span.literal.text.trim() || last?.literal.text !== ",") return false;
  const row = mappedResult(ts, variant);
  if (!row || decl.parent.parent.parent !== row.block || !rowMember(tool, row.parameter, call.arguments[0]) ||
      !projectedField(tool, row.parameter, last.expression)) return false;
  const end = row.list.parent;
  return addition(ts, end) && end.left === row.list && ts.isStringLiteral(end.right) &&
    end.right.text.trim() === "}" && !!accumulator(ts, end);
}

/** @param {Tool} tool @param {Call} call @param {import("typescript").TemplateExpression} template */
function variantGuard(tool, call, template) {
  const { ts } = tool;
  const [kind, key, member, label] = template.templateSpans;
  if (template.templateSpans.length !== 4 || template.head.text.trim() !== "(Self::" ||
      !kind?.literal.text.match(/^, (?:\w+::)+$/u) || key?.literal.text !== "(key)) => key." ||
      member?.literal.text !== " == " || label?.expression !== call || label.literal.text !== ",") return false;
  const row = mappedResult(ts, template);
  const arg = call.arguments[0];
  if (!row || !arg || !matchBlock(ts, row.list, "false") ||
      !projectedField(tool, row.parameter, kind.expression) || !rowMember(tool, row.parameter, key.expression)) return false;
  const value = initializer(tool, arg);
  const field = initializer(tool, member.expression);
  if (!value || !ts.isConditionalExpression(value) || !field || !ts.isConditionalExpression(field)) return false;
  return rowMember(tool, row.parameter, value.whenTrue) && rowMember(tool, row.parameter, value.whenFalse) &&
    [field.whenTrue, field.whenFalse].every(node => ts.isStringLiteral(node) && /^[a-z_]\w*$/u.test(node.text));
}

// Resolve the callback through the local emitter. A return type supplied
// by a caller is insufficient if the emitter can also route values elsewhere.
/** @param {Tool} tool @param {Node} name */
function methodOutput(tool, name) {
  const { ts } = tool;
  const uses = reads(tool, name);
  const result = uses?.[0]?.parent;
  if (uses?.length !== 1 || !result || !ts.isTemplateSpan(result) ||
      !ts.isTemplateExpression(result.parent) || result.literal.text.trim() !== "{") return;
  const signature = result.parent;
  const method = signature.templateSpans.at(-2);
  if (signature.templateSpans.at(-1) !== result || method?.literal.text !== "(self) -> " ||
      !signature.templateSpans.at(-3)?.literal.text.endsWith(" const fn ")) return;
  return accumulator(ts, signature);
}

/** @param {Tool} tool @param {Node} name */
function emittedValues(tool, name) {
  const { ts } = tool;
  const uses = reads(tool, name);
  const call = uses?.[0]?.parent;
  if (uses?.length !== 1 || !call || !ts.isCallExpression(call) || call.expression !== uses[0] ||
      call.arguments.length !== 1 || call.questionDotToken) return;
  const row = projection(ts, call);
  if (!row || !call.arguments[0] || !sameBinding(tool, row.parameter, call.arguments[0]) ||
      !ts.isPropertyAccessExpression(row.map.expression)) return;
  const values = constant(ts, row.map.parent);
  if (values?.initializer === row.map) return { name: values.name, rows: row.map.expression.expression };
}

/** @param {Tool} tool @param {Identifier} ref @param {Node} list */
function identicalValues(tool, ref, list) {
  const { ts } = tool;
  const every = methodCall(ts, ref.parent, "every");
  const test = every?.arguments[0];
  if (!test || !ts.isArrowFunction(test) || test.parameters.length !== 1 || !test.parameters[0] ||
      !ts.isBinaryExpression(test.body) || test.body.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken ||
      !sameBinding(tool, test.parameters[0].name, test.body.left)) return;
  const first = test.body.right;
  if (ts.isElementAccessExpression(first) && sameBinding(tool, list, first.expression) &&
      ts.isNumericLiteral(first.argumentExpression) && first.argumentExpression.text === "0") return first.expression;
}

/** @param {Tool} tool @param {Node} access @param {Node} rows @param {Node} output */
function methodArm(tool, access, rows, output) {
  const { ts } = tool;
  const span = access.parent;
  if (!ts.isElementAccessExpression(access) || !ts.isTemplateSpan(span) || !ts.isTemplateExpression(span.parent) ||
      span.parent.head.text.trim() !== "Self::" || span.literal.text !== ",") return false;
  const [variant, result] = span.parent.templateSpans;
  if (span.parent.templateSpans.length !== 2 || result !== span || variant?.literal.text !== " => " ||
      !ts.isPropertyAccessExpression(variant.expression)) return false;
  const fn = span.parent.parent;
  if (!ts.isArrowFunction(fn) || fn.parameters.length !== 2 || !fn.parameters[0] || !fn.parameters[1] ||
      !sameBinding(tool, fn.parameters[0].name, variant.expression.expression) ||
      !sameBinding(tool, fn.parameters[1].name, access.argumentExpression)) return false;
  return methodMatch(tool, fn, rows, output);
}

/** @param {Tool} tool @param {Node} fn @param {Node} rows @param {Node} output */
function methodMatch(tool, fn, rows, output) {
  const { ts } = tool;
  const map = fn.parent;
  if (!ts.isCallExpression(map) || map.arguments.length !== 1 || !ts.isPropertyAccessExpression(map.expression) ||
      methodCall(ts, map.expression, "map") !== map || !sameBinding(tool, rows, map.expression.expression)) return false;
  const join = joined(ts, map, "\n");
  const prefix = join?.parent;
  if (!prefix || !addition(ts, prefix) || !ts.isStringLiteral(prefix.left) || prefix.left.text.trim() !== "match self {") return false;
  const end = prefix.parent;
  const target = accumulator(ts, end);
  return !!target && sameBinding(tool, output, target) && addition(ts, end) &&
    ts.isStringLiteral(end.right) && end.right.text.trim() === "}";
}

/** @param {Tool} tool @param {Identifier} ref @param {Node} output */
function constantBody(tool, ref, output) {
  const { ts } = tool;
  const first = ref.parent;
  if (!ts.isElementAccessExpression(first) || !ts.isNumericLiteral(first.argumentExpression) ||
      first.argumentExpression.text !== "0") return false;
  const template = first.parent.parent;
  if (!ts.isTemplateExpression(template) || template.templateSpans.length !== 1 || template.head.text.trim() ||
      template.templateSpans[0]?.literal.text.trim()) return false;
  const target = accumulator(ts, template);
  return !!target && sameBinding(tool, output, target);
}

/** @param {Tool} tool @param {import("typescript").ArrowFunction} arrow @param {string} type */
function stringMethod(tool, arrow, type) {
  const { ts } = tool;
  const call = arrow.parent;
  if (!ts.isCallExpression(call) || call.arguments.some(ts.isSpreadElement) || call.arguments[2] !== arrow || !call.arguments[1] ||
      !ts.isStringLiteral(call.arguments[1]) || call.arguments[1].text !== type) return false;
  const emit = initializer(tool, call.expression);
  if (!emit || !ts.isArrowFunction(emit) || !emit.parameters[1] || !emit.parameters[2] ||
      emit.parameters.some(p => p.dotDotDotToken) || emit.modifiers || arrow.modifiers) return false;
  const output = methodOutput(tool, emit.parameters[1].name);
  const values = emittedValues(tool, emit.parameters[2].name);
  if (!output || !values) return false;
  const uses = reads(tool, values.name);
  if (!uses || !uses.some(use => methodArm(tool, use.parent, values.rows, output))) return false;
  const comparisons = new Set(uses.flatMap(use => {
    const first = identicalValues(tool, use, values.name);
    return first ? [use, first] : [];
  }));
  return uses.every(use => comparisons.has(use) || constantBody(tool, use, output) ||
    methodArm(tool, use.parent, values.rows, output));
}

/** @param {Tool} tool @param {Call} call @param {import("typescript").TemplateExpression} template */
function optionalMethod(tool, call, template) {
  const { ts } = tool;
  const choice = template.parent;
  if (template.head.text !== "Some(" || template.templateSpans.length !== 1 ||
      template.templateSpans[0]?.literal.text !== ")" || !ts.isConditionalExpression(choice) ||
      choice.whenFalse !== template || !ts.isStringLiteral(choice.whenTrue) || choice.whenTrue.text !== "None") return false;
  const fn = choice.parent;
  const row = ts.isArrowFunction(fn) && fn.parameters[0];
  return !!row && rowMember(tool, row.name, call.arguments[0]) && stringMethod(tool, fn, "Option<&'static str>");
}

/** @param {Tool} tool @param {Call} call */
export function rustLiteral(tool, call) {
  const { ts } = tool;
  const parent = call.parent;
  if (ts.isArrowFunction(parent) && parent.body === call && parent.parameters[0] &&
      rowMember(tool, parent.parameters[0].name, call.arguments[0]) && stringMethod(tool, parent, "&'static str")) {
    return call.getStart();
  }
  if (!ts.isTemplateSpan(parent) || !ts.isTemplateExpression(parent.parent)) return;
  const template = parent.parent;
  if (variantRename(tool, call, template) || variantGuard(tool, call, template) ||
      optionalMethod(tool, call, template)) return template.getStart();
}
