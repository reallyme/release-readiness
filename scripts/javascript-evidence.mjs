// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { parseTool } from "./typescript-compiler.mjs";
import { MAX_DEPTH } from "./protobuf-lex.mjs";

/** @typedef {import("typescript").Node} Node
 * @typedef {import("typescript").Identifier} Identifier
 * @typedef {import("typescript").CallExpression} Call
 * @typedef {import("./protobuf-lex.mjs").Token} Token
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: (p:string) => string,
 *   generatorInputs?: ReadonlySet<string>}>} Sources
 * @typedef {typeof import("typescript")} TS
 * @typedef {NonNullable<ReturnType<typeof parseTool>>} Tool
 */

/** @param {TS} ts @param {Node} node */
function constant(ts, node) {
  return ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent) &&
    !!(node.parent.flags & ts.NodeFlags.Const) && ts.isIdentifier(node.name) ? node : undefined;
}

/** @param {Tool} tool @param {Node} expr */
function boundConstant({ ts, checker }, expr) {
  const declaration = ts.isIdentifier(expr) && checker.getSymbolAtLocation(expr)?.valueDeclaration;
  return declaration ? constant(ts, declaration) : undefined;
}

/** @param {Tool} tool @param {Node} expr */
function regexArgument({ ts }, expr) {
  const parent = expr.parent;
  return ts.isNewExpression(parent) && parent.arguments?.[0] === expr &&
    ts.isIdentifier(parent.expression) && parent.expression.text === "RegExp";
}

/** @param {Tool} tool @param {string} name */
function builtIn({ ts, names, checker }, name) {
  return names.every(id => {
    if (["globalThis", "global", "eval"].includes(id.text)) return false;
    if (id.text !== name) return true;
    if (checker.getSymbolAtLocation(id)) return false;
    return name === "RegExp" ? ts.isNewExpression(id.parent) && id.parent.expression === id :
      ts.isPropertyAccessExpression(id.parent) && id.parent.expression === id;
  });
}

// A counted range can resemble the start of an array. Follow the exact
// parameter to its sole use in a RegExp, including an untagged interpolation.
/** @param {Tool} tool @param {import("typescript").StringLiteral} literal */
function consumesPattern(tool, literal) {
  const { ts, references } = tool;
  if (!/^\[\d-\d[\w-]*\]\{\d+\}$/u.test(literal.text)) return false;
  if (regexArgument(tool, literal)) return true;
  const call = literal.parent;
  if (!ts.isCallExpression(call) || call.arguments.some(ts.isSpreadElement)) return false;
  const fn = boundConstant(tool, call.expression)?.initializer;
  if (!fn || !ts.isArrowFunction(fn)) return false;
  const parameter = fn.parameters[call.arguments.indexOf(literal)];
  if (!parameter || parameter.dotDotDotToken || !ts.isIdentifier(parameter.name)) return false;
  const uses = references(parameter.name)?.filter(name => name !== parameter.name);
  const use = uses?.[0];
  if (!use || uses?.length !== 1) return false;
  if (regexArgument(tool, use)) return true;
  return ts.isTemplateSpan(use.parent) && regexArgument(tool, use.parent.parent);
}

/** @param {TS} ts @param {Node | undefined} object @param {string} key */
function property(ts, object, key) {
  if (!object || !ts.isObjectLiteralExpression(object)) return;
  let result;
  for (const item of object.properties) {
    if (!ts.isPropertyAssignment(item) || !ts.isIdentifier(item.name)) return;
    if (item.name.text !== key) continue;
    if (result) return;
    result = item.initializer;
  }
  return result;
}

/** @param {Tool} tool @param {Sources} sources @param {Node} options
 * @param {string} key @param {Set<number>} sites */
function configurationLiterals({ ts }, sources, options, key, sites) {
  const entries = property(ts, property(ts, options, key), "files");
  if (!entries || !ts.isArrayLiteralExpression(entries)) return;
  for (const entry of entries.elements) {
    const path = property(ts, entry, "path");
    const required = property(ts, entry, "required");
    if (!path || !ts.isStringLiteral(path) || !sources.trackedFiles.has(path.text)) continue;
    if (!required || !ts.isArrayLiteralExpression(required) || !required.elements.every(ts.isStringLiteral)) continue;
    const actual = sources.readText(path.text);
    for (const needle of required.elements) {
      if (/^"[^"\r\n]{1,256}"\s*:\s*(?:true|false|null|-?\d+|"[^"\r\n]*")$/u.test(needle.text) &&
          actual.includes(needle.text)) sites.add(needle.getStart());
    }
  }
}

/** @param {Tool} tool @param {Node} init */
function localImport({ ts }, init) {
  if (!ts.isAwaitExpression(init) || !ts.isCallExpression(init.expression)) return;
  const { expression, arguments: args } = init.expression;
  const arg = args[0];
  if (expression.kind !== ts.SyntaxKind.ImportKeyword || args.length !== 1 || !arg) return;
  return arg;
}

/** @param {Tool} tool @param {Identifier} name @param {boolean} [sole] */
function importedFrom(tool, name, sole = false) {
  const { ts, checker } = tool;
  const decl = checker.getSymbolAtLocation(name)?.valueDeclaration;
  if (!decl || !ts.isBindingElement(decl) || decl.propertyName || decl.initializer || decl.dotDotDotToken) return;
  const variable = decl.parent.parent;
  if (!ts.isVariableDeclaration(variable) || !variable.initializer || !ts.isObjectBindingPattern(variable.name)) return;
  if (sole && variable.name.elements.length !== 1) return;
  if (!ts.isVariableDeclarationList(variable.parent) || !(variable.parent.flags & ts.NodeFlags.Const) ||
      variable.parent.parent.parent !== tool.file) return;
  return localImport(tool, variable.initializer);
}

/** @param {TS} ts @param {Node} name */
function destructured(ts, name) {
  return ts.isObjectBindingPattern(name) && name.elements.every(element =>
    !element.dotDotDotToken && !element.initializer && !element.propertyName && ts.isIdentifier(element.name));
}

// A second consumer can replace a method on the shared context. Only allow
// other helpers whose only use of the context is to read named properties.
/** @param {Tool} tool @param {Identifier} name */
function readsContext(tool, name) {
  const { ts } = tool;
  const fn = tool.file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name.text);
  if (!fn || !ts.isFunctionDeclaration(fn) || !fn.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return false;
  const first = fn.parameters[0];
  if (!first || !ts.isIdentifier(first.name) || first.dotDotDotToken || tool.names.some(id => id.text === "arguments")) return false;
  return tool.references(first.name)?.every(use => use === first.name ||
    (ts.isVariableDeclaration(use.parent) && use.parent.initializer === use && destructured(ts, use.parent.name)));
}

/** @typedef {(specifier: string) => Tool | undefined} LoadHelper */

/** @param {Tool} tool @param {Identifier} use @param {Node} input @param {LoadHelper} load */
function contextUse(tool, use, input, load) {
  if (use === input) return true;
  const { ts } = tool;
  const parent = use.parent;
  if (ts.isVariableDeclaration(parent)) {
    return use === parent.name || (parent.initializer === use && destructured(ts, parent.name));
  }
  if (!ts.isCallExpression(parent) || parent.arguments[0] !== use || !ts.isIdentifier(parent.expression)) return false;
  const file = importedFrom(tool, parent.expression);
  const helper = file && ts.isStringLiteral(file) && load(file.text);
  return helper && readsContext(helper, parent.expression);
}

/** @param {Tool} tool @param {Node} argument @param {LoadHelper} load */
function runnerContext(tool, argument, load) {
  const { ts } = tool;
  const init = boundConstant(tool, argument)?.initializer;
  if (!init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression)) return false;
  if (init.expression.text !== "createReleaseReadinessContext" ||
      importedFrom(tool, init.expression)?.getText() !== "process.env.RELEASE_READINESS_CORE_URL") return false;
  const options = init.arguments[0];
  return init.arguments.length === 1 && property(ts, options, "scriptUrl")?.getText() === "import.meta.url" &&
    property(ts, options, "requireTrackedFiles")?.kind === ts.SyntaxKind.TrueKeyword && ts.isIdentifier(argument) &&
    tool.references(argument)?.every(use => contextUse(tool, use, argument, load));
}

/** @param {Tool} tool */
function stableRunner({ ts, names, checker }) {
  for (const name of names) {
    if (name.text !== "process") continue;
    const member = name.parent;
    if (checker.getSymbolAtLocation(name) || !ts.isPropertyAccessExpression(member)) return false;
    if (member.name.text !== "env") continue;
    const access = member.parent;
    if (!ts.isPropertyAccessExpression(access)) return false;
    if (access.name.text !== "RELEASE_READINESS_CORE_URL") continue;
    const operation = access.parent;
    if (ts.isBinaryExpression(operation) && operation.left === access &&
        operation.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        operation.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return false;
  }
  return true;
}

// A helper only inherits the consumer checker's context when its sole
// import is a direct binding and the checker calls that binding exactly once.
/** @param {Tool} tool @param {string} path @param {LoadHelper} load */
function policyCalls(tool, path, load) {
  const { ts, file } = tool;
  /** @type {Map<string, Set<string>>} */
  const approved = new Map();
  if (!stableRunner(tool)) return approved;
  for (const statement of file.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const { expression: name, arguments: args } = statement.expression;
    if (!ts.isIdentifier(name) || args.length !== 1 || !args[0] || !runnerContext(tool, args[0], load)) continue;
    const specifier = importedFrom(tool, name, true);
    if (!specifier || !ts.isStringLiteral(specifier) || !/^\.{1,2}\/[\w./-]+$/u.test(specifier.text)) continue;
    if (tool.references(name)?.length !== 2) continue;
    const target = posix.join(posix.dirname(path), specifier.text);
    if (tool.strings.some(s => s !== specifier && s.text.startsWith(".") &&
        posix.join(posix.dirname(path), s.text.split(/[?#]/u)[0] ?? "") === target)) continue;
    if (!approved.has(target)) approved.set(target, new Set());
    approved.get(target)?.add(name.text);
  }
  return approved;
}

const configurationKeys = new Map([
  ["assertSwiftSourcePolicy", "configuration"], ["assertKotlinSourcePolicy", "configuration"],
  ["assertTypeScriptSourcePolicy", "staticAnalysis"],
]);

/** @param {Tool} tool @param {Sources} sources @param {Set<string>} approved
 * @param {Set<number>} sites */
function checkPolicies(tool, sources, approved, sites) {
  const { ts } = tool;
  for (const fn of tool.file.statements) {
    if (!ts.isFunctionDeclaration(fn) || !fn.name || !fn.body || !approved.has(fn.name.text)) continue;
    if (tool.references(fn.name)?.length !== 1 || tool.names.some(id => id.text === "arguments")) continue;
    if (fn.modifiers?.[0]?.kind !== ts.SyntaxKind.ExportKeyword || fn.modifiers.length !== 1 || fn.parameters.length !== 1) continue;
    const param = fn.parameters[0];
    if (!param || !ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken) continue;
    const uses = tool.references(param.name)?.filter(name => name !== param.name);
    if (!uses) continue;
    const calls = uses.map(use => policyCall(ts, use));
    if (calls.some(call => !call)) continue;
    for (const call of calls) if (call) configurationLiterals(tool, sources, call.options, call.key, sites);
  }
}

/** @param {TS} ts @param {Identifier} use */
function policyCall(ts, use) {
  const member = use.parent;
  if (!ts.isPropertyAccessExpression(member) || member.expression !== use) return;
  const key = configurationKeys.get(member.name.text);
  const call = member.parent;
  if (!key || !ts.isCallExpression(call) || call.expression !== member || call.arguments.length !== 1) return;
  if (!ts.isExpressionStatement(call.parent) || !call.arguments[0]) return;
  return { options: call.arguments[0], key };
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

/** @param {Tool} tool @param {Set<number>} sites */
function sourceQuotes(tool, sites) {
  const { ts } = tool;
  for (const id of tool.names) {
    if (id.text !== "JSON") continue;
    const member = id.parent;
    if (!ts.isPropertyAccessExpression(member) || member.expression !== id || member.name.text !== "stringify") continue;
    if (closedQuoteAlias(tool, member)) sites.add(id.getStart());
    const call = methodCall(ts, member, "stringify");
    if (call?.arguments.length !== 1) continue;
    if (fieldNames(tool, call)) sites.add(id.getStart());
    const position = matchArm(tool, call);
    if (position !== undefined) sites.add(position);
  }
}

/** @param {Sources} sources @param {ReadonlyMap<string,string>} roles
 * @param {ReadonlyMap<string,ReadonlySet<string>> | undefined} edges */
export function toolEvidence(sources, roles, edges) {
  const runner = "scripts/check_release_readiness.mjs";
  /** @type {Map<string, Set<string>> | undefined} */
  let policies;
  /** @param {string} path */
  function approvedPolicy(path) {
    if (roles.get(runner) !== "tool" || !edges?.get(runner)?.has(path)) return;
    for (const [caller, targets] of edges) if (caller !== runner && targets.has(path)) return;
    if (!policies) {
      const caller = parseTool(sources.readText(runner), MAX_DEPTH);
      /** @type {Map<string, Tool | undefined>} */
      const helpers = new Map();
      policies = caller ? policyCalls(caller, runner, specifier => {
        const target = posix.join(posix.dirname(runner), specifier);
        if (roles.get(target) !== "tool" || !edges.get(runner)?.has(target)) return;
        if (!helpers.has(target)) helpers.set(target, parseTool(sources.readText(target), MAX_DEPTH));
        return helpers.get(target);
      }) : new Map();
    }
    return policies.get(path);
  }

  /** @param {string} path @param {readonly Token[]} tokens */
  return (path, tokens) => {
    const pattern = tokens.some(t => /^\[\d-\d/u.test(t.literal ?? "") && t.literal?.includes("]{"));
    const config = tokens.some(t => configurationKeys.has(t.value));
    const generator = sources.generatorInputs?.has(path) && tokens.some(t =>
      t.value === "JSON" || (t.quote === "`" && t.literal?.includes("JSON.stringify")));
    if (!pattern && !config && !generator) return;
    try {
      const tool = parseTool(sources.readText(path), MAX_DEPTH);
      if (!tool) return;
      /** @type {Set<number>} */
      const sites = new Set();
      if (generator && builtIn(tool, "JSON")) sourceQuotes(tool, sites);
      if (pattern && builtIn(tool, "RegExp")) for (const literal of tool.strings) {
        if (consumesPattern(tool, literal)) sites.add(literal.getStart());
      }
      const policies = config && approvedPolicy(path);
      if (policies) checkPolicies(tool, sources, policies, sites);
      return sites;
    } catch {
      // An unavailable compiler or unsupported syntax supplies no permission.
      return;
    }
  };
}
