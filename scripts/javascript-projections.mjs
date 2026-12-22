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

// A successful rebuild pins the program, not the purpose of every JSON
// operation in it. Only grant quoting at the exact source expression. Never
// skip a second use, a returned codec, or a whole generator module.
/** @param {TS} ts @param {Node} expression @param {string} method */
function methodCall(ts, expression, method) {
  if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== method) return;
  const call = expression.parent;
  if (ts.isCallExpression(call) && call.expression === expression && !call.questionDotToken) return call;
}

/** @param {TS} ts @param {Node} body */
function projection(ts, body) {
  const arrow = body.parent;
  if (!ts.isArrowFunction(arrow) || arrow.body !== body || arrow.parameters.length !== 1) return;
  const map = arrow.parent;
  if (!ts.isCallExpression(map) || map.arguments.length !== 1 || map.arguments[0] !== arrow ||
      methodCall(ts, map.expression, "map") !== map) return;
  return { parameter: arrow.parameters[0]?.name, map };
}

/** @param {TS} ts @param {Node} expression @param {string} separator */
function joined(ts, expression, separator) {
  const join = methodCall(ts, expression.parent, "join");
  if (join?.arguments.length === 1 && join.arguments[0] && ts.isStringLiteral(join.arguments[0]) &&
      join.arguments[0].text === separator) return join;
}

/** @param {Tool} tool @param {Node | undefined} parameter @param {Node | undefined} value */
function projectedField({ ts, references }, parameter, value) {
  if (!parameter || !ts.isObjectBindingPattern(parameter) || !value || !ts.isIdentifier(value)) return false;
  return parameter.elements.some(item => !item.dotDotDotToken && !item.initializer &&
    ts.isIdentifier(item.name) && references(item.name)?.includes(value));
}

/** @param {TS} ts @param {Node} node @returns {node is import("typescript").BinaryExpression} */
function addition(ts, node) {
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
}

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

/** @param {TS} ts @param {import("typescript").TemplateExpression} template
 * @param {import("typescript").TemplateExpression} inner @param {Call} call */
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
  if (!ts.isVariableStatement(statement) || statement.modifiers || statement.parent !== tool.file) return false;
  const uses = tool.references(declaration.name)?.filter(id => id !== declaration.name);
  return !!uses?.length && uses.every(name => enumLiteral(tool, name));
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
  const variable = declaration && constant(ts, declaration);
  if (!variable || !ts.isVariableDeclarationList(variable.parent)) return;
  const loop = variable.parent.parent;
  if (ts.isForOfStatement(loop) && loop.initializer === variable.parent) return loop;
}

// Recognize the syntactic slot in a generated match arm or case label.
// Every dynamic part must refer to the same loop item as the quoted text.
/** @param {Tool} tool @param {Call} call */
function caseLabel(tool, call) {
  const { ts } = tool;
  const arg = call.arguments[0];
  if (!arg) return false;
  const value = ts.isPropertyAccessExpression(arg) ? arg.expression :
    ts.isCallExpression(arg) && ts.isIdentifier(arg.expression) && arg.arguments.length === 1 ? arg.arguments[0] : undefined;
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

/** @param {Tool} tool @param {Set<number>} sites @param {boolean} generator */
export function sourceQuotes(tool, sites, generator) {
  const { ts } = tool;
  for (const id of tool.names) {
    if (id.text !== "JSON") continue;
    const member = id.parent;
    if (!ts.isPropertyAccessExpression(member) || member.expression !== id || member.name.text !== "stringify") continue;
    if (generator && closedQuoteAlias(tool, member)) sites.add(id.getStart());
    const call = methodCall(ts, member, "stringify");
    if (call?.arguments.length !== 1) continue;
    if (comparison(ts, call.parent)) sites.add(id.getStart());
    if (!generator) continue;
    if (fieldNames(tool, call) || caseLabel(tool, call)) sites.add(id.getStart());
    const position = matchArm(tool, call);
    if (position !== undefined) sites.add(position);
  }
}
