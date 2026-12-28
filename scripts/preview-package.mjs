// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { MAX_DEPTH } from "./protobuf-lex.mjs";
import { previewCompilations, verifiedPreview } from "./javascript-test-programs.mjs";
import { importedFunction, parseTool } from "./typescript-compiler.mjs";
import { licensingCheck, releaseObservations } from "./javascript-release-observations.mjs";
import { installedPackage } from "./sdk-test-programs.mjs";

/** @typedef {Parameters<typeof verifiedPreview>[0] & {commands?:ReadonlySet<string>}} Sources */

// These entrypoints are package checks or installation-only probes. They
// never enter the archive. The versioned graph binds the command scripts,
// package allowlist, fixture sources, metadata and every private caller.
const packaging = new Map([
  ["scripts/check-artifacts.mjs", ["class ArtifactError", "function validateArtifacts", "function readPluginRelease"]],
  ["scripts/check-local-contracts.mjs", ["function verifyLocalContracts"]],
  ["scripts/package-plugins.mjs", ["function buildPluginRelease"]],
  ["scripts/preview-consumer.mts", ["async function currentStatus"]],
  ["scripts/check-package.mjs", []],
]);

/** @param {Sources} sources @param {string} path */
function releaseChecks(sources, path) {
  const prior = path === "scripts/release-readiness/check.mjs"
    ? installationChecks(sources, path) : releaseExercises(sources, path);
  const observed = releaseObservations(sources, path);
  if (!observed) return prior;
  return { ...prior, sites: new Set([...prior?.sites ?? [], ...observed]),
    independent: prior?.independent ?? new Set(), uncertain: prior?.uncertain ?? new Set() };
}

/** @param {Sources} sources @param {string} path */
export function packageChecks(sources, path) {
  if (path === "scripts/generation/generate-wallet-views.mjs") return arrayType(sources, path);
  if (path === licensingCheck || path.startsWith("scripts/release-readiness/")) {
    return releaseChecks(sources, path);
  }
  const declarations = packaging.get(path);
  if (!declarations) return;
  if (!verifiedPreview(sources) || !previewCompilations(sources, "integrations/mcp/test-vectors.ts")) return;
  const tool = parseTool(sources.readText(path), MAX_DEPTH, path.endsWith(".mts"));
  if (!tool) return;
  const { ts, file } = tool;
  const independent = new Set();
  const sites = new Set();
  for (const statement of file.statements) {
    if (!(ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement))) continue;
    const marked = statement.modifiers?.find((mod) => mod.kind === ts.SyntaxKind.ExportKeyword);
    if (!marked) continue;
    const label = declarations[independent.size];
    if (
      !label ||
      !statement.name ||
      !statement.getText(file).startsWith("export " + label) ||
      statement.name.text !== label.split(" ").at(-1)
    )
      return;
    independent.add(marked.getStart(file));
  }
  if (independent.size !== declarations.length) return;
  if (path === "scripts/check-package.mjs") {
    // The synthetic reply is compared by the installed package consumer.
    // The other reads cover two tracked versions and the size- and time-
    // limited offline npm archive listing, with lifecycle scripts disabled.
    const calls = new Set([
      'JSON.parse(readFileSync(join(root, "plugin.json"), "utf8"))',
      'JSON.parse(readFileSync(join(root, "package.json"), "utf8"))',
      "JSON.parse(output)",
      "JSON.stringify(decision)",
    ]);
    /** @param {import("typescript-compiler-api").Node} item */
    function inspect(item) {
      if (ts.isCallExpression(item) && calls.delete(item.getText(file))) sites.add(item.getStart(file));
      ts.forEachChild(item, inspect);
    }
    inspect(file);
    if (calls.size) return;
  }
  return { independent, sites, uncertain: new Set() };
}

// JSON-looking strings in the SDK's package assertions are search terms,
// never parsed values. Require the runner, caller graph, reviewed inputs,
// actual match and assertion context together. A real codec on the same
// line, or another literal in the same script, remains independently checked.
/** @param {Sources} sources @param {string} path */
function installationChecks(sources, path) {
  const { trackedFiles, readText } = sources;
  if (!trackedFiles.has(path) || !installedPackage(sources)) return;
  if (!readText("scripts/check_release_readiness.mjs").includes('await import("./release-readiness/check.mjs");')) return;
  const tool = parseTool(readText(path), MAX_DEPTH);
  if (!tool) return;
  const { ts, file } = tool;
  const sites = new Set();
  const options = new Set(["strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes", "useUnknownInCatchVariables"]);
  const manifest = new Set(['"name": "@reallyme/identity"', '"license": "SEE LICENSE IN LICENSE"']);
  /** @type {Map<string,string>} */
  const versions = new Map();
  /** @param {string} name @param {string} needle */
  function matches(name, needle) {
    return trackedFiles.has(name) && readText(name).includes(needle);
  }
  /** @param {import("typescript-compiler-api").CallExpression} node */
  function checkText(node) {
    const name = node.expression.getText(file);
    const [first, second] = node.arguments;
    if (name === "tsPackage.includes" && first && ts.isStringLiteral(first) &&
        manifest.has(first.text) && matches("packages/ts/package.json", first.text)) sites.add(first.getStart(file));
    if (name === "shared.assertContains" && first && ts.isStringLiteral(first) && second &&
        first.text === "conformance/eudi-identity-sdk-selection.json" && ts.isStringLiteral(second) &&
        matches(first.text, second.text)) sites.add(second.getStart(file));
  }
  /** @param {import("typescript-compiler-api").CallExpression} node */
  function checkPins(node) {
    const name = node.expression.getText(file);
    const [first, second] = node.arguments;
    const query = name === "shared.assertContains" ? second : first;
    if (query && ts.isTemplateExpression(query) && query.templateSpans.length === 1) {
      const span = query.templateSpans[0];
      if (span && ts.isIdentifier(span.expression)) {
        const variable = span.expression.text;
        checkPackages(node, query);
        const text = query.head.text + versions.get(variable) + span.literal.text;
        if (name === "shared.assertContains" && first && ts.isStringLiteral(first) &&
            first.text === "conformance/identity-conformance-releases.json" &&
            ["IDENTITY_CONFORMANCE_VERSION", "IDENTITY_CONFORMANCE_COMMIT"].includes(variable) &&
            matches(first.text, text)) sites.add(query.getStart(file));
        if (name === "swiftResolved.includes" && variable === "SWIFT_PROTOBUF_VERSION" &&
            matches("Package.resolved", text)) sites.add(query.getStart(file));
      }
    }
  }
  /** @param {import("typescript-compiler-api").CallExpression} node @param {import("typescript-compiler-api").TemplateExpression} query */
  function checkPackages(node, query) {
    const name = node.expression.getText(file);
    const span = query.templateSpans[0];
    if (!span || !ts.isIdentifier(span.expression)) return;
    const variable = span.expression.text;
    if (name === "lock.includes" && variable === "version" &&
        query.head.text === '"resolved": "' && span.literal.text === '"') {
      const libraries = ["DOTNET_PROTOBUF_VERSION"];
      const tests = [...libraries, "DOTNET_TEST_SDK_VERSION", "XUNIT_VERSION",
        "XUNIT_ANALYZERS_VERSION", "XUNIT_RUNNER_VERSION"];
      /** @param {string} target @param {string[]} pins */
      const bound = (target, pins) => pins.every(pin => {
        const value = versions.get(pin);
        return value !== undefined && matches("packages/csharp/" + target + "/packages.lock.json",
          '"resolved": "' + value + '"');
      });
      if (bound("src/ReallyMe.Identity", libraries) && bound("tests/ReallyMe.Identity.Tests", tests)) {
        sites.add(query.getStart(file));
      }
    }
  }
  /** @param {import("typescript-compiler-api").Node} node */
  function inspect(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        ts.isStringLiteral(node.initializer) && /^[A-Z_]+_VERSION$|^IDENTITY_CONFORMANCE_COMMIT$/u.test(node.name.text)) {
      versions.set(node.name.text, node.initializer.text);
    }
    if (ts.isStringLiteral(node) && ts.isArrayLiteralExpression(node.parent)) {
      const property = node.parent.parent;
      const key = /^"([a-zA-Z]+)": true$/u.exec(node.text)?.[1];
      if (key && options.has(key) && ts.isPropertyAssignment(property) && property.name.getText(file) === "required" &&
          property.parent.getText(file).includes('path: "packages/ts/tsconfig.json"') &&
          matches("packages/ts/tsconfig.json", node.text)) sites.add(node.getStart(file));
    }
    if (ts.isCallExpression(node)) {
      checkText(node);
      checkPins(node);
    }
    ts.forEachChild(node, inspect);
  }
  inspect(file);
  if (sites.size === 13) return { sites, independent: new Set(), uncertain: new Set() };
}

/** @typedef {NonNullable<ReturnType<typeof parseTool>>} ReleaseTest
 * @typedef {import("typescript-compiler-api").Expression} Expression */

// Keep this proof independently testable. The graph digest establishes
// isolation, but cannot tell whether the imported behavior is exercised.
// Only follow synchronous, eager assertion operands, never arbitrary AST
// descendants (dead branches, callbacks, test options, or message strings).
/** @param {ReleaseTest} tool @param {string} specifier */
export function observedReleaseImports(tool, specifier) {
  const { ts, file, checker } = tool;
  /** @type {Set<string>} */
  const observed = new Set();

  /** @param {Expression} node @param {string} path @param {string} name */
  function bound(node, path, name) {
    if (!importedFunction(tool, node, path, name)) return false;
    const origin = checker.getSymbolAtLocation(node)?.declarations?.[0];
    if (!origin) return false;
    if (ts.isImportClause(origin)) return !origin.isTypeOnly;
    return ts.isImportSpecifier(origin) && !origin.isTypeOnly && !origin.parent.parent.isTypeOnly;
  }

  /** @param {Expression} expression */
  function invoked(expression) {
    if (!ts.isCallExpression(expression) || expression.questionDotToken) return;
    const callee = expression.expression;
    if (!ts.isIdentifier(callee) || !bound(callee, specifier, callee.text)) return;
    observed.add(callee.text);
    // The artifact selector takes a concrete mode from the same module.
    const [mode] = expression.arguments;
    if (callee.text === "shouldRunArtifactChecks" && mode && ts.isPropertyAccessExpression(mode) &&
        !mode.questionDotToken && ["policyOnly", "full", "releasePackages"].includes(mode.name.text) &&
        bound(mode.expression, specifier, "ReleaseReadinessMode")) observed.add("ReleaseReadinessMode");
    return callee.text;
  }

  /** @param {Expression} right @param {import("typescript-compiler-api").Symbol} subject */
  function codeCheck(right, subject) {
    return ts.isBinaryExpression(right) && right.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
      ts.isStringLiteral(right.right) && ts.isPropertyAccessExpression(right.left) && right.left.name.text === "code" &&
      checker.getSymbolAtLocation(right.left.expression) === subject;
  }

  /** @param {Expression} predicate */
  function errorPredicate(predicate) {
    if (!ts.isArrowFunction(predicate) || predicate.modifiers?.length || predicate.parameters.length !== 1) return;
    const parameter = predicate.parameters[0];
    const body = predicate.body;
    if (!parameter || !ts.isIdentifier(parameter.name) || parameter.initializer || parameter.dotDotDotToken ||
        !ts.isBinaryExpression(body) || body.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) return;
    const { left, right } = body;
    const subject = checker.getSymbolAtLocation(parameter.name);
    if (!subject || !ts.isBinaryExpression(left) || left.operatorToken.kind !== ts.SyntaxKind.InstanceOfKeyword ||
        checker.getSymbolAtLocation(left.left) !== subject || !ts.isIdentifier(left.right) ||
        !bound(left.right, specifier, left.right.text) || !codeCheck(right, subject)) return;
    observed.add(left.right.text);
  }

  // The test context is a capability: even a discarded call to skip()
  // or todo() changes the test result. Inspect every bound reference,
  // including initializers and uses after an otherwise valid assertion.
  /** @typedef {import("typescript-compiler-api").Identifier} Identifier
   * @typedef {import("typescript-compiler-api").Block} Block
   * @typedef {import("typescript-compiler-api").Node} Node */
  /** @type {Map<Identifier, Block>} */
  const contexts = new Map();
  /** @param {Identifier} ref @param {Block} block */
  function cleanup(ref, block) {
    const access = ref.parent;
    if (!ts.isPropertyAccessExpression(access) || access.expression !== ref ||
        access.questionDotToken || access.name.text !== "after") return false;
    const call = access.parent;
    if (!ts.isCallExpression(call) || call.expression !== access || call.questionDotToken ||
        !ts.isExpressionStatement(call.parent) || call.parent.parent !== block) return false;
    const body = call.arguments[0];
    return call.arguments.length === 1 && body && ts.isArrowFunction(body) && body.parameters.length === 0;
  }

  /** @param {Identifier} user */
  function fixtureCall(user) {
    const invocation = user.parent;
    if (!ts.isCallExpression(invocation) || invocation.expression !== user ||
        invocation.questionDotToken || invocation.arguments.length !== 1) return false;
    const subject = invocation.arguments[0];
    if (!subject || !ts.isIdentifier(subject)) return false;
    const owner = checker.getSymbolAtLocation(subject)?.valueDeclaration;
    if (!owner || !ts.isParameter(owner) || !ts.isIdentifier(owner.name)) return false;
    const root = contexts.get(owner.name);
    if (!root) return false;
    /** @type {Node} */
    let node = invocation;
    while (node !== root) {
      if (node === file || ts.isFunctionLike(node) || ts.isClassLike(node)) return false;
      node = node.parent;
    }
    return true;
  }

  /** @param {import("typescript-compiler-api").ParameterDeclaration} argument @param {Block} body */
  function cleanupParameter(argument, body) {
    if (!ts.isIdentifier(argument.name) || argument.initializer || argument.dotDotDotToken) return false;
    const uses = tool.references(argument.name);
    return uses && uses.length >= 2 && uses.every(use => use === argument.name || cleanup(use, body));
  }

  // Some suites pass the context directly to a top-level temporary
  // directory fixture. Follow one hop only and prove every caller as well
  // as every use of its parameter. Nested functions may not capture it.
  /** @param {Identifier} ref */
  function setupFixture(ref) {
    const call = ref.parent;
    if (!ts.isCallExpression(call) || call.arguments[0] !== ref || !ts.isIdentifier(call.expression)) return false;
    const declarations = checker.getSymbolAtLocation(call.expression)?.declarations;
    const fn = declarations?.[0];
    if (!fn || declarations.length !== 1 || !ts.isFunctionDeclaration(fn) || !fn.name || fn.parent !== file ||
        fn.modifiers?.length || fn.asteriskToken || !fn.body || fn.parameters.length !== 1) return false;
    const argument = fn.parameters[0];
    if (!argument || !cleanupParameter(argument, fn.body)) return false;
    const references = tool.references(fn.name);
    return references && references.includes(call.expression) &&
      references.every(user => user === fn.name || fixtureCall(user));
  }

  // An assertion expecting an exception can pass without ever entering
  // the operation if evaluating an argument throws first. Permit only
  // literals, data-only aggregates, and already initialized constants.
  /** @param {Expression} value @param {Block} block @returns {boolean} */
  function eager(value, block) {
    if (ts.isStringLiteral(value) || ts.isNumericLiteral(value) || value.kind === ts.SyntaxKind.TrueKeyword ||
        value.kind === ts.SyntaxKind.FalseKeyword || value.kind === ts.SyntaxKind.NullKeyword) return true;
    if (ts.isArrayLiteralExpression(value)) return value.elements.every(item => eager(item, block));
    if (ts.isObjectLiteralExpression(value)) return value.properties.every(prop =>
      ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
      prop.name.text !== "__proto__" && eager(prop.initializer, block));
    if (!ts.isIdentifier(value)) return false;
    const definitions = checker.getSymbolAtLocation(value)?.declarations;
    const variable = definitions?.[0];
    if (!variable || definitions.length !== 1 || !ts.isVariableDeclaration(variable) ||
        !ts.isIdentifier(variable.name) || !variable.initializer || !ts.isVariableDeclarationList(variable.parent) ||
        !(variable.parent.flags & ts.NodeFlags.Const)) return false;
    const statement = variable.parent.parent;
    return ts.isVariableStatement(statement) && statement.end < value.pos &&
      (statement.parent === block || statement.parent === file);
  }


  /** @param {Expression} expected */
  function sequence(expected) {
    return ts.isCallExpression(expected) && !expected.questionDotToken &&
      ts.isPropertyAccessExpression(expected.expression) && !expected.expression.questionDotToken &&
      expected.expression.name.text === "map" && expected.arguments.length === 1 &&
      expected.arguments[0] && ts.isArrowFunction(expected.arguments[0]) &&
      bound(expected.expression.expression, specifier, "APPROVED_PUBLISH_SEQUENCE");
  }

  /** @param {Expression} actual @param {Block} block */
  function thrownOperation(actual, block) {
    if (!ts.isArrowFunction(actual) || actual.modifiers?.length || actual.parameters.length) return;
    const body = actual.body;
    const item = ts.isBlock(body) && body.statements.length === 1 ? body.statements[0] : undefined;
    const action = item && ts.isExpressionStatement(item) ? item.expression : body;
    if (ts.isCallExpression(action) && action.arguments.every(value => eager(value, block))) return invoked(action);
  }

  /** @param {Expression} expression @param {Block} block */
  function assertion(expression, block) {
    if (!ts.isCallExpression(expression) || expression.questionDotToken ||
        !ts.isPropertyAccessExpression(expression.expression) || expression.expression.questionDotToken) return false;
    const method = expression.expression;
    if (!bound(method.expression, "node:assert/strict", "default")) return false;
    const [actual, expected] = expression.arguments;
    if (!actual || expression.arguments.length > 2) return false;
    if (["equal", "notEqual", "deepEqual"].includes(method.name.text) && expected && !ts.isSpreadElement(expected)) {
      const operation = invoked(actual);
      if (operation === "validatePublishInventory" && method.name.text === "deepEqual" && sequence(expected)) {
        observed.add("APPROVED_PUBLISH_SEQUENCE");
      }
      return true;
    }
    if (!["throws", "doesNotThrow"].includes(method.name.text)) return false;
    const operation = thrownOperation(actual, block);
    if (operation && method.name.text === "throws" && expected) {
      if (operation === "requireLatestSuccessfulRun" && bound(expected, specifier, "ReleaseAttestationError")) {
        observed.add("ReleaseAttestationError");
      } else errorPredicate(expected);
    }
    return true;
  }

  /** @param {import("typescript-compiler-api").CallExpression} call */
  function register(call) {
    const [label, body] = call.arguments;
    if (call.questionDotToken || call.arguments.length !== 2 || !label || !ts.isStringLiteral(label) ||
        !label.text || !body || !ts.isArrowFunction(body) || !ts.isBlock(body.body) || body.parameters.length > 1) return;
    const context = body.parameters[0];
    if (context) {
      if (!ts.isIdentifier(context.name) || context.initializer || context.dotDotDotToken) return;
      contexts.set(context.name, body.body);
    }
    registered.push(body.body);
  }

  /** @param {Block} block */
  function checkBody(block) {
    for (const item of block.statements) {
      if (ts.isVariableStatement(item) && (item.declarationList.flags & ts.NodeFlags.Const)) continue;
      if (!ts.isExpressionStatement(item)) break;
      const expression = item.expression;
      if (assertion(expression, block)) continue;
      // Permit only the fixture setup and teardown registrations used by
      // these suites. Stop at control flow or unknown calls, including skip.
      if (!ts.isCallExpression(expression) || expression.questionDotToken) break;
      const setup = expression.expression;
      if (["symlinkSync", "rmSync", "writeFileSync", "mkdirSync", "chmodSync"].some(
        name => bound(setup, "node:fs", name))) continue;
      if (ts.isPropertyAccessExpression(setup) && ts.isIdentifier(setup.expression) && cleanup(setup.expression, block)) {
        const receiver = checker.getSymbolAtLocation(setup.expression)?.valueDeclaration;
        if (receiver && ts.isParameter(receiver) && ts.isIdentifier(receiver.name) &&
            contexts.get(receiver.name) === block) continue;
      }
      break;
    }
  }

  if (tool.names.some(name => ["arguments", "eval", "Function", "Reflect", "Proxy"].includes(name.text))) return observed;
  /** @type {Block[]} */
  const registered = [];
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement) || ts.isVariableStatement(statement) ||
        ts.isFunctionDeclaration(statement) || ts.isEmptyStatement(statement)) continue;
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) break;
    const call = statement.expression;
    if (!bound(call.expression, "node:test", "test") && !bound(call.expression, "node:test", "default")) break;
    register(call);
  }
  for (const [context, block] of contexts) {
    const refs = tool.references(context);
    if (!refs || !refs.every(ref => ref === context || cleanup(ref, block) || setupFixture(ref))) return observed;
  }
  for (const block of registered) checkBody(block);
  return observed;
}

/** @param {ReleaseTest} source @param {ReadonlySet<string>} observed */
function exerciseOffsets(source, observed) {
  const { ts, file } = source;
  const independent = new Set();
  for (const statement of file.statements) {
    const fn = ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement);
    if (!fn && !ts.isVariableStatement(statement)) continue;
    const token = statement.modifiers?.find(m => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!token || statement.modifiers?.length !== 1) continue;
    const name = fn ? statement.name : statement.declarationList.declarations.length === 1 &&
      (statement.declarationList.flags & ts.NodeFlags.Const) ? statement.declarationList.declarations[0]?.name : undefined;
    if (!name || !ts.isIdentifier(name)) continue;
    if (observed.has(name.text)) independent.add(token.getStart(file));
  }
  if (independent.size) return { sites: new Set(), independent, uncertain: new Set() };
}

// The SDK publisher, mode selector and registry validators are private
// commands. The reviewed package graph includes the source of each command,
// its workflow, every importer and the package boundaries. Count only the
// exports observed in an assertion through a direct test import. Do not
// classify an implementation or any serializer as test code.
/** @param {Sources} sources @param {string} path */
function releaseExercises(sources, path) {
  const module = /^scripts\/release-readiness\/(mode|guarded_transport|verify_contract_sources|publish_crates_in_order|verify_release_attestation)\.mjs$/u.exec(path)?.[1];
  if (!module || !installedPackage(sources)) return;
  const workflow = ".github/workflows/rust-ci.yml";
  const test = path.replace(/\.mjs$/u, ".test.mjs");
  if (![workflow, path, test].every(p => sources.trackedFiles.has(p)) ||
      !sources.readText(workflow).includes("\n        run: node --test scripts/release-readiness/*.test.mjs\n")) return;
  const source = parseTool(sources.readText(path), MAX_DEPTH);
  const consumer = parseTool(sources.readText(test), MAX_DEPTH);
  if (!source || !consumer || source.dynamicImports.length || consumer.dynamicImports.length) return;
  const observed = observedReleaseImports(consumer, "./" + module + ".mjs");
  return exerciseOffsets(source, observed);
}

// A Go array type begins with a bracketed integer. Require the verified
// descriptor renderer, actual generated fields and the exact type-table entry.
// The generated SDK still undergoes ordinary source and compiler checks.
/** @param {Sources & { generated?: ReadonlySet<string>, generatorInputs?: ReadonlySet<string> }} sources @param {string} path */
function arrayType(sources, path) {
  const output = "packages/go/wallet_views.go";
  const driver = "scripts/generation/generate-sdk-views.mjs";
  if (!sources.generated?.has(output) || !sources.generatorInputs?.has(driver) ||
      !sources.generatorInputs.has(path) || !installedPackage(sources)) return;
  const go = sources.readText(output);
  if (!go.includes("type WalletSessionBinding struct {") || !go.includes("type OpenWalletOptions struct {") ||
      go.match(/^\tAttemptID +\[32\]byte$/gmu)?.length !== 2) return;
  const tool = parseTool(sources.readText(path), MAX_DEPTH);
  if (!tool) return;
  return arrayEntry(tool);
}

/** @param {ReleaseTest} tool */
function arrayEntry(tool) {
  const { ts, file } = tool;
  const matches = tool.strings.filter(node => node.text === "[32]byte");
  const field = matches[0];
  if (matches.length !== 1 || !field || !ts.isPropertyAssignment(field.parent)) return;
  const prop = field.parent;
  if (prop.initializer !== field || !ts.isIdentifier(prop.name) || prop.name.text !== "go" ||
      !ts.isObjectLiteralExpression(prop.parent)) return;
  const row = prop.parent.parent;
  if (!ts.isArrayLiteralExpression(row) || row.elements.length !== 2 ||
      row.elements[0]?.getText(file) !== '"TYPE_BYTES"' || row.elements[1] !== prop.parent ||
      !ts.isArrayLiteralExpression(row.parent)) return;
  const map = row.parent.parent;
  if (!ts.isNewExpression(map) || !ts.isIdentifier(map.expression) || map.expression.text !== "Map" ||
      tool.checker.getSymbolAtLocation(map.expression)?.declarations?.length ||
      !ts.isVariableDeclaration(map.parent) || map.parent.name.getText(file) !== "types") return;
  return { sites: new Set([field.getStart(file)]), independent: new Set(), uncertain: new Set() };
}
