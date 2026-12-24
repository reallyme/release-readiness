// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { constant, indexedParameters, optionQuotes, rustArrays } from "./javascript-source-slots.mjs";
import { boundAssertions, cargoPathQuotes, contextBinding, destructured, exclusivePolicy, fixtureExportMap, importedFrom, verifiedAssertion } from "./javascript-module-scope.mjs";
import { sourceQuotes } from "./javascript-projections.mjs";
import { sourceOutputQuotes } from "./javascript-source-output.mjs";
import { rustOutputQuotes } from "./javascript-rust-output.mjs";
import { importedFunction, parseTool } from "./typescript-compiler.mjs";
import { MAX_DEPTH } from "./protobuf-lex.mjs";

/** @typedef {import("typescript").Node} Node
 * @typedef {import("typescript").Identifier} Identifier
 * @typedef {import("typescript").CallExpression} Call
 * @typedef {import("./protobuf-lex.mjs").Token} Token
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: (p:string) => string,
 *   generatorInputs?: ReadonlySet<string>, generated?: ReadonlySet<string>}>} Sources
 * @typedef {typeof import("typescript")} TS
 * @typedef {NonNullable<ReturnType<typeof parseTool>>} Tool
 */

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
    if (name === "RegExp") return ts.isNewExpression(id.parent) && id.parent.expression === id;
    const property = id.parent;
    if (!ts.isPropertyAccessExpression(property) || property.expression !== id || property.questionDotToken) return false;
    const use = property.parent;
    return (ts.isCallExpression(use) && use.expression === property && !use.questionDotToken) ||
      constant(ts, use)?.initializer === property;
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

/** @param {TS} ts @param {Node | undefined} object @param {string} key @param {"siblings"} [mode] */
function property(ts, object, key, mode) {
  if (!object || !ts.isObjectLiteralExpression(object)) return;
  let result;
  for (const item of object.properties) {
    if (mode === "siblings" && ts.isShorthandPropertyAssignment(item) && item.name.text !== key) continue;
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

/** @param {Tool} tool @param {Node | undefined} init */
function createsContext(tool, init) {
  const { ts } = tool;
  if (!init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression)) return false;
  if (init.expression.text !== "createReleaseReadinessContext") return false;
  const url = importedFrom(tool, init.expression);
  if (!url || (boundConstant(tool, url)?.initializer ?? url).getText() !== "process.env.RELEASE_READINESS_CORE_URL") return false;
  const options = init.arguments[0];
  return init.arguments.length === 1 && property(ts, options, "scriptUrl")?.getText() === "import.meta.url" &&
    property(ts, options, "requireTrackedFiles")?.kind === ts.SyntaxKind.TrueKeyword;
}

/** @param {Tool} tool @param {Node} argument @param {LoadHelper} load */
function runnerContext(tool, argument, load) {
  return tool.ts.isIdentifier(argument) && createsContext(tool, boundConstant(tool, argument)?.initializer) &&
    tool.references(argument)?.every(use => contextUse(tool, use, argument, load));
}

// The JavaScript binder creates a symbol for an assignment to an
// undeclared global's property. It is distinct from a local process binding.
/** @param {TS} ts @param {Node} node */
function environmentSetting(ts, node) {
  if (!ts.isIdentifier(node) || !ts.isPropertyAccessExpression(node.parent) ||
      node.parent.expression !== node || node.parent.name.text !== "env") return false;
  const key = node.parent.parent;
  if (!ts.isPropertyAccessExpression(key) || key.name.text === "RELEASE_READINESS_CORE_URL") return false;
  const assignment = key.parent;
  return ts.isBinaryExpression(assignment) && assignment.left === key &&
    assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isStringLiteral(assignment.right);
}

/** @param {Tool} tool */
export function stableRunner({ ts, names, checker }) {
  for (const name of names) {
    if (name.text !== "process") continue;
    const member = name.parent;
    const symbol = checker.getSymbolAtLocation(name);
    if (symbol && !symbol.declarations?.every(n => environmentSetting(ts, n))) return false;
    if (!ts.isPropertyAccessExpression(member)) return false;
    if (member.name.text !== "env") continue;
    const access = member.parent;
    if (ts.isSpreadAssignment(access) && access.expression === member) continue;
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

// Resolve immutable scalar aliases, without executing any consumer code.
// A dynamic value or an assertion against an untracked file is insufficient.
/** @param {Tool} tool @param {Node} expr */
function scalarText(tool, expr) {
  const { ts } = tool;
  const seen = new Set();
  while (ts.isIdentifier(expr) && !seen.has(expr) && seen.size < MAX_DEPTH) {
    seen.add(expr);
    const declaration = boundConstant(tool, expr);
    if (!declaration?.initializer || declaration.getStart() >= expr.getStart()) return;
    expr = declaration.initializer;
  }
  if (ts.isStringLiteral(expr)) return expr.text;
}

/** @param {Tool} tool @param {Sources} sources @param {Call} call @param {Set<number>} sites */
function trackedAssertion(tool, sources, call, sites) {
  const { ts } = tool;
  const [file, pattern] = call.arguments;
  if (call.arguments.length !== 2 || !file || !pattern || !ts.isStringLiteral(file) ||
      !sources.trackedFiles.has(file.text)) return;
  let text;
  if (ts.isStringLiteralLike(pattern)) text = pattern.text;
  if (ts.isTemplateExpression(pattern) && pattern.templateSpans.length === 1) {
    const span = pattern.templateSpans[0];
    const value = span && scalarText(tool, span.expression);
    if (span && value !== undefined) text = pattern.head.text + value + span.literal.text;
  }
  if (text && (/^"[^"\\\r\n]{1,256}"\s*:\s*(?:true|false|null|-?\d+|"[^"\\\r\n]*")$/u.test(text) ||
      ts.isStringLiteralLike(pattern) && /^\s*(?:"|\[")/u.test(text)) && sources.readText(file.text).includes(text)) sites.add(pattern.getStart());
}

// Exact matches through an unverified loader supply context only, never permission.
/** @param {Tool} tool @param {Sources} sources @param {Set<number>} [sites] */
function assertionCandidates(tool, sources, sites) {
  const { ts } = tool;
  /** @type {Set<number>} */
  const matches = new Set();
  /** @type {Map<import("typescript").VariableDeclaration,boolean>} */
  const cache = new Map();
  /** @param {import("typescript").VariableDeclaration} binding */
  function checked(binding) {
    if (!cache.has(binding)) cache.set(binding, verifiedAssertion(tool, binding, sources));
    return cache.get(binding);
  }
  for (const id of tool.names) {
    const call = id.parent;
    if (!ts.isCallExpression(call) || call.expression !== id || call.questionDotToken) continue;
    const key = configurationKeys.get(id.text);
    if (!key && id.text !== "assertContains") continue;
    const binding = contextBinding(tool, id);
    if (!binding) continue;
    const target = sites && checked(binding) ? sites : matches;
    if (!key) {
      trackedAssertion(tool, sources, call, target);
      continue;
    }
    const options = call.arguments[0];
    if (!options || !ts.isPropertyAccessExpression(options) || call.arguments.length !== 1) continue;
    const config = property(ts, boundConstant(tool, options.expression)?.initializer, options.name.text, "siblings");
    if (config) configurationLiterals(tool, sources, config, key, target === sites && exclusivePolicy(tool, options) ? target : matches);
  }
  return matches;
}

/** @param {Tool} tool @param {Sources} sources @param {Set<number>} sites @param {boolean} runner */
function directPolicies(tool, sources, sites, runner) {
  const { ts } = tool;
  if (!stableRunner(tool)) return;
  const assertions = boundAssertions(tool);
  for (const statement of tool.file.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const { expression: name, arguments: args } = statement.expression;
    if (!ts.isIdentifier(name) || !args[0] || statement.expression.questionDotToken) continue;
    const key = configurationKeys.get(name.text);
    if (key ? !runner : !assertions || name.text !== "assertContains") continue;
    const variable = contextBinding(tool, name);
    if (!variable) continue;
    if (!key) {
      const init = variable.initializer;
      if (createsContext(tool, init) || init && runnerContext(tool, init, () => undefined)) {
        trackedAssertion(tool, sources, statement.expression, sites);
      }
    } else if (args.length === 1 && createsContext(tool, variable.initializer)) {
      configurationLiterals(tool, sources, args[0], key, sites);
    }
  }
}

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

// A local map named exports and a package manifest's exports property are
// not CommonJS exports. Verify the test runner and limit the evidence to
// file and subprocess fixtures. Keep other codecs and contracts in scope.
/** @param {Tool} tool @param {Set<number>} sites @param {string} path @param {readonly Token[]} tokens */
function testFixtures(tool, sites, path, tokens) {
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
function temporaryManifests(tool, sites) {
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

  /** @param {Tool} tool @param {Set<number>} sites @param {boolean} generator
   * @param {string} path @param {readonly Token[]} tokens @param {Set<number>} uncertain */
  function jsonSites(tool, sites, generator, path, tokens, uncertain) {
    if (!builtIn(tool, "JSON")) return;
    const role = roles.get(path);
    if (role === "tool") cargoPathQuotes(tool, sites);
    if (role === "test") testFixtures(tool, sites, path, tokens);
    if (role === "tool" || generator) sourceQuotes(tool, sites, generator, builtIn(tool, "Buffer"), uncertain);
    if (generator && uncertain.size) rustOutputQuotes(tool, sources, path, sites, uncertain);
    if (generator && uncertain.size) sourceOutputQuotes(tool, sources, path, sites, uncertain);
    if (generator && edges) optionQuotes(tool, sites, path, sources, roles, edges);
  }

  /** @param {string} path @param {readonly Token[]} tokens */
  return (path, tokens) => {
    const pattern = tokens.some(t => /^\[\d-\d/u.test(t.literal ?? "") && t.literal?.includes("]{"));
    const config = tokens.some(t => configurationKeys.has(t.value) || t.value === "assertContains");
    const temporary = tokens.some(t => t.literal === "package.json");
    const json = tokens.some(t => roles.get(path) === "test" && t.value === "exports" ||
      t.value === "JSON" || (t.quote === "`" && t.literal?.includes("JSON.stringify")));
    const generator = !!sources.generatorInputs?.has(path);
    const arrays = generator && tokens.some(t => t.literal?.startsWith("["));
    if (![pattern, config, json, arrays, temporary].some(Boolean)) return;
    try {
      const tool = parseTool(sources.readText(path), MAX_DEPTH);
      if (!tool) return;
      /** @type {Set<number>} */
      const sites = new Set();
      if (arrays) {
        rustArrays(tool, sites);
        indexedParameters(tool, sites);
      }
      /** @type {Set<number>} */
      const uncertain = new Set();
      if (json) jsonSites(tool, sites, generator, path, tokens, uncertain);
      if (roles.get(path) !== "tool") return { sites, uncertain };
      if (temporary) temporaryManifests(tool, sites);
      if (config) directPolicies(tool, sources, sites, path === runner);
      if (pattern && builtIn(tool, "RegExp")) for (const literal of tool.strings) {
        if (consumesPattern(tool, literal)) sites.add(literal.getStart());
      }
      const policies = config && approvedPolicy(path);
      if (policies) checkPolicies(tool, sources, policies, sites);
      if (!config) return { sites, uncertain };
      const trusted = path === runner && stableRunner(tool) && boundAssertions(tool);
      return { sites, uncertain, assertions: assertionCandidates(tool, sources, trusted ? sites : undefined) };
    } catch {
      // An unavailable compiler or unsupported syntax supplies no permission.
      return;
    }
  };
}
