// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { addition, constant, joined, methodCall, projection, sameBinding } from "./javascript-source-slots.mjs";

/** @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {import("typescript-compiler-api").Identifier} Identifier
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 * @typedef {typeof import("typescript-compiler-api")} TS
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
/** @param {Tool} tool @param {import("typescript-compiler-api").TemplateExpression} template @param {Call} call */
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
/** @param {Tool} tool @param {Call} call @param {import("typescript-compiler-api").TemplateExpression} template */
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

/** @param {Tool} tool @param {import("typescript-compiler-api").TemplateExpression} variant @param {import("typescript-compiler-api").TemplateSpan} span
 * @param {import("typescript-compiler-api").VariableDeclaration} decl @param {Call} call */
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

/** @param {Tool} tool @param {Call} call @param {import("typescript-compiler-api").TemplateExpression} template */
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

/** @param {Tool} tool @param {import("typescript-compiler-api").ArrowFunction} arrow @param {string} type */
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

/** @param {Tool} tool @param {Call} call @param {import("typescript-compiler-api").TemplateExpression} template */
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

/** @param {Tool} tool @param {Node} value */
function descriptorName(tool, value) {
  const { ts } = tool;
  if (!ts.isPropertyAccessExpression(value) || value.questionDotToken || value.name.text !== "jsonName") return false;
  const base = value.expression;
  if (ts.isIdentifier(base)) return true;
  return ts.isCallExpression(base) && methodCall(ts, base.expression, "get") === base &&
    base.arguments.length === 1 && !!base.arguments[0] && ts.isStringLiteral(base.arguments[0]);
}

/** @param {Tool} tool @param {Node} field @param {import("typescript-compiler-api").TemplateExpression} template */
function memberReference(tool, field, template) {
  const { ts } = tool;
  const row = projection(ts, template);
  if (!row || !ts.isPropertyAccessExpression(field) || !sameBinding(tool, row.parameter, field.expression)) return false;
  const [name, label] = template.templateSpans;
  if (template.templateSpans.length !== 2 || !name || !label) return false;
  const member = name.expression;
  if (ts.isPropertyAccessExpression(member) && member.name.text === "name" &&
      sameBinding(tool, row.parameter, member.expression)) {
    return !template.head.text && /^: \w+\(\w+, $/u.test(name.literal.text) && label.literal.text === ")?," &&
      inTemplate(ts, joined(ts, row.map, " "));
  }
  return upperField(tool, row.parameter, member) &&
    /^pub\(crate\) const [A-Z_]*$/u.test(template.head.text) && name.literal.text === ": &str = " &&
    label.literal.text === ";" && inTemplate(ts, joined(ts, row.map, "\n"));
}

/** @param {TS} ts @param {Call | undefined} value */
function inTemplate(ts, value) {
  return !!value && ts.isTemplateSpan(value.parent) && ts.isTemplateExpression(value.parent.parent);
}

/** @param {Tool} tool @param {Node} param @param {Node} member */
function upperField(tool, param, member) {
  const { ts } = tool;
  if (!ts.isCallExpression(member) || member.arguments.length || !ts.isPropertyAccessExpression(member.expression) ||
      methodCall(ts, member.expression, "toUpperCase") !== member) return false;
  const key = member.expression.expression;
  return ts.isPropertyAccessExpression(key) && key.name.text === "name" && sameBinding(tool, param, key.expression);
}

/** @param {Tool} tool @param {Node} arg @param {import("typescript-compiler-api").TemplateSpan} slot */
function matchKey(tool, arg, slot) {
  const { ts } = tool;
  const template = slot.parent;
  const source = initializer(tool, arg);
  if (!source || !descriptorName(tool, source) || !ts.isTemplateExpression(template)) return false;
  const previous = template.templateSpans[template.templateSpans.indexOf(slot) - 1];
  const before = previous?.literal.text ?? template.head.text;
  if (/\bmatch \w+\(\w+, $/u.test(before) && /^\)\? \{/u.test(slot.literal.text)) {
    return constant(ts, template.parent)?.initializer === template;
  }
  const push = ts.isCallExpression(template.parent) && methodCall(ts, template.parent.expression, "push");
  return before === "" && slot.literal.text === " => Ok(Self::" && !!push && push.arguments.length === 1 &&
    template.templateSpans[1]?.literal.text === " { " && template.templateSpans.at(-1)?.literal.text === " }),";
}

/** @param {Tool} tool @param {Node} ref @param {Node} source */
function columnValue(tool, ref, source) {
  const { ts } = tool;
  const map = methodCall(ts, ref.parent, "map");
  const arrow = map?.arguments[0];
  if (!map || !arrow || !ts.isArrowFunction(arrow) || map.arguments.length !== 1 ||
      !ts.isConditionalExpression(arrow.body) || !sameStruct(ts, map, source)) return false;
  const { condition, whenTrue, whenFalse } = arrow.body;
  const param = arrow.parameters[0]?.name;
  if (!ts.isBinaryExpression(condition) || condition.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken ||
      !projectedField(tool, param, condition.left) || !projectedField(tool, param, condition.right)) return false;
  return sameBinding(tool, condition.left, whenTrue) && addition(ts, whenFalse) &&
    sameBinding(tool, condition.right, whenFalse.right) && addition(ts, whenFalse.left) &&
    sameBinding(tool, condition.left, whenFalse.left.left) && ts.isStringLiteral(whenFalse.left.right) &&
    whenFalse.left.right.text === ": ";
}

/** @param {TS} ts @param {Call} map @param {Node} declaration */
function sameStruct(ts, map, declaration) {
  const initializer = joined(ts, map, ", ")?.parent;
  if (!initializer || !ts.isTemplateSpan(initializer) || !ts.isTemplateSpan(declaration) ||
      !ts.isTemplateExpression(declaration.parent) || initializer.parent !== declaration.parent) return false;
  const template = declaration.parent;
  const position = template.templateSpans.indexOf(declaration);
  const prefix = template.templateSpans[position - 1]?.literal.text ?? template.head.text;
  const push = template.parent;
  const type = /struct (\w+)(?:<'\w+>)? \{\s*$/u.exec(prefix)?.[1];
  const constructed = /^\s*\}\s+let \w+ = (\w+) \{ $/u.exec(declaration.literal.text)?.[1];
  return !!type && type === constructed && template.templateSpans[position + 1] === initializer &&
    initializer.literal.text.startsWith(" };") &&
    ts.isCallExpression(push) && methodCall(ts, push.expression, "push") === push && push.arguments.length === 1;
}

// A quoted discriminator may travel with the sortable descriptor names.
// Its only readers must be the Rust field declaration and its initializer.
/** @param {Tool} tool @param {Node} map @param {Call} rename */
function columnReaders(tool, map, rename) {
  const { ts } = tool;
  const decl = constant(ts, map.parent);
  const tag = rename.parent;
  if (!decl || decl.initializer !== map || !ts.isTemplateSpan(tag) || !ts.isTemplateExpression(tag.parent)) return false;
  const source = tag.parent;
  const [key, name] = source.templateSpans;
  if (source.head.text !== "#[serde(rename = " || key !== tag || tag.literal.text !== ")] " ||
      source.templateSpans.length !== 2 || name?.literal.text !== ": &'a str,") return false;
  const row = projection(ts, source);
  if (!row || !projectedField(tool, row.parameter, rename.arguments[0]) ||
      !projectedField(tool, row.parameter, name.expression) ||
      !ts.isPropertyAccessExpression(row.map.expression)) return false;
  const receiver = row.map.expression.expression;
  const refs = reads(tool, decl.name);
  const slot = joined(ts, row.map, "\n")?.parent;
  return !!slot && refs?.length === 2 && refs.some(r => r === receiver) && refs.some(r => columnValue(tool, r, slot));
}

/** @param {Tool} tool @param {Call} map */
function columnProjection(tool, map) {
  const { ts } = tool;
  const arrow = map.arguments[0];
  if (map.arguments.length !== 1 || !arrow || !ts.isArrowFunction(arrow) || !ts.isParenthesizedExpression(arrow.body) ||
      !ts.isObjectLiteralExpression(arrow.body.expression)) return false;
  const param = arrow.parameters[0]?.name;
  if (!param || !ts.isArrayBindingPattern(param) || param.elements.length !== 2 ||
      param.elements.some(n => !ts.isBindingElement(n) || n.initializer || n.dotDotDotToken)) return false;
  const [first, second] = param.elements;
  return !!first && ts.isBindingElement(first) && !!second && ts.isBindingElement(second) &&
    columnRecord(tool, arrow.body.expression, first.name, second.name);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").ObjectLiteralExpression} record
 * @param {Node} first @param {Node} second */
function columnRecord(tool, record, first, second) {
  const { ts } = tool;
  const [key, value, field] = record.properties;
  if (record.properties.length !== 3 || !key || !value || !field ||
      !ts.isShorthandPropertyAssignment(key) || !ts.isShorthandPropertyAssignment(value) ||
      !ts.isPropertyAssignment(field) || !ts.isIdentifier(field.name)) return false;
  const choice = field.initializer;
  return sameBinding(tool, first, key.name) && sameBinding(tool, second, value.name) &&
    ts.isConditionalExpression(choice) && ts.isStringLiteral(choice.whenTrue) &&
    sameBinding(tool, second, choice.whenFalse) && ts.isBinaryExpression(choice.condition) &&
    choice.condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
    sameBinding(tool, first, choice.condition.left) && ts.isIdentifier(choice.condition.right);
}

/** @param {TS} ts @param {Call | undefined} sort */
function comparesKeys(ts, sort) {
  const comparator = sort?.arguments[0];
  if (!sort || !comparator || !ts.isArrowFunction(comparator) || !ts.isExpressionStatement(sort.parent)) return false;
  return comparator.parameters.length === 2 && comparator.parameters.every(p => {
    if (!ts.isArrayBindingPattern(p.name) || p.name.elements.length !== 1 || p.dotDotDotToken) return false;
    const first = p.name.elements[0];
    return first && ts.isBindingElement(first) && !first.dotDotDotToken && !first.initializer && ts.isIdentifier(first.name);
  });
}

/** @param {Tool} tool @param {Call} source */
function descriptorPairs(tool, source) {
  const { ts } = tool;
  const arrow = source.arguments[0];
  if (!arrow || !ts.isArrowFunction(arrow) || !ts.isArrayLiteralExpression(arrow.body) ||
      arrow.body.elements.length !== 2) return false;
  const row = projection(ts, arrow.body);
  const [wire, local] = arrow.body.elements;
  return !!row && !!wire && !!local && ts.isPropertyAccessExpression(wire) && descriptorName(tool, wire) &&
    sameBinding(tool, row.parameter, wire.expression) && ts.isPropertyAccessExpression(local) &&
    local.name.text === "name" && sameBinding(tool, row.parameter, local.expression);
}

// The sorted view must use the same descriptor list and discriminator
// as the generated match arm. A lookalike table is not evidence.
/** @param {Tool} tool @param {Call} source @param {Call} pair @param {Call[]} calls */
function pairedArm(tool, source, pair, calls) {
  const { ts } = tool;
  const label = pair.arguments[0];
  const list = ts.isPropertyAccessExpression(source.expression) && source.expression.expression;
  return !!label && !!list && calls.some(call => {
    const span = call.parent;
    if (!call.arguments[0] || !sameBinding(tool, label, call.arguments[0]) || !ts.isTemplateSpan(span) ||
        span.literal.text !== " => Ok(Self::" || !ts.isTemplateExpression(span.parent)) return false;
    const joinedFields = span.parent.templateSpans[2]?.expression;
    const join = joinedFields && ts.isCallExpression(joinedFields) && joinedFields.expression;
    const map = join && ts.isPropertyAccessExpression(join) && join.expression;
    return !!map && ts.isCallExpression(map) && ts.isPropertyAccessExpression(map.expression) &&
      methodCall(ts, map.expression, "map") === map && sameBinding(tool, list, map.expression.expression);
  });
}

/** @param {Tool} tool @param {Call} call @param {Call} rename @param {Call[]} calls */
function sortedFields(tool, call, rename, calls) {
  const { ts } = tool;
  const pair = call.parent;
  if (!ts.isArrayLiteralExpression(pair) || pair.elements.length !== 2 || pair.elements[1] !== call ||
      !ts.isCallExpression(pair.parent) || pair.parent.arguments.length !== 1) return false;
  const push = pair.parent.expression;
  if (!ts.isPropertyAccessExpression(push) || methodCall(ts, push, "push") !== pair.parent ||
      !ts.isIdentifier(push.expression)) return false;
  const source = initializer(tool, push.expression);
  if (!source || !ts.isCallExpression(source) || methodCall(ts, source.expression, "map") !== source) return false;
  if (!ts.isVariableDeclaration(source.parent) || !descriptorPairs(tool, source) || !pairedArm(tool, source, call, calls)) return false;
  const refs = reads(tool, source.parent.name);
  if (refs?.length !== 3) return false;
  const sort = refs.map(ref => methodCall(ts, ref.parent, "sort")).find(Boolean);
  const map = refs.map(ref => methodCall(ts, ref.parent, "map")).find(Boolean);
  return !!map && comparesKeys(ts, sort) && columnProjection(tool, map) && columnReaders(tool, map, rename);
}

// One unaccounted alias reference can expose the codec to another caller.
// Require a closed set of consumers before accepting the declaration.
/** @param {Tool} tool @param {Call[]} calls */
export function descriptorAlias(tool, calls) {
  const { ts } = tool;
  let pair, rename;
  for (const call of calls) {
    const arg = call.arguments[0];
    if (!arg) return false;
    const slot = call.parent;
    if (ts.isArrayLiteralExpression(slot)) {
      const label = initializer(tool, arg);
      if (pair || !label || !descriptorName(tool, label)) return false;
      pair = call;
      continue;
    }
    if (!ts.isTemplateSpan(slot) || !ts.isTemplateExpression(slot.parent)) return false;
    if (descriptorName(tool, arg) && memberReference(tool, arg, slot.parent)) continue;
    if (matchKey(tool, arg, slot)) continue;
    if (rename || !ts.isIdentifier(arg)) return false;
    rename = call;
  }
  return !!pair && !!rename && sortedFields(tool, pair, rename, calls);
}
