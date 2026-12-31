// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { importedFunction } from "./typescript-compiler.mjs";

/** @typedef {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} Tool
 * @typedef {import("typescript-compiler-api").Statement} Statement
 * @typedef {import("typescript-compiler-api").Expression} Expression */

// Both installed-package suites rely on the reviewed build roots, package
// selection, workflow and all potential test importers. Pin unfamiliar
// source types too. The independent generator checks still apply to data.
const graph = "412b0cfb67792025aefd0d46cc9b7bc30032ab398bef1a66c5ee62153dbf5be1";
const projections = "04a8785b75c3f7e4c7e577380955e33085d044f432b0c44f94f3203d317b0234";

/** @param {ReadonlySet<string>} files @param {(file:string)=>string} readText @param {ReadonlySet<string>} generated */
export function wheelSuite(files, readText, generated) {
  const workflow = ".github/workflows/python-package.yml";
  if (!files.has(workflow) || !files.has("packages/python/pyproject.toml")) return false;
  const outputs = [...generated].filter(file => file.endsWith(".py")).sort();
  if (outputs.some(file => !files.has(file)) ||
      createHash("sha256").update(outputs.join("\0")).digest("hex") !== projections) return false;
  return installedGraph(files, readText);
}

// Refreshing the package graph must not transfer a runtime observation
// between builds or between language bindings.
/** @param {"go"|"csharp"|"swift"} language @param {string} suite @param {string} observation */
export function dispatchFingerprint(language, suite, observation) {
  return createHash("sha256").update("identity/" + language + "-dispatch/v1\0")
    .update(suite).update("\0").update(observation).digest("hex");
}

/** @param {ReadonlySet<string>} files @param {(file:string)=>string} readText */
export function verifiedInstalledGraph(files, readText) {
  return installedGraph(files, readText) ? graph : undefined;
}

/** @param {ReadonlySet<string>} files @param {(file:string)=>string} readText */
export function installedGraph(files, readText) {
  const digest = createHash("sha256");
  for (const file of [...files].sort()) {
    if (/\.(?:md|binpb|pb|cbor|bin|der|jar|lock|hex|jwt|pem|sec1)$/u.test(file)) continue;
    const text = readText(file);
    if (Buffer.byteLength(text) > 8 * 1024 * 1024) return false;
    digest.update(file).update("\0").update(createHash("sha256").update(text).digest());
  }
  return digest.digest("hex") === graph;
}

// Dispatch observations must identify which reviewed suite produced them.
// Return the pinned identity only after the complete suite check succeeded.
/** @param {ReadonlySet<string>} files @param {(file:string)=>string} readText @param {ReadonlySet<string>} generated */
export function verifiedWheelGraph(files, readText, generated) {
  return wheelSuite(files, readText, generated) ? graph : undefined;
}

// The signed replay exercised these three suites (21, 7 and 7 cases, no
// skips). The initial digest covers their sorted, LF-joined pytest names
// including module and parameters. Keep the providers, command graph and
// consumers tied to that run independently of routine wheel-suite changes.
/** @param {ReadonlySet<string>} files @param {(file:string)=>string} readText */
export function signedWalletReplay(files, readText) {
  const workflow = ".github/workflows/python-package.yml";
  if (!files.has(workflow)) return false;
  const scripts = ["with_sdk_wallet_fixtures", "export_wallet_submission_fixtures", "export_wallet_presentation_records"]
    .map(name => "scripts/conformance/" + name + ".py");
  const tests = ["test_verifier", "test_presentation_record", "test_wallet_credential_request"]
    .map(name => "packages/python/tests/" + name + ".py");
  const providers = ["conformance/oidf-openid4vp-wallet-host/src/", "conformance/oidf-wallet-harness/src/",
    "crates/openid4vp-product-store/src/"];
  const required = [workflow, ".cargo/config.toml", "Cargo.toml", "Cargo.lock", ...scripts, ...tests];
  if (!required.every(path => files.has(path))) return false;
  const launch = [
    "        if: runner.os == 'Linux'", "        working-directory: identity", "        run: |",
    "          python " + scripts[0] + " python -m pytest " + tests.join(" "),
  ].join("\n");
  const source = readText(workflow).replaceAll(/ \\\n +/gu, " ");
  if (source.split(launch + "\n").length !== 2) return false;
  // Bind the receipt to the independently verified installed graph and
  // Cargo inputs. Lockfiles are otherwise outside the wheel-only graph.
  const digest = createHash("sha256").update("03edf6d6d2f28092fce20eafa64d623aeab05b350ec40c9c1e59cdfbd6f0b39a")
    .update("\0").update(graph).update("\0");
  for (const file of [...files].sort()) {
    const cargo = /(?:^|\/)Cargo\.(?:toml|lock)$/u.test(file);
    const provider = file.endsWith(".rs") && providers.some(root => file.startsWith(root));
    if (!cargo && !provider && !required.includes(file)) continue;
    digest.update(file).update("\0").update(createHash("sha256").update(readText(file)).digest());
  }
  return digest.digest("hex") === "971c5aa6132cee72f87585768476a1dbb645ef0f1661508833c8b2b9f458751c";
}

// An installed SDK and its Node exercises can share a repository. Check
// the reviewed production roots, packed file selection and callers before
// following static imports out of the actual test cases. Importing a helper
// does not give its implementation permission to encode messages.
/** @param {{trackedFiles: ReadonlySet<string>, readText: (file:string) => string, generated?:ReadonlySet<string>}} sources */
export function installedPackage(sources) {
  const { trackedFiles, readText, generated } = sources;
  if (!generated || !trackedFiles.has("packages/ts/package.json")) return false;
  const projected = [...generated].filter(f => /\.(?:ts|m?js)$/u.test(f)).sort();
  if (projected.some(p => !trackedFiles.has(p)) ||
      createHash("sha256").update(projected.join("\0")).digest("hex") !==
        "f735cd7ef924dc6f02471823652ba8db01fbbde7270f2cf078853ff813052eae") return false;
  return installedGraph(trackedFiles, readText);
}

/** @param {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} tool */
export function exerciseExports(tool) {
  const { ts } = tool;
  const sites = new Set();
  for (const statement of tool.file.statements) {
    if (!ts.isFunctionDeclaration(statement) && !ts.isVariableStatement(statement)) continue;
    if (ts.isVariableStatement(statement) && !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    const token = statement.modifiers?.find(m => m.kind === ts.SyntaxKind.ExportKeyword);
    if (token) sites.add(token.getStart(tool.file));
  }
  return sites;
}

/** @param {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} tool
 * @param {string} region */
export function snippetSites(tool, region) {
  const sites = new Set();
  const {ts, file} = tool;
  const start = "// docs:start " + region + "\n";
  const end = "// docs:end " + region + "\n";
  const from = file.text.indexOf(start);
  const to = file.text.indexOf(end);
  if (from < 0 || to <= from || from !== file.text.lastIndexOf(start) || to !== file.text.lastIndexOf(end)) return;
  if (!file.statements.some(node => ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "@reallyme/identity")) return;
  for (const item of file.statements) {
    if (!ts.isFunctionDeclaration(item) || !item.body || !item.name ||
        item.getStart(file) < from + start.length || item.end > to) continue;
    const token = item.modifiers?.find(m => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!token || item.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) continue;
    sites.add(token.getStart(file));
  }
  return sites;
}

// The compiler resolves erased type imports, too. A test must call a
// runtime binding before its use can demonstrate ownership of a helper.
/** @param {Tool} tool @param {Expression} node @param {string} path @param {string} name */
function runtimeImport(tool, node, path, name) {
  const { ts, checker } = tool;
  if (!importedFunction(tool, node, path, name)) return false;
  const origin = checker.getSymbolAtLocation(node)?.declarations?.[0];
  if (!origin) return false;
  if (ts.isImportClause(origin)) return !origin.isTypeOnly;
  return ts.isImportSpecifier(origin) && !origin.isTypeOnly && !origin.parent.parent.isTypeOnly;
}

// Node's development-only TypeScript suites can set a deadline and use the
// context for cleanup and diagnostics. Reject every path that can pass the
// context to another function, mark the test skipped or replace its options.
/** @param {Tool} tool @param {Expression} options @param {Expression} action */
function timedTest(tool, options, action) {
  const { ts } = tool;
  if (!ts.isObjectLiteralExpression(options) || options.properties.length !== 1 ||
      !ts.isArrowFunction(action) || action.parameters.length !== 1) return false;
  const [setting] = options.properties;
  if (!setting || !ts.isPropertyAssignment(setting) || !ts.isIdentifier(setting.name) ||
      setting.name.text !== "timeout" || !ts.isNumericLiteral(setting.initializer)) return false;
  const ms = Number(setting.initializer.text);
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) return false;
  const [context] = action.parameters;
  if (!context || !ts.isIdentifier(context.name) || context.initializer || context.dotDotDotToken ||
      context.questionToken || context.modifiers) return false;
  const name = context.name;
  return tool.names.every(id => {
    if (id === name || id.text !== name.text) return true;
    const access = id.parent;
    if (!ts.isPropertyAccessExpression(access) || access.expression !== id || access.questionDotToken ||
        !["after", "diagnostic"].includes(access.name.text)) return false;
    const call = access.parent;
    return ts.isCallExpression(call) && call.expression === access && !call.questionDotToken &&
      call.arguments.length === 1 && !!call.arguments[0] && !ts.isSpreadElement(call.arguments[0]);
  });
}

/** @param {Tool} tool @param {readonly Expression[]} args @param {boolean} allowLifecycle */
function testCallback(tool, args, allowLifecycle) {
  const { ts } = tool;
  const [label, second, third] = args;
  const timed = allowLifecycle && args.length === 3 && second && third && timedTest(tool, second, third);
  if (args.length !== 2 && !timed) return;
  const action = timed ? third : second;
  if (!label || !ts.isStringLiteral(label) || !label.text || !action) return;
  if (!(ts.isArrowFunction(action) || ts.isFunctionExpression(action)) || action.asteriskToken ||
      (!timed && action.parameters.length) || !ts.isBlock(action.body) || !action.body.statements.length) return;
  return action.body;
}

/** @param {Tool} tool @param {Statement} statement @param {boolean} allowDefault @param {boolean} [allowLifecycle] */
export function testBody(tool, statement, allowDefault, allowLifecycle = false) {
  const { ts } = tool;
  if (statement.parent !== tool.file || !ts.isExpressionStatement(statement)) return;
  const call = statement.expression;
  if (!ts.isCallExpression(call) || call.questionDotToken) return;
  if (!runtimeImport(tool, call.expression, "node:test", "test") &&
      !(allowDefault && runtimeImport(tool, call.expression, "node:test", "default"))) return;
  return testCallback(tool, call.arguments, allowLifecycle);
}

/** @param {Tool} tool @param {Expression} expression */
function observedCall(tool, expression) {
  const { ts } = tool;
  const value = ts.isAwaitExpression(expression) ? expression.expression : expression;
  if (!ts.isCallExpression(value) || value.questionDotToken) return;
  const callee = value.expression;
  if (ts.isIdentifier(callee)) return callee;
  // Follow only a directly evaluated first argument of a strict assertion.
  // A callback passed to the assertion is a separate execution context.
  if (!ts.isPropertyAccessExpression(callee) || ts.isOptionalChain(callee) ||
      !["deepEqual", "equal", "rejects"].includes(callee.name.text) ||
      !runtimeImport(tool, callee.expression, "node:assert/strict", "default")) return;
  const actual = value.arguments[0];
  if (!actual) return;
  const inner = ts.isAwaitExpression(actual) ? actual.expression : actual;
  if (ts.isCallExpression(inner) && !inner.questionDotToken && ts.isIdentifier(inner.expression)) return inner.expression;
}

/** @param {Tool} tool @param {readonly Statement[]} statements @param {string} path @param {string} name */
function directUse(tool, statements, path, name) {
  const { ts } = tool;
  for (const statement of statements) {
    if (ts.isVariableStatement(statement)) continue;
    if (ts.isTryStatement(statement) && statement.finallyBlock && !statement.catchClause) {
      return directUse(tool, statement.tryBlock.statements, path, name);
    }
    if (!ts.isExpressionStatement(statement)) return false;
    const target = observedCall(tool, statement.expression);
    if (target?.text === name && runtimeImport(tool, target, path, name)) return true;
  }
  return false;
}

/** @param {Tool} suite @param {string} path @param {string} name */
export function calledByTest(suite, path, name) {
  return suite.file.statements.some(statement => {
    const body = testBody(suite, statement, true);
    return body && directUse(suite, body.statements, path, name);
  });
}

// Only called after installedPackage authenticates the complete workflow,
// wrapper, packed file selection and source graph. These particular reruns
// reject skipped tests. Ordinary "node --test" invocations do not.
/** @param {{trackedFiles:ReadonlySet<string>,readText:(file:string)=>string}} sources */
export function requiredWasmSuites({trackedFiles, readText}) {
  /** @type {Map<string, Set<string>>} */
  const suites = new Map();
  const path = ".github/workflows/typescript-package.yml";
  const wrapper = "scripts/conformance/with_sdk_wallet_fixtures.py";
  if (!trackedFiles.has(path) || !trackedFiles.has(wrapper)) return suites;
  const fixtures = readText(wrapper);
  const lines = readText(path).replaceAll(/ \\\n +/gu, " ").split("\n").map(line => line.trim());
  const checks = (report = "required") => [
    `grep -Ex '# skipped 0' "$work/${report}.tap"`,
    `grep -Ex '# pass [1-9][0-9]*' "$work/${report}.tap"`,
  ];
  const runner = "node --test --test-reporter=tap --test-concurrency=2";
  const start = lines.indexOf("required_node_tests() {");
  if (start < 0 || start !== lines.lastIndexOf("required_node_tests() {") || ![`${runner} "$@" | tee "$work/required.tap"`, ...checks(), "}"]
      .every((line, index) => lines[start + index + 1] === line)) return suites;
  const wallet = `python3 ${wrapper} ${runner} `;
  for (const [index, line] of lines.entries()) {
    const command = /^(?:REALLYME_IDENTITY_\w+="(?:\$work\/[\w./-]+|\$browser|\$\(command -v google-chrome\))" )+/u.exec(line);
    if (!command) continue;
    let invocation = line.slice(command[0].length);
    const env = new Set([...command[0].matchAll(/(REALLYME_IDENTITY_\w+)=/gu)].map(match => match[0].slice(0, -1)));
    if (invocation.startsWith(wallet)) {
      const destination = ' | tee "$work/required-wallet.tap"';
      if (!fixtures.includes("    subprocess.run(command, env=env, check=True)\n") ||
          !invocation.endsWith(destination) ||
          !checks("required-wallet").every((check, i) => lines[index + i + 1] === check)) continue;
      invocation = invocation.slice(wallet.length, -destination.length);
      for (const match of fixtures.matchAll(/"(REALLYME_WALLET_\w+_TEST_BINARY)": str\(providers\[/gu)) {
        if (match[1]) env.add(match[1]);
      }
    } else if (invocation.startsWith("required_node_tests ")) {
      invocation = invocation.slice("required_node_tests ".length);
    } else continue;
    const paths = invocation.split(" ");
    if (!paths.every(file => /^(?:packages\/ts\/test|bindings\/wasm\/tests)\/[\w-]+\.test\.mjs$/u.test(file) &&
        trackedFiles.has(file))) continue;
    for (const file of paths) suites.set(file, env);
  }
  return suites;
}

// Admit only negated, top-level const bindings to environment entries
// supplied for this specific command. Arbitrary skip conditions, options,
// shadowed imports and test.todo must never establish test reachability.
/** @param {Tool} tool @param {Expression} condition @param {ReadonlySet<string>} env */
function absentFixture(tool, condition, env) {
  const { ts, file, checker } = tool;
  const terms = [condition];
  while (terms.length) {
    const term = terms.pop();
    if (!term) return false;
    if (ts.isBinaryExpression(term) && term.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      terms.push(term.left, term.right);
      continue;
    }
    if (!ts.isPrefixUnaryExpression(term) || term.operator !== ts.SyntaxKind.ExclamationToken ||
        !ts.isIdentifier(term.operand)) return false;
    const defs = checker.getSymbolAtLocation(term.operand)?.declarations;
    const decl = defs?.[0];
    if (!decl || defs.length !== 1 || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) ||
        !ts.isVariableDeclarationList(decl.parent) || !(decl.parent.flags & ts.NodeFlags.Const) ||
        decl.parent.parent.parent !== file || decl.end >= term.pos) return false;
    if (!fixtureInput(tool, decl.initializer, env)) return false;
  }
  return true;
}

/** @param {Tool} tool @param {Expression|undefined} value @param {ReadonlySet<string>} env */
function fixtureInput(tool, value, env) {
  const { ts, checker } = tool;
  if (!value || !ts.isPropertyAccessExpression(value) || value.questionDotToken || !env.has(value.name.text)) return false;
  const base = value.expression;
  if (!ts.isPropertyAccessExpression(base) || base.questionDotToken || base.name.text !== "env" ||
      !ts.isIdentifier(base.expression) || base.expression.text !== "process" ||
      checker.getSymbolAtLocation(base.expression)?.declarations?.length) return false;
  return true;
}

/** @param {Tool} tool @param {Expression} options @param {ReadonlySet<string>} env */
export function fixtureOptions(tool, options, env) {
  const { ts } = tool;
  if (!ts.isObjectLiteralExpression(options)) return false;
  const [skip, timeout] = options.properties;
  if (options.properties.length > 2 || !skip || !ts.isPropertyAssignment(skip) ||
      !ts.isIdentifier(skip.name) || skip.name.text !== "skip") return false;
  if (timeout && !(ts.isPropertyAssignment(timeout) && ts.isIdentifier(timeout.name) &&
      timeout.name.text === "timeout" && ts.isNumericLiteral(timeout.initializer) &&
      Number(timeout.initializer.text) > 0 && Number.isSafeInteger(Number(timeout.initializer.text)))) return false;
  return absentFixture(tool, skip.initializer, env);
}

/** @param {Tool} tool @param {ReadonlySet<string>} env */
export function fixtureTest(tool, env) {
  const { ts, file } = tool;
  return file.statements.some(statement => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
    const call = statement.expression;
    const [label, options, callback] = call.arguments;
    if (call.questionDotToken || call.arguments.length !== 3 || !label || !ts.isStringLiteral(label) ||
        !label.text || !options || !callback ||
        !ts.isArrowFunction(callback) || !cleanupContext(tool, callback) || !ts.isBlock(callback.body) || !callback.body.statements.length ||
        !runtimeImport(tool, call.expression, "node:test", "test")) return false;
    return fixtureOptions(tool, options, env);
  });
}

// Wallet replay owns a child process per scenario. The test context is a
// capability to skip a test as well as to register cleanup. Follow its only
// use into a local provider and require a direct teardown registration.
// The caller separately verifies the complete installed-package graph.
/** @param {Tool} tool @param {import("typescript-compiler-api").ArrowFunction} action */
function cleanupContext(tool, action) {
  const { ts } = tool;
  const param = action.parameters[0];
  if (!param) return true;
  if (action.parameters.length !== 1 || param.initializer || param.dotDotDotToken ||
      !ts.isIdentifier(param.name) || !ts.isBlock(action.body)) return false;
  const uses = tool.references(param.name);
  const arg = uses?.find(node => node !== param.name);
  if (uses?.length !== 2 || !arg) return false;
  const call = arg.parent;
  if (!ts.isCallExpression(call) || call.questionDotToken || call.arguments.length !== 1 ||
      call.arguments[0] !== arg || !ts.isIdentifier(call.expression) || call.expression.text !== "fixtureProviders" ||
      !ts.isVariableDeclaration(call.parent) || call.parent.initializer !== call ||
      !ts.isVariableDeclarationList(call.parent.parent) || !(call.parent.parent.flags & ts.NodeFlags.Const) ||
      call.parent.parent.parent.parent !== action.body) return false;
  return fixtureFactory(tool, call.expression);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").Identifier} name */
function fixtureFactory(tool, name) {
  const { ts, file } = tool;
  const definitions = tool.checker.getSymbolAtLocation(name)?.declarations;
  const factory = definitions?.[0];
  if (!factory || definitions?.length !== 1 || !ts.isFunctionDeclaration(factory) ||
      factory.parent !== file || factory.modifiers?.length || factory.asteriskToken || !factory.body) return false;
  // A function declaration can be reassigned. Check the binding at every
  // reference, including other tests in the module, before crediting the
  // provider call. An alias or a write could replace cleanup with a skip.
  if (!factory.name) return false;
  const readers = tool.references(factory.name);
  if (!readers?.includes(name)) return false;
  for (const id of tool.names) {
    if (id.text !== factory.name.text || id === factory.name) continue;
    if (!readers.includes(id) || !directProviderUse(tool, id)) return false;
  }
  return onlyDisposal(tool, factory);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").Identifier} id */
function directProviderUse(tool, id) {
  const { ts, file } = tool;
  const use = id.parent;
  if (!ts.isCallExpression(use) || use.questionDotToken ||
      use.expression !== id || use.arguments.length !== 1 || !ts.isVariableDeclaration(use.parent) ||
      use.parent.initializer !== use || !ts.isVariableDeclarationList(use.parent.parent) ||
      !(use.parent.parent.flags & ts.NodeFlags.Const)) return false;
  const block = use.parent.parent.parent.parent;
  if (!ts.isBlock(block) || !ts.isArrowFunction(block.parent) || block.parent.body !== block) return false;
  return registeredConsumer(tool, block.parent, use);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").ArrowFunction} fn @param {import("typescript-compiler-api").CallExpression} use */
function registeredConsumer(tool, fn, use) {
  const { ts, file } = tool;
  const test = fn.parent;
  const arg = use.arguments[0];
  const binding = fn.parameters[0];
  if (!ts.isCallExpression(test) || test.questionDotToken || test.arguments.length !== 3 ||
      test.arguments[2] !== fn || !ts.isExpressionStatement(test.parent) || test.parent.parent !== file ||
      !runtimeImport(tool, test.expression, "node:test", "test") || !binding || fn.parameters.length !== 1 ||
      binding.initializer || binding.dotDotDotToken || !ts.isIdentifier(binding.name) ||
      !arg || !ts.isIdentifier(arg) || !tool.references(binding.name)?.includes(arg)) return false;
  return true;
}

/** @param {Tool} tool @param {import("typescript-compiler-api").FunctionDeclaration} factory */
function onlyDisposal(tool, factory) {
  const { ts, file } = tool;
  const context = factory.parameters[0];
  if (!context || factory.parameters.length !== 1 || !ts.isIdentifier(context.name) ||
      context.initializer || context.dotDotDotToken) return false;
  const refs = tool.references(context.name);
  const receiver = refs?.find(node => node !== context.name);
  if (refs?.length !== 2 || !receiver || !ts.isPropertyAccessExpression(receiver.parent)) return false;
  return afterHook(tool, factory, receiver);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").FunctionDeclaration} factory @param {import("typescript-compiler-api").Identifier} receiver */
function afterHook(tool, factory, receiver) {
  const { ts, file } = tool;
  const access = receiver.parent;
  if (!ts.isPropertyAccessExpression(access)) return false;
  const registration = access.parent;
  if (access.expression !== receiver || access.questionDotToken || access.name.text !== "after" ||
      !ts.isCallExpression(registration) || registration.expression !== access || registration.questionDotToken ||
      !ts.isExpressionStatement(registration.parent) || registration.parent.parent !== factory.body ||
      registration.arguments.length !== 1) return false;
  const hook = registration.arguments[0];
  return !!hook && ts.isArrowFunction(hook) && !hook.parameters.length && ts.isBlock(hook.body) &&
    hook.body.statements.length > 0 && !tool.names.some(node => ["eval", "arguments", "Function"].includes(node.text));
}

// The reader driver is a standalone command alongside separately packaged
// Python code. Bind the temporary workspace, package map, sole caller and
// Cargo argument flow. Only the two path statements vary under AST review.
const reader = "scripts/conformance/run_mdoc_reader_tests.py";
const readerLoaders = new Map([
  ["examples/quickstart/python/pyproject.toml", "faf7a540f4275f6b7460028013115ed86d859099e556b31b9197cd59d038f91f"],
  ["packages/python/pyproject.toml", "5adc6c02abf0d5f35b7cd48f34f223541aaaf7a014e235eaf10fc0a3640accf0"],
  ["packages/python/setup.py", "5bd0111b609a1fe76f174b19b7ac21eee42566791e3f31751b2b5b4c47401668"],
  ["packages/python/tests/test_credential_record_imports.py", "ed129208386522986993d01169ffab51f19a7d685e6e0e6688dff82bb69aab3c"],
  ["packages/python/tests/test_wheel_tag.py", "77db4e25785bc9fbcce9ad0fa2ea7c15af4a124283703fb97ab377559398a230"],
  ["scripts/conformance/test_run_eudi_rust_tests.py", "4a2e816285e787718401e5f9e5d1429dd1cbe1f450a41ea24b6faff793e84600"],
  ["scripts/generation/test_normalize_mcp_protojson.py", "46db19f9e972649d19dbbb474bf70f0be232b010de00cf88e09e3d0f795e3604"],
]);

/** @param {ReadonlySet<string>} files @param {(path:string)=>string} read */
export function readerProgram(files, read) {
  if (!files.has(reader) || !files.has("crates/mdoc/tests/support/test_native_reader_loopback.rs")) return false;
  const text = read(reader);
  const start = text.indexOf("    patches = identity");
  const end = text.indexOf("    crate = identity");
  if (start < 0 || end <= start || createHash("sha256").update(text.slice(0, start) + text.slice(end))
    .digest("hex") !== "610c25378373a5d1c7dcb114a4435ddd4fe81ff8f37d82c05f199127764bff26") return false;
  for (const path of files) {
    if (path === reader) continue;
    if (/^(?:scripts\/(?:conformance\/)?)?(?:__init__|json|pathlib|argparse|shutil|subprocess|sys|tarfile|tempfile)(?:\.|\/)/iu.test(path) ||
        /(?:^|\/)(?:sitecustomize|usercustomize)\.py$|\.(?:pth|pyz)$/iu.test(path)) return false;
    const python = /\.pyi?$/iu.test(path);
    const packaging = /(?:^|\/)(?:pyproject\.toml|setup\.py|setup\.cfg)$/iu.test(path);
    if (!python && !packaging && !/\.(?:sh|ya?ml|mjs|js|ts|toml)$/iu.test(path)) continue;
    const source = read(path);
    if (/run_mdoc_reader_tests|reader-patches\.toml/iu.test(source)) return false;
    if (packaging || python && /\b(?:runpy|importlib|__import__|exec|eval|load_module|spec_from_file_location)\b/u.test(source)) {
      if (createHash("sha256").update(source).digest("hex") !== readerLoaders.get(path)) return false;
    }
  }
  return true;
}
