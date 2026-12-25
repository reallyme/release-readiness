// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { descriptorAlias, projectedField, reverseArm, rustLiteral } from "./javascript-rust-literals.mjs";
import {
  addition, collectedLabel, constant, joined, literalSlot, methodCall, projection, projectionInput, sameBinding, sourceLine, tableLabel, typeSlot,
} from "./javascript-source-slots.mjs";

/** @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {import("typescript-compiler-api").Identifier} Identifier
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 * @typedef {typeof import("typescript-compiler-api")} TS
 * @typedef {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} Tool
 */

/** @param {TS} ts @param {Call} list */
function setDeclaration(ts, list) {
  if (!addition(ts, list.parent) || list.parent.right !== list) return false;
  const prefix = list.parent.left;
  const suffix = list.parent.parent;
  const emit = suffix.parent;
  return addition(ts, prefix) && ts.isStringLiteral(prefix.right) &&
    /:\s*ReadonlySet<string>\s*=\s*new Set\(\[$/u.test(prefix.right.text) &&
    addition(ts, suffix) && ts.isStringLiteral(suffix.right) && suffix.right.text === "]);" &&
    ts.isCallExpression(emit) && methodCall(ts, emit.expression, "push") === emit && emit.arguments.length === 1;
}

/** @param {Tool} tool @param {Call} call */
function fieldNames(tool, call) {
  const { ts } = tool;
  const result = projection(ts, call);
  if (!result || !projectedField(tool, result.parameter, call.arguments[0])) return;
  const decl = constant(ts, result.map.parent);
  if (!decl || !ts.isIdentifier(decl.name) || decl.initializer !== result.map) return;
  const statement = decl.parent.parent;
  if (!ts.isVariableStatement(statement) || statement.modifiers) return;
  const uses = tool.references(decl.name)?.filter(item => item !== decl.name);
  if (!uses?.[0] || uses.length !== 1) return;
  const list = joined(ts, uses[0], ", ");
  return list && setDeclaration(ts, list);
}

/** @param {Tool} tool @param {Call} call */
function matchArm(tool, call) {
  const { ts } = tool;
  const template = containingTemplate(ts, call);
  if (template && !template.head.text.trim()) return reverseArm(tool, template, call);
  if (template?.head.text !== "Self::") return;
  const [key, label] = template.templateSpans;
  if (!key || !label || !ts.isPropertyAccessExpression(key.expression) || key.literal.text !== " => " ||
      label.expression !== call || label.literal.text !== "," || template.templateSpans.length !== 2) return;
  const item = projection(ts, template);
  const value = call.arguments[0];
  if (!item?.parameter || !ts.isIdentifier(item.parameter) || !value || !ts.isElementAccessExpression(value)) return;
  const refs = tool.references(item.parameter);
  const owner = key.expression.expression;
  if (ts.isIdentifier(value.argumentExpression) && refs?.some(ref => ref === owner) &&
      refs.some(ref => ref === value.expression) && sourceList(ts, item.map)) {
    return template.getStart();
  }
}

/** @param {TS} ts @param {Node} expression */
function containingTemplate(ts, expression) {
  const span = expression.parent;
  if (ts.isTemplateSpan(span) && ts.isTemplateExpression(span.parent)) return span.parent;
}

/** @param {Tool} tool @param {Node | undefined} parameter @param {Node | undefined} value */
function labelProjection(tool, parameter, value) {
  const { ts } = tool;
  if (!value || !ts.isCallExpression(value)) return false;
  const fn = value.expression;
  if (ts.isIdentifier(fn)) return value.arguments.length === 1 && projectedField(tool, parameter, value.arguments[0]);
  if (!ts.isPropertyAccessExpression(fn)) return false;
  const [from, to] = value.arguments;
  if (!from || !ts.isStringLiteral(from)) return false;
  if (fn.name.text === "replaceAll") {
    return value.arguments.length === 2 && from.text === "_" && to && ts.isStringLiteral(to) &&
      to.text === " " && projectedField(tool, parameter, fn.expression);
  }
  const words = fn.expression;
  return fn.name.text === "join" && value.arguments.length === 1 && from.text === " " &&
    ts.isCallExpression(words) && ts.isIdentifier(words.expression) && words.arguments.length === 1 &&
    projectedField(tool, parameter, words.arguments[0]);
}

/** @param {TS} ts @param {Call} map */
function sourceList(ts, map) {
  const joinedList = joined(ts, map, "\n");
  if (!joinedList) return false;
  if (containingTemplate(ts, joinedList)) return true;
  const variable = constant(ts, joinedList.parent);
  if (variable?.initializer !== joinedList) return false;
  const statement = variable.parent.parent;
  return ts.isVariableStatement(statement) && !statement.modifiers;
}

/** @param {Tool} tool @param {Identifier} name */
function enumLiteral(tool, name) {
  const { ts } = tool;
  const call = name.parent;
  if (!ts.isCallExpression(call) || call.expression !== name || call.arguments.length !== 1) return false;
  const inner = containingTemplate(ts, call);
  if (!inner) return false;
  const parent = inner.parent;
  const template = ts.isConditionalExpression(parent) ? containingTemplate(ts, parent) : inner;
  if (!template) return false;
  const item = projection(ts, template);
  if (!item || !labelProjection(tool, item.parameter, call.arguments[0]) || !sourceList(ts, item.map)) return false;
  return quotePosition(ts, template, inner, call);
}

/** @param {TS} ts @param {import("typescript-compiler-api").TemplateExpression} template
 * @param {import("typescript-compiler-api").TemplateExpression} inner @param {Call} call */
function quotePosition(ts, template, inner, call) {
  const parent = inner.parent;
  // Distinguish the quoted field (#) from the other interpolations (@).
  // Only the source-language string position can consume the projection.
  const spans = template.templateSpans;
  if (/[#@]/u.test(template.head.text) || spans.some(span => /[#@]/u.test(span.literal.text))) return false;
  const target = inner === template ? call : parent;
  const syntax = (template.head.text + spans.map(span =>
    (span.expression === target ? "#" : "@") + span.literal.text).join("")).trim();
  if (inner !== template) {
    if (!ts.isConditionalExpression(parent) || parent.whenTrue !== inner || inner.templateSpans.length !== 1 ||
        !ts.isStringLiteral(parent.whenFalse) || parent.whenFalse.text !== "") return false;
    const quote = inner.head.text + "@" + inner.templateSpans[0]?.literal.text;
    return (syntax === "case @#" && quote === " = @") || (syntax === "@#," && quote === "(@)");
  }
  return /^(?:[A-Za-z_]\w*\.@ -> #|#:\s*@\.@,|\[(?:[A-Za-z_]\w*|@)\.@\]: #,)$/u.test(syntax);
}

/** @param {Tool} tool @param {Node} expression */
function closedQuoteAlias(tool, expression) {
  const { ts } = tool;
  const declaration = constant(ts, expression.parent);
  if (!declaration || !ts.isIdentifier(declaration.name) || declaration.initializer !== expression) return false;
  const statement = declaration.parent.parent;
  if (!ts.isVariableStatement(statement) || statement.modifiers) return false;
  const uses = tool.references(declaration.name)?.filter(id => id !== declaration.name);
  if (!uses?.length) return false;
  if (statement.parent === tool.file) return uses.every(name => enumLiteral(tool, name));
  if (!ts.isBlock(statement.parent) || !ts.isFunctionDeclaration(statement.parent.parent)) return false;
  const calls = [];
  for (const ref of uses) {
    const call = ref.parent;
    if (!ts.isCallExpression(call) || call.expression !== ref || call.arguments.length !== 1 || call.questionDotToken) return false;
    const arg = call.arguments[0];
    if (arg && ts.isPropertyAccessExpression(arg) && arg.name.text === "jsonName" &&
        !arg.questionDotToken && sourceProjection(tool, call, true) !== undefined) continue;
    calls.push(call);
  }
  return descriptorAlias(tool, calls);
}

/** @param {Tool} tool @param {Node} value */
function loopValue(tool, value) {
  const { ts } = tool;
  if (!ts.isIdentifier(value)) return false;
  const binding = boundLoopName(tool, value);
  if (!binding) return false;
  for (let node = value.parent; node !== tool.file; node = node.parent) {
    if (node === binding) return true;
    if (ts.isFunctionLike(node)) return false;
  }
  return false;
}

/** @param {Tool} tool @param {Identifier} name */
function boundLoopName({ ts, checker }, name) {
  const declaration = checker.getSymbolAtLocation(name)?.valueDeclaration;
  if (!declaration) return;
  const variable = ts.isBindingElement(declaration) && !declaration.dotDotDotToken && !declaration.initializer ?
    declaration.parent.parent : declaration;
  if (!ts.isVariableDeclaration(variable) || !ts.isVariableDeclarationList(variable.parent) ||
      !(variable.parent.flags & ts.NodeFlags.Const)) return;
  const loop = variable.parent.parent;
  if (ts.isForOfStatement(loop) && loop.initializer === variable.parent) return loop;
}

/** @param {Tool} tool @param {Node} arg */
function caseValue({ ts, checker }, arg) {
  if (ts.isIdentifier(arg)) {
    const field = checker.getSymbolAtLocation(arg)?.valueDeclaration;
    return field && ts.isBindingElement(field) ? arg : undefined;
  }
  if (ts.isPropertyAccessExpression(arg)) return arg.expression;
  if (ts.isCallExpression(arg) && ts.isIdentifier(arg.expression) && arg.arguments.length === 1) return arg.arguments[0];
}

// Recognize the syntactic slot in a generated match arm or case label.
// Every dynamic part must refer to the same loop item as the quoted text.
/** @param {Tool} tool @param {Call} call */
function caseLabel(tool, call) {
  const { ts } = tool;
  const arg = call.arguments[0];
  if (!arg) return false;
  const value = caseValue(tool, arg);
  if (!value || !ts.isIdentifier(value) || !loopValue(tool, value)) return false;
  const refs = tool.references(value);
  const inside = call.parent;
  if (!addition(ts, inside) || inside.right !== call) return false;
  const line = inside.parent;
  if (!addition(ts, line) || line.left !== inside || !ts.isStringLiteral(line.right)) return false;
  const emit = line.parent;
  if (!ts.isCallExpression(emit) || methodCall(ts, emit.expression, "push") !== emit || !emit.arguments.includes(line)) return false;
  return labelSyntax(ts, inside.left, line.right.text, refs ?? []);
}

/** @param {TS} ts @param {Node} prefix @param {string} suffix @param {readonly Identifier[]} refs */
function labelSyntax(ts, prefix, suffix, refs) {
  let syntax = "@" + suffix;
  while (addition(ts, prefix)) {
    const part = prefix.right;
    if (ts.isStringLiteral(part) && !part.text.includes("@")) syntax = part.text + syntax;
    else if (ts.isPropertyAccessExpression(part) && refs.some(id => id === part.expression)) syntax = "@" + syntax;
    else if (ts.isCallExpression(part) && ts.isIdentifier(part.expression) && part.arguments.length === 1 &&
             refs.some(id => id === part.arguments[0])) syntax = "@" + syntax;
    else return false;
    prefix = prefix.left;
  }
  return ts.isStringLiteral(prefix) && !prefix.text.includes("@") &&
    ["Self::@ => @,", "case @:", "case @.@: return @;"].includes((prefix.text + syntax).trim());
}

// A generated Rust size constant consumes only a numeric measurement.
// The serialized bytes must not be assigned, returned, or passed elsewhere.
/** @param {Tool} tool @param {Call} call */
function byteCount({ ts }, call) {
  const count = call.parent;
  if (!ts.isCallExpression(count) || count.arguments.length !== 1 || count.arguments[0] !== call ||
      count.expression.getText() !== "Buffer.byteLength" || count.questionDotToken) return false;
  return /^const [A-Za-z_]\w*: usize = @;$/u.test(literalSlot(ts, count) ?? "");
}

/** @param {Tool} tool @param {Node | undefined} parameter @param {Node | undefined} value */
function projectedLabel(tool, parameter, value) {
  const { ts } = tool;
  if (!parameter || !value) return false;
  if (ts.isPropertyAccessExpression(value) && !value.questionDotToken) value = value.expression;
  if (ts.isIdentifier(parameter)) return sameBinding(tool, parameter, value);
  if (!ts.isObjectBindingPattern(parameter) && !ts.isArrayBindingPattern(parameter)) return false;
  return parameter.elements.some(item => ts.isBindingElement(item) && !item.dotDotDotToken &&
    !item.initializer && sameBinding(tool, item.name, value));
}

/** @param {Tool} tool @param {Node} node */
function singleUse({ ts, references }, node) {
  const declaration = constant(ts, node.parent);
  if (!declaration || declaration.initializer !== node || !ts.isIdentifier(declaration.name)) return;
  const statement = declaration.parent.parent;
  if (!ts.isVariableStatement(statement) || statement.modifiers) return;
  const uses = references(declaration.name)?.filter(id => id !== declaration.name);
  if (uses?.length === 1) return uses[0];
}

/** @param {Tool} tool @param {Call} list */
function rustPatterns(tool, list) {
  const { ts } = tool;
  if (!ts.isReturnStatement(list.parent) || !ts.isBlock(list.parent.parent)) return false;
  const fn = list.parent.parent.parent;
  if (!ts.isFunctionDeclaration(fn) || !fn.name || fn.modifiers || !ts.isBlock(fn.parent)) return false;
  const uses = tool.references(fn.name)?.filter(id => id !== fn.name);
  return !!uses?.length && uses.every(id => {
    const call = id.parent;
    if (!ts.isCallExpression(call) || call.expression !== id || call.arguments.length !== 1) return false;
    const span = call.parent;
    if (!ts.isTemplateSpan(span) || !ts.isTemplateExpression(span.parent)) return false;
    const spans = span.parent.templateSpans;
    const previous = spans[spans.indexOf(span) - 1]?.literal.text ?? span.parent.head.text;
    return (/matches!\(\w+, $/u.test(previous) && span.literal.text.startsWith(")")) ||
      (/^\s*=> \{/u.test(span.literal.text) && !previous.trim());
  });
}

/** @param {Tool} tool @param {Call} call */
function sourceProjection(tool, call, alias = false) {
  const { ts } = tool;
  const item = projection(ts, call);
  if (!item || !projectedLabel(tool, item.parameter, call.arguments[0])) return;
  const union = joined(ts, item.map, " | ");
  if (!alias && union && (typeSlot(tool, singleUse(tool, union) ?? union) || rustPatterns(tool, union))) return call.getStart();
  const list = joined(ts, item.map, ", ");
  if (!list || !ts.isTemplateSpan(list.parent) || !ts.isTemplateExpression(list.parent.parent)) return;
  const template = list.parent.parent;
  const spans = template.templateSpans;
  const before = spans[spans.indexOf(list.parent) - 1]?.literal.text ?? template.head.text;
  if (/const \w+: &\[&str\] = &\[$/u.test(before) && list.parent.literal.text.startsWith("];") &&
      (template.getText().match(/\bJSON\b/gu) ?? []).length === (alias ? 0 : 1)) return template.getStart();
}

// Projections assembled as source lines must stay inside the generated
// array. A callback returned to a caller or used as a codec is not a label.
/** @param {Tool} tool @param {Call} call */
function mappedLine(tool, call) {
  const { ts } = tool;
  const prefix = call.parent;
  if (!addition(ts, prefix) || !ts.isStringLiteral(prefix.left) || prefix.right !== call) return false;
  const line = prefix.parent;
  if (!addition(ts, line) || line.left !== prefix) return false;
  const label = prefix.left.text.trim();
  return mappedSuffix(tool, call, line, label);
}

/** @param {Tool} tool @param {Call} call @param {import("typescript-compiler-api").BinaryExpression} line @param {string} label */
function mappedSuffix(tool, call, line, label) {
  const { ts } = tool;
  const suffix = line.right;
  let body = line.parent;
  if (label === "return" && ts.isStringLiteral(suffix) && suffix.text === ";" && ts.isArrayLiteralExpression(body)) {
    body = body.parent;
  } else if (label === "|") {
    if (!ts.isParenthesizedExpression(suffix) || !ts.isConditionalExpression(suffix.expression)) return false;
    const { whenTrue, whenFalse } = suffix.expression;
    if (!ts.isStringLiteral(whenTrue) || whenTrue.text !== ";" || !ts.isStringLiteral(whenFalse) || whenFalse.text) return false;
  } else if (label !== "case" || !ts.isStringLiteral(suffix) || suffix.text !== ":") return false;
  return spreadProjection(tool, call, body, label === "return" ? "flatMap" : "map");
}

/** @param {Tool} tool @param {Call} call @param {Node} body @param {string} method */
function spreadProjection(tool, call, body, method) {
  const { ts } = tool;
  if (!ts.isArrowFunction(body) || !body.parameters[0] || body.parameters[0].initializer) return false;
  const map = body.parent;
  if (!ts.isCallExpression(map) || map.arguments.length !== 1 || !ts.isSpreadElement(map.parent) ||
      !ts.isArrayLiteralExpression(map.parent.parent) || methodCall(ts, map.expression, method) !== map) return false;
  return projectedLabel(tool, body.parameters[0].name, call.arguments[0]);
}

/** @param {Tool} tool @param {Call} call */
function generatedBinding(tool, call) {
  const { ts, checker } = tool;
  const arg = call.arguments[0];
  if (!arg || !ts.isIdentifier(arg)) return false;
  const variable = checker.getSymbolAtLocation(arg)?.valueDeclaration;
  if (!variable) return false;
  // A concatenated name and a nonempty string suffix give a string
  // constant. An arbitrary exported object would be a payload.
  const init = constant(ts, variable)?.initializer;
  if (init && addition(ts, init) && ts.isStringLiteral(init.right) && /^[A-Za-z_]\w*$/u.test(init.right.text)) {
    return /^export const [A-Za-z_]\w* = @;$/u.test(literalSlot(ts, call) ?? "");
  }
  return ts.isParameter(variable) && !variable.initializer && ts.isArrowFunction(variable.parent) &&
    bindingAssignment(tool, call, arg);
}

/** @param {Tool} tool @param {Call} call @param {Identifier} arg */
function bindingAssignment(tool, call, arg) {
  const { ts } = tool;
  const prefix = call.parent;
  if (!addition(ts, prefix) || prefix.right !== call || !addition(ts, prefix.left)) return false;
  const assign = prefix.left;
  const name = assign.left;
  if (!addition(ts, name) || !ts.isStringLiteral(name.left) || name.left.text.trim() !== "const" ||
      !sameBinding(tool, arg, name.right) || !ts.isStringLiteral(assign.right) ||
      !/^ = [A-Za-z_]\w*\($/u.test(assign.right.text)) return false;
  const end = prefix.parent;
  return addition(ts, end) && ts.isStringLiteral(end.right) && end.right.text === ");" && sourceLine(ts, end);
}

// Strict equality consumes both strings immediately. A replacer, spread,
// assignment or separate serialization would give the bytes another use.
/** @param {TS} ts @param {Node} node */
function stringify(ts, node) {
  if (!ts.isCallExpression(node) || node.arguments.length !== 1 ||
      !node.arguments[0] || ts.isSpreadElement(node.arguments[0])) return false;
  const member = node.expression;
  return ts.isPropertyAccessExpression(member) && !member.questionDotToken &&
    ts.isIdentifier(member.expression) && member.expression.text === "JSON" &&
    methodCall(ts, member, "stringify") === node;
}

/** @param {TS} ts @param {Node} node */
function comparison(ts, node) {
  return ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
     node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) &&
    stringify(ts, node.left) && stringify(ts, node.right);
}

/** @param {Tool} tool @param {Call} call @param {boolean} buffer */
function sourceLiteral(tool, call, buffer) {
  return fieldNames(tool, call) || caseLabel(tool, call) || buffer && byteCount(tool, call) ||
    mappedLine(tool, call) || generatedBinding(tool, call) || tableLabel(tool, call) ||
    collectedLabel(tool, call) || literalArgument(tool, call);
}

// A mapped value can supply a source label or a serialized document.
// Its binding identifies a candidate only. Keep the check blocking until
// the generated syntax and all readers establish the narrower role.
/** @param {Tool} tool @param {Call} call */
function projectedValue(tool, call) {
  const { ts, checker } = tool;
  if (ts.isCallExpression(call.parent)) return false;
  let arg = projectionInput(ts, call);
  if (arg && ts.isConditionalExpression(arg)) {
    const values = [arg.whenTrue, arg.whenFalse];
    return values.some(v => loopValue(tool, v)) && values.every(v => ts.isStringLiteral(v) || loopValue(tool, v));
  }
  if (arg && ts.isPropertyAccessExpression(arg)) arg = arg.expression;
  if (!arg || !ts.isIdentifier(arg)) return false;
  if (loopValue(tool, arg)) return true;
  const decl = checker.getSymbolAtLocation(arg)?.valueDeclaration;
  if (!decl) return false;
  if (ts.isParameter(decl) && ts.isArrowFunction(decl.parent)) return !!projection(ts, decl.parent.body);
  const init = constant(ts, decl)?.initializer;
  if (!init || !ts.isCallExpression(init) || !(methodCall(ts, init.expression, "get") ||
      methodCall(ts, init.expression, "slice"))) return false;
  const block = decl.parent.parent.parent;
  return ts.isBlock(block) && ts.isForOfStatement(block.parent);
}

// A verified generator can still implement a wire codec. Grant quoting
// only at the exact source expression so a second use remains visible.
/** @param {Tool} tool @param {Set<number>} sites @param {boolean} generator @param {boolean} buffer
 * @param {Set<number>} uncertain */
export function sourceQuotes(tool, sites, generator, buffer, uncertain) {
  const { ts } = tool;
  for (const id of tool.names) {
    if (id.text !== "JSON") continue;
    const member = id.parent;
    if (!ts.isPropertyAccessExpression(member) || member.expression !== id || member.name.text !== "stringify") continue;
    if (generator && closedQuoteAlias(tool, member)) sites.add(id.getStart());
    const call = methodCall(ts, member, "stringify");
    if (call?.arguments.length !== 1) continue;
    if (comparison(ts, call.parent)) sites.add(id.getStart());
    if (!generator || !stringify(ts, call)) continue;
    if (sourceLiteral(tool, call, buffer)) sites.add(id.getStart());
    const position = matchArm(tool, call) ?? sourceProjection(tool, call) ?? rustLiteral(tool, call);
    if (position !== undefined) sites.add(position);
    else if (!sites.has(id.getStart()) && projectedValue(tool, call)) uncertain.add(id.getStart());
  }
}

/** @param {Tool} tool @param {Call} call */
function invocationLine(tool, call) {
  const { ts } = tool;
  if (literalSlot(ts, call) === "return @;") return true;
  const prefix = call.parent;
  if (!addition(ts, prefix) || prefix.right !== call || !addition(ts, prefix.left)) return false;
  const name = prefix.left.left;
  const line = prefix.parent;
  return addition(ts, name) && ts.isStringLiteral(name.left) && !name.left.text.trim() && ts.isIdentifier(name.right) &&
    ts.isStringLiteral(prefix.left.right) && /^: \(\.\.\.\w+\) => $/u.test(prefix.left.right.text) &&
    addition(ts, line) && ts.isStringLiteral(line.right) && line.right.text === "," && sourceLine(ts, line);
}

/** @param {Tool} tool @param {Node} expression @param {Node} parameter */
function invocationStart(tool, expression, parameter) {
  const { ts } = tool;
  if (!addition(ts, expression) || !sameBinding(tool, parameter, expression.right)) return false;
  const callee = expression.left;
  if (ts.isStringLiteral(callee)) return /^[a-zA-Z_]\w*\($/u.test(callee.text);
  return addition(ts, callee) && ts.isStringLiteral(callee.right) && callee.right.text === "(" &&
    addition(ts, callee.left) && ts.isStringLiteral(callee.left.left) && /^[a-zA-Z_]\w*\.$/u.test(callee.left.left.text) &&
    ts.isIdentifier(callee.left.right);
}

// A local emitter may quote a fixed error label in a generated call.
// Every invocation must supply a literal at the same parameter position.
/** @param {Tool} tool @param {Call} quote */
function literalArgument(tool, quote) {
  const { ts } = tool;
  const expression = quote.parent;
  if (!addition(ts, expression) || expression.right !== quote || !addition(ts, expression.left) ||
      !ts.isStringLiteral(expression.left.right) || expression.left.right.text !== ", ") return false;
  const branch = expression.parent;
  if (!ts.isConditionalExpression(branch) || branch.whenFalse !== expression ||
      !ts.isParenthesizedExpression(branch.parent)) return false;
  const line = branch.parent.parent;
  if (!addition(ts, line) || !ts.isStringLiteral(line.right) || !/^, \.\.\.\w+\)$/u.test(line.right.text)) return false;
  const arrow = line.parent;
  if (!ts.isArrowFunction(arrow) || !literalCallers(tool, arrow)) return false;
  const arg = quote.arguments[0];
  const param = arrow.parameters[1];
  if (!arg || !param || !sameBinding(tool, param.name, arg)) return false;
  const receiver = arrow.parameters[0];
  return !!receiver && invocationStart(tool, expression.left.left, receiver.name);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").ArrowFunction} arrow */
function literalCallers(tool, arrow) {
  const { ts } = tool;
  if (arrow.modifiers || arrow.parameters.length !== 2 ||
      arrow.parameters.some(p => p.initializer || p.dotDotDotToken || !ts.isIdentifier(p.name))) return false;
  const declaration = constant(ts, arrow.parent);
  if (!declaration || declaration.initializer !== arrow || !ts.isIdentifier(declaration.name) ||
      !ts.isBlock(declaration.parent.parent.parent)) return false;
  const uses = tool.references(declaration.name)?.filter(ref => ref !== declaration.name);
  return !!uses?.length && uses.every(id => {
    const call = id.parent;
    if (!ts.isCallExpression(call) || call.expression !== id || call.questionDotToken ||
        call.arguments.length !== 2 || !call.arguments.every(ts.isStringLiteral)) return false;
    const label = call.arguments[1];
    return !!label && /^[a-zA-Z_][\w-]*$/u.test(label.text) && invocationLine(tool, call);
  });
}
