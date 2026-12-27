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
const graph = "abc8acb16a088601b278971e493445ca815ad11ae602104fb81f0d8e1d6d83e6";
const projections = "b53db895e07cf95b007c2088a4434e5243aef2c723e53d9036f8c77e381bc3d8";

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
        "7ed4256ec79e46103e214ac226b7167991f7c43663b83413fc37763388248003") return false;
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
