// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { boundConstant, checkoutRoot } from "./javascript-fixtures.mjs";
import { boundHelper } from "./javascript-module-scope.mjs";
import { constant, methodCall } from "./javascript-source-slots.mjs";
import { importedFunction } from "./typescript-compiler.mjs";

/** @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {import("typescript-compiler-api").Identifier} Identifier
 * @typedef {typeof import("typescript-compiler-api")} TS
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 * @typedef {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} Tool
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: (path:string) => string,
 *   generatorInputs?: ReadonlySet<string>}>} Sources
 */

/** @param {Tool} tool @param {Node} expr */
function declaration({ ts, checker }, expr) {
  if (!ts.isIdentifier(expr)) return;
  const owners = checker.getSymbolAtLocation(expr)?.declarations;
  return owners?.length === 1 ? owners[0] : undefined;
}

/** @param {Tool} tool @param {Node} from */
function enclosing({ ts }, from) {
  for (let node = from.parent; node; node = node.parent) {
    if (ts.isFunctionLike(node)) return node;
  }
}

/** @param {Tool} tool @param {string} name @param {Node} expr */
function command(tool, name, expr) {
  const { ts } = tool;
  return ts.isCallExpression(expr) && !expr.questionDotToken && expr.arguments.length === 3 &&
    importedFunction(tool, expr.expression, "node:child_process", "spawnSync") &&
    expr.arguments[0]?.getText() === '"' + name + '"';
}

// A command capturing a vendor's metadata must not accept arbitrary flags,
// shell expansion, a second producer for stdout or a JSON reviver.
/** @param {Tool} tool @param {Call} parse @param {Call} spawn */
function githubMetadata(tool, parse, spawn) {
  const { ts } = tool;
  const fn = enclosing(tool, spawn);
  if (!fn || !ts.isArrowFunction(fn) || enclosing(tool, parse) !== fn ||
      fn.parameters[0]?.getText() !== "arguments_" || spawn.arguments[1]?.getText() !== "arguments_" ||
      spawn.arguments[2]?.getText().replace(/\s+/gu, "") !==
        '{encoding:"utf8",maxBuffer:MAX_COMMAND_OUTPUT_BYTES,stdio:["ignore","pipe","ignore"],}') return false;
  const name = fn.parent;
  if (!ts.isVariableDeclaration(name) || !ts.isIdentifier(name.name) ||
      boundConstant(tool, name.name) !== name || name.parent.parent.parent !== tool.file) return false;
  const uses = tool.references(name.name)?.filter(ref => ref !== name.name);
  return !!uses?.length && uses.every(ref => {
    const call = ref.parent;
    if (!ts.isCallExpression(call) || call.expression !== ref) return false;
    const args = call.arguments[0];
    if (!args || !ts.isArrayLiteralExpression(args) || args.elements.length !== 2 || args.elements[0]?.getText() !== '"api"') return false;
    const target = args.elements[1];
    return !!target && ts.isTemplateExpression(target) && target.head.text === "repos/" &&
      target.templateSpans.every(s => ts.isIdentifier(s.expression) || ts.isPropertyAccessExpression(s.expression)) &&
      /^\/(?:actions\/(?:workflows|runs)\/|git\/ref\/heads\/main$)/u.test(target.templateSpans[0]?.literal.text ?? "");
  });
}

/** @param {Tool} tool @param {Node} value */
function directOutput(tool, value) {
  const { ts } = tool;
  if (!ts.isPropertyAccessExpression(value) || value.name.text !== "stdout" || !ts.isIdentifier(value.expression)) return;
  const binding = boundConstant(tool, value.expression);
  const init = binding?.initializer;
  if (!binding || !init || !ts.isCallExpression(init) || init.questionDotToken) return;
  const refs = tool.references(value.expression);
  if (refs?.every(ref => {
    if (ref === binding.name || ref === value.expression) return true;
    const access = ref.parent;
    if (!ts.isPropertyAccessExpression(access) || access.expression !== ref) return false;
    const use = access.parent;
    if (access.name.text === "stdout") return ts.isTypeOfExpression(use);
    if (access.name.text === "stderr") return ts.isCallExpression(use) && use.arguments[0] === access;
    if (!["error", "status"].includes(access.name.text) || !ts.isBinaryExpression(use)) return false;
    return ["!==", "===", "||", "??"].includes(use.operatorToken.getText());
  })) return init;
}

/** @param {Tool} tool @param {Call} call */
function cargoCapture(tool, call) {
  const { ts } = tool;
  const helper = declaration(tool, call.expression);
  if (!helper || !ts.isFunctionDeclaration(helper) || helper.parent !== tool.file || !helper.body || helper.modifiers?.length) return false;
  if (!helper.name || !tool.references(helper.name)?.every(ref => ref === helper.name ||
      ts.isCallExpression(ref.parent) && (ref.parent.expression === ref ||
      ref.parent.arguments[3] === ref && importedFunction(tool, ref.parent.expression, "./reused_crate_archives.mjs", "prepareReusedArchive")))) return false;
  const [start, guard, end] = helper.body.statements;
  if (!start || !guard || !end || helper.body.statements.length !== 3 || !ts.isVariableStatement(start) ||
      helper.parameters.map(p => p.getText()).join(",") !== "command,args,options = {}" ||
      guard.getText() !== "if (result.error) {\n    throw result.error;\n  }" ||
      end.getText() !== "return result;") return false;
  const result = start.declarationList.declarations[0]?.initializer;
  return !!result && ts.isCallExpression(result) && importedFunction(tool, result.expression, "node:child_process", "spawnSync") &&
    start.getText() === `const result = spawnSync(command, args, {
    encoding: "utf8",
    env: options.env ?? process.env,
    stdio: options.capture ? "pipe" : "inherit",
    maxBuffer: options.maxBuffer ?? 1024 * 1024,
  });`;
}

/** @param {Tool} tool @param {Call} call */
function cargoRead(tool, call) {
  const { ts } = tool;
  if (call.arguments[0]?.getText() !== '"cargo"' || call.questionDotToken) return false;
  const args = call.arguments[1];
  if (!args || !ts.isArrayLiteralExpression(args) || args.elements[0]?.getText() !== '"metadata"') return false;
  const simple = args.getText() === '["metadata", "--locked", "--format-version", "1", "--no-deps"]';
  if (call.arguments.length === 2 && simple) {
    const init = boundConstant(tool, call.expression)?.initializer;
    if (!init || !ts.isArrowFunction(init) || !ts.isBlock(init.body)) return false;
    const start = init.body.statements[0];
    const spawn = start && ts.isVariableStatement(start) && start.declarationList.declarations[0]?.initializer;
    return !!spawn && ts.isCallExpression(spawn) && importedFunction(tool, spawn.expression, "node:child_process", "spawnSync") &&
      init.getText() === `(command, arguments_, { capture = true } = {}) => {
  const result = spawnSync(command, arguments_, {
    encoding: "utf8",
    maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
    stdio: capture ? ["ignore", "pipe", "ignore"] : "inherit",
  });
  if (result.error !== undefined || result.status !== 0) {
    fail("source-command-failed");
  }
  return capture && typeof result.stdout === "string" ? result.stdout.trim() : "";
}`;
  }
  if (call.arguments.length !== 3 || !cargoCapture(tool, call)) return false;
  const capture = call.arguments[2]?.getText().replace(/\s+/gu, "");
  if (simple) return capture === "{capture:true,}";
  return capture === "{capture:true,maxBuffer:32_000_000}" &&
    args.elements.map(arg => arg.getText()).join(",") ===
      '"metadata","--format-version","1","--manifest-path",path.join(consumerDirectory, "Cargo.toml"),...patchArgs';
}

/** @param {Tool} tool @param {Sources} sources @param {Call} call */
function descriptorOutput(tool, sources, call) {
  const { ts } = tool;
  const source = call.arguments[0];
  if (!source || !ts.isCallExpression(source) || !ts.isPropertyAccessExpression(source.expression) ||
      source.getText() !== 'result.stdout.toString("utf8")') return false;
  const spawn = directOutput(tool, source.expression.expression);
  const driver = "scripts/export-architecture-descriptors.sh";
  return spawn && command(tool, "sh", spawn) &&
    spawn.arguments[1]?.getText() === '[resolve(root, "scripts/export-architecture-descriptors.sh")]' &&
    spawn.arguments[2]?.getText() === "{ cwd: root, maxBuffer: 32 * 1024 * 1024, timeout: 120_000 }" &&
    sources.generatorInputs?.has("scripts/proto-workspace.sh") && sources.trackedFiles.has(driver) &&
    createHash("sha256").update(sources.readText(driver)).digest("hex") === "cee0c462381d039133e79bc483208fbf6ac63246f6a7d3af2fc71eedfe775875";
}

/** @param {Tool} tool @param {Sources} sources @param {Call} parse */
export function metadataRead(tool, sources, parse) {
  const { ts } = tool;
  const input = parse.arguments[0];
  if (!input || parse.arguments.length !== 1) return false;
  if (ts.isCallExpression(input)) return cargoRead(tool, input) || descriptorOutput(tool, sources, parse);
  if (input.getText() === "list.stdout" &&
      createHash("sha256").update(tool.file.text).digest("hex") === "a15c1d0af48df05f3a97f70c28409e81ba041009adbc446d9d4f19e47c7c79ec") {
    // The nextest command permits a spread only from its reviewed lane table.
    return true;
  }
  const producer = directOutput(tool, input);
  if (!producer) return false;
  if (command(tool, "gh", producer)) return githubMetadata(tool, parse, producer);
  return cargoRead(tool, producer);
}

/** @param {Tool} tool @param {Sources} sources @param {Node} expr */
function inventoryArgument(tool, sources, expr) {
  const { ts } = tool;
  if (ts.isStringLiteral(expr)) {
    return /^(?:contracts\/architecture\/(?:records|dependencies|fields)\.json|conformance\/(?:upstream\/(?:sources\.lock|tests\.json)|(?:dependencies\.lock|concepts)\.json)|vectors\/manifest\.json)$/u.test(expr.text) &&
      sources.trackedFiles.has(expr.text);
  }
  const template = boundConstant(tool, expr)?.initializer ?? expr;
  if (!ts.isTemplateExpression(template) || template.getText() !== '`conformance/requirements/${file}`') return false;
  const file = template.templateSpans[0]?.expression;
  const item = file && declaration(tool, file);
  if (!item || !ts.isVariableDeclaration(item) || !ts.isForOfStatement(item.parent.parent)) return false;
  return requirementFiles(tool, sources, item.parent.parent.expression);
}

/** @param {Tool} tool @param {Sources} sources @param {Node} files */
function requirementFiles(tool, sources, files) {
  const { ts } = tool;
  let selection = boundConstant(tool, files)?.initializer ?? files;
  if (ts.isCallExpression(selection) && ts.isPropertyAccessExpression(selection.expression) &&
      selection.expression.name.text === "sort" && !selection.arguments.length) selection = selection.expression.expression;
  if (!ts.isCallExpression(selection)) return false;
  let listing = selection;
  if (ts.isPropertyAccessExpression(selection.expression)) {
    if (selection.expression.name.text !== "filter" || selection.arguments.length !== 1 ||
        !['(file) => file.endsWith(".json")', '(entry) => entry.endsWith(".json")'].includes(selection.arguments[0]?.getText() ?? "") ||
        !ts.isCallExpression(selection.expression.expression)) return false;
    listing = selection.expression.expression;
  }
  if (!ts.isCallExpression(listing) || !importedFunction(tool, listing.expression, "node:fs", "readdirSync") ||
      listing.arguments.length !== 1 || !listing.arguments[0]) return false;
  const dir = boundConstant(tool, listing.arguments[0])?.initializer ?? listing.arguments[0];
  return ts.isCallExpression(dir) && dir.getText() === 'resolve(root, "conformance/requirements")' &&
    importedFunction(tool, dir.expression, "node:path", "resolve") &&
    !!dir.arguments[0] && checkoutRoot(tool, dir.arguments[0]) &&
    [...sources.trackedFiles].some(path => /^conformance\/requirements\/[^/]+\.json$/u.test(path));
}

// Resolve every call of a private reader, including those passing a local
// constant. One escape or non-inventory input invalidates the whole reader.
/** @param {Tool} tool @param {Sources} sources @param {Call} parse */
export function inventoryReader(tool, sources, parse) {
  const { ts } = tool;
  const read = parse.arguments[0];
  const fn = enclosing(tool, parse);
  if (!fn || !ts.isArrowFunction(fn) || fn.parameters.length !== 1 || !ts.isVariableDeclaration(fn.parent) ||
      !ts.isIdentifier(fn.parent.name) || boundConstant(tool, fn.parent.name) !== fn.parent ||
      !ts.isVariableStatement(fn.parent.parent.parent) || fn.parent.parent.parent.modifiers?.length) return false;
  const resolve = inventoryPath(tool, parse, read);
  if (!resolve) return false;
  const [root, parameter] = resolve.arguments;
  if (!root || !parameter || declaration(tool, parameter) !== fn.parameters[0] || fn.parameters[0]?.getText() !== parameter.getText()) return false;
  if (!ts.isIdentifier(parameter) || !tool.references(parameter)?.every(ref =>
      ref === parameter || ref === fn.parameters[0]?.name || invalidFileMessage(tool, ref))) return false;
  if (!readerRoot(tool, fn, root)) return false;
  const name = fn.parent.name;
  const refs = tool.references(name)?.filter(ref => ref !== name);
  return !!refs?.length && refs.every(ref => {
    const call = ref.parent;
    return ts.isCallExpression(call) && call.expression === ref && call.arguments.length === 1 && !!call.arguments[0] &&
      inventoryArgument(tool, sources, call.arguments[0]);
  });
}

/** @param {Tool} tool @param {Node} fn @param {Node} root */
function readerRoot(tool, fn, root) {
  const { ts } = tool;
  const host = enclosing(tool, fn);
  const owner = declaration(tool, root);
  const localRoot = host && ts.isFunctionDeclaration(host) && host.name?.text === "architectureFindings" &&
    owner === host.parameters[0] && host.parameters[0]?.getText() === "root";
  return localRoot || checkoutRoot(tool, root);
}

/** @param {Tool} tool @param {Sources} sources @param {Set<number>} sites */
export function runnerMetadata(tool, sources, sites) {
  const { ts } = tool;
  for (const id of tool.names) {
    const call = id.parent;
    if (!ts.isCallExpression(call) || call.expression !== id) continue;
    if (id.text === "assertContains") {
      const assertion = boundConstant(tool, id)?.initializer;
      const [file, text] = call.arguments;
      if (!assertion || !ts.isArrowFunction(assertion) || !file || !text || call.arguments.length !== 2 ||
          !ts.isStringLiteral(file) || !ts.isStringLiteral(text) || !ts.isExpressionStatement(call.parent) ||
          call.parent.parent !== tool.file || !sources.trackedFiles.has(file.text)) continue;
      // A mixed JavaScript argument list cannot be a JSON array. Bind it
      // to the real Cargo command and to the checked search in the runner.
      if (text.text === '["package", "-p", pkg.name, "--no-verify", "--locked"]' &&
          sources.readText(file.text).includes(text.text) &&
          ts.isBlock(assertion.body) && assertion.body.statements.length === 2 &&
          assertion.body.statements[1]?.getText() === 'if (!sourcePaths.some((sourcePath) => readSearchableSource(sourcePath).includes(needle))) {\n    fail(`${sourcePaths.join(" or ")} does not contain ${needle}`);\n  }') sites.add(text.getStart());
    }
  }
}

/** @param {Tool} tool @param {Sources} sources @param {Call} parse */
export function runnerRead(tool, sources, parse) {
  const { ts } = tool;
  const read = parse.arguments[0];
  if (!read || !ts.isCallExpression(read) || parse.arguments.length !== 1 || read.arguments.length !== 1) return false;
  const path = read.arguments[0];
  if (!path || !ts.isStringLiteral(path) || !sources.trackedFiles.has(path.text)) return false;
  if (path.text === ".github/release-readiness.json" && ts.isPropertyAccessExpression(read.expression) &&
      read.expression.name.text === "readText") {
    const init = boundConstant(tool, read.expression.expression)?.initializer;
    return init?.getText().replace(/\s+/gu, "") === "createReleaseReadinessContext({scriptUrl:import.meta.url,requireTrackedFiles:true,})";
  }
  if (path.text !== "conformance/upstream/tests.json") return false;
  return upstreamReader(tool, read);
}

/** @param {Tool} tool @param {Call} read */
function upstreamReader(tool, read) {
  const { ts } = tool;
  const helper = declaration(tool, read.expression);
  if (!helper || !ts.isFunctionDeclaration(helper) || helper.parent !== tool.file ||
      helper.parameters[0]?.getText() !== "path" || helper.parameters.length !== 1 || helper.body?.statements.length !== 1) return false;
  const statement = helper.body.statements[0];
  const load = statement && ts.isReturnStatement(statement) && statement.expression;
  if (!load || !ts.isCallExpression(load) || !importedFunction(tool, load.expression, "node:fs", "readFileSync") ||
      load.getText() !== 'readFileSync(resolve(root, path), "utf8")') return false;
  const resolve = load.arguments[0];
  return resolve && ts.isCallExpression(resolve) && importedFunction(tool, resolve.expression, "node:path", "resolve") &&
    !!resolve.arguments[0] && checkoutRoot(tool, resolve.arguments[0]);
}

/** @param {Tool} tool @param {Call} parse @param {Node | undefined} read */
function inventoryPath(tool, parse, read) {
  const { ts } = tool;
  if (!read || !ts.isCallExpression(read) || parse.arguments.length !== 1 || read.arguments.length !== 2 ||
      !importedFunction(tool, read.expression, "node:fs", "readFileSync") || read.arguments[1]?.getText() !== '"utf8"' ||
      !read.arguments[0]) return;
  const resolve = boundConstant(tool, read.arguments[0])?.initializer ?? read.arguments[0];
  if (!ts.isCallExpression(resolve) || resolve.arguments.length !== 2 ||
      !importedFunction(tool, resolve.expression, "node:path", "resolve")) return;
  return resolve;
}

// Cargo accepts TOML assignments after --config. Quoting the result of
// node:path.join here encodes one filesystem path, never a message. Since the
// lexer reports a template as one site, account for every interpolation.
/** @param {Tool} tool @param {Set<number>} sites */
export function cargoPathQuotes(tool, sites) {
  const { ts } = tool;
  if (tool.strings.filter(s => /^(?:node:)?path(?:\/(?:posix|win32))?$/u.test(s.text)).length !== 1 ||
      tool.names.some(id => ["getBuiltinModule", "arguments", "require"].includes(id.text))) return;
  for (const id of tool.names) {
    if (id.text !== "JSON") continue;
    const quote = methodCall(ts, id.parent, "stringify");
    if (!quote || quote.arguments.length !== 1 || !ts.isTemplateSpan(quote.parent)) continue;
    const template = quote.parent.parent;
    if (ts.isTemplateExpression(template) && cargoAssignment(ts, template) &&
        joinedPath(tool, quote.arguments[0]) && patchArguments(tool, template)) sites.add(template.getStart());
  }
}

/** @param {TS} ts @param {import("typescript-compiler-api").TemplateExpression} template */
function cargoAssignment(ts, template) {
  const [key, path] = template.templateSpans;
  if (!key || !path || template.templateSpans.length !== 2 || template.head.text !== "patch.crates-io.'" ||
      key.literal.text !== "'.path=" || path.literal.text !== "") return false;
  const name = key.expression;
  return ts.isPropertyAccessExpression(name) && ts.isIdentifier(name.expression) &&
    name.expression.text !== "JSON" && name.name.text === "name" && !name.questionDotToken;
}

/** @param {Tool} tool @param {Node | undefined} argument */
function joinedPath(tool, argument) {
  const { ts, checker } = tool;
  if (!argument || !ts.isIdentifier(argument)) return false;
  const declaration = checker.getSymbolAtLocation(argument)?.valueDeclaration;
  const init = declaration && constant(ts, declaration)?.initializer;
  if (!init || !ts.isCallExpression(init) || !ts.isPropertyAccessExpression(init.expression) ||
      methodCall(ts, init.expression, "join") !== init) return false;
  const path = init.expression.expression;
  return ts.isIdentifier(path) && importedFunction(tool, path, "node:path", "default") &&
    tool.references(path)?.every(ref => ts.isImportClause(ref.parent) ||
      ts.isPropertyAccessExpression(ref.parent) && ref.parent.expression === ref &&
      ts.isCallExpression(ref.parent.parent) && (ref.parent.parent.expression === ref.parent ||
        ref.parent.name.text === "sep" && ref.parent.parent.arguments[0] === ref.parent &&
        methodCall(ts, ref.parent.parent.expression, "split") === ref.parent.parent));
}

/** @param {Tool} tool @param {import("typescript-compiler-api").TemplateExpression} template */
function patchArguments(tool, template) {
  const { ts, checker } = tool;
  const push = template.parent;
  if (!ts.isCallExpression(push) || !ts.isPropertyAccessExpression(push.expression) ||
      methodCall(ts, push.expression, "push") !== push || push.arguments.length !== 2 || push.arguments[1] !== template) return false;
  const flag = push.arguments[0];
  const args = push.expression.expression;
  if (!flag || !ts.isStringLiteral(flag) || flag.text !== "--config" || !ts.isIdentifier(args)) return false;
  const binding = checker.getSymbolAtLocation(args)?.valueDeclaration;
  const declaration = binding && constant(ts, binding);
  const init = declaration?.initializer;
  return !!init && ts.isArrayLiteralExpression(init) && !init.elements.length &&
    patchUses(tool, args, declaration.name);
}

// A private function may return its argv to a single, direct caller.
/** @param {Tool} tool @param {import("typescript-compiler-api").ReturnStatement} use @returns {boolean} */
function returnedPatch(tool, use) {
  const { ts } = tool;
  const fn = use.parent.parent;
  if (!ts.isFunctionDeclaration(fn) || !fn.name || fn.modifiers?.length || fn.asteriskToken) return false;
  const refs = tool.references(fn.name)?.filter(id => id !== fn.name);
  const call = refs?.[0]?.parent;
  if (refs?.length !== 1 || !call || !ts.isCallExpression(call) || boundHelper(tool, call) !== fn) return false;
  const result = constant(ts, call.parent);
  return !!result && ts.isIdentifier(result.name) && patchUses(tool, result.name, result.name, false);
}

/** @param {Tool} tool @param {Identifier} args @param {Node} name @returns {boolean} */
function patchUses(tool, args, name, forward = true) {
  const { ts } = tool;
  let used = false;
  for (const ref of tool.references(args) ?? []) {
    if (ref === name || ref === args) continue;
    const use = ref.parent;
    if (ts.isPropertyAccessExpression(use) && use.name.text === "length") continue;
    if (forward && ts.isReturnStatement(use) && returnedPatch(tool, use)) { used = true; continue; }
    if (!ts.isSpreadElement(use) || !ts.isArrayLiteralExpression(use.parent)) return false;
    const command = use.parent.elements[0];
    if (!command || !ts.isStringLiteral(command) || !["fetch", "check", "metadata", "test", "build", "update"].includes(command.text)) return false;
    if (!cargoCommand(tool, use.parent)) return false;
    used = true;
  }
  return used;
}

/** @param {Tool} tool @param {import("typescript-compiler-api").ArrayLiteralExpression} list */
function cargoCommand(tool, list) {
  const { ts } = tool;
  if (ts.isCallExpression(list.parent)) return cargoInvocation(tool, list);
  const binding = constant(ts, list.parent);
  if (!binding || !ts.isIdentifier(binding.name)) return false;
  let invoked = false;
  for (const ref of tool.references(binding.name) ?? []) {
    if (ref === binding.name) continue;
    const push = methodCall(ts, ref.parent, "push");
    const flag = push?.arguments[0];
    if (push?.arguments.length === 1 && flag && ts.isStringLiteral(flag) && flag.text === "--locked") continue;
    if (!cargoInvocation(tool, ref)) return false;
    invoked = true;
  }
  return invoked;
}

/** @param {Tool} tool @param {Node} args */
function cargoInvocation(tool, args) {
  const { ts } = tool;
  const call = args.parent;
  if (!ts.isCallExpression(call) || call.arguments[1] !== args || !ts.isIdentifier(call.expression)) return false;
  const command = call.arguments[0];
  if (!command || !ts.isStringLiteral(command) || command.text !== "cargo") return false;
  if (importedFunction(tool, call.expression, "node:child_process", "spawnSync")) return true;
  const wrapper = boundHelper(tool, call);
  if (!wrapper) return cargoCapture(tool, call);
  const executable = forwardedParameter(tool, wrapper.parameters[0]);
  const argv = forwardedParameter(tool, wrapper.parameters[1]);
  const spawn = executable?.parent;
  return !!spawn && ts.isCallExpression(spawn) && spawn.arguments[0] === executable && !!argv &&
    spawn.arguments[1] === argv && importedFunction(tool, spawn.expression, "node:child_process", "spawnSync");
}

/** @param {Tool} tool @param {import("typescript-compiler-api").ParameterDeclaration | undefined} parameter */
function forwardedParameter(tool, parameter) {
  if (!parameter || parameter.initializer || parameter.dotDotDotToken || !tool.ts.isIdentifier(parameter.name)) return;
  const uses = tool.references(parameter.name)?.filter(ref => ref !== parameter.name);
  if (uses?.length === 1) return uses[0];
}

/** @param {Tool} tool @param {Identifier} ref */
function invalidFileMessage({ ts }, ref) {
  const span = ref.parent;
  if (!ts.isTemplateSpan(span) || span.expression !== ref || span.literal.text !== " is not valid JSON") return false;
  const text = span.parent;
  return text.templateSpans.length === 1 && !text.head.text && ts.isCallExpression(text.parent) &&
    text.parent.expression.getText() === "fail" && text.parent.arguments[0] === text;
}

// A search string is an observation only when it reaches the tracked-file
// comparison directly. An identically named function can be an arbitrary sink.
/** @param {Tool} tool */
function assertionBindings(tool) {
  const { ts, checker } = tool;
  const declarations = tool.file.statements.flatMap(s => ts.isVariableStatement(s) && !s.modifiers?.length &&
    (s.declarationList.flags & ts.NodeFlags.Const) ? [...s.declarationList.declarations] : []);
  /** @param {string} name */
  const local = name => declarations.find(d => ts.isIdentifier(d.name) && d.name.text === name);
  const [read, root, fail] = ["readText", "root", "fail"].map(name => local(name)?.initializer);
  if (read?.getText() !== '(path) => readFileSync(resolve(root, path), "utf8")' ||
      root?.getText() !== 'resolve(fileURLToPath(new URL("..", import.meta.url)))' ||
      fail?.getText() !== '(message) => {\n  console.error(`release readiness check failed: ${message}`);\n  process.exit(1);\n}') return;
  const imports = new Map([["readFileSync", "node:fs"], ["resolve", "node:path"], ["fileURLToPath", "node:url"]]);
  for (const [name, module] of imports) {
    const scope = name === "readFileSync" ? read : root;
    const id = tool.names.find(id => id.text === name && scope.pos <= id.pos && id.end <= scope.end);
    if (!id || !importedFunction(tool, id, module, name)) return;
  }
  if (tool.names.some(id => ["console", "process", "URL"].includes(id.text) && checker.getSymbolAtLocation(id))) return;
  return local;
}
/** @param {Tool} tool @param {Sources} sources @param {Set<number>} sites */
export function localAssertions(tool, sources, sites) {
  const { ts, checker } = tool;
  const local = assertionBindings(tool);
  if (!local) return;
  const patterns = new Map([
    ["assertContains", '(path, needle) => {\n  const text = readText(path);\n  if (!text.includes(needle)) {\n    fail(`${path} does not contain ${needle}`);\n  }\n}'],
    ["assertNotContains", '(path, needle) => {\n  const text = readText(path);\n  if (text.includes(needle)) {\n    fail(`${path} must not contain ${needle}`);\n  }\n}'],
  ]);
  for (const statement of tool.file.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const { expression: call } = statement, { expression: id } = call;
    if (!ts.isIdentifier(id) || !patterns.has(id.text) || call.questionDotToken || call.arguments.length !== 2) continue;
    const [path, pattern] = call.arguments;
    const binding = local(id.text);
    if (!binding || checker.getSymbolAtLocation(id)?.valueDeclaration !== binding ||
        binding.initializer?.getText() !== patterns.get(id.text) || !path || !pattern ||
        !ts.isStringLiteral(path) || !ts.isStringLiteral(pattern) || !sources.trackedFiles.has(path.text)) continue;
    if (sources.readText(path.text).includes(pattern.text) === (id.text === "assertContains")) sites.add(pattern.getStart());
  }
}
