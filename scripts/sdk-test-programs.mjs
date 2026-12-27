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
const graph = "202e2db93d00ef3ce00c6658bde775b553cc23ca3a472744d914a95a0dcee46f";
const projections = "71313ea969f717494c17ca923fc0fc1b62be2203c96e8582ec3cce8b9fb4e43c";

/** @param {ReadonlySet<string>} files @param {(file:string)=>string} readText @param {ReadonlySet<string>} generated */
export function wheelSuite(files, readText, generated) {
  const workflow = ".github/workflows/python-package.yml";
  if (!files.has(workflow) || !files.has("packages/python/pyproject.toml")) return false;
  const outputs = [...generated].filter(file => file.endsWith(".py")).sort();
  if (outputs.some(file => !files.has(file)) ||
      createHash("sha256").update(outputs.join("\0")).digest("hex") !== projections) return false;
  return installedGraph(files, readText);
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
        "6e6b88cb5a40ce2cfb627d1366eec2f2360f362a67713591ef7d5eaa3f1e30bd") return false;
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

/** @param {Tool} tool @param {Statement} statement @param {boolean} allowDefault */
export function testBody(tool, statement, allowDefault) {
  const { ts } = tool;
  if (statement.parent !== tool.file || !ts.isExpressionStatement(statement)) return;
  const call = statement.expression;
  // Options can skip the callback or mark it TODO. Only a direct, named
  // top-level registration with an unconditional inline body is evidence.
  if (!ts.isCallExpression(call) || call.questionDotToken || call.arguments.length !== 2) return;
  const [label, action] = call.arguments;
  if (!label || !ts.isStringLiteral(label) || !label.text || !action) return;
  if (!runtimeImport(tool, call.expression, "node:test", "test") &&
      !(allowDefault && runtimeImport(tool, call.expression, "node:test", "default"))) return;
  if (!(ts.isArrowFunction(action) || ts.isFunctionExpression(action)) || action.asteriskToken ||
      action.parameters.length || !ts.isBlock(action.body) || !action.body.statements.length) return;
  return action.body;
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
function fixtureOptions(tool, options, env) {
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
        !ts.isArrowFunction(callback) || callback.parameters.length || !ts.isBlock(callback.body) || !callback.body.statements.length ||
        !runtimeImport(tool, call.expression, "node:test", "test")) return false;
    return fixtureOptions(tool, options, env);
  });
}
