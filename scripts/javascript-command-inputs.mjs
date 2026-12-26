// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { boundConstant, checkoutRoot } from "./javascript-fixtures.mjs";
import { boundHelper, managedRunnerImport } from "./javascript-module-scope.mjs";
import { methodCall } from "./javascript-source-slots.mjs";
import { importedFunction, parseTool } from "./typescript-compiler.mjs";
import { MAX_DEPTH, MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";

/** @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 * @typedef {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} Tool
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: (path:string) => string}>} Sources
 */

/** @param {Tool} tool @param {Node} expr */
function rootPath(tool, expr) {
  const { ts } = tool;
  if (checkoutRoot(tool, expr)) return true;
  const value = boundConstant(tool, expr)?.initializer;
  if (!value || !ts.isCallExpression(value) || !importedFunction(tool, value.expression, "node:path", "resolve") ||
      value.arguments.length !== 1) return false;
  const path = value.arguments[0];
  return !!path && ts.isCallExpression(path) && importedFunction(tool, path.expression, "node:url", "fileURLToPath") &&
    path.arguments.length === 1 && path.arguments[0]?.getText() === 'new URL("..", import.meta.url)';
}

/** @param {Tool} tool @param {Node} node @param {string} path */
function fixedPath(tool, node, path) {
  const { ts } = tool;
  const value = boundConstant(tool, node)?.initializer ?? node;
  if (ts.isStringLiteral(value)) return value.text;
  if (ts.isCallExpression(value) && importedFunction(tool, value.expression, "node:path", "resolve") &&
      value.arguments.length === 2 && value.arguments[0] && rootPath(tool, value.arguments[0])) {
    const relative = value.arguments[1];
    if (relative && ts.isStringLiteral(relative) && posix.normalize(relative.text) === relative.text) return relative.text;
  }
  return relativeUrl(tool, value, path);
}

/** @param {Tool} tool @param {Node} value @param {string} path */
function relativeUrl(tool, value, path) {
  const { ts } = tool;
  if (ts.isCallExpression(value) && importedFunction(tool, value.expression, "node:url", "fileURLToPath") &&
      value.arguments.length === 1 && value.arguments[0]) value = value.arguments[0];
  if (!ts.isNewExpression(value) || value.expression.getText() !== "URL" ||
      value.arguments?.length !== 2 || value.arguments[1]?.getText() !== "import.meta.url") return;
  const file = value.arguments[0];
  if (file && ts.isStringLiteral(file) && /^\.\.?\/[\w./-]+$/u.test(file.text)) {
    return posix.join(posix.dirname(path), file.text);
  }
}

/** @param {Tool} tool @param {Node} expr */
function fsReader(tool, expr) {
  const { ts } = tool;
  if (importedFunction(tool, expr, "node:fs", "readFileSync")) return true;
  if (!ts.isPropertyAccessExpression(expr) || !ts.isIdentifier(expr.expression) ||
      expr.name.text !== "readFileSync" || !importedFunction(tool, expr.expression, "node:fs", "default")) return false;
  return tool.references(expr.expression)?.every(id => ts.isImportClause(id.parent) ||
    ts.isPropertyAccessExpression(id.parent) && id.parent.expression === id &&
    ts.isCallExpression(id.parent.parent) && id.parent.parent.expression === id.parent);
}

/** @param {Tool} tool @param {Call} call @param {string} path */
function readPath(tool, call, path) {
  const { ts } = tool;
  const arg = call.arguments[0];
  if (!arg || call.questionDotToken || tool.names.some(id => id.text === "URL" && tool.checker.getSymbolAtLocation(id))) return;
  if (call.arguments.length === 2 && call.arguments[1]?.getText() === '"utf8"' && fsReader(tool, call.expression)) {
    return fixedPath(tool, arg, path);
  }
  if (call.arguments.length !== 1 || !ts.isStringLiteral(arg)) return;
  const helper = boundConstant(tool, call.expression)?.initializer;
  if (!helper || !ts.isArrowFunction(helper) || !ts.isCallExpression(helper.body) ||
      helper.getText() !== '(path) => readFileSync(resolve(root, path), "utf8")' ||
      !fsReader(tool, helper.body.expression)) return;
  const resolve = helper.body.arguments[0];
  if (resolve && ts.isCallExpression(resolve) && resolve.arguments[0] && rootPath(tool, resolve.arguments[0]) &&
      importedFunction(tool, resolve.expression, "node:path", "resolve")) return arg.text;
}

/** @param {unknown} data @returns {data is Record<string,unknown>} */
function record(data) {
  return !!data && typeof data === "object" && !Array.isArray(data);
}

// These are checkout policy documents consumed by private release tooling.
// Both the fixed path and the shape observed by the tool need to agree.
/** @param {Sources} sources @param {string} file */
function policyFile(sources, file) {
  if (!sources.trackedFiles.has(file) || !file.endsWith(".json")) return false;
  const text = sources.readText(file);
  if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return false;
  try {
    /** @type {unknown} */
    const data = JSON.parse(text);
    if (!record(data)) return false;
    if (file === ".github/renovate.json") {
      return data.$schema === "https://docs.renovatebot.com/renovate-schema.json" && Array.isArray(data.extends);
    }
    if (file === "scripts/sibling-source-provenance.json") {
      return typeof data.schema === "string" && data.schema.endsWith(".sibling_source_provenance.v1") &&
        Array.isArray(data.repositories) && data.repositories.length > 0;
    }
    if (/^scripts\/release-readiness\/dependencies(?:_fuzz)?\.json$/u.test(file)) {
      return Array.isArray(data.metadataArgs) && data.metadataArgs[0] === "metadata" &&
        data.metadataArgs.includes("--locked") && Array.isArray(data.packages);
    }
    return versionedPolicy(file, data);
  } catch {
    return false;
  }
}

/** @param {string} file @param {Record<string, unknown>} data */
function versionedPolicy(file, data) {
  if (data.schema_version !== 1) return false;
  if (file === "vectors/manifest.json") return data.hash_algorithm === "sha256" && Array.isArray(data.vectors);
  if (file === "crates/proto/proto-source-lock.json") return Array.isArray(data.sources);
  if (file === "crates/proto/baselines/manifest.json") {
    return typeof data.baseline === "string" && data.baseline.endsWith(".binpb") &&
      typeof data.sha256 === "string" && /^[a-f0-9]{64}$/u.test(data.sha256);
  }
  return /^conformance\/features\/[\w-]+-package-policy-v1\.json$/u.test(file) &&
    typeof data.policy_id === "string" && data.policy_id.endsWith(".package-policy.v1") &&
    Array.isArray(data.authorized_public_packages) && Array.isArray(data.workspace_packages);
}

/** @param {Tool} tool @param {Node} expr */
function privateFunction(tool, expr) {
  const { ts } = tool;
  if (!ts.isIdentifier(expr)) return;
  const binding = tool.checker.getSymbolAtLocation(expr)?.valueDeclaration;
  if (binding && ts.isFunctionDeclaration(binding) && binding.parent === tool.file &&
      !binding.modifiers?.length && !binding.asteriskToken && binding.name &&
      tool.references(binding.name)?.every(id => id === binding.name ||
        ts.isCallExpression(id.parent) && id.parent.expression === id)) return binding;
  const decl = boundConstant(tool, expr);
  if (!decl?.initializer || !ts.isArrowFunction(decl.initializer) ||
      !ts.isVariableStatement(decl.parent.parent) || decl.parent.parent.modifiers?.length ||
      decl.parent.parent.parent !== tool.file) return;
  return decl.initializer;
}

/** @param {Tool} tool @param {Node} options */
function captureOptions({ ts }, options) {
  if (!ts.isObjectLiteralExpression(options)) return false;
  const fields = new Set();
  for (const item of options.properties) {
    if (ts.isShorthandPropertyAssignment(item) && ["cwd", "env"].includes(item.getText())) continue;
    if (!ts.isPropertyAssignment(item) || fields.has(item.name.getText())) return false;
    const key = item.name.getText();
    fields.add(key);
    const value = item.initializer.getText();
    if (key === "cwd" && ["root", "repoRoot"].includes(value)) continue;
    if (key === "encoding" && value === '"utf8"') continue;
    if (key === "env" && value === "options.env ?? process.env") continue;
    if (key === "maxBuffer" && /^(?:MAX_CARGO_METADATA_BYTES|(?:16|32) \* 1024 \* 1024)$/u.test(value)) continue;
    if (key === "stdio" && ['["ignore", "pipe", "pipe"]', '["ignore", "pipe", "ignore"]',
      'options.capture ? "pipe" : "inherit"', 'options.capture === false ? "inherit" : ["ignore", "pipe", "pipe"]',
      '["ignore", stdout ?? (capture ? "pipe" : "inherit"), "inherit"]'].includes(value)) continue;
    return false;
  }
  return fields.has("encoding");
}

/** @param {Tool} tool @param {Call} call @param {boolean} result */
function cargoCommand(tool, call, result) {
  const { ts } = tool;
  if (call.questionDotToken || call.arguments[0]?.getText() !== '"cargo"') return false;
  const args = call.arguments[1];
  if (!args || !ts.isArrayLiteralExpression(args) || args.elements[0]?.getText() !== '"metadata"') return false;
  const flags = args.elements.map(el => el.getText()).join(",");
  if (![
    '"metadata","--locked","--format-version","1","--no-deps"',
    '"metadata","--locked","--format-version","1"',
    '"metadata","--locked","--offline","--format-version","1"',
    '"metadata","--format-version","1","--no-deps"',
    '"metadata","--no-deps","--format-version","1","--locked"',
    '"metadata","--locked","--all-features","--format-version","1","--manifest-path",manifest',
  ].includes(flags)) return false;
  const opts = call.arguments[2];
  if (!opts) return false;
  if (importedFunction(tool, call.expression, "node:child_process", "spawnSync")) {
    return result && call.arguments.length === 3 && captureOptions(tool, opts);
  }
  return wrapperOptions(ts, call, opts) && capturedResult(tool, call, result);
}

/** @param {Tool["ts"]} ts @param {Call} call @param {Node} opts */
function wrapperOptions(ts, call, opts) {
  if (!ts.isObjectLiteralExpression(opts)) return opts.getText() === "process.cwd()" && call.arguments.length === 4 &&
    call.arguments[3]?.getText() === '"cargo-metadata"';
  return call.arguments.length === 3 && opts.properties.length === 1 &&
    ['capture: true', 'reason: "Cargo rejected the locked workspace metadata"'].includes(opts.properties[0]?.getText() ?? "");
}

/** @param {Tool} tool @param {Call} call @param {boolean} result */
function capturedResult(tool, call, result) {
  const { ts } = tool;
  const wrapper = privateFunction(tool, call.expression);
  if (!wrapper?.body || !ts.isBlock(wrapper.body) || wrapper.body.statements.length !== 3) return false;
  const [first, guard, last] = wrapper.body.statements;
  if (!first || !ts.isVariableStatement(first) || first.declarationList.declarations.length !== 1 ||
      !(first.declarationList.flags & ts.NodeFlags.Const) || !guard || !ts.isIfStatement(guard) ||
      guard.elseStatement || !last || !ts.isReturnStatement(last)) return false;
  return forwardsSpawn(tool, first, wrapper.parameters) && checkedReturn(ts, guard, last, result);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").VariableStatement} first
 * @param {readonly import("typescript-compiler-api").ParameterDeclaration[]} parameters */
function forwardsSpawn(tool, first, parameters) {
  const { ts } = tool;
  const declaration = first.declarationList.declarations[0];
  const spawn = declaration?.initializer;
  if (!declaration || !ts.isIdentifier(declaration.name) || declaration.name.text !== "result" ||
      !spawn || !ts.isCallExpression(spawn) || spawn.arguments.length !== 3 ||
      !importedFunction(tool, spawn.expression, "node:child_process", "spawnSync") ||
      !spawn.arguments[2] || !captureOptions(tool, spawn.arguments[2])) return false;
  const forwarded = parameters.slice(0, 2).every((param, i) => ts.isIdentifier(param.name) &&
    !param.initializer && !param.dotDotDotToken && spawn.arguments[i]?.getText() === param.name.getText());
  return forwarded && parameters.length >= 2;
}

/** @param {Tool["ts"]} ts @param {import("typescript-compiler-api").IfStatement} guard
 * @param {import("typescript-compiler-api").ReturnStatement} last @param {boolean} result */
function checkedReturn(ts, guard, last, result) {
  // Only the original captured stream can flow to the reader. Even a change
  // on a nominal error branch can replace stdout before a fallthrough.
  const body = guard.thenStatement;
  const failure = ts.isBlock(body) ? body.statements.map(s => s.getText()).join(" ") : body.getText();
  const condition = guard.expression.getText();
  if (result) return condition === "result.error" && failure === "throw result.error;" && last.getText() === "return result;";
  if (condition === "result.status !== 0") return failure === 'throw new Error(`${command} ${args[0]} failed`);' &&
    last.getText() === "return result.stdout;";
  if (condition === 'result.status !== 0 || typeof result.stdout !== "string"') return failure === "fail(code);" &&
    last.getText() === "return result.stdout.trim();";
  return condition === "result.error !== undefined || result.status !== 0" &&
    failure.replace(/\s+/gu, " ") === 'if (options.capture !== false) { process.stdout.write(result.stdout ?? ""); process.stderr.write(result.stderr ?? ""); } fail(options.reason ?? `${command} failed`);' &&
    last.getText() === 'return result.stdout ?? "";';
}

/** @param {Tool} tool @param {Node} input */
function commandResult(tool, input) {
  const { ts } = tool;
  const access = ts.isPropertyAccessExpression(input) && !input.questionDotToken && input.name.text === "stdout";
  const id = access ? input.expression : input;
  const binding = boundConstant(tool, id);
  const value = binding?.initializer ?? id;
  if (!ts.isCallExpression(value) || !cargoCommand(tool, value, access)) return false;
  if (!binding) return true;
  if (!ts.isIdentifier(id)) return false;
  return tool.references(id)?.every(ref => {
    if (ref === id || ref === binding.name) return true;
    const prop = ref.parent;
    if (!access || !ts.isPropertyAccessExpression(prop) || prop.expression !== ref ||
        !["status", "stderr", "error"].includes(prop.name.text)) return false;
    const use = prop.parent;
    return (ts.isBinaryExpression(use) && ["!==", "??"].includes(use.operatorToken.getText())) ||
      (ts.isCallExpression(use) && use.expression.getText() === "process.stderr.write") ||
      (ts.isIfStatement(use) && use.expression === prop) || ts.isThrowStatement(use);
  });
}

// A shared CLI error translator may see multiple private inputs. Reject
// its entire role on a third input or an escaping reference to the helper.
/** @param {Tool} tool @param {Call} call @param {Sources} sources @param {string} path */
function translatedRead(tool, call, sources, path) {
  const { ts } = tool;
  const param = call.arguments[0];
  if (!param || !ts.isIdentifier(param)) return false;
  const value = tool.checker.getSymbolAtLocation(param)?.valueDeclaration;
  if (!value || !ts.isParameter(value) || !ts.isArrowFunction(value.parent) ||
      value.parent.parameters[0] !== value || value.initializer || value.dotDotDotToken ||
      tool.references(param)?.length !== 2 || !ts.isReturnStatement(call.parent)) return false;
  const decl = value.parent.parent;
  if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) ||
      privateFunction(tool, decl.name) !== value.parent) return false;
  const refs = tool.references(decl.name)?.filter(id => id !== decl.name);
  return refs?.length === 2 && refs.every(id => {
    const use = id.parent;
    if (!ts.isCallExpression(use) || use.expression !== id || use.arguments.length !== 2 ||
        !use.arguments[0] || !ts.isCallExpression(use.arguments[0]) || !use.arguments[1] ||
        !ts.isStringLiteral(use.arguments[1])) return false;
    const file = readPath(tool, use.arguments[0], path);
    return file ? policyFile(sources, file) : commandResult(tool, use.arguments[0]);
  });
}

/** @param {Tool} tool @param {Call} call @param {Sources} sources @param {string} path */
function policyRead(tool, call, sources, path) {
  const { ts } = tool;
  const read = call.arguments[0];
  if (!read || call.arguments.length !== 1) return false;
  if (commandResult(tool, read)) return true;
  if (!ts.isCallExpression(read)) return translatedRead(tool, call, sources, path);
  const file = readPath(tool, read, path);
  if (!file || !policyFile(sources, file)) return false;
  if (file.startsWith("scripts/release-readiness/")) {
    const parent = call.parent;
    return ts.isCallExpression(parent) && parent.expression.getText() === "context.assertCargoMetadataPolicy" &&
      parent.arguments.length === 1 && ts.isExpressionStatement(parent.parent) && parent.parent.parent === tool.file &&
      managedRunnerImport(tool, true);
  }
  return ts.isVariableDeclaration(call.parent) || ts.isBinaryExpression(call.parent) && call.parent.right === call &&
    call.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
    ts.isPropertyAccessExpression(call.parent) && call.parent.name.text === "authorized_public_packages" &&
      ts.isVariableDeclaration(call.parent.parent);
}

/** @param {Tool} tool @param {Set<number>} sites */
function boundaryDiagnostics(tool, sites) {
  const { ts } = tool;
  const failures = tool.names.find(id => id.text === "failures" && boundConstant(tool, id)?.name === id);
  if (!failures || boundConstant(tool, failures)?.initializer?.getText() !== "[]") return;
  const uses = tool.references(failures);
  if (!uses?.some(id => ts.isForOfStatement(id.parent) && id.parent.expression === id &&
      id.parent.statement.getText() === '{\n    console.error(`- ${failure}`);\n  }')) return;
  if (!uses.every(ref => ref === failures || ts.isForOfStatement(ref.parent) ||
      ts.isPropertyAccessExpression(ref.parent) && ref.parent.expression === ref &&
        (ref.parent.name.text === "length" || methodCall(ts, ref.parent, "push")))) return;
  for (const ref of uses) {
    const push = methodCall(ts, ref.parent, "push");
    if (!push || push.arguments.length !== 1) continue;
    const msg = push.arguments[0];
    if (!msg || !ts.isTemplateExpression(msg) || msg.templateSpans.length !== 2 || msg.head.text ||
        ![": missing required proto-first marker ", ": forbidden proto-first boundary text ",
          ": direct JSON boundary call "].includes(msg.templateSpans[0]?.literal.text ?? "") ||
        msg.templateSpans[0]?.expression.getText() !== "path" || msg.templateSpans[1]?.literal.text ||
        msg.templateSpans[1]?.expression.getText() !== "JSON.stringify(needle)") continue;
    const conditional = push.parent.parent.parent;
    if (ts.isIfStatement(conditional) &&
        ["!read(path).includes(needle)", "read(path).includes(needle)", "checkedSource.includes(needle)"]
          .includes(conditional.expression.getText())) sites.add(msg.getStart());
  }
}

/** @param {Tool} tool @param {Sources} sources @param {Set<number>} sites */
function trackedText(tool, sources, sites) {
  const { ts } = tool;
  for (const needle of tool.strings) {
    if (!needle.text.startsWith('"') || !ts.isCallExpression(needle.parent)) continue;
    const call = needle.parent;
    const path = call.arguments[0];
    if (!path || !ts.isStringLiteral(path) || call.arguments[1] !== needle || call.arguments.length !== 3 ||
        !policyFile(sources, path.text) || !sources.readText(path.text).includes(needle.text)) continue;
    const helper = boundHelper(tool, call);
    if (!helper?.body || helper.body.statements.length !== 2 ||
        helper.body.statements[1]?.getText() !== 'if (!text.includes(requiredText)) {\n    recordFailure(`${path}: missing ${reason}`);\n  }') continue;
    if (repositoryLoader(tool, helper.body.statements[0])) sites.add(needle.getStart());
  }
}

/** @param {Tool} tool @param {Node | undefined} declaration */
function repositoryLoader(tool, declaration) {
  const { ts } = tool;
  if (!declaration || !ts.isVariableStatement(declaration) || declaration.getText() !== "const text = readRepoFile(path);") return false;
  const load = declaration.declarationList.declarations[0]?.initializer;
  if (!load || !ts.isCallExpression(load)) return false;
  const read = boundHelper(tool, load)?.body?.statements[0];
  if (!read || !ts.isReturnStatement(read) || !read.expression || !ts.isCallExpression(read.expression) ||
      !fsReader(tool, read.expression.expression) ||
      read.expression.getText() !== 'readFileSync(resolve(repoRoot, path), "utf8")') return false;
  const resolve = read.expression.arguments[0];
  return resolve && ts.isCallExpression(resolve) && resolve.arguments[0] && rootPath(tool, resolve.arguments[0]) &&
      importedFunction(tool, resolve.expression, "node:path", "resolve");
}

/** @param {Tool} tool @param {Sources} sources @param {string} path @param {Set<number>} sites */
export function commandInputs(tool, sources, path, sites) {
  if (!/^scripts\/[\w-]+\.mjs$/u.test(path)) return;
  for (const id of tool.names) {
    if (id.text !== "JSON") continue;
    const parse = methodCall(tool.ts, id.parent, "parse");
    if (parse && policyRead(tool, parse, sources, path)) sites.add(id.getStart());
  }
  boundaryDiagnostics(tool, sites);
  if (managedRunnerImport(tool, true)) trackedText(tool, sources, sites);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").Identifier} ref */
function contextMethod({ ts }, ref) {
  const member = ref.parent;
  return ts.isPropertyAccessExpression(member) && member.expression === ref &&
    /^(?:assert[A-Z]\w*|requireTracked|runCommands|fail|loadTrackedFiles)$/u.test(member.name.text) &&
    !!methodCall(ts, member, member.name.text);
}

/** @param {Tool} tool @param {string} name */
function contextHelper(tool, name) {
  const { ts } = tool;
  const fn = tool.file.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === name);
  if (!fn || !ts.isFunctionDeclaration(fn) || !fn.name || !fn.body || fn.modifiers?.length !== 1 ||
      fn.modifiers[0]?.kind !== ts.SyntaxKind.ExportKeyword || fn.parameters.length !== 1 ||
      tool.names.some(id => id.text === "arguments")) return;
  const param = fn.parameters[0];
  if (!param || !ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken) return;
  const uses = tool.references(param.name)?.filter(id => id !== param.name);
  if (!uses?.length) return;
  return { fn, uses };
}

/** @param {Tool} root @param {import("typescript-compiler-api").Identifier} use */
function policyImport(root, use) {
  const { ts } = root;
  const call = use.parent;
  if (!ts.isCallExpression(call) || call.arguments.length !== 1 || call.arguments[0] !== use ||
      !ts.isIdentifier(call.expression) || !ts.isExpressionStatement(call.parent) ||
      call.parent.parent !== root.file || root.references(call.expression)?.length !== 2) return;
  const spec = root.checker.getSymbolAtLocation(call.expression)?.declarations?.[0];
  if (!spec || !ts.isImportSpecifier(spec) || spec.propertyName) return;
  const declaration = spec.parent.parent.parent;
  if (!ts.isImportDeclaration(declaration) || !ts.isStringLiteral(declaration.moduleSpecifier) ||
      !/^\.\/[\w/-]+\.mjs$/u.test(declaration.moduleSpecifier.text)) return;
  const target = posix.join("scripts", declaration.moduleSpecifier.text);
  return { name: call.expression.text, target };
}

/** @param {Tool} module @param {NonNullable<ReturnType<typeof contextHelper>>} entry
 * @param {boolean} delegate @param {Set<string>} approved */
function approvedContext(module, entry, delegate, approved) {
  const { ts } = module;
  for (const ref of entry.uses) {
    if (contextMethod(module, ref)) continue;
    const invoke = ref.parent;
    if (!delegate || !ts.isCallExpression(invoke) || invoke.arguments[0] !== ref ||
        invoke.arguments.length !== 1 || !ts.isIdentifier(invoke.expression) ||
        !ts.isExpressionStatement(invoke.parent) || invoke.parent.parent !== entry.fn.body) return false;
    const nested = contextHelper(module, invoke.expression.text);
    if (!nested || !nested.fn.name || module.references(nested.fn.name)?.length !== 2 ||
        module.checker.getSymbolAtLocation(invoke.expression)?.valueDeclaration !== nested.fn ||
        !nested.uses.every(id => contextMethod(module, id))) return false;
    approved.add(invoke.expression.text);
  }
  return true;
}

// A managed runner may split its policy into statically imported checks.
// Follow only a single direct handoff inside the helper. Every other use
// of the shared context must be a method invocation, including sibling
// policy checks that run before or after the delegated helper.
/** @param {Sources} sources @param {string} runner */
function runnerContext(sources, runner) {
  const root = parseTool(sources.readText(runner), MAX_DEPTH);
  if (!root || !managedRunnerImport(root, true) ||
      root.names.some(id => ["process", "globalThis", "eval"].includes(id.text) && root.checker.getSymbolAtLocation(id))) return;
  const context = root.names.find(id => boundConstant(root, id)?.name === id &&
    boundConstant(root, id)?.initializer?.getText().startsWith("createReleaseReadinessContext("));
  if (!context) return;
  return { root, context };
}

/** @param {string} runner @param {string} path @param {ReadonlyMap<string,string>} roles
 * @param {ReadonlyMap<string,ReadonlySet<string>>} edges */
function privatePolicy(runner, path, roles, edges) {
  if (roles.get(runner) !== "tool" || !edges.get(runner)?.has(path)) return false;
  for (const [caller, imports] of edges) {
    if (caller !== runner && roles.get(caller) !== "test" && imports.has(path)) return false;
  }
  return true;
}

/** @param {Tool} tool @param {Sources} sources @param {string} path @param {ReadonlyMap<string,string>} roles
 * @param {ReadonlyMap<string,ReadonlySet<string>> | undefined} edges */
export function delegatedPolicies(tool, sources, path, roles, edges) {
  const runner = "scripts/check_release_readiness.mjs";
  if (!edges || !privatePolicy(runner, path, roles, edges) ||
      !tool.names.some(id => id.text === "assertSwiftSourcePolicy" || id.text === "assertKotlinSourcePolicy")) return;
  const incoming = runnerContext(sources, runner);
  if (!incoming) return;
  const { root, context } = incoming;
  const approved = new Set();
  for (const use of root.references(context) ?? []) {
    if (use === context || contextMethod(root, use)) continue;
    const imported = policyImport(root, use);
    if (!imported) return;
    const { name, target } = imported;
    if (!edges.get(runner)?.has(target) || roles.get(target) !== "tool") return;
    const module = target === path ? tool : parseTool(sources.readText(target), MAX_DEPTH);
    if (!module) return;
    const entry = contextHelper(module, name);
    if (!entry || !entry.fn.name || module.references(entry.fn.name)?.length !== 1) return;
    if (!approvedContext(module, entry, target === path, approved)) return;
  }
  return approved.size ? approved : undefined;
}
