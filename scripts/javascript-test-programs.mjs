// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { wasmExercise } from "./javascript-wasm-exercises.mjs";
import { exerciseExports, fixtureTest, installedPackage, requiredWasmSuites, snippetSites, testBody } from "./sdk-test-programs.mjs";
import { posix } from "node:path";
import { PolicyError, POLICY_ERROR_CODES } from "./diagnostics.mjs";
import { MAX_DEPTH, MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";
import { compiler, packageHost, parseTool } from "./typescript-compiler.mjs";
import { fixedUrlImports } from "./javascript-evidence.mjs";

/** @typedef {NonNullable<ReturnType<typeof parseTool>>} Tool
 * @typedef {Readonly<Record<string, unknown>>} RecordValue
 * @typedef {Readonly<{ trackedFiles: ReadonlySet<string>, readText: (path:string) => string,
 *  rustTests?: ReadonlySet<string> }>} Sources
 */

/** @param {unknown} item @returns {item is RecordValue} */
function record(item) {
  return item !== null && typeof item === "object" && !Array.isArray(item);
}

/** @param {Sources} sources @param {string} path */
function readObject(sources, path) {
  if (!sources.trackedFiles.has(path)) return;
  const text = sources.readText(path);
  if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return;
  try {
    /** @type {unknown} */
    const value = JSON.parse(text);
    if (record(value)) return value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

/** @param {RecordValue} config */
function testConfig(config, entry = "*.ts") {
  const options = config.compilerOptions;
  return Object.keys(config).every(key => ["compilerOptions", "include"].includes(key)) &&
    Array.isArray(config.include) && config.include.length === 1 && config.include[0] === entry &&
    record(options) && options.noEmit === true && options.strict === true && options.allowImportingTsExtensions === true &&
    options.module === "NodeNext" && options.moduleResolution === "NodeNext" && options.erasableSyntaxOnly === true &&
    !["paths", "plugins", "baseUrl", "rootDirs", "outDir", "outFile"].some(key => Object.hasOwn(options, key));
}

// Node can execute erasable TypeScript directly. Excluding a file from an
// output directory is insufficient. Require a closed development package,
// an actual runner and a path from that runner to every selected helper.
/** @param {Sources} sources @param {string} dir */
function packageEntry(sources, dir) {
  const pkg = readObject(sources, posix.join(dir, "package.json"));
  if (!pkg || pkg.private !== true || pkg.type !== "module" || !record(pkg.exports) ||
      Object.keys(pkg.exports).length || !record(pkg.scripts) || !record(pkg.devDependencies)) return;
  if (Object.keys(pkg).some(key => !["private", "name", "version", "type", "exports", "engines", "scripts", "devDependencies"].includes(key))) return;
  if (Object.keys(pkg.scripts).some(key => !["check", "lint", "test"].includes(key))) return;
  const config = readObject(sources, posix.join(dir, "tsconfig.json"));
  if (!config || !testConfig(config)) return;
  const command = pkg.scripts.test;
  if (command === undefined) return rustEntry(sources, dir);
  if (typeof command !== "string") return;
  const entry = /^node --test (?:--test-concurrency=1 )?([\w-]+\.test\.ts)$/u.exec(command)?.[1];
  if (entry) return posix.join(dir, entry);
}

/** @param {Sources} sources @param {string} dir */
function rustEntry(sources, dir) {
  if (posix.basename(posix.dirname(dir)) !== "tests" || !/^[\w-]+$/u.test(posix.basename(dir))) return;
  const base = posix.dirname(dir) + "/";
  for (const file of sources.rustTests ?? []) {
    if (!file.startsWith(base) || !file.endsWith(".rs")) continue;
    const source = sources.readText(file);
    if (Buffer.byteLength(source) > MAX_SOURCE_BYTES || !source.includes('"client.ts"')) continue;
    let invalid = false;
    const lex = (/** @type {string} */ text) => tokenize(text, "rs", () => { invalid = true; });
    const tokens = lex(source);
    const find = (/** @type {string} */ code) => {
      const pattern = lex(code);
      return tokens.some((_, i) => pattern.every((t, j) => t.value === tokens[i+j]?.value && t.literal === tokens[i+j]?.literal));
    };
    const start = 'Command::new("node").current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/' + posix.basename(dir) + '")).arg("client.ts")';
    const pipes = '.arg(base).env_clear().env("PATH", std::env::var_os("PATH").unwrap()).stdin(Stdio::piped()).stdout(Stdio::piped()).kill_on_drop(true)';
    const spawned = find(start + ".spawn()") || find(start + pipes + ".spawn()");
    if (find("use tokio::process::Command;") && spawned && !invalid) return posix.join(dir, "client.ts");
  }
}

/** @param {Tool} tool */
function testCall(tool, allowDefault = false) {
  return tool.file.statements.some(statement => testBody(tool, statement, allowDefault));
}

/** @param {Tool} tool @param {string} file @param {Set<string>} edges */
function importedModules(tool, file, edges) {
  const { ts } = tool;
  for (const node of tool.file.statements) {
    if (ts.isExportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isExportAssignment(node)) return false;
    if (!ts.isImportDeclaration(node)) continue;
    const name = node.moduleSpecifier;
    if (!ts.isStringLiteral(name)) return false;
    if (!name.text.startsWith(".")) continue;
    if (!/^\.\/[\w-]+\.ts$/u.test(name.text)) return false;
    edges.add(posix.join(posix.dirname(file), name.text));
  }
  if (tool.names.some(id => ["eval", "require", "createRequire", "Function"].includes(id.text))) return false;
  return fixedChildren(tool, file, edges);
}

/** @param {Tool} tool @param {string} file @param {Set<string>} edges */
function fixedChildren(tool, file, edges) {
  const { ts } = tool;
  if (!tool.dynamicImports.length) return true;
  if (!fixedUrlImports(file, tool.file.text)) return false;
  for (const next of tool.dynamicImports) {
    const href = next.arguments[0];
    if (!href || !ts.isPropertyAccessExpression(href) || !ts.isNewExpression(href.expression)) return false;
    const [relative, base] = href.expression.arguments ?? [];
    if (!relative || !ts.isStringLiteral(relative)) return false;
    // An external checkout provides no evidence about local files.
    const directory = posix.dirname(file);
    let prefix = "";
    if (base && ts.isIdentifier(base)) {
      // fixedUrlImports already proved this is an immutable module base.
      const binding = tool.checker.getSymbolAtLocation(base)?.valueDeclaration;
      if (!binding || !ts.isVariableDeclaration(binding) || !binding.initializer || !ts.isNewExpression(binding.initializer)) return false;
      const path = binding.initializer.arguments?.[0];
      if (!path || !ts.isStringLiteral(path)) return false;
      prefix = path.text;
    }
    const target = posix.join(directory, prefix, relative.text);
    if (!target.startsWith("../")) edges.add(target);
  }
  return true;
}

/** @param {Sources} sources @param {string} entry @param {(file:string)=>boolean} allowed */
function testGraph(sources, entry, allowed) {
  const dir = posix.dirname(entry);
  const pending = new Set([entry]);
  for (const file of sources.trackedFiles) {
    if (posix.dirname(file) === dir && file.endsWith(".test.ts")) pending.add(file);
  }
  /** @type {Map<string, Set<string>>} */
  const result = new Map();
  let bytes = 0;
  for (const file of pending) {
    if (!sources.trackedFiles.has(file) || !allowed(file) || posix.dirname(file) !== dir) return;
    const text = sources.readText(file);
    bytes += Buffer.byteLength(text);
    if (bytes > MAX_SOURCE_BYTES || pending.size > 128) return;
    const tool = parseTool(text, MAX_DEPTH, true);
    if (!tool || file.endsWith(".test.ts") && !tool.file.statements.some(node => testBody(tool, node, false, true))) return;
    if (file === entry || file.endsWith(".test.ts")) {
      let valid = true;
      const tokens = tokenize(text, "ts", () => { valid = false; });
      if (!valid || tokens.some(t => t.value === "export")) return;
    }
    const children = new Set();
    if (!importedModules(tool, file, children)) return;
    result.set(file, children);
    for (const child of children) if (child.endsWith(".ts")) pending.add(child);
  }
  return result;
}

/** @param {Sources} sources @param {Set<string>} tests @param {Map<string, Set<string>>} edges
 * @param {(file:string)=>boolean} allowed */
export function nodeTypeTests(sources, tests, edges, allowed) {
  for (const file of sources.trackedFiles) {
    if (posix.basename(file) !== "tsconfig.json") continue;
    const entry = packageEntry(sources, posix.dirname(file));
    if (!entry) continue;
    try {
      const graph = testGraph(sources, entry, allowed);
      if (!graph) continue;
      tests.add(entry);
      for (const [caller, children] of graph) {
        if (caller.endsWith(".test.ts")) tests.add(caller);
        edges.set(caller, children);
      }
    } catch (error) {
      if (!(error instanceof PolicyError) || error.code !== POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY) throw error;
    }
  }
}

// These independent clients must be able to send intentionally invalid
// wire data. A signature check performed with the product codec would not
// detect a shared encoding defect. Bind the reviewed assertions, preimages
// and fault injection together and require actual test-only callers.
const oauth = "integrations/workers/auth-oauth/tests/";
const webauthn = "integrations/workers/auth-webauthn/tests/";
const sdk = "integrations/recommendations/tests/mcp-client/";

export function loopbackRunner(/** @type {string} */ path, /** @type {string} */ text) {
  // This terminal emulator binds both listeners to loopback. No exports
  // are permitted and incoming production edges still revoke test scope.
  return path === webauthn + "vault_session_host.mjs" &&
    createHash("sha256").update(text).digest("hex") === "cfe1c0678276a40a3e9c3c3e3acfcaa2e40f4ba6e593b71f75ff17622c8e8a80";
}

const reviewed = new Map([
  [sdk + "session.ts", {
    digest: "750bc2a302e70b3f6b4d340364609c4df62c586476d8c176c2e4db39a04ce356",
    parents: ["client.ts"],
  }],
  [oauth + "verify_dpop.mjs", {
    digest: "2d8b5719d7f2a2cd745b8d0b503d305561328654b796114a3b1cbee84763a098",
    parents: ["verify_runtime.mjs"],
  }],
  [oauth + "verify_rs256.mjs", {
    digest: "2355dc1e38cc565e5a1808c05f049efda71eb3161aebd12468b3a42dcafcbafc",
    parents: ["verify_runtime.mjs"],
  }],
  [oauth + "verify_grants.mjs", {
    digest: "862ce18ccfbf1051cb23604b75385e05655a20a14741174fefd9b4220ce52f48",
    parents: ["verify_runtime.mjs", "verify_sso.mjs"],
  }],
  [oauth + "verify_authorization.mjs", {
    digest: "5dd9811c7892de199064dfdd0580f5baec6dd60acf826ab1aebf756fdfb1174b",
    parents: ["verify_runtime.mjs"],
  }],
  [oauth + "verify_deployment.mjs", {
    digest: "77550748bb492d91dd8ce0dcb6de11d78a182c0d9dc5cd9eb5ed8e6eabd18100",
    parents: ["verify_runtime.mjs"],
  }],
  [oauth + "inspect_storage.mjs", {
    digest: "a1e75f5ff975eb8ee14e6cd89af4cc9ca6064f6dde159b31746acac70c78a418",
    parents: ["verify_runtime.mjs", "verify_sso.mjs"],
  }],
  [webauthn + "inspect_storage.mjs", {
    digest: "6c71607bbbf6c9c0ca457bd83817951885f1b314727c426a2b182f17c516f187",
    parents: ["verify_storage_runtime.mjs", "credential_authority_runtime.mjs"],
  }],
  ["integrations/browser/runtime.ts", {
    digest: "33b88cda420814abe2c384f62516788a8aa4bbfc73de11738bf55b1b2e0314e7",
    parents: ["hosted.test.ts", "authorization.ts", "browser.ts", "destination.test.ts"],
  }],
]);

/** @typedef {Readonly<{roles: ReadonlyMap<string,string>, edges: ReadonlyMap<string,ReadonlySet<string>>}>} Graph
 * @typedef {import("./protobuf-lex.mjs").Token} Token
 */

/** @param {Sources} sources @param {Graph} graph @param {string} path @param {string[]} parents */
function onlyTestParents(sources, graph, path, parents) {
  const required = new Set(parents.map(p => posix.join(posix.dirname(path), p)));
  for (const [caller, children] of graph.edges) {
    if (!children.has(path)) continue;
    if (graph.roles.get(caller) !== "test" || !required.delete(caller)) return false;
    if (path.endsWith("/inspect_storage.mjs")) {
      // Only the emulator may install storage inspection endpoints.
      const parent = sources.readText(caller);
      if (!/type:\s*["']ESModule["'],\s*path:\s*fileURLToPath\(new URL\([^)]*\/inspect_storage\.mjs["'][^)]*\)\),\s*contents:\s*readFileSync\(new URL\(["']\.\/inspect_storage\.mjs["'],\s*import\.meta\.url\)/u.test(parent)) return false;
    }
  }
  return required.size === 0;
}

/** @param {Sources} sources @param {Graph} graph @param {string} path @param {readonly Token[]} tokens */
export function independentSites(sources, graph, path, tokens) {
  if (path === "neon.ts" && graph.roles.get(path) === "tool") {
    const site = tokens.find(token => token.value === "export")?.offset;
    if (site !== undefined && branchConfiguration(sources)) return new Set([site]);
    return;
  }
  const review = reviewed.get(path);
  if (!review || graph.roles.get(path) !== "test" || !onlyTestParents(sources, graph, path, review.parents)) return;
  if (createHash("sha256").update(sources.readText(path)).digest("hex") !== review.digest) return;
  return reviewedOffsets(path, tokens);
}

/** @param {string} path @param {readonly Token[]} tokens */
function reviewedOffsets(path, tokens) {
  const storage = path.endsWith("/inspect_storage.mjs");
  const browser = path.endsWith("/runtime.ts");
  /** @type {Set<number>} */
  const sites = new Set();
  for (const [i, token] of tokens.entries()) {
    if (token.offset === undefined) continue;
    if (path === sdk + "session.ts") {
      if (token.value === "export" && ["APPLICATION", "Session"].includes(tokens[i+2]?.value ?? "")) sites.add(token.offset);
      continue;
    }
    if (token.value === "JSON" || token.value === "json" && tokens[i-1]?.value === ".") sites.add(token.offset);
    if (storage && token.value === "export") sites.add(token.offset);
    if (browser && token.value === "export" && tokens[i+2]?.value === "CheckFailure") sites.add(token.offset);
    if (browser && token.literal?.startsWith("export default { fetch() { return new Response(null,")) sites.add(token.offset);
  }
  return sites;
}

// The root CLI reads a policy for expiring development branches. Check the
// whole callback so this role cannot hide an exported model or a loader.
/** @param {Sources} sources */
export function branchConfiguration(sources) {
  if (!sources.trackedFiles.has("neon.ts")) return false;
  const config = readObject(sources, "tsconfig.neon.json");
  const pkg = readObject(sources, "package.json");
  if (!config || !testConfig(config, "neon.ts") || pkg?.private !== true ||
      !record(pkg.exports) || Object.keys(pkg.exports).length || !record(pkg.dependencies) ||
      typeof pkg.dependencies["@neon/config"] !== "string" || !record(pkg.scripts) ||
      Object.keys(pkg).some(key => !["private", "type", "exports", "dependencies", "scripts"].includes(key))) return false;
  const command = pkg.scripts["check:typescript"];
  if (typeof command !== "string" || !/^(?:[\w.-]+\/)*tsc --project tsconfig\.neon\.json --noEmit(?: && |$)/u.test(command)) return false;
  const source = sources.readText("neon.ts");
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES || source.includes("\\")) return false;
  const tool = parseTool(source, MAX_DEPTH, true);
  if (!tool) return false;
  const expected = `import { defineConfig } from "@neon/config/v1";
    export default defineConfig({ auth: false, branch: (branch) => {
      if (branch.isDefault) { return {}; }
      if (!branch.exists) { return { ttl: "7d" }; }
      return {};
    }, });`;
  let invalid = false;
  const lex = (/** @type {string} */ text) => tokenize(text, "ts", () => { invalid = true; });
  const tokens = lex(source), policy = lex(expected);
  return !invalid && tokens.length === policy.length &&
    tokens.every((t, i) => policy[i]?.value === t.value && policy[i]?.literal === t.literal);
}

// Vector modules must be loaded in both test and archive programs.
/** @param {Sources} sources @param {string} path @param {readonly Token[]} tokens */
export function previewFixtureSites(sources, path, tokens) {
  if (path.startsWith("packages/ts/test/")) return wasmExercise(sources, path);
  const vector = path === "integrations/mcp/test-vectors.ts";
  const declarations = privateFixtures.get(path);
  if ((!vector && !declarations) || !sources.trackedFiles.has("tsconfig.package.json")) return;
  if (!verifiedPreview(sources) || !previewCompilations(sources, path)) return;
  if (vector) return vectorOffsets(tokens);
  if (!declarations) return;
  const statements = tokens.flatMap((item, at) => item.value === "export" ? [{ item, at }] : []);
  if (statements.length !== declarations.length) return;
  const independent = new Set();
  for (const [index, { item: token, at }] of statements.entries()) {
    const declaration = declarations[index];
    if (token.offset === undefined || !declaration ||
        !declaration.every((piece, i) => tokens[at + i + 1]?.value === piece)) return;
    independent.add(token.offset);
  }
  return { independent, sites: new Set(), uncertain: new Set() };
}

const privateFixtures = new Map([
  ["integrations/mcp/messaging-test-catalog.ts", [["function", "tool"], ["const", "tools"]]],
  ["integrations/mcp/messaging-test-controls.ts", [["function", "testControls"]]],
  ["integrations/mcp/messaging-test-trust.ts", [["function", "testTrust"]]],
  ["integrations/mcp/messaging-test-workflow.ts", [["{", "analyst", ",", "editor", ",", "errorIs",
    ",", "fixture", ",", "id", ",", "lead", ",", "owner", ",", "planFor", ",", "response",
    ",", "result", ",", "signal", "}"]]],
]);

/** @param {Sources} sources @param {string} path */
export function previewCompilations({ trackedFiles, readText }, path) {
  const ts = compiler();
  const host = packageHost(ts, readText, "", trackedFiles, false);
  const config = ts.readConfigFile("/pkg/tsconfig.package.json", host.readFile);
  if (config.error || !Array.isArray(config.config.include)) return;
  const files = [...trackedFiles].filter(file => file.startsWith("integrations/mcp/"));
  const roots = [];
  for (const item of config.config.include) {
    if (item === "integrations/mcp/generated/**/*.js") {
      roots.push(...files.filter(file => file.startsWith("integrations/mcp/generated/") && file.endsWith(".js")));
    } else if (files.includes(item)) roots.push(item);
    else return;
  }
  /** @param {string[]} entries */
  function compile(entries) {
    return ts.createProgram(entries.map(file => "/pkg/" + file), {
      allowJs: true, noLib: true, noEmit: true, strict: true, types: [],
      module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
      target: ts.ScriptTarget.ES2024, allowImportingTsExtensions: true,
    }, host);
  }
  if (!roots.length) return;
  const published = compile(roots);
  if (published.getSyntacticDiagnostics().length || published.getSourceFile("/pkg/" + path) ||
      published.getSourceFiles().some(file => file.fileName.endsWith(".test.ts")) ||
      !roots.every(file => published.getSourceFile("/pkg/" + file))) return;
  const tests = files.filter(file => /^integrations\/mcp\/[^/]+\.test\.ts$/u.test(file));
  const checked = compile(tests);
  const archive = compile(["scripts/check-package.mjs"]);
  if (checked.getSyntacticDiagnostics().length || !checked.getSourceFile("/pkg/" + path) ||
      archive.getSyntacticDiagnostics().length) return;
  if (!archive.getSourceFile("/pkg/scripts/check-package.mjs")) return;
  const usedByArchive = !!archive.getSourceFile("/pkg/" + path);
  if (privateFixtures.has(path) ? usedByArchive : !usedByArchive) return;

  return true;
}

/** @param {readonly Token[]} tokens */
function vectorOffsets(tokens) {
  const exports = new Set(["vectors", "roleIssuanceVector", "credentialVerificationVector",
    "credentialStatusVector", "rpcResult", "initializeReply", "initializedNotification", "text", "success", "refusal"]);
  const inputs = new Set(["fixtureBytes", "roleFixtureBytes", "verificationFixtureBytes", "statusFixtureBytes"]);
  const independent = new Set();
  const sites = new Set();
  for (const [i, token] of tokens.entries()) {
    if (token.offset === undefined) continue;
    if (token.value === "JSON" && tokens.slice(i + 1, i + 6).map(t => t.value).join("") === ".stringify(content)") {
      sites.add(token.offset);
    }
    if (token.value === "export" && exports.delete(tokens[i + 2]?.value ?? "")) independent.add(token.offset);
    if (token.value === "JSON" && tokens.slice(i + 1, i + 4).map(t => t.value).join("") === ".parse(" &&
        inputs.delete(tokens[i + 4]?.value ?? "") && tokens[i + 5]?.value === ")") sites.add(token.offset);
  }
  if (exports.size || inputs.size || sites.size !== 5) return;
  return { independent, sites, uncertain: new Set() };
}

/** @param {Sources} sources */
export function verifiedPreview({trackedFiles, readText}) {
  if (!trackedFiles.has("integrations/mcp/test-vectors.ts")) return false;
  const digest = createHash("sha256");
  const metadata = new Set([".gitignore", "LICENSE-APACHE", "LICENSE-MIT", "NOTICE"]);
  for (const file of [...trackedFiles].sort()) {
    if (metadata.has(file) || file.endsWith(".md")) continue;
    const text = readText(file);
    if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return false;
    digest.update(file).update("\0").update(createHash("sha256").update(text).digest());
  }
  return digest.digest("hex") === "1b793a703f8cd639f709857497d1941f65af245bd1826706e195fa7a3015667f";
}

/** @param {Sources} sources @param {string} root */
function privateQuickstart(sources, root) {
  const app = readObject(sources, root + "package.json");
  const config = readObject(sources, root + "tsconfig.json");
  return app?.private === true && record(config?.compilerOptions) &&
    config.compilerOptions.strict === true && Array.isArray(config.include) &&
    config.include.length === 1 && config.include[0] === "*.ts";
}

// The installed quickstart compiles outside the SDK against the actual npm
// archives. Its documentation functions demonstrate calls, and are never
// copied into the packages. Require the reviewed installation graph before
// using any region. This grants no evidence for data types or serialization.
/** @param {Sources} sources @param {Map<string, Set<number>>} result */
function installedSnippets(sources, result) {
  const root = "examples/quickstart/typescript/";
  const manifest = readObject(sources, "examples/quickstart/snippets.json");
  if (!privateQuickstart(sources, root)) return;
  const sdk = readObject(sources, "packages/ts/package.json");
  if (manifest?.sourceRepository !== "reallyme/identity" || manifest.schemaVersion !== 1 ||
      !Array.isArray(manifest.snippets) || typeof sdk?.version !== "string") return;
  /** @type {Map<string, Tool>} */
  const modules = new Map();
  for (const entry of manifest.snippets) {
    if (!record(entry) || entry.language !== "typescript") continue;
    const path = entry.sourcePath;
    if (typeof path !== "string" || !path.startsWith(root) ||
        !/^[a-z0-9-]+\.ts$/u.test(path.slice(root.length)) || !sources.trackedFiles.has(path) ||
        typeof entry.region !== "string" || entry.region !== entry.id ||
        !record(entry.testedAgainst) || entry.testedAgainst.sdkVersion !== sdk.version) continue;
    const tool = modules.get(path) ?? parseTool(sources.readText(path), MAX_DEPTH, true);
    if (!tool) continue;
    modules.set(path, tool);
    for (const site of snippetSites(tool, entry.region) ?? []) {
      const sites = result.get(path) ?? new Set();
      sites.add(site);
      result.set(path, sites);
    }
  }
}

/** @param {Sources & {generated?:ReadonlySet<string>}} sources */
export function installedExercises(sources) {
  /** @type {Map<string, Set<number>>} */
  const result = new Map();
  if (!installedPackage(sources)) return result;
  installedSnippets(sources, result);
  const suite = "packages/ts/test/", reruns = requiredWasmSuites(sources);
  /** @type {Set<string>} */
  const active = new Set();
  /** @type {Map<string, Tool>} */
  const modules = new Map();
  for (const file of sources.trackedFiles) {
    if (!file.startsWith(suite) || !/^[^/]+\.mjs$/u.test(file.slice(suite.length))) continue;
    const tool = parseTool(sources.readText(file), MAX_DEPTH);
    if (!tool) return result;
    modules.set(file, tool);
    const env = reruns.get(file);
    if (file.endsWith(".test.mjs") && (testCall(tool, true) || (env && fixtureTest(tool, env)))) active.add(file);
  }
  for (const file of active) {
    const tool = modules.get(file);
    if (!tool) return new Map();
    for (const item of tool.file.statements) {
      if (!tool.ts.isImportDeclaration(item) || !tool.ts.isStringLiteral(item.moduleSpecifier)) continue;
      const specifier = item.moduleSpecifier.text;
      if (/^\.\/[\w-]+\.mjs$/u.test(specifier)) active.add(suite + specifier.slice(2));
    }
    if (!file.endsWith(".test.mjs")) result.set(file, exerciseExports(tool));
  }
  return result;
}
