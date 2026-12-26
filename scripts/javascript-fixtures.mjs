// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { tokenize } from "./protobuf-lex.mjs";
import { constant, methodCall } from "./javascript-source-slots.mjs";
import { fixtureExportMap } from "./javascript-module-scope.mjs";
import { importedFunction } from "./typescript-compiler.mjs";

/** @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {import("typescript-compiler-api").Identifier} Identifier
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 * @typedef {import("./protobuf-lex.mjs").Token} Token
 * @typedef {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} Tool
 */

/** @param {Tool} tool @param {Node} expr */
export function boundConstant({ ts, checker }, expr) {
  const declaration = ts.isIdentifier(expr) && checker.getSymbolAtLocation(expr)?.valueDeclaration;
  return declaration ? constant(ts, declaration) : undefined;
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

/** @param {Tool["ts"]} ts @param {Node} node */
function awaitedCall(ts, node) {
  return ts.isAwaitExpression(node) && ts.isCallExpression(node.expression);
}

/** @param {Tool["ts"]} ts @param {Node} actual @param {boolean} nativeObject */
function observation(ts, actual, nativeObject) {
  if (ts.isPropertyAccessExpression(actual) && !actual.questionDotToken &&
      ts.isParenthesizedExpression(actual.expression)) return actual.expression.expression;
  if (nativeObject && ts.isCallExpression(actual) && ts.isPropertyAccessExpression(actual.expression) &&
      methodCall(ts, actual.expression, "hasOwn") && actual.expression.expression.getText() === "Object") {
    const [value, key] = actual.arguments;
    if (!value || !key || actual.arguments.length !== 2 || !ts.isStringLiteral(key)) return;
    return value;
  }
  return actual;
}

/** @param {Tool} tool @param {Node | undefined} actual */
function assertedResponse(tool, actual) {
  const { ts } = tool;
  if (!actual || !ts.isAwaitExpression(actual) || !ts.isCallExpression(actual.expression)) return;
  const read = actual.expression;
  const member = read.expression;
  if (!ts.isPropertyAccessExpression(member) || !methodCall(ts, member, "json") || read.arguments.length) return;
  const receiver = member.expression;
  const source = ts.isParenthesizedExpression(receiver) ? receiver.expression : boundConstant(tool, receiver)?.initializer;
  if (!source) return;
  const branches = ts.isConditionalExpression(source) ? [source.whenTrue, source.whenFalse] : [source];
  if (branches.every(node => awaitedCall(ts, node))) return member.name.getStart();
}

// A named observation is equivalent to the inline expression only when
// the assertion consumes the entire live range. No capture or secondary use.
/** @param {Tool} tool @param {Node} actual */
function assertionInput(tool, actual) {
  if (!tool.ts.isIdentifier(actual)) return actual;
  const binding = boundConstant(tool, actual);
  const refs = tool.references(actual);
  if (binding && refs?.length === 2 && refs[0] === binding.name && refs[1] === actual &&
      tool.ts.isVariableStatement(binding.parent.parent) && !binding.parent.parent.modifiers?.length) {
    return binding.initializer;
  }
  return actual;
}

// A conformance helper can observe a response without making the decoded
// value available to its caller. Never authorize the rest of the function.
/** @param {Tool} tool @param {Set<number>} sites @param {boolean} nativeObject */
function responseAssertions(tool, sites, nativeObject) {
  const { ts, file } = tool;
  const imports = file.statements.filter(s => ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) &&
    s.moduleSpecifier.text.startsWith("node:assert"));
  const statement = imports[0];
  if (imports.length !== 1 || !statement || !ts.isImportDeclaration(statement)) return;
  const binding = statement.importClause?.name;
  if (!binding || statement.importClause?.namedBindings || !importedFunction(tool, binding, "node:assert/strict", "default")) return;
  const uses = tool.references(binding);
  if (!uses?.every(id => id === binding || (ts.isPropertyAccessExpression(id.parent) &&
      id.parent.expression === id && methodCall(ts, id.parent, id.parent.name.text)))) return;
  for (const id of uses) {
    const call = methodCall(ts, id.parent, "deepEqual") ?? methodCall(ts, id.parent, "equal");
    if (!call || !ts.isExpressionStatement(call.parent) || call.arguments.length !== 2 || !call.arguments[0]) continue;
    const actual = observation(ts, call.arguments[0], nativeObject);
    const offset = assertedResponse(tool, actual && assertionInput(tool, actual));
    if (offset !== undefined) sites.add(offset);
  }
}

// A local map named exports and a package manifest's exports property are
// not CommonJS exports. Verify the test runner and limit the evidence to
// file and subprocess fixtures. Keep other codecs and contracts in scope.
/** @param {Tool} tool @param {Set<number>} sites @param {string} path @param {readonly Token[]} tokens
 * @param {boolean} nativeObject */
export function testFixtures(tool, sites, path, tokens, nativeObject) {
  responseAssertions(tool, sites, nativeObject);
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
export function temporaryManifests(tool, sites) {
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

// A conformance tool may independently compare a digest in a ProtoJSON
// vector against its binary input. The parsed value must have just one
// use and that comparison can only terminate the check on a mismatch.
/** @param {Tool} tool @param {Set<number>} sites */
export function vectorAssertions(tool, sites) {
  const { ts } = tool;
  if (tool.names.some(id => ["eval", "Function"].includes(id.text))) return;
  for (const id of tool.names) {
    if (id.text !== "JSON" || !ts.isPropertyAccessExpression(id.parent) || id.parent.expression !== id) continue;
    const parse = methodCall(ts, id.parent, "parse");
    if (!parse || parse.arguments.length !== 1 || !vectorRead(tool, parse.arguments[0], true)) continue;
    const result = constant(ts, parse.parent);
    if (!result || result.initializer !== parse || !ts.isIdentifier(result.name)) continue;
    const refs = tool.references(result.name);
    if (!refs || refs.length !== 2 || refs[0] !== result.name || !refs[1]) continue;
    if (digestAssertion(tool, refs[1])) sites.add(id.getStart());
  }
}

/** @param {Tool} tool @param {Node | undefined} call @param {boolean} text */
function vectorRead(tool, call, text) {
  if (!builtinCall(tool, call, "fs", "readFileSync", text ? 2 : 1)) return false;
  const [path, encoding] = call.arguments;
  if (text && (!encoding || !tool.ts.isStringLiteral(encoding) || encoding.text !== "utf8")) return false;
  if (!builtinCall(tool, path, "path", "join", 2)) return false;
  const file = path.arguments[1];
  if (!file || !tool.ts.isStringLiteral(file)) return false;
  const pattern = text ? /^(?:[\w-]+\/)*[\w-]+\.protojson$/u : /^(?:[\w-]+\/)*[\w-]+\.binpb$/u;
  return pattern.test(file.text);
}

/** @param {Tool} tool @param {Identifier} result */
function digestAssertion(tool, result) {
  const { ts } = tool;
  const field = result.parent;
  if (!ts.isPropertyAccessExpression(field) || field.expression !== result || field.questionDotToken) return false;
  const compare = field.parent;
  if (!ts.isBinaryExpression(compare) || compare.right !== field ||
      compare.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken) return false;
  const guard = compare.parent;
  if (!ts.isIfStatement(guard) || guard.expression !== compare || guard.elseStatement) return false;
  const block = guard.thenStatement;
  if (!ts.isBlock(block) || block.statements.length !== 1 || !block.statements[0] ||
      !ts.isThrowStatement(block.statements[0])) return false;
  return digestInput(tool, compare.left);
}

/** @param {Tool} tool @param {Node} value */
function digestInput(tool, value) {
  const { ts } = tool;
  if (!ts.isCallExpression(value) || !ts.isPropertyAccessExpression(value.expression) ||
      value.expression.name.text !== "digest" || value.arguments.length !== 1) return false;
  const encoding = value.arguments[0];
  if (!encoding || !ts.isStringLiteral(encoding) || encoding.text !== "base64") return false;
  const update = value.expression.expression;
  if (!ts.isCallExpression(update) || !ts.isPropertyAccessExpression(update.expression) ||
      update.expression.name.text !== "update" || update.arguments.length !== 1) return false;
  const hash = update.expression.expression;
  if (!builtinCall(tool, hash, "crypto", "createHash", 1)) return false;
  const algorithm = hash.arguments[0];
  const input = update.arguments[0];
  return !!algorithm && ts.isStringLiteral(algorithm) && algorithm.text === "sha256" && !!input &&
    vectorRead(tool, boundConstant(tool, input)?.initializer, false);
}

// An imported command is not necessarily a public module. Require a
// top-level invocation of a second, independently established CI command
// with inherited stdio and a working directory anchored at this checkout.
/** @param {Tool} tool @param {Node} directory */
export function checkoutRoot(tool, directory, local = false) {
  const { ts } = tool;
  const root = boundConstant(tool, directory);
  if (!root || !ts.isVariableStatement(root.parent.parent) ||
      (!local && root.parent.parent.parent !== tool.file) || root.parent.parent.modifiers?.length) return false;
  const resolve = root.initializer;
  if (!builtinCall(tool, resolve, "path", "resolve", 2)) return false;
  const [dirname, up] = resolve.arguments;
  if (!up || !ts.isStringLiteral(up) || up.text !== ".." || !builtinCall(tool, dirname, "path", "dirname", 1)) return false;
  const source = dirname.arguments[0];
  return builtinCall(tool, source, "url", "fileURLToPath", 1) && source.arguments[0]?.getText() === "import.meta.url";
}

/** @param {Tool} tool @param {Node | undefined} options */
function directOptions({ ts }, options) {
  if (!options || !ts.isObjectLiteralExpression(options)) return;
  /** @type {Map<string, Node>} */
  const fields = new Map();
  for (const entry of options.properties) {
    if (!ts.isPropertyAssignment(entry) || !ts.isIdentifier(entry.name) || fields.has(entry.name.text)) return;
    fields.set(entry.name.text, entry.initializer);
  }
  return fields;
}

/** @param {Tool} tool @param {Call} call */
function nodeScript(tool, call) {
  const { ts } = tool;
  const [binary, args, options] = call.arguments;
  if (!binary || !ts.isStringLiteral(binary) || binary.text !== "node" ||
      !args || !ts.isArrayLiteralExpression(args) || args.elements.length !== 1) return;
  const script = args.elements[0];
  if (!script || !ts.isStringLiteral(script) || !/^scripts\/[\w-]+\.mjs$/u.test(script.text)) return;
  const fields = directOptions(tool, options);
  const cwd = fields?.get("cwd");
  const stdio = fields?.get("stdio");
  if (fields?.size === 2 && cwd && stdio && ts.isStringLiteral(stdio) &&
      stdio.text === "inherit" && checkoutRoot(tool, cwd)) return script.text;
}

// A managed invocation must forward each setting under its original
// name. Local fallbacks cannot override the caller's runner or pin.
/** @param {Tool} tool @param {Node | undefined} entry @param {string} name */
function settingFallback({ ts }, entry, name) {
  if (!entry || !ts.isPropertyAssignment(entry) || entry.name.getText() !== name) return;
  const value = entry.initializer;
  if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
      value.left.getText() === "process.env." + name) return value.right;
}

/** @param {Tool} tool @param {Node | undefined} expr */
function managedEnvironment(tool, expr) {
  const { ts } = tool;
  if (!expr || !ts.isObjectLiteralExpression(expr) || expr.properties.length !== 3) return false;
  const [base, core, version] = expr.properties;
  if (!base || !ts.isSpreadAssignment(base) || base.expression.getText() !== "process.env") return false;
  const url = settingFallback(tool, core, "RELEASE_READINESS_CORE_URL");
  const pin = settingFallback(tool, version, "RELEASE_READINESS_ENFORCED_VERSION");
  return url?.getText() === 'new URL("../.release-readiness/core.mjs", import.meta.url).href' &&
    !!pin && ts.isStringLiteral(pin) && /^\d+\.\d+\.\d+$/u.test(pin.text);
}

/** @param {Tool} tool @param {Node} cwd */
function parentDirectory(tool, cwd) {
  const root = boundConstant(tool, cwd);
  if (!root || root.parent.parent.parent !== tool.file) return false;
  const resolve = root.initializer;
  if (!builtinCall(tool, resolve, "path", "resolve", 1)) return false;
  const path = resolve.arguments[0];
  return builtinCall(tool, path, "url", "fileURLToPath", 1) &&
    path.arguments[0]?.getText() === 'new URL("..", import.meta.url)';
}

// Only a workflow entry point can establish this edge. The child runs
// in the same checkout and reports failures to the driver's exit check.
/** @param {Tool} tool @param {number} index */
function managedChild(tool, index) {
  const { ts, file } = tool;
  const statement = file.statements[index];
  if (!statement || !ts.isVariableStatement(statement) || statement.modifiers?.length ||
      statement.declarationList.declarations.length !== 1) return;
  const entry = statement.declarationList.declarations[0];
  if (!entry || !constant(ts, entry) || !ts.isIdentifier(entry.name) ||
      !builtinCall(tool, entry.initializer, "child_process", "spawnSync", 3)) return;
  const script = managedScript(tool, entry.initializer);
  if (script && checkedStatus(tool, index, entry.name.text)) return script;
}

/** @param {Tool} tool @param {Call} call */
function managedScript(tool, call) {
  const { ts } = tool;
  const [binary, args, options] = call.arguments;
  if (binary?.getText() !== "process.execPath" || !args || !ts.isArrayLiteralExpression(args) ||
      args.elements.length !== 1) return;
  const target = args.elements[0];
  if (!builtinCall(tool, target, "path", "resolve", 2)) return;
  const [base, script] = target.arguments;
  const fields = directOptions(tool, options);
  const cwd = fields?.get("cwd");
  if (!base || !script || !ts.isStringLiteral(script) || !/^scripts\/[\w-]+\.mjs$/u.test(script.text) ||
      fields?.size !== 3 || !cwd || !parentDirectory(tool, cwd) || boundConstant(tool, cwd) !== boundConstant(tool, base) ||
      fields.get("stdio")?.getText() !== '"inherit"' || !managedEnvironment(tool, fields.get("env"))) return;
  return script.text;
}

/** @param {Tool} tool @param {number} index @param {string} result */
function checkedStatus(tool, index, result) {
  const { ts, file } = tool;
  const guard = file.statements[index + 1];
  const exit = file.statements[index + 2];
  if (!guard || !ts.isIfStatement(guard) || guard.elseStatement ||
      guard.expression.getText() !== `${result}.error !== undefined || ${result}.status !== 0` ||
      !ts.isBlock(guard.thenStatement) || guard.thenStatement.statements.length !== 1) return false;
  const errors = failureList(tool, guard.thenStatement.statements[0]);
  return !!errors && !!exit && ts.isIfStatement(exit) && exit.expression.getText() === errors + ".length !== 0" &&
    ts.isBlock(exit.thenStatement) && exit.thenStatement.statements.at(-1)?.getText() === "process.exit(1);";
}

/** @param {Tool} tool @param {Node | undefined} failure */
function failureList(tool, failure) {
  const { ts } = tool;
  if (!failure || !ts.isExpressionStatement(failure) || !ts.isCallExpression(failure.expression)) return;
  const call = failure.expression;
  if (!ts.isPropertyAccessExpression(call.expression) || !methodCall(ts, call.expression, "push") ||
      call.arguments.length !== 1 || !call.arguments[0] || !ts.isStringLiteral(call.arguments[0])) return;
  const errors = call.expression.expression;
  const initial = boundConstant(tool, errors)?.initializer;
  if (initial && ts.isArrayLiteralExpression(initial) && !initial.elements.length) return errors.getText();
}

/** @param {Tool} tool @param {ReadonlySet<string>} commands @param {ReadonlySet<string>} files @param {boolean} entry */
export function invokesCheck(tool, commands, files, entry) {
  const children = new Set();
  for (const statement of tool.file.statements) {
    if (!tool.ts.isExpressionStatement(statement) || !builtinCall(tool, statement.expression, "child_process", "execFileSync", 3)) continue;
    const script = nodeScript(tool, statement.expression);
    if (script && files.has(script)) children.add(script);
  }
  const verified = [...children].some(path => commands.has(path));
  const result = verified ? children : new Set();
  if (entry && !tool.names.some(n => ["URL", "process", "undefined"].includes(n.text) &&
      tool.checker.getSymbolAtLocation(n)?.declarations?.length)) {
    for (const index of tool.file.statements.keys()) {
      const script = managedChild(tool, index);
      if (script && files.has(script)) result.add(script);
    }
  }
  if (result.size) return result;
}

/** @param {Tool} tool @param {string} key @param {Node} value */
function metadataOption(tool, key, value) {
  const { ts } = tool;
  switch (key) {
    case "encoding":
      return ts.isStringLiteral(value) && value.text === "utf8";
    case "cwd":
      return checkoutRoot(tool, value, true);
    case "stdio":
      return ts.isArrayLiteralExpression(value) && value.elements.length === 3 &&
        value.elements.every((item, i) => ts.isStringLiteral(item) &&
          (i === 2 ? ["inherit", "pipe"].includes(item.text) : item.text === ["ignore", "pipe"][i]));
    case "maxBuffer":
    case "timeout":
      return ts.isNumericLiteral(boundConstant(tool, value)?.initializer ?? value) || /^\d+(?:\s*\*\s*\d+){1,2}$/u.test(value.getText());
    default:
      return false;
  }
}

/** @param {Tool} tool @param {Node | undefined} options */
function metadataOptions(tool, options) {
  const fields = directOptions(tool, options);
  return fields?.has("encoding") && [...fields].every(([key, value]) => metadataOption(tool, key, value));
}

/** @param {Tool} tool @param {Node | undefined} args */
function metadataCommand({ ts }, args) {
  if (!args || !ts.isArrayLiteralExpression(args)) return false;
  const words = [];
  for (const arg of args.elements) {
    if (!ts.isStringLiteral(arg)) return false;
    words.push(arg.text);
  }
  const [command, ...flags] = words;
  const format = flags.indexOf("--format-version");
  if (command !== "metadata" || format < 0 || flags[format + 1] !== "1") return false;
  flags.splice(format, 2);
  const allowed = new Set(["--no-deps", "--locked", "--offline", "--quiet", "--all-features"]);
  return (flags.includes("--no-deps") || flags.includes("--locked")) && flags.every(flag => allowed.delete(flag));
}

// This consumes Cargo's own versioned package graph. Do not transfer
// evidence to a variable carrying subprocess output or to a second parser.
/** @param {Tool} tool @param {Set<number>} sites */
export function cargoMetadataReads(tool, sites) {
  const { ts } = tool;
  for (const id of tool.names) {
    if (id.text !== "JSON" || !ts.isPropertyAccessExpression(id.parent) || id.parent.expression !== id) continue;
    const parse = methodCall(ts, id.parent, "parse");
    if (parse?.arguments.length !== 1) continue;
    const child = parse.arguments[0];
    if (!builtinCall(tool, child, "child_process", "execFileSync", 3)) continue;
    const [binary, args, options] = child.arguments;
    if (binary && ts.isStringLiteral(binary) && binary.text === "cargo" && metadataCommand(tool, args) &&
        metadataOptions(tool, options)) sites.add(id.getStart());
  }
}

// A method such as key.export() cannot declare a module export. Require
// both the member access and the call so ambiguous uses stay blocking.
/** @param {readonly Token[]} tokens */
export function hasExport(tokens) {
  return tokens.some((token, i) => token.value === "export" &&
    (tokens[i - 1]?.value !== "." || tokens[i + 1]?.value !== "("));
}

/** @param {string} source @param {{ scope: string | undefined, command: boolean }} boundary */
export function moduleTokens(source, boundary) {
  let valid = true;
  const tokens = tokenize(source, "mjs", () => { valid = false; });
  if (!valid || (boundary.scope === "command" && (!boundary.command || hasExport(tokens)))) return;
  return tokens;
}
