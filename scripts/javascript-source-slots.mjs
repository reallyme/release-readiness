// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

/** @typedef {import("typescript").Node} Node
 * @typedef {import("typescript").Identifier} Identifier
 * @typedef {import("typescript").CallExpression} Call
 * @typedef {typeof import("typescript")} TS
 * @typedef {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} Tool
 */

/** @param {TS} ts @param {Node} node */
export function constant(ts, node) {
  return ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent) &&
    !!(node.parent.flags & ts.NodeFlags.Const) && ts.isIdentifier(node.name) ? node : undefined;
}

/** @param {TS} ts @param {Node} expression @param {string} method */
export function methodCall(ts, expression, method) {
  if (!ts.isPropertyAccessExpression(expression) || expression.questionDotToken || expression.name.text !== method) return;
  const call = expression.parent;
  if (ts.isCallExpression(call) && call.expression === expression && !call.questionDotToken) return call;
}

/** @param {TS} ts @param {Call} map */
function mapper(ts, map) {
  const arrow = map.arguments[0];
  if (map.arguments.length !== 1 || !arrow || !ts.isArrowFunction(arrow) || arrow.modifiers ||
      arrow.parameters.length !== 1 || methodCall(ts, map.expression, "map") !== map) return;
  const parameter = arrow.parameters[0];
  if (parameter && !parameter.initializer && !parameter.dotDotDotToken) return { arrow, parameter: parameter.name };
}

/** @param {TS} ts @param {Node} body */
export function projection(ts, body) {
  const map = body.parent.parent;
  if (!ts.isCallExpression(map)) return;
  const callback = mapper(ts, map);
  if (callback?.arrow.body === body) return { parameter: callback.parameter, map };
}

/** @param {TS} ts @param {Node} expression @param {string} separator */
export function joined(ts, expression, separator) {
  const join = methodCall(ts, expression.parent, "join");
  if (join?.arguments.length === 1 && join.arguments[0] && ts.isStringLiteral(join.arguments[0]) &&
      join.arguments[0].text === separator) return join;
}

/** @param {TS} ts @param {Node} node @returns {node is import("typescript").BinaryExpression} */
export function addition(ts, node) {
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
}

/** @param {TS} ts @param {Node} value */
export function sourceLine(ts, value) {
  const parent = value.parent;
  if (ts.isArrayLiteralExpression(parent)) return true;
  return ts.isCallExpression(parent) && methodCall(ts, parent.expression, "push") === parent;
}

/** @param {TS} ts @param {Node} value */
export function literalSlot(ts, value) {
  const start = value.parent;
  if (!addition(ts, start) || start.right !== value || !ts.isStringLiteral(start.left)) return;
  const line = start.parent;
  if (!addition(ts, line) || line.left !== start || !ts.isStringLiteral(line.right) || !sourceLine(ts, line)) return;
  return start.left.text.trimStart() + "@" + line.right.text.trimEnd();
}

/** @param {Tool} tool @param {Node} name @param {Node} value */
export function sameBinding({ ts, references }, name, value) {
  return ts.isIdentifier(name) && ts.isIdentifier(value) && !!references(name)?.includes(value);
}

/** @param {Tool} tool @param {Node} node */
export function typeSlot({ ts }, node) {
  const syntax = literalSlot(ts, node);
  if (syntax) return /^(?:export )?type [A-Za-z_]\w* = (?:@|Pick<[A-Za-z_]\w*, @>);$/u.test(syntax);
  const start = node.parent;
  if (!addition(ts, start) || start.right !== node || !ts.isStringLiteral(start.left) || start.left.text.trim()) return false;
  const emit = start.parent;
  if (!ts.isCallExpression(emit) || methodCall(ts, emit.expression, "push") !== emit) return false;
  const index = emit.arguments.findIndex(arg => arg === start);
  const [prefix, key, end] = [emit.arguments[index - 2], emit.arguments[index - 1], emit.arguments[index + 1]];
  return !!prefix && addition(ts, prefix) && ts.isStringLiteral(prefix.right) && prefix.right.text.endsWith(" = Extract<") &&
    !!key && ts.isStringLiteral(key) && /^\s*[A-Za-z_]\w*,$/u.test(key.text) &&
    !!end && ts.isStringLiteral(end) && end.text === ">;";
}

// Only a spelling change of the mapped key can supply the quoted label.
// In particular, a captured object or a callback result is not a key.
/** @param {Tool} tool @param {Node} key @param {Node} value */
function normalizedKey(tool, key, value) {
  const { ts } = tool;
  if (!ts.isCallExpression(value)) return false;
  if (ts.isCallExpression(value) && ts.isPropertyAccessExpression(value.expression) &&
      methodCall(ts, value.expression, "replaceAll") === value) {
    const [from, to] = value.arguments;
    if (value.arguments.length !== 2 || !from || !to || !ts.isStringLiteral(from) || !ts.isStringLiteral(to) ||
        !/^[-_ ]$/u.test(from.text) || !/^[-_ ]$/u.test(to.text)) return false;
    value = value.expression.expression;
  }
  if (ts.isCallExpression(value) && ts.isPropertyAccessExpression(value.expression) &&
      !value.arguments.length && ["toLowerCase", "toUpperCase"].includes(value.expression.name.text) &&
      !value.expression.questionDotToken && !value.questionDotToken) value = value.expression.expression;
  return sameBinding(tool, key, value);
}

/** @param {Tool} tool @param {Call} map @param {import("typescript").ArrowFunction} arrow
 * @param {Node} parameter @param {string} field */
function switchArm(tool, map, arrow, parameter, field) {
  const { ts } = tool;
  if (!ts.isSpreadElement(map.parent) || !ts.isArrayLiteralExpression(map.parent.parent) ||
      !ts.isObjectBindingPattern(parameter) || parameter.elements.length !== 2) return false;
  const bindings = [];
  for (const item of parameter.elements) {
    if (item.dotDotDotToken || item.initializer || item.propertyName || !ts.isIdentifier(item.name)) return false;
    bindings.push(item.name);
  }
  if (!bindings.some(id => id.text === field)) return false;
  return caseLine(tool, arrow.body, bindings);
}

/** @param {Tool} tool @param {Node} node @param {readonly Identifier[]} bindings */
function caseLine(tool, node, bindings) {
  const { ts } = tool;
  const parts = [];
  while (parts.length < 4 && addition(ts, node)) {
    parts.unshift(node.right);
    node = node.left;
  }
  const [key, action, result, end] = parts;
  return parts.length === 4 && ts.isStringLiteral(node) && node.text.trim() === "case" &&
    !!action && ts.isStringLiteral(action) && action.text === ": return " &&
    !!end && ts.isStringLiteral(end) && end.text === ";" && !!key && !!result &&
    bindings.every(id => sameBinding(tool, id, key) || sameBinding(tool, id, result));
}

// A shared table may supply both directions of an enum conversion. Check
// every reference, including export specifiers and shorthand object fields.
/** @param {Tool} tool @param {Identifier} name @param {string} field */
function tableConsumers(tool, name, field) {
  const { ts } = tool;
  let union = false;
  for (const id of tool.references(name) ?? []) {
    if (id === name) continue;
    const access = id.parent;
    if (!ts.isPropertyAccessExpression(access) || access.expression !== id || access.questionDotToken) return false;
    if (access.name.text === "length" && ts.isPrefixUnaryExpression(access.parent) &&
        access.parent.operator === ts.SyntaxKind.ExclamationToken) continue;
    const map = methodCall(ts, access, "map");
    if (!map) return false;
    const callback = mapper(ts, map);
    if (!callback) return false;
    const { arrow, parameter } = callback;
    const list = joined(ts, map, " | ");
    if (!list) {
      if (!switchArm(tool, map, arrow, parameter, field)) return false;
      continue;
    }
    const body = arrow.body;
    if (!ts.isPropertyAccessExpression(body) || body.questionDotToken || body.name.text !== field ||
        !sameBinding(tool, parameter, body.expression) || !typeSlot(tool, list)) return false;
    union = true;
  }
  return union;
}

/** @param {TS} ts @param {import("typescript").ObjectLiteralExpression} record */
function plainRecord(ts, record) {
  const names = new Set();
  for (const prop of record.properties) {
    if (!(ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) && !prop.objectAssignmentInitializer) ||
        !ts.isIdentifier(prop.name) || prop.name.text === "__proto__" ||
        names.has(prop.name.text)) return false;
    names.add(prop.name.text);
  }
  return true;
}

/** @param {Tool} tool @param {Call} call */
export function tableLabel(tool, call) {
  const { ts } = tool;
  const field = call.parent;
  if (!ts.isPropertyAssignment(field) || field.initializer !== call || !ts.isIdentifier(field.name)) return false;
  const record = field.parent;
  if (!ts.isObjectLiteralExpression(record) || !ts.isParenthesizedExpression(record.parent)) return false;
  if (!plainRecord(ts, record)) return false;
  const row = projection(ts, record.parent);
  const value = call.arguments[0];
  if (!row?.parameter || !ts.isIdentifier(row.parameter) || !value || !normalizedKey(tool, row.parameter, value) ||
      !ts.isPropertyAccessExpression(row.map.expression) || !ts.isArrayLiteralExpression(row.map.expression.expression)) return false;
  const decl = constant(ts, row.map.parent);
  if (!decl || decl.initializer !== row.map || !ts.isIdentifier(decl.name)) return false;
  const statement = decl.parent.parent;
  return ts.isVariableStatement(statement) && !statement.modifiers && tableConsumers(tool, decl.name, field.name.text);
}

// A builder array can be filled inside a loop. It must start empty and
// have exactly one writer and one reader, with no aliases or exports.
/** @param {Tool} tool @param {Node} entry */
function builderRead({ ts, checker, references }, entry) {
  const push = entry.parent;
  if (!ts.isCallExpression(push) || !ts.isExpressionStatement(push.parent) ||
      push.arguments.length !== 1 || push.arguments[0] !== entry ||
      !ts.isPropertyAccessExpression(push.expression) || methodCall(ts, push.expression, "push") !== push) return;
  const array = push.expression.expression;
  if (!ts.isIdentifier(array)) return;
  const variable = checker.getSymbolAtLocation(array)?.valueDeclaration;
  const init = variable && constant(ts, variable)?.initializer;
  if (!variable || !ts.isVariableDeclaration(variable) || !init ||
      !ts.isArrayLiteralExpression(init) || init.elements.length) return;
  const statement = variable.parent.parent;
  if (!ts.isVariableStatement(statement) || statement.modifiers) return;
  const reads = references(array)?.filter(ref => ref !== array && ref !== variable.name);
  if (reads?.length === 1) return reads[0];
}

/** @param {Tool} tool @param {Node} value */
function declaredLabel(tool, value) {
  const { ts, checker } = tool;
  if (!ts.isIdentifier(value)) return false;
  const variable = checker.getSymbolAtLocation(value)?.valueDeclaration;
  const init = variable && constant(ts, variable)?.initializer;
  if (!init || !ts.isConditionalExpression(init) || !ts.isStringLiteral(init.whenTrue) ||
      !/^[a-zA-Z_]\w*$/u.test(init.whenTrue.text)) return false;
  const other = init.whenFalse;
  const test = init.condition;
  if (!ts.isBinaryExpression(test) || test.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken ||
      !ts.isStringLiteral(test.right)) return false;
  if (ts.isPropertyAccessExpression(other)) return ts.isIdentifier(other.expression) && !other.questionDotToken;
  return ts.isCallExpression(other) && ts.isIdentifier(other.expression) && other.arguments.length === 1 &&
    !!other.arguments[0] && sameBinding(tool, test.left, other.arguments[0]) && !other.questionDotToken;
}

/** @param {Tool} tool @param {Identifier} value @param {string} owner */
function indexedType({ ts, references }, value, owner) {
  return references(value)?.some(id => {
    const start = id.parent;
    if (!addition(ts, start) || start.right !== id || !ts.isStringLiteral(start.left) ||
        start.left.text !== owner + '["') return false;
    const line = start.parent;
    return addition(ts, line) && ts.isStringLiteral(line.right) && line.right.text === '"]' &&
      constant(ts, line.parent)?.initializer === line;
  });
}

/** @param {Tool} tool @param {Identifier} read @param {Identifier} value */
function pickReturn(tool, read, value) {
  const { ts } = tool;
  const union = joined(ts, read, " | ");
  if (!union) return false;
  const owner = /^Pick<([A-Za-z_]\w*), @> \{$/u.exec(literalSlot(ts, union) ?? "")?.[1];
  if (!owner || !indexedType(tool, value, owner)) return false;
  const line = union.parent.parent;
  const emit = line.parent;
  if (!ts.isCallExpression(emit)) return false;
  const signature = emit.arguments[emit.arguments.findIndex(arg => arg === line) - 1];
  return !!signature && ts.isStringLiteral(signature) && /^export function [A-Za-z_]\w*\([^\n]*\):$/u.test(signature.text);
}

/** @param {Tool} tool @param {Node} selector @param {string} field */
function stringColumn({ ts, checker }, selector, field) {
  if (!ts.isIdentifier(selector)) return false;
  const binding = checker.getSymbolAtLocation(selector)?.valueDeclaration;
  if (!binding || !ts.isBindingElement(binding) || binding.dotDotDotToken || binding.initializer ||
      !ts.isArrayBindingPattern(binding.parent) || binding.parent.elements[0] !== binding) return false;
  const list = binding.parent.parent.parent;
  if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const)) return false;
  const loop = list.parent;
  if (!ts.isForOfStatement(loop) || !ts.isArrayLiteralExpression(loop.expression)) return false;
  return stringField(ts, loop.expression, field);
}

/** @param {TS} ts @param {import("typescript").ArrayLiteralExpression} columns @param {string} field */
function stringField(ts, columns, field) {
  const names = new Set();
  let found = false;
  for (const row of columns.elements) {
    if (!ts.isArrayLiteralExpression(row) || !row.elements.every(ts.isStringLiteral)) return false;
    const [key, type] = row.elements;
    if (!key || !type || names.has(key.text)) return false;
    names.add(key.text);
    if (key.text === field && type.text === "String") found = true;
  }
  return found;
}

/** @param {Tool} tool @param {Identifier} read @param {string} field */
function swiftCases(tool, read, field) {
  const { ts } = tool;
  const map = methodCall(ts, read.parent, "map");
  if (!map || !ts.isSpreadElement(map.parent) || !sourceLine(ts, map.parent)) return false;
  const callback = mapper(ts, map);
  if (!callback) return false;
  const { parameter, arrow: { body } } = callback;
  if (!addition(ts, body) || !addition(ts, body.left) || !ts.isElementAccessExpression(body.right) ||
      body.right.questionDotToken || !sameBinding(tool, parameter, body.right.expression)) return false;
  const start = body.left.left;
  return addition(ts, start) && ts.isStringLiteral(start.left) && start.left.text.trimStart() === "case ." &&
    ts.isPropertyAccessExpression(start.right) && sameBinding(tool, parameter, start.right.expression) &&
    ts.isStringLiteral(body.left.right) && body.left.right.text === ": " &&
    stringColumn(tool, body.right.argumentExpression, field);
}

/** @param {Tool} tool @param {Call} call */
export function collectedLabel(tool, call) {
  const { ts } = tool;
  const value = call.arguments[0];
  if (!value || !ts.isIdentifier(value) || !declaredLabel(tool, value)) return false;
  const field = call.parent;
  if (!ts.isPropertyAssignment(field)) {
    const read = builderRead(tool, call);
    return !!read && pickReturn(tool, read, value);
  }
  if (field.initializer !== call || !ts.isIdentifier(field.name) || !ts.isObjectLiteralExpression(field.parent)) return false;
  const read = builderRead(tool, field.parent);
  return !!read && plainRecord(ts, field.parent) && swiftCases(tool, read, field.name.text);
}
