// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { installedPackage, requiredWasmSuites, fixtureOptions } from "./sdk-test-programs.mjs";
import { importedFunction, parseTool } from "./typescript-compiler.mjs";
import { MAX_DEPTH } from "./protobuf-lex.mjs";

/** @typedef {Parameters<typeof installedPackage>[0] & {rustTests?:ReadonlySet<string>}} Sources
 * @typedef {NonNullable<ReturnType<typeof parseTool>>} Tool */

const suite = "packages/ts/test/";
const workflow = ".github/workflows/typescript-package.yml";
const credential = suite + "credential-revocation-wasm-fixture.mjs";
const caller = suite + "credential-revocation-wasm.test.mjs";
const replay = suite + "browser-wasm-replay.mjs";
const storage = suite + "protected-wallet-exercise.mjs";
const wallet = suite + "wallet-import-wasm-fixture.mjs";

// Keep the reviewed test graph independent of ordinary package refreshes.
// In particular a new production importer or a different CI command must
// not inherit the exercise's role merely because a package built again.
/** @param {Sources} sources */
function reviewed(sources) {
  const digest = createHash("sha256");
  for (const file of [...sources.trackedFiles].sort()) {
    if (file === workflow || file === "Cargo.toml" || file === "Cargo.lock" ||
        file.startsWith("crates/runtime/") && /\.(?:rs|toml)$/u.test(file) ||
        /(?:\.[cm]?[jt]sx?|\/(?:package|tsconfig[^/]*)\.json)$/iu.test(file)) {
      digest.update(file).update("\0").update(createHash("sha256").update(sources.readText(file)).digest());
    }
  }
  return digest.digest("hex") === "83652e1447d9d65fab13ab54911ac83ec5a1c5de562c4bc006112066ca9c63a1" && installedPackage(sources);
}

/** @param {Tool} tool @param {string[]} names */
function declarations({ ts, file }, names) {
  const sites = new Set();
  const remaining = new Set(names);
  for (const item of file.statements) {
    if (!ts.isFunctionDeclaration(item)) continue;
    const token = item.modifiers?.find(mod => mod.kind === ts.SyntaxKind.ExportKeyword);
    if (!token) continue;
    if (!item.name || !item.body || !remaining.delete(item.name.text)) return;
    sites.add(token.getStart(file));
  }
  return remaining.size === 0 ? sites : undefined;
}

/** @param {Tool} tool */
function issuerLoop(tool) {
  const { ts, file } = tool;
  const loops = file.statements.filter(ts.isForOfStatement);
  const loop = loops[0];
  if (loops.length !== 1 || !loop || !ts.isBlock(loop.statement) || !ts.isIdentifier(loop.expression) ||
      loop.expression.text !== "issuerProfiles" || loop.statement.statements.length !== 2 ||
      loop.initializer.getText(file) !== "const { nodeTitle, browserTitle, exercise, browserExercise, profileArguments }") return;
  const refs = tool.references(loop.expression);
  const decl = refs?.find(id => id !== loop.expression)?.parent;
  if (refs?.length !== 2 || !decl || !ts.isVariableDeclaration(decl) || !decl.initializer ||
      !ts.isArrayLiteralExpression(decl.initializer) || decl.initializer.elements.length !== 3) return;
  return { profiles: decl.initializer.elements, tests: loop.statement.statements };
}

/** @param {Tool} tool @param {import("typescript-compiler-api").ObjectLiteralExpression} row */
function pairedExercise(tool, row) {
  const { ts, file } = tool;
  const [node, browser] = row.properties.slice(2, 4);
  if (!node || !browser || !ts.isPropertyAssignment(node) || !ts.isPropertyAssignment(browser) ||
      node.name.getText(file) !== "exercise" || browser.name.getText(file) !== "browserExercise" ||
      !ts.isIdentifier(node.initializer) || !ts.isStringLiteral(browser.initializer)) return;
  const name = node.initializer.text;
  if (!importedFunction(tool, node.initializer, "./credential-revocation-wasm-fixture.mjs", name) ||
      browser.initializer.text !== name + "InBrowser") return;
  return [name, browser.initializer.text];
}

/** @param {Tool} tool @param {readonly import("typescript-compiler-api").Expression[]} profiles */
function issuerNames(tool, profiles) {
  const { ts, file } = tool;
  const names = new Set();
  const titles = new Set();
  for (const row of profiles) {
    if (!ts.isObjectLiteralExpression(row) || row.properties.length !== 5) return;
    for (const [index, field] of row.properties.slice(0, 2).entries()) {
      if (!ts.isPropertyAssignment(field) || field.name.getText(file) !== (index ? "browserTitle" : "nodeTitle") ||
          !ts.isStringLiteral(field.initializer) || !field.initializer.text || titles.has(field.initializer.text)) return;
      titles.add(field.initializer.text);
    }
    const pair = pairedExercise(tool, row);
    if (!pair) return;
    for (const name of pair) names.add(name);
  }
  return names.size === 6 ? [...names] : undefined;
}

/** @param {Tool} tool @param {ReadonlySet<string>} env
 * @param {import("typescript-compiler-api").Statement} statement @param {string} expectedTitle */
function issuerTestBody(tool, env, statement, expectedTitle) {
  const { ts, file } = tool;
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return;
  const call = statement.expression;
  const [title, options, action] = call.arguments;
  if (!importedFunction(tool, call.expression, "node:test", "test") || call.arguments.length !== 3 ||
      title?.getText(file) !== expectedTitle || !options || !fixtureOptions(tool, options, env) ||
      !action || !ts.isArrowFunction(action) || !ts.isBlock(action.body)) return;
  return action.body;
}

/** @param {Tool} tool @param {import("typescript-compiler-api").Block} body @param {boolean} browser */
function invokesExercise(tool, body, browser) {
  const { ts, file } = tool;
  const end = body.statements.at(-1);
  if (!end || !ts.isExpressionStatement(end) || !ts.isAwaitExpression(end.expression) ||
      !ts.isCallExpression(end.expression.expression)) return;
  const invoke = end.expression.expression;
  if (!browser) {
    if (invoke.getText(file) !== "exercise(createReallyMeIdentity, wasm, await runFixture(context, profileArguments))") return;
  } else if (!importedFunction(tool, invoke.expression, "./browser-wasm-replay.mjs", "replayWasmInBrowser") ||
      !invoke.getText(file).includes('fixture: join(import.meta.dirname, "credential-revocation-wasm-fixture.mjs")') ||
      !invoke.getText(file).includes("exercise: browserExercise,")) return;
  return true;
}

// Each row dispatches an imported Node function and the named browser
// entry point in the same module. Both test bodies have an environment
// guard, so the ordinary "npm test" command is insufficient.
/** @param {Tool} tool @param {ReadonlySet<string>} env */
export function issuerExercises(tool, env) {
  const loop = issuerLoop(tool);
  if (!loop) return;
  const names = issuerNames(tool, loop.profiles);
  if (!names) return;
  for (const [i, statement] of loop.tests.entries()) {
    const body = issuerTestBody(tool, env, statement, i === 0 ? "nodeTitle" : "browserTitle");
    if (!body || !invokesExercise(tool, body, i !== 0)) return;
  }
  return names;
}

/** @param {Tool} tool @param {import("typescript-compiler-api").Expression} initializer */
function manifestBindings(tool, initializer) {
  const { file } = tool;
  for (const id of tool.names) {
    if (id.text === "JSON" || id.text === "Object") {
      if (tool.checker.getSymbolAtLocation(id)?.declarations?.length) return false;
    }
    if (id.getStart(file) > initializer.getStart(file) && id.end < initializer.end) {
      if (id.text === "readFile" && !importedFunction(tool, id, "node:fs/promises", "readFile")) return false;
      if (id.text === "join" && !importedFunction(tool, id, "node:path", "join")) return false;
    }
  }
  return true;
}

// This is a destructured package manifest field iterated once while
// constructing the import map. No CommonJS export or HTML sink qualifies.
/** @param {Tool} tool */
export function dependencyExports(tool) {
  const { ts, file } = tool;
  const key = tool.names.find(id => id.text === "exports" && ts.isBindingElement(id.parent));
  if (!key || !ts.isObjectBindingPattern(key.parent.parent) || key.parent.getText(file) !== "exports" ||
      key.parent.parent.elements.length !== 1) return;
  const decl = key.parent.parent.parent;
  if (!ts.isVariableDeclaration(decl) || !ts.isVariableDeclarationList(decl.parent) ||
      !(decl.parent.flags & ts.NodeFlags.Const) || !decl.initializer ||
      decl.initializer.getText(file) !== 'JSON.parse(await readFile(join(root, "package.json"), "utf8"))') return;
  if (!manifestBindings(tool, decl.initializer)) return;
  const refs = tool.references(key);
  const use = refs?.find(id => id !== key);
  if (refs?.length !== 2 || !use || !ts.isCallExpression(use.parent) ||
      use.parent.getText(file) !== "Object.entries(exports)" || !ts.isForOfStatement(use.parent.parent)) return;
  return new Set([key.getStart(file), use.getStart(file), decl.initializer.getStart(file)]);
}

/** @param {Sources} sources @param {string} path */
function walletExercise(sources, path) {
  const web = path === storage;
  const owner = "crates/runtime/src/" + (web ? "native_wallet_tests" : "durable_wallet_import_client_tests") + ".rs";
  if (!sources.rustTests?.has(owner)) return;
  const test = (web ? "browser" : "actual_wasm") + "_wallet_add_obeys_commit_expiry_and_exact_replay";
  const run = sources.readText(workflow).replaceAll(/ \\\n +/gu, " ");
  const fixture = web ? "protected-wallet-browser.mjs" : "wallet-import-wasm-integration.mjs";
  const declaration = test + (web ? "_with_protected_storage" : "");
  const entry = sources.readText(owner).split("fn " + declaration + "() {")[1]?.split("\n}")[0];
  if (!entry?.includes('.join("../../' + suite + fixture + '")') ||
      !entry.includes('Command::new("node")') || !entry.includes(web ? ".arg(script)" : ".arg(&script)") ||
      !run.includes("cargo test --locked -p reallyme-identity-runtime --features sqlite-wallet-import " +
        test + " -- --ignored | tee") || !run.includes("grep -F '" + test + " ... ok'")) return;
  const client = sources.readText(suite + fixture);
  if (web) {
    // The filter is a substring match and selects both browser tests.
    if (!client.includes('fixture: fileURLToPath(new URL("./protected-wallet-exercise.mjs", import.meta.url))') ||
        !client.includes('exercise: "exerciseProtectedWallet"')) return;
    return ["exerciseProtectedWallet"];
  }
  if (!client.includes('import { exerciseWalletImport } from "./wallet-import-wasm-fixture.mjs";') ||
      !client.includes("await exerciseWalletImport(wasm,")) return;
  return ["exerciseWalletImport"];
}

/** @param {Sources} sources @param {string} path */
export function wasmExercise(sources, path) {
  if (![credential, replay, storage, wallet].includes(path) || !reviewed(sources)) return;
  const fixture = parseTool(sources.readText(path), MAX_DEPTH);
  const browser = parseTool(sources.readText(replay), MAX_DEPTH);
  if (!fixture || !browser || !browser.file.text.includes('await fixture[${JSON.stringify(exercise)}](')) return;
  const index = parseTool(sources.readText(caller), MAX_DEPTH);
  const env = requiredWasmSuites(sources).get(caller);
  const tests = index && env && issuerExercises(index, env);
  if (!tests) return;
  const names = path === credential ? tests : path === replay ?
    ["browserSdkDependencies", "replayWasmInBrowser"] : walletExercise(sources, path);
  const independent = names && declarations(fixture, names);
  const sites = path === replay ? dependencyExports(fixture) : new Set();
  if (!independent || !sites) return;
  return { independent, sites, uncertain: new Set() };
}
