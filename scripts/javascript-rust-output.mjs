// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { MAX_DEPTH } from "./protobuf-lex.mjs";
import { importedFunction, parseTool } from "./typescript-compiler.mjs";
import { addition, constant, joined, methodCall, projection, sameBinding } from "./javascript-source-slots.mjs";

/** @typedef {NonNullable<ReturnType<typeof parseTool>>} Tool
 * @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {import("typescript-compiler-api").Identifier} Identifier
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 * @typedef {typeof import("typescript-compiler-api")} TS
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: (path:string) => string,
 *   generatorInputs?: ReadonlySet<string>}>} Sources
 * @typedef {Readonly<{tool: Tool, formatters: ReadonlySet<Node>, seen: Set<Node>, outputs?: Set<string>}>} Flow
 */

/** @param {Tool} tool @param {Identifier} name */
function declaration({ checker }, name) {
  const declarations = checker.getSymbolAtLocation(name)?.declarations;
  if (declarations?.length === 1) return declarations[0];
}

/** @param {Tool} tool @param {Identifier} name */
function readers({ references }, name) {
  return references(name)?.filter(id => id !== name) ?? [];
}

/** @param {TS} ts @param {Node | undefined} node */
function privateConstant(ts, node) {
  const decl = node && constant(ts, node);
  if (decl && ts.isVariableStatement(decl.parent.parent) && !decl.parent.parent.modifiers) return decl;
}

// A formatter is a very small adapter. Follow the actual child_process
// import and require the original input, exit status and stdout bindings.
/** @param {Tool} tool @param {Identifier} input @param {Node | undefined} value */
function formatterInput(tool, input, value) {
  const { ts } = tool;
  if (!value || !ts.isObjectLiteralExpression(value)) return false;
  const [read, other] = readers(tool, input);
  if (!read || other) return false;
  /** @type {Map<string, Node>} */
  const options = new Map();
  for (const field of value.properties) {
    if (!ts.isPropertyAssignment(field) || !ts.isIdentifier(field.name) || options.has(field.name.text)) return false;
    options.set(field.name.text, field.initializer);
  }
  const encoding = options.get("encoding");
  const timeout = options.get("timeout");
  return options.size === (timeout ? 3 : 2) && (!timeout || ts.isNumericLiteral(timeout)) &&
    !!encoding && ts.isStringLiteral(encoding) && encoding.text === "utf8" &&
    !!options.get("input") && joined(ts, read, "\n") === options.get("input");
}

/** @param {Tool} tool @param {Identifier} parameter @param {Node} call */
function rustfmt(tool, parameter, call) {
  const { ts } = tool;
  if (!ts.isCallExpression(call) || call.questionDotToken || call.arguments.length !== 3 ||
      !importedFunction(tool, call.expression, "node:child_process", "spawnSync")) return false;
  const [program, args, options] = call.arguments;
  if (!program || !ts.isStringLiteral(program) || program.text !== "rustfmt" ||
      !args || !ts.isArrayLiteralExpression(args) || !args.elements.every(ts.isStringLiteral)) return false;
  const [flag, edition, emit, output] = args.elements.map(item => ts.isStringLiteral(item) ? item.text : "");
  return args.elements.length === 4 && flag === "--edition" && /^20(?:15|18|21|24)$/u.test(edition ?? "") &&
    emit === "--emit" && output === "stdout" && formatterInput(tool, parameter, options);
}

/** @param {Tool} tool @param {Identifier} result @param {Node} condition */
function statusCheck(tool, result, condition) {
  const { ts } = tool;
  if (!ts.isBinaryExpression(condition)) return false;
  let test = condition;
  if (test.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    const check = test.right;
    if (!ts.isPrefixUnaryExpression(check) || check.operator !== ts.SyntaxKind.ExclamationToken ||
        !ts.isPropertyAccessExpression(check.operand) || check.operand.name.text !== "stdout" ||
        !sameBinding(tool, result, check.operand.expression) || !ts.isBinaryExpression(test.left)) return false;
    test = test.left;
  }
  return test.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken &&
    ts.isPropertyAccessExpression(test.left) && test.left.name.text === "status" &&
    sameBinding(tool, result, test.left.expression) && ts.isNumericLiteral(test.right) && test.right.text === "0";
}

/** @param {Tool} tool @param {import("typescript-compiler-api").FunctionDeclaration} fn */
function formatterParameter(tool, fn) {
  const { ts } = tool;
  const input = fn.parameters[0];
  if (!input || input.initializer || input.dotDotDotToken || !ts.isIdentifier(input.name) || fn.parameters.length !== 1 ||
      fn.asteriskToken || fn.modifiers?.some(m => m.kind !== ts.SyntaxKind.ExportKeyword) || fn.body?.statements.length !== 3) return;
  return input.name;
}

/** @param {Tool} tool @param {import("typescript-compiler-api").FunctionDeclaration} fn */
function formatter(tool, fn) {
  const { ts } = tool;
  const input = formatterParameter(tool, fn);
  if (!input || !fn.body) return false;
  const [start, check, end] = fn.body.statements;
  if (!start || !ts.isVariableStatement(start) || start.declarationList.declarations.length !== 1 ||
      !check || !ts.isIfStatement(check) || check.elseStatement || !ts.isThrowStatement(check.thenStatement) ||
      !end || !ts.isReturnStatement(end) || !end.expression) return false;
  if (!failure(tool, check.thenStatement.expression)) return false;
  return formatResult(tool, input, start, check.expression, end.expression);
}

/** @param {Tool} tool @param {Node | undefined} expr */
function failure({ ts, checker }, expr) {
  return !!expr && ts.isNewExpression(expr) && ts.isIdentifier(expr.expression) &&
    ["TypeError", "RangeError"].includes(expr.expression.text) && !checker.getSymbolAtLocation(expr.expression) &&
    expr.arguments?.length === 1 && !!expr.arguments[0] && ts.isStringLiteral(expr.arguments[0]);
}

/** @param {Tool} tool @param {Identifier} input @param {import("typescript-compiler-api").VariableStatement} start
 * @param {Node} check @param {Node} result */
function formatResult(tool, input, start, check, result) {
  const { ts } = tool;
  const binding = start.declarationList.declarations[0];
  if (!binding || !binding.initializer || !constant(ts, binding) || !ts.isIdentifier(binding.name)) return false;
  return rustfmt(tool, input, binding.initializer) && statusCheck(tool, binding.name, check) &&
    ts.isPropertyAccessExpression(result) && result.name.text === "stdout" && sameBinding(tool, binding.name, result.expression);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").FunctionDeclaration} fn */
function fixedFormatter(tool, fn) {
  const { ts } = tool;
  return !!fn.name && declaration(tool, fn.name) === fn && formatter(tool, fn) &&
    readers(tool, fn.name).every(id => ts.isCallExpression(id.parent) && id.parent.expression === id);
}

/** @param {Sources} sources @param {string} path @param {string} specifier */
function formatterSource(sources, path, specifier) {
  const target = posix.join(posix.dirname(path), specifier);
  if (!sources.generatorInputs?.has(target) || !sources.trackedFiles.has(target)) return;
  const source = sources.readText(target);
  return source.includes("rustfmt") ? parseTool(source, MAX_DEPTH) : undefined;
}

/** @param {Tool} tool @param {Sources} sources @param {string} path */
function formatterBindings(tool, sources, path) {
  const { file, ts } = tool;
  /** @type {Set<Node>} */
  const bindings = new Set();
  for (const node of file.statements) {
    if (ts.isFunctionDeclaration(node) && fixedFormatter(tool, node)) bindings.add(node);
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue;
    const names = node.importClause?.namedBindings;
    const specifier = node.moduleSpecifier.text;
    if (!names || !ts.isNamedImports(names) || !/^\.\.?\/[\w./-]+\.mjs$/u.test(specifier)) continue;
    const helper = formatterSource(sources, path, specifier);
    if (!helper) continue;
    for (const fn of helper.file.statements) {
      if (!ts.isFunctionDeclaration(fn) || !fn.name ||
          !fn.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) || !fixedFormatter(helper, fn)) continue;
      for (const name of names.elements) if ((name.propertyName ?? name.name).text === fn.name.text) bindings.add(name);
    }
  }
  return bindings;
}

// The destination must be a Rust file in a returned source map. Seeing a
// call named format, a push or even a file suffix in isolation proves little.
/** @param {Tool} tool @param {Node} node */
function nativeMap({ ts, checker }, node) {
  return ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Map" &&
    !checker.getSymbolAtLocation(node.expression);
}

/** @param {Flow} flow @param {Node} node */
function formattedPair({ tool, formatters }, node) {
  const { ts } = tool;
  const call = node.parent;
  if (!ts.isCallExpression(call) || call.questionDotToken || call.arguments.length !== 1 || call.arguments[0] !== node ||
      !ts.isIdentifier(call.expression) || !formatters.has(declaration(tool, call.expression) ?? call)) return;
  const row = call.parent;
  if (ts.isArrayLiteralExpression(row) && row.elements.length === 2 && row.elements[1] === call) return row;
}

/** @param {Flow} flow @param {Node} node */
function formattedFile(flow, node) {
  const { ts } = flow.tool;
  const row = formattedPair(flow, node);
  const name = row?.elements[0];
  if (!row || !name || !ts.isStringLiteral(name) || !/^[\w-]+\.rs$/u.test(name.text)) return false;
  const entries = row.parent;
  flow.outputs?.add(name.text);
  return ts.isArrayLiteralExpression(entries) && ts.isNewExpression(entries.parent) &&
    entries.parent.arguments?.length === 1 && nativeMap(flow.tool, entries.parent) && ts.isReturnStatement(entries.parent.parent);
}

/** @param {Flow} flow @param {Identifier} table */
function moduleProjection(flow, table) {
  const { tool } = flow;
  const { ts } = tool;
  const spread = table.parent;
  if (!ts.isSpreadElement(spread) || !ts.isArrayLiteralExpression(spread.parent) || spread.parent.elements.length !== 1) return;
  const map = methodCall(ts, spread.parent.parent, "map");
  const fn = map?.arguments[0];
  if (!map || !fn || !ts.isArrowFunction(fn) || !ts.isReturnStatement(map.parent)) return;
  return fn;
}

/** @param {Flow} flow @param {Identifier} table */
function formattedModules(flow, table) {
  const { tool } = flow;
  const { ts } = tool;
  const fn = moduleProjection(flow, table);
  if (!fn) return false;
  const param = projection(ts, fn.body)?.parameter;
  if (!param || !ts.isArrayBindingPattern(param) || param.elements.length !== 2) return false;
  return mappedFile(flow, param, fn.body);
}

/** @param {Flow} flow @param {import("typescript-compiler-api").ArrayBindingPattern} param @param {Node} body */
function mappedFile(flow, param, body) {
  const { tool } = flow;
  const { ts } = tool;
  const [file, lines] = param.elements;
  if (!file || !lines || !ts.isBindingElement(file) || !ts.isBindingElement(lines) ||
      file.initializer || lines.initializer || file.dotDotDotToken || lines.dotDotDotToken) return false;
  if (!ts.isIdentifier(lines.name) || !ts.isArrayLiteralExpression(body)) return false;
  const [use, extra] = readers(tool, lines.name);
  const name = body.elements[0];
  return !!use && !extra && formattedPair(flow, use) === body && !!name && addition(ts, name) &&
    sameBinding(tool, file.name, name.left) && ts.isStringLiteral(name.right) && /^[\w-]*\.rs$/u.test(name.right.text);
}

/** @param {Flow} flow @param {Node} initializer @param {Identifier} store */
function groupedOutput(flow, initializer, store) {
  const { tool } = flow;
  const { ts } = tool;
  if (!ts.isBinaryExpression(initializer) || initializer.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken ||
      !ts.isArrayLiteralExpression(initializer.right) || !ts.isCallExpression(initializer.left)) return false;
  const get = initializer.left;
  const set = store.parent;
  if (!ts.isCallExpression(set) || !ts.isExpressionStatement(set.parent) || set.arguments[1] !== store ||
      set.arguments.length !== 2 || get.arguments.length !== 1 || !get.arguments[0] || !set.arguments[0] ||
      !sameBinding(tool, get.arguments[0], set.arguments[0])) return false;
  const lookup = get.expression;
  const write = set.expression;
  if (!ts.isPropertyAccessExpression(lookup) || !ts.isPropertyAccessExpression(write) ||
      methodCall(ts, lookup, "get") !== get || methodCall(ts, write, "set") !== set) return false;
  const table = lookup.expression;
  if (!ts.isIdentifier(table) || !sameBinding(tool, table, write.expression)) return false;
  return closedMap(flow, table, write.expression);
}

/** @param {Flow} flow @param {Identifier} table @param {Node} write */
function closedMap(flow, table, write) {
  const { tool } = flow;
  const { ts } = tool;
  const decl = privateConstant(ts, declaration(tool, table));
  if (!decl?.initializer ||
      !nativeMap(tool, decl.initializer) || !ts.isNewExpression(decl.initializer) || decl.initializer.arguments?.length !== 0) return false;
  const uses = readers(tool, table).filter(id => id !== decl.name && id !== write);
  return uses.length === 1 && !!uses[0] && formattedModules(flow, uses[0]);
}

/** @param {TS} ts @param {Identifier} id */
function push(ts, id) {
  const prop = id.parent;
  if (!ts.isPropertyAccessExpression(prop) || prop.expression !== id) return;
  const call = methodCall(ts, prop, "push");
  if (call && ts.isExpressionStatement(call.parent)) return call;
}

/** @param {Flow} flow @param {Identifier} id @returns {boolean} */
function outputBuffer(flow, id) {
  const { tool, seen } = flow;
  const { ts } = tool;
  const decl = privateConstant(ts, declaration(tool, id));
  if (!decl?.initializer || !ts.isIdentifier(decl.name) || seen.has(decl) || seen.size >= MAX_DEPTH) return false;
  seen.add(decl);
  const uses = readers(tool, decl.name).filter(ref => !push(ts, ref));
  const ref = uses[0];
  if (!ref || uses.length !== 1) return false;
  return ts.isArrayLiteralExpression(decl.initializer) ? outputArray(flow, ref) :
    groupedOutput(flow, decl.initializer, ref);
}

/** @param {Flow} flow @param {Node} value @returns {boolean} */
function outputLine(flow, value) {
  const { ts } = flow.tool;
  const parent = value.parent;
  if (ts.isArrayLiteralExpression(parent)) return outputArray(flow, parent);
  if (!ts.isCallExpression(parent) || !ts.isPropertyAccessExpression(parent.expression)) return false;
  const id = parent.expression.expression;
  return ts.isIdentifier(id) && push(ts, id) === parent && outputBuffer(flow, id);
}

/** @param {Flow} flow @param {Node} array @returns {boolean} */
function outputArray(flow, array) {
  const { tool } = flow;
  const { ts } = tool;
  const parent = array.parent;
  if (ts.isSpreadElement(parent)) return outputLine(flow, parent);
  if (formattedFile(flow, array)) return true;
  // A local builder may return its lines directly to a single spread.
  if (!ts.isReturnStatement(parent) || !ts.isBlock(parent.parent)) return false;
  const fn = parent.parent.parent;
  if (!ts.isFunctionDeclaration(fn) || !fn.name || fn.modifiers || fn.asteriskToken || flow.seen.has(fn) ||
      flow.seen.size >= MAX_DEPTH || fn.body?.statements.at(-1) !== parent) return false;
  flow.seen.add(fn);
  const [read, extra] = readers(tool, fn.name);
  if (!read || extra || !ts.isCallExpression(read.parent) || read.parent.expression !== read) return false;
  return ts.isSpreadElement(read.parent.parent) && outputLine(flow, read.parent.parent);
}

// Keep the quoted position distinct from other substitutions. Only ordinary
// Rust expressions qualify. A comment, string wrapper or standalone serialized
// value must not inherit the status of the surrounding source file.
/** @param {TS} ts @param {Node} node @param {Node} slot @returns {string} */
function layout(ts, node, slot) {
  if (node === slot) return "@";
  if (addition(ts, node)) return layout(ts, node.left, slot) + layout(ts, node.right, slot);
  if (ts.isStringLiteral(node)) return /["'#@/\\\n\r]/u.test(node.text) ? "!" : node.text;
  if (ts.isParenthesizedExpression(node) && ts.isConditionalExpression(node.expression)) {
    const { whenTrue, whenFalse } = node.expression;
    if ([whenTrue, whenFalse].every(n => ts.isStringLiteral(n) && ["", ".to_owned()"].includes(n.text))) return ".to_owned()";
  }
  return "~";
}

/** @param {string} text */
function rustPosition(text) {
  if (text.includes("!")) return false;
  return /^(?:\w+: (?:[\w.]+\.then\(\|\| )?@\.to_owned\(\)\)?,|@ => Ok\(\w+::)/u.test(text) ||
    /^\w+::~\(\w+\) if \w+\.~ == (?:@ => Ok\(~\)|~ => Ok\(@\)),/u.test(text) ||
    /^\w+::\w+\(&mut [\w.]+, @\)\?;$/u.test(text) || /^match \w+\(\w+, Some\(@\)\)\? \{$/u.test(text);
}

/** @param {Flow} flow @param {Node} value */
function quotedLine(flow, value) {
  const { ts } = flow.tool;
  let line = value;
  while (addition(ts, line.parent)) line = line.parent;
  return rustPosition(layout(ts, line, value)) && outputLine(flow, line);
}

// A list of member names can be the contents of a Rust slice in a match
// arm. Follow the list binding itself, including uses outside the builder.
/** @param {Flow} flow @param {Call} call */
function sliceArm(flow, call) {
  const { tool } = flow;
  const { ts } = tool;
  const block = call.parent.parent;
  if (!ts.isReturnStatement(call.parent) || !ts.isBlock(block) || block.statements.at(-1) !== call.parent) return false;
  const row = projection(ts, block);
  const names = row && privateConstant(ts, row.map.parent);
  if (!names || !ts.isIdentifier(names.name)) return false;
  const [use, other] = readers(tool, names.name);
  const list = use && joined(ts, use, ", ");
  if (!list || other || !ts.isTemplateSpan(list.parent)) return false;
  const arm = list.parent.parent;
  if (!ts.isTemplateExpression(arm) || arm.templateSpans.length !== 2) return false;
  const [key, slice] = arm.templateSpans;
  return arm.head.text === '"' && key?.literal.text === '" => Some(&[' && slice === list.parent &&
    slice.literal.text === "])," && outputLine(flow, arm);
}

/** @param {Flow} flow @param {Call} call */
function optionalField(flow, call) {
  const { tool } = flow;
  const { ts } = tool;
  const owned = call.parent;
  if (!addition(ts, owned) || owned.left !== call || !ts.isStringLiteral(owned.right) || owned.right.text !== ".to_owned()") return false;
  const binding = privateConstant(ts, owned.parent);
  if (!binding || !ts.isIdentifier(binding.name)) return false;
  const [left, right, other] = readers(tool, binding.name);
  if (!left || !right || other) return false;
  const choice = left.parent.parent.parent;
  if (!ts.isConditionalExpression(choice) || choice.whenFalse !== right.parent.parent ||
      layout(ts, choice.whenTrue, left) !== "Some(@)" ||
      !/^[\w.]+~\.then\(\|\| @\)$/u.test(layout(ts, choice.whenFalse, right))) return false;
  const field = privateConstant(ts, choice.parent);
  if (!field || !ts.isIdentifier(field.name)) return false;
  const [ref, extra] = readers(tool, field.name);
  if (!ref || extra || !addition(ts, ref.parent)) return false;
  const line = ref.parent.parent;
  return /^\w+: @, [\w .:,()]+\}\) \}$/u.test(layout(ts, line, ref)) && outputLine(flow, line);
}

/** @param {Flow} flow @param {Call} call */
function quotedOutput(flow, call) {
  const { tool } = flow;
  const { ts } = tool;
  if (ts.isReturnStatement(call.parent)) return sliceArm(flow, call);
  if (addition(ts, call.parent) && call.parent.left === call && constant(ts, call.parent.parent)) return optionalField(flow, call);
  const alias = privateConstant(ts, call.parent);
  if (!alias || !ts.isIdentifier(alias.name)) return quotedLine(flow, call);
  const uses = readers(tool, alias.name);
  return uses.length > 0 && uses.every(ref => quotedLine({ ...flow, seen: new Set() }, ref));
}

/** @param {Tool} tool @param {Sources} sources @param {string} path
 * @param {Set<number>} sites @param {Set<number>} uncertain */
export function rustOutputQuotes(tool, sources, path, sites, uncertain) {
  const formatters = formatterBindings(tool, sources, path);
  if (!formatters.size) return;
  for (const id of tool.names) {
    if (!uncertain.has(id.getStart())) continue;
    const call = methodCall(tool.ts, id.parent, "stringify");
    if (call && quotedOutput({ tool, formatters, seen: new Set() }, call)) {
      sites.add(id.getStart());
      uncertain.delete(id.getStart());
    }
  }
}

/** @param {Tool} tool @param {Sources} sources @param {string} path @param {Node} line @param {Set<string>} outputs */
export function rustPatternOutput(tool, sources, path, line, outputs) {
  return outputLine({ tool, formatters: formatterBindings(tool, sources, path), outputs, seen: new Set() }, line);
}

// Track the predicate through its lexical binding. Two emitters can both
// have a local "view" variable and make independent ownership decisions.
/** @param {TS} ts @param {Node} node */
function rustReference(ts, node) {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  return ts.isStringLiteralLike(node) && /^(?:&'\w+\s|<'\w+>)/u.test(node.text);
}

/** @param {TS} ts @param {Node} node @returns {boolean} */
function assignsReference(ts, node) {
  if (ts.isBlock(node)) return node.statements.some(statement => assignsReference(ts, statement));
  if (ts.isReturnStatement(node)) return !!node.expression && rustReference(ts, node.expression);
  if (!ts.isExpressionStatement(node)) return false;
  const expression = node.expression;
  return ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    rustReference(ts, expression.right);
}

/** @param {TS} ts @param {Node} parent @param {Node} input */
function selectsReference(ts, parent, input) {
  if (ts.isConditionalExpression(parent) && parent.condition === input) {
    return rustReference(ts, parent.whenTrue) || rustReference(ts, parent.whenFalse);
  }
  return ts.isIfStatement(parent) && parent.expression === input &&
    (assignsReference(ts, parent.thenStatement) || !!parent.elseStatement && assignsReference(ts, parent.elseStatement));
}

/** @param {Tool} tool @param {Node} node @param {Node[]} queue */
function followPredicate(tool, node, queue) {
  const { ts } = tool;
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isIdentifier(parent.name)) {
    for (const reader of readers(tool, parent.name)) queue.push(reader);
  } else if (ts.isParenthesizedExpression(parent) ||
      ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken ||
      ts.isBinaryExpression(parent) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(parent.operatorToken.kind)) {
    queue.push(parent);
  }
}

// Preserve the direct literal check for source fragments without bindings.
/** @param {import("./protobuf-lex.mjs").Tokens} tokens */
function unboundChoice(tokens) {
  const inferredNames = new Set();
  for (const [i, token] of tokens.entries()) {
    if (/^(?:startsWith|endsWith)$/u.test(token.value) && tokens[i - 3]?.value === "=" &&
        tokens[i + 1]?.value === "(" && tokens[i + 2]?.literal) {
      const flag = tokens[i - 4]?.value;
      if (flag) inferredNames.add(flag);
    }
    if (inferredNames.has(token.value) && tokens[i + 1]?.value === "?" &&
        tokens[i + 3]?.value === ":" && [i + 2, i + 4].some(j => /^&'\w+\s|^<'\w+>$/u.test(tokens[j]?.literal ?? ""))) {
      return token;
    }
  }
}

/** @param {string} source @param {boolean} typed @param {import("./protobuf-lex.mjs").Tokens} tokens */
export function rustNameBorrow(source, typed, tokens) {
  const tool = parseTool(source, MAX_DEPTH, typed);
  if (!tool) return unboundChoice(tokens);
  const { ts, file } = tool;
  /** @type {Set<Node>} */
  const seen = new Set();
  /** @type {Node[]} */
  const queue = [];
  for (const name of tool.names) {
    if (name.text !== "startsWith" && name.text !== "endsWith") continue;
    const call = methodCall(ts, name.parent, name.text);
    if (call) queue.push(call);
  }
  for (const node of queue) {
    if (seen.has(node)) continue;
    seen.add(node);
    if (selectsReference(ts, node.parent, node)) {
      return { line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 };
    }
    followPredicate(tool, node, queue);
  }
}
