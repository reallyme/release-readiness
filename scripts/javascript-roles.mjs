// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import vm from "node:vm";
import { branchConfiguration, loopbackRunner, nodeTypeTests } from "./javascript-test-programs.mjs";
import { generatorCommand } from "./javascript-descriptors.mjs";
import { managedCommand } from "./javascript-verification.mjs";
import { parseTool } from "./typescript-compiler.mjs";
import { moduleTokens, hasExport } from "./javascript-fixtures.mjs";
import { fixedUrlImports, runsWorkflowCheck, stableRunner } from "./javascript-evidence.mjs";
import { MAX_DEPTH, CONTRACT_SUFFIX, MAX_SOURCE_BYTES, nameKey } from "./protobuf-lex.mjs";
import { scrubJavaScriptCommentsAndStrings } from "./core-scrub.mjs";
import { dedicatedTest, verificationTool } from "./protobuf-package-surface.mjs";
import { builtinTargets, managedRunnerImport, aliasExposures, generatedPackageExports, privateLocalImports } from "./javascript-module-scope.mjs";

/** @typedef {import("./protobuf-lex.mjs").Token} Token
 * @typedef {Readonly<Record<string, unknown>>} Manifest
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, generated: ReadonlySet<string>,
 *   rustTests?: ReadonlySet<string>, generatorInputs?: ReadonlySet<string>, commands: ReadonlySet<string>, readText: (path:string) => string,
 *   decode: (source:string) => string}>} Sources
 * @typedef {ReadonlyMap<string, ReadonlySet<string>>} Graph
 */

// Node's parser identifies real module requests, including re-exports and
// escaped specifiers. Never link, instantiate or evaluate consumer modules.
// The VM API requires a process flag. Do not inherit preload hooks.
if (import.meta.main) {
  /** @type {unknown} */
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (!Array.isArray(input) || !input.every(source => typeof source === "string")) process.exitCode = 1;
  else {
    const requests = input.map(source =>
      new vm.SourceTextModule(source).moduleRequests.map(request => request.specifier));
    process.stdout.write(JSON.stringify(requests));
  }
}

/** @param {string[]} sources @returns {string[][] | undefined} */
function moduleRequests(sources) {
  const result = spawnSync(process.execPath, ["--experimental-vm-modules", import.meta.filename], {
    env: {}, input: JSON.stringify(sources), encoding: "utf8", timeout: 10_000, maxBuffer: MAX_SOURCE_BYTES,
  });
  if (result.status !== 0 || result.error) return;
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(result.stdout);
    if (Array.isArray(parsed) && parsed.length === sources.length &&
        parsed.every(row => Array.isArray(row) && row.every(s => typeof s === "string"))) return parsed;
  } catch {
    return;
  }
}

/** @param {unknown} value @returns {value is Manifest} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value @param {number} [depth] @returns {boolean} */
function distTarget(value, depth = 0) {
  if (typeof value === "string") return /^\.\/dist\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)+$/u.test(value);
  return depth < 8 && record(value) && Object.keys(value).length > 0 &&
    Object.values(value).every(target => distTarget(target, depth + 1));
}

/** @param {Manifest} pkg @param {string} directory @param {Sources} sources */
function packageScope(pkg, directory, sources) {
  const alternate = ["bin", "browser", "typesVersions", "directories",
    "react-native", "source", "unpkg", "jsdelivr", "bundledDependencies"];
  if (Object.hasOwn(pkg, "publishConfig") && (!record(pkg.publishConfig) ||
      Object.keys(pkg.publishConfig).some(key => !["access", "registry"].includes(key)))) return;
  if (alternate.some(key => Object.hasOwn(pkg, key))) return;
  // Bare package aliases do not appear in the relative reachability graph.
  // An alias pointing into a tool or test could make it callable by production.
  if (Object.hasOwn(pkg, "imports") && (pkg.private !== true ||
      !privateLocalImports(pkg.imports, directory, sources.trackedFiles,
        file => !verificationTool(file) && !testPath(file)))) return;
  const legacy = ["main", "module", "types", "typings"].filter(key => Object.hasOwn(pkg, key));
  if (pkg.private === true && !legacy.length && generatedPackageExports(pkg.exports, directory, sources.generated)) {
    return "private";
  }
  if (pkg.private === true && !Object.hasOwn(pkg, "exports") && !legacy.length) return "command";
  if (Array.isArray(pkg.files) && pkg.files.includes("dist") &&
      pkg.files.every(file => typeof file === "string" && /^(?:dist|LICENSE|NOTICE|README\.md)$/u.test(file)) &&
      distTarget(pkg.exports) && legacy.every(key => distTarget(pkg[key]))) return "dist";
}

/** @param {string} path @param {Sources} sources */
function packageBoundary(path, sources) {
  const { trackedFiles, readText } = sources;
  let dir = posix.dirname(path);
  let scope;
  let command = false;
  while (true) {
    const manifest = posix.join(dir, "package.json");
    if (trackedFiles.has(manifest)) {
      /** @type {unknown} */
      let pkg;
      try {
        pkg = JSON.parse(readText(manifest));
      } catch {
        return;
      }
      if (!record(pkg)) return;
      const kind = packageScope(pkg, dir, sources);
      if (!kind) return;
      const relative = posix.relative(dir, path);
      if (kind === "dist" && !/^(?:scripts|tools|tests?|__tests__)\//u.test(relative)) return;
      if (scope === undefined || kind === "command") scope = kind;
      if (record(pkg.scripts)) command ||= Object.entries(pkg.scripts).some(([name, script]) =>
        /^(?:test|build|lint|check|verify|pack|prepack)(?::[\w:-]+)?$/u.test(name) &&
        typeof script === "string" && script.split(/ +&& +/u).some(part =>
          part === "node " + relative || part === "node ./" + relative));
    }
    if (dir === ".") return { scope, command };
    dir = posix.dirname(dir);
  }
}

/** @param {string} path */
function testPath(path) {
  return /(?:^|\/)(?:tests?|__tests__)\//u.test(path) || /\.(?:test|spec)\.mjs$/u.test(path);
}

/** @param {string} path */
function helperPath(path) {
  return path.endsWith(".mjs") &&
    !/(?:^|\/)(?:src|sources|dist|adapters?|facades?|wrappers?)\//iu.test(path);
}

/** @param {string} path */
function eligible(path) {
  return helperPath(path) && (verificationTool(path) || testPath(path));
}

/** @param {readonly Token[]} tokens @param {readonly string[]} requests @param {string} code */
function bufDriver(tokens, requests, code) {
  return requests.includes("node:child_process") &&
    tokens.some((t, i) => t.literal === "buf" && tokens[i - 2]?.value === "spawnSync" && tokens[i + 3]?.literal === "convert") &&
    /; process \. stdout \. write \( [a-zA-Z_]\w* \. stdout \) ;$/u.test(code);
}

/** @param {readonly Token[]} tokens @param {readonly string[]} requests */
function processEntry(tokens, requests, plugin = false) {
  const code = tokens.map(t => t.value).join(" ");
  const guarded = code.includes("if ( import . meta . main )") || (requests.includes("node:url") &&
    code.includes("fileURLToPath ( import . meta . url ) = = = process . argv [ 1 ]"));
  if (guarded && code.includes("process . exitCode =")) return true;
  // A process script can consume arguments and terminate. An exporting
  // module needs an independent entry point or an actual caller.
  if (hasExport(tokens)) return false;
  // A reviewed driver can delegate framing to Buf. Its codecs are still checked.
  if (plugin && bufDriver(tokens, requests, code)) return true;
  if (code.includes("process . stdin") && code.includes("fromBinary ( CodeGeneratorRequestSchema ,") &&
      code.includes("process . stdout . write ( toBinary ( CodeGeneratorResponseSchema ,")) return true;
  if (!code.includes("process . argv")) return false;
  return /\bprocess \. (?:exit \(|exitCode =|stdout \. write \()/u.test(code) ||
    (requests.includes("node:fs") && code.includes("writeFileSync (") && code.includes("readFileSync (")) ||
    (requests.includes("node:assert/strict") && code.includes("assert .") && code.includes("readFileSync (")) ||
    (code.includes("import ( process . env . RELEASE_READINESS_CORE_URL )") &&
      code.includes("= createReleaseReadinessContext ("));
}

/** @param {readonly Token[]} tokens @param {readonly string[]} requests */
function localRequests(tokens, requests) {
  const edges = new Set(requests);
  for (const [i, token] of tokens.entries()) {
    if (!token.literal || token.quote === "`" || tokens[i - 1]?.value !== "(") continue;
    const method = tokens[i - 2]?.value;
    if (method === "import" && tokens[i + 1]?.value === ")") edges.add(token.literal);
    if (method !== "URL" && !(method === "register" && requests.includes("node:module"))) continue;
    if (method === "URL" && tokens[i - 3]?.value !== "new") continue;
    if (tokens.slice(i + 1, i + 8).map(t => t.value).join("") === ",import.meta.url)") edges.add(token.literal);
  }
  return edges;
}

/** @param {Iterable<string>} roots @param {Graph} edges */
function reachable(roots, edges) {
  const reached = new Set(roots);
  for (const file of reached) {
    for (const destination of edges.get(file) ?? []) reached.add(destination);
  }
  return reached;
}

/** @param {string} path @param {string} source @param {string[]} imports @param {readonly Token[]} tokens */
function testEntry(path, source, imports, tokens) {
  if (!testPath(path)) return false;
  if (loopbackRunner(path, source) || (imports.includes("node:test") && dedicatedTest(path, source))) return true;
  // Some conformance executables use assertions directly. Keep checking the
  // entire body, including any codecs, even when tracing their imports.
  if (!imports.includes("node:assert/strict") || hasExport(tokens)) return false;
  return tokens.some((token, i) => token.value === "assert" && tokens[i + 1]?.value === "." &&
    tokens[i + 3]?.value === "(");
}

/** @param {string} path @param {string} reference */
function resolveRequest(path, reference) {
  if (!/^\.{1,2}\//u.test(reference)) return;
  if (/[\\%]/u.test(reference)) return;
  return posix.join(posix.dirname(path), reference.split(/[?#]/u)[0] ?? "");
}

/** @param {string} path @param {readonly Token[]} tokens @param {readonly string[]} imports
 * @param {ReadonlySet<string>} files */
function childModules(path, tokens, imports, files) {
  const children = new Set();
  for (const ref of localRequests(tokens, imports)) {
    const child = resolveRequest(path, ref);
    if (child && files.has(child)) children.add(child);
  }
  return children;
}

/** @param {Sources} sources @param {string} path @param {readonly Token[]} tokens @param {readonly string[]} imports */
function toolEntry(sources, path, tokens, imports) {
  return processEntry(tokens, imports, sources.generatorInputs?.has(path)) || !hasExport(tokens) && generatorCommand(sources, path);
}
/** @param {Sources} sources @param {string[]} paths @param {string[][]} requests @param {ReadonlySet<string>} closed */
function invocationGraph(sources, paths, requests, closed) {
  const { commands, readText } = sources;
  const edges = new Map();
  const tests = new Set(), tools = new Set();
  const files = new Set([...paths, ...closed]);
  if (new Set([...files].map(path => path.toLowerCase())).size !== files.size) return;
  for (const [index, path] of paths.entries()) {
    const imports = requests[index];
    const boundary = packageBoundary(path, sources);
    if (!boundary || !imports) continue;
    const source = readText(path);
    const tokens = moduleTokens(source, boundary);
    if (!tokens) continue;
    if (testEntry(path, source, imports, tokens)) tests.add(path);
    const children = childModules(path, tokens, imports, files);
    const checks = hasExport(tokens) ? undefined : runsWorkflowCheck(path, source, commands, files);
    if (verificationTool(path) && (checks || commands.has(path) || boundary.command || toolEntry(sources, path, tokens, imports))) tools.add(path);
    if (managedCommand(sources, path, source, () => !hasExport(tokens) && runnerImport(path, source, true))) tools.add(path);
    if (checks) checks.forEach(child => children.add(child));
    // A closed private package can also have unregistered build callers.
    // Keep the caller in the graph so a production import invalidates both.
    if (eligible(path) && children.size && [...children].every(child => closed.has(child)) &&
        !hasExport(tokens)) tools.add(path);
    edges.set(path, children);
  }
  nodeTypeTests(sources, tests, edges, file => packageBoundary(file, sources)?.scope === "private");
  if (branchConfiguration(sources)) {
    edges.set("neon.ts", new Set());
    tools.add("neon.ts");
  }
  return classifyModules(tests, tools, edges, closed);
}

/** @param {ReadonlySet<string>} tests @param {ReadonlySet<string>} tools @param {Graph} edges
 * @param {ReadonlySet<string>} closed */
function classifyModules(tests, tools, edges, closed) {
  const testOnly = reachable(tests, edges);
  const building = reachable(tools, edges);
  for (const path of building) testOnly.delete(path);
  const roles = new Set([...building, ...testOnly].filter(p => edges.has(p)));
  for (const path of closed) {
    if (!path.endsWith(".mjs") || edges.has(path)) roles.add(path);
  }
  return { roles, testOnly, edges };
}

// A tracked local base with no aliases cannot redirect an import. Keep
// external presets, inheritance chains and ambiguous options conservative.
/** @param {string} file @param {string} source @param {ReadonlySet<string>} files
 * @param {(path:string) => string} read */
function localOptions(file, source, files, read) {
  try {
    const config = JSON.parse(source);
    if (!record(config) || config.extends !== "./tsconfig.json") return source;
    const parent = posix.join(posix.dirname(file), "tsconfig.json");
    if (parent === file || !files.has(parent)) return source;
    const base = JSON.parse(read(parent));
    if (!record(base) || base.extends !== undefined || !record(base.compilerOptions)) return source;
    const options = base.compilerOptions;
    if (["paths", "baseUrl", "rootDirs", "plugins"].some(key => Object.hasOwn(options, key))) return source;
    return JSON.stringify({ compilerOptions: config.compilerOptions });
  } catch {
    return source;
  }
}

// A trusted runner passes its own module URL. Account for every actual
// loader in the syntax tree before excluding that one import from exposure.
/** @param {string} path @param {string} source */
function runnerImport(path, source, entry = false) {
  if (!verificationTool(path) || !source.includes("RELEASE_READINESS_CORE_URL")) return false;
  const tool = parseTool(source, MAX_DEPTH);
  if (!tool || !stableRunner(tool) || tool.names.some(id => ["require", "globalThis", "eval"].includes(id.text))) return false;
  return managedRunnerImport(tool, entry);
}

// Positive edges require parser or literal call evidence. For exclusion,
// consider even ambiguous references from outside the closed graph. A
// production caller of a wrapper also disqualifies every transitive helper.
/** @param {Sources} sources @param {ReadonlySet<string>} roles @param {Graph} edges @param {ReadonlySet<string>} [noEmit] */
export function exposedModules({ trackedFiles, readText, decode }, roles, edges, noEmit = new Set()) {
  const exposed = new Set([...trackedFiles].filter(path => !roles.has(path)));
  const byName = new Map();
  for (const path of roles) {
    const key = posix.basename(path, posix.extname(path)).toLowerCase();
    if (!byName.has(key)) byName.set(key, new Set());
    byName.get(key).add(path);
  }
  // Set iteration visits newly exposed callers as well, including a
  // previously private tool reached through a dynamic production loader.
  for (const path of exposed) {
    for (const child of edges.get(path) ?? []) exposed.add(child);
    if (/(?:^|\/)[tj]sconfig(?:\.[^/]+)?\.json$/iu.test(path)) {
      const source = readText(path);
      if (/"(?:paths|baseUrl|plugins|extends)"\s*:/u.test(source)) {
        for (const target of aliasExposures(path, localOptions(path, source, trackedFiles, readText), roles)) exposed.add(target);
      }
    }
    if (!/\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/iu.test(path)) continue;
    const source = readText(path);
    if (source.length > MAX_SOURCE_BYTES) return roles;
    const decoded = decode(scrubJavaScriptCommentsAndStrings(source, { preserveStrings: true }))
      .replace(/%([0-9a-f]{2})/giu, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
    if (/\b(?:import|require)\s*\(\s*(?!\s*['"][^'"\r\n]+['"]\s*(?:[,)]))/u.test(decoded) && !runnerImport(path, source)) {
      const targets = fixedUrlImports(path, source) ?? builtinTargets(path, source);
      if (!targets) return roles;
      for (const key of targets) for (const file of byName.get(key) ?? []) exposed.add(file);
    }
    for (const [, key, extension] of decoded.matchAll(/(?:["'`/])([\w.-]+?)(\.[cm]?[jt]s)?(?=["'`?#])/gu)) {
      for (const file of byName.get(key?.toLowerCase()) ?? []) {
        // An explicit ES module specifier cannot select a no-emit .ts entry.
        if (extension !== ".mjs" || !noEmit.has(file)) exposed.add(file);
      }
    }
  }
  return exposed;
}

/** @param {Sources} sources @returns {{roles: ReadonlyMap<string, "test" | "tool">, edges: Graph} | undefined} */
export function javascriptRoles(sources) {
  const paths = [], closed = new Set();
  let bytes = 0;
  for (const path of sources.trackedFiles) {
    if (sources.generated.has(path)) continue;
    if (verificationTool(path) && /\.[cm]?[jt]s$/u.test(path) &&
        packageBoundary(path, sources)?.scope === "private") closed.add(path);
    // Follow helper modules outside conventional tool directories only
    // inside a package with a closed export map. A helper needs a verified
    // caller and loses its role if a production edge also reaches it.
    if (!helperPath(path) || !eligible(path) && packageBoundary(path, sources)?.scope !== "private") continue;
    const size = Buffer.byteLength(sources.readText(path));
    bytes += size;
    if (size > MAX_SOURCE_BYTES || bytes > MAX_SOURCE_BYTES * 4) return;
    paths.push(path);
  }
  if (!paths.length && !closed.size && ![...sources.trackedFiles].some(file => file.endsWith("tsconfig.json") || file === "neon.ts")) return;
  const requests = paths.length ? moduleRequests(paths.map(path => sources.readText(path))) : [];
  if (!requests) return;
  const graph = invocationGraph(sources, paths, requests, closed);
  if (!graph) return;
  const noEmit = new Set([...graph.testOnly].filter(file => file.endsWith(".ts") && graph.edges.has(file)));
  const exposed = exposedModules(sources, graph.roles, graph.edges, noEmit);
  const selected = new Map();
  for (const path of graph.roles) {
    if (!exposed.has(path)) selected.set(path, graph.testOnly.has(path) ? "test" : "tool");
  }
  return { roles: selected, edges: graph.edges };
}

/** @typedef {Readonly<{names: ReadonlyMap<string, unknown>, operations: ReadonlySet<string>}>} Schema */

/** @param {string | undefined} name @param {Schema} schema @param {boolean} testLiteral */
function helperName(name, schema, testLiteral = false) {
  if (!name || !/^[\w$]+$/u.test(name)) return false;
  const key = nameKey(name);
  return !schema.names.has(key) && (testLiteral || !schema.operations.has(key)) &&
    !(/^[A-Z]/u.test(name) && CONTRACT_SUFFIX.test(name));
}

/** @param {readonly Token[]} tokens @param {number} start @param {Schema} schema */
function localList(tokens, start, schema) {
  for (let i = start; i < tokens.length; i += 2) {
    if (!helperName(tokens[i]?.value, schema)) return false;
    if (tokens[i + 1]?.value === "}") return tokens[i + 2]?.value === ";";
    if (tokens[i + 1]?.value !== ",") return false;
  }
  return false;
}

/** @param {readonly Token[]} tokens @param {number} start @param {boolean} objectOnly */
function singleConstant(tokens, start, objectOnly = false) {
  if (tokens[start]?.value !== "=") return false;
  let depth = 0;
  for (let j = start + 1; j < tokens.length; j++) {
    const value = tokens[j]?.value ?? "";
    if (["(", "[", "{"].includes(value)) depth++;
    if ([")", "]", "}"].includes(value)) depth--;
    if (objectOnly && depth === 0) return value === "}" && tokens[j + 1]?.value === ";";
    if (depth < 0 || !depth && [",", "export"].includes(value)) return false;
    if (!depth && value === ";") return true;
  }
  return false;
}

/** @param {readonly Token[]} tokens @param {string} name */
function localConstantObject(tokens, name) {
  let depth = 0;
  for (const [i, token] of tokens.entries()) {
    if (depth === 0 && token.value === "const" && tokens[i + 1]?.value === name &&
        tokens[i + 3]?.value === "{" && singleConstant(tokens, i + 2, true)) return true;
    if (["(", "[", "{"].includes(token.value)) depth++;
    if ([")", "]", "}"].includes(token.value)) depth--;
  }
  return false;
}

/** @param {readonly Token[]} tokens @param {number} i @param {"test" | "tool"} role
 * @param {Schema} schema */
function toolDefaultExport(tokens, i, role, schema) {
  const name = tokens[i + 2]?.value;
  return role === "tool" && !!name && helperName(name, schema) &&
    tokens[i + 3]?.value === ";" && localConstantObject(tokens, name);
}

// A test vector may identify the operation it exercises. Only a complete
// string literal rules out an implementation, alias or computed initializer.
/** @param {readonly Token[]} tokens @param {number} i */
function stringConstant(tokens, i) {
  const quote = tokens[i + 4]?.quote;
  return tokens[i + 1]?.value === "const" && tokens[i + 3]?.value === "=" &&
    (quote === '"' || quote === "'") && tokens[i + 5]?.value === ";";
}

// This decision applies only to an export token. A local helper can still
// duplicate a contract, provide an RPC or construct a prohibited wire format.
/** @param {readonly Token[]} tokens @param {number} i @param {"test" | "tool" | undefined} role
 * @param {Schema} schema */
export function roleExport(tokens, i, role, schema) {
  if (!role) return false;
  const kind = tokens[i + 1]?.value;
  if (kind === "{") return localList(tokens, i + 2, schema);
  if (kind === "default") return toolDefaultExport(tokens, i, role, schema);
  if (kind === "*") return role === "test" && tokens[i + 2]?.value === "from" &&
    /^\.\.\/dist\/(?:[\w-]+\/)*[\w-]+\.js(?:\?[\w-]+)?$/u.test(tokens[i + 3]?.literal ?? "");
  const index = kind === "async" ? i + 2 : i + 1;
  if (tokens[index]?.value === "function") {
    const name = tokens[index + 1]?.value === "*" ? tokens[index + 2]?.value : tokens[index + 1]?.value;
    // A lower-case function in a closed tool can operate on a similarly
    // named message. RPC ownership applies to every function spelling.
    return !!name && (/^[a-z]/u.test(name) ? !schema.operations.has(nameKey(name)) : helperName(name, schema));
  }
  const name = tokens[index + 1]?.value;
  if (!helperName(name, schema, role === "test" && stringConstant(tokens, i))) return false;
  if (kind === "class") return name?.endsWith("Error") && tokens[i + 3]?.value === "extends" &&
    tokens[i + 4]?.value === "Error" && tokens[i + 5]?.value === "{";
  return kind === "const" && singleConstant(tokens, i + 3);
}

/** @param {readonly Token[]} tokens @param {number} i */
function metadataProperty(tokens, i) {
  const before = tokens[i - 1]?.value;
  if (before === "{" || before === ",") return tokens[i + 1]?.value === ":";
  if (before !== ".") return false;
  if (tokens.slice(Math.max(0, i - 4), i + 2).map(t => t.value).join("") === "WebAssembly.Module.exports(") {
    return true;
  }
  const receiver = tokens[i - 2]?.value;
  if (!receiver || ["module", "global", "globalThis", "window", "self", "this"].includes(receiver)) return false;
  // Reads of manifest.exports do not create exports. Keep assignments and
  // opaque property receivers blocking even inside a workflow command.
  if (!/^[a-zA-Z_$][\w$]*$/u.test(receiver)) return false;
  const next = tokens[i + 1]?.value;
  if (next === "=") return tokens[i + 2]?.value === "=";
  if (next === "." && ["every", "filter", "flatMap", "map", "some"].includes(tokens[i + 2]?.value ?? "")) {
    return tokens[i + 3]?.value === "(";
  }
  return [";", ",", ")", "]", "!", "["].includes(next ?? "");
}

/** @param {readonly Token[]} tokens */
export function localModuleNames(tokens) {
  const local = new Set();
  const scopes = [false];
  for (const [i, { value }] of tokens.entries()) {
    if (value === "{") scopes.push(false);
    if (value === "}" && scopes.length > 1) scopes.pop();
    // A numeric index cannot select the CommonJS exports property.
    if (value === "module" && tokens[i + 1]?.value === "[" && /^\d+$/u.test(tokens[i + 2]?.value ?? "") &&
        tokens[i + 3]?.value === "]") local.add(i);
    if (value !== "exports") continue;
    if (tokens[i - 1]?.value === "const" && tokens[i + 1]?.value === "=") scopes[scopes.length - 1] = true;
    const member = tokens[i - 1]?.value === "." && tokens[i - 2]?.value !== ".";
    if (metadataProperty(tokens, i) || (!member && scopes.includes(true))) local.add(i);
  }
  return local;
}
