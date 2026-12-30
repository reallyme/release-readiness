// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { pythonOperations } from "./protobuf-python-operations.mjs";
import { readerProgram, signedWalletReplay, wheelSuite } from "./sdk-test-programs.mjs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
export { kotlinTestEvidence } from "./protobuf-kotlin-tests.mjs";
import { MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";
import { posix } from "node:path";
import { extractTypeScriptPublishedApi, packageLayout, privateLiteralUnion } from "./typescript-api.mjs";
import { privateLocalImports } from "./javascript-module-scope.mjs";

/** @typedef {Readonly<Record<string, unknown>>} Metadata
 * @typedef {(path: string) => string} ReadText
 * @typedef {(path: string, directory: string, files: ReadonlyArray<string>) => string | undefined} ReadModule
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: ReadText}>} Sources
 * @typedef {Map<string, Set<string>>} PublicNames */

/** @param {unknown} value @returns {value is Metadata} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The last single-file policy cores are dependencies of legacy consumers.
// Identify the whole published module independently of the checkout's pins.
// This proves neither generated status nor eligibility for size exclusions.
const LEGACY_POLICY_CORES = new Set([
  "37109f53b6420bc5fc88319c165254bf85e88364485a6557a356e10c0c74aafc", // v0.9.18
  "9627edac1df2a3df6441f109d87614091f52eced7d3cc4cfc63aac3226985852", // v0.9.19
  "f369efba24cff39e47cc86b92f9a7698526df3e1f54295a166a78ee8fd77be44", // v0.9.20
  "d0c70bc15b087d1aec2e5db08602aee09ce27f98118dfe68ce75643b0467312b", // v0.9.21
  "9de8a796079316e5ec76f1cccb3e35100441741c845cf75419f0d1760e7fc08d", // v0.9.22
]);

/** @param {string} path @param {string} source */
export function vendoredPolicyCore(path, source) {
  return path === "scripts/release-readiness/core.mjs" &&
    LEGACY_POLICY_CORES.has(createHash("sha256").update(source).digest("hex"));
}

// Tooling references can be relevant to a private binding audit without
// turning the tool itself into an exemption from contract ownership.
/** @param {string} path */
export function verificationTool(path) {
  return /(?:^|\/)(?:scripts|tools|xtask)\//u.test(path) &&
    !/(?:^|\/)(?:src|Sources|adapters?|wrappers?|facades?)\//iu.test(path);
}

/** @typedef {Readonly<{source:string, implementation:ReadonlySet<number>, quotes:ReadonlySet<number>, consumers:readonly number[],
 * parseDispatch?:number|null, probes:readonly string[], managed:ReadonlySet<number>, parameters:ReadonlyMap<number,ReadonlySet<string>>,
 * localInputs:ReadonlyMap<number,ReadonlySet<string>>, copies:ReadonlyMap<number,ReadonlySet<string>>}>} PythonScope */

/** @param {unknown} values @param {number} limit @returns {values is number[]} */
function positions(values, limit) {
  return Array.isArray(values) && values.every(v => Number.isSafeInteger(v) && v >= 0 && v < limit);
}

/** @param {unknown} annotations @param {number} lineCount */
function namesByLine(annotations, lineCount) {
  if (!Array.isArray(annotations)) return;
  /** @type {Map<number, Set<string>>} */
  const parameters = new Map();
  for (const entry of annotations) {
    if (!Array.isArray(entry) || entry.length !== 2) return;
    const [line, name] = entry;
    if (!Number.isSafeInteger(line) || line < 1 || line > lineCount || typeof name !== "string" || !name) return;
    if (!parameters.has(line)) parameters.set(line, new Set());
    parameters.get(line)?.add(name);
  }
  return parameters;
}
/** @param {string} source @param {unknown} data @returns {PythonScope | undefined} */
function pythonScope(source, data) {
  if (!Array.isArray(data) || data.length !== 10) return;
  const [excluded, implementation, quotes, annotations, probes, managed, inputs, staged, consumers, parseDispatch] = data;
  if (!Array.isArray(probes) || probes.some(p => typeof p !== "string" || !p.endsWith(".rs"))) return;
  const lines = source.split("\n");
  if (!positions(excluded, lines.length + 1) || !positions(implementation, lines.length + 1) ||
      excluded.includes(0) || implementation.includes(0) || ![quotes, consumers].every(v => positions(v, source.length))) return;
  if (parseDispatch !== null && !(typeof parseDispatch === "number" && positions([parseDispatch - 1], lines.length))) return;
  const helpers = new Set(implementation);
  const parameters = namesByLine(annotations, lines.length);
  const localInputs = namesByLine(inputs, lines.length);
  const copies = namesByLine(staged, lines.length);
  if (!parameters || !localInputs || !copies || !positions(managed, lines.length + 1)) return;
  for (const line of [...managed, ...localInputs.keys()]) if (!helpers.has(line)) return;
  for (const line of excluded) lines[line - 1] = " ".repeat(lines[line - 1]?.length ?? 0);
  return { source: lines.join("\n"), implementation: helpers, quotes: new Set(quotes),
    consumers, parseDispatch, parameters, localInputs, probes, managed: new Set(managed), copies };
}

/** @typedef {Readonly<{file: string, reason: string, sites: import("./diagnostics.mjs").FindingLocation[]}>} PythonFailure
 * @typedef {Readonly<{scopes: ReadonlyMap<string, PythonScope>, failure?: PythonFailure, verifierRoutes?: ReadonlyMap<string,Readonly<{ input:string, rpc:string }>>}>} PythonAnalysis */

/** @param {string} file @param {string} reason @returns {PythonAnalysis} */
function incompletePython(file, reason) {
  return { scopes: new Map(), failure: { file, reason, sites: [] } };
}

/** @param {PythonFailure} failure */
export function pythonRoleFinding({ file, reason, sites }) {
  const preview = sites.slice(0, 5).map(site => JSON.stringify(site.file) + ":" + site.line);
  const detail = sites.length ? " Check " + sites.length + " possible handwritten public API declarations including " +
    preview.join(", ") + "." : "";
  return {
    rule: "EVIDENCE-004", file, line: 1, authoritativeSource: file,
    classification: "insufficient-verification-evidence", rootCause: "unverified-python-roles",
    remediation: "restore-python-analysis", message: "Cannot verify Python roles. " + reason + detail,
    ...(sites.length ? { relatedFindings: sites.length, relatedLocations: sites } : {}),
  };
}
// Analyze the tracked Python graph in one isolated process. No imported user
// modules, and no concessions if the evidence is incomplete or malformed.
/** @param {Sources & {readBytes?:import("./provenance.mjs").ReadBytes}} sources @param {ReadonlySet<string>} shapes @param {ReadonlySet<string>} commands
 * @param {ReadonlySet<string>} [inputs] @param {ReadonlySet<string>} [generated] @returns {PythonAnalysis} */
export function pythonScopes({ trackedFiles, readText, readBytes }, shapes, commands, inputs = new Set(), generated = new Set()) {
  const files = /** @type {Array<[string, string]>} */ ([]);
  let bytes = 0, closed = true;
  for (const path of trackedFiles) {
    if (/(?:^|\/)(?:pyproject\.toml|setup\.py|setup\.cfg|[^/]+\.pyi)$/iu.test(path)) closed = false;
    if (!/\.py$/iu.test(path)) continue;
    const text = readText(path);
    const size = Buffer.byteLength(text);
    bytes += size;
    if (size > MAX_SOURCE_BYTES || bytes > 4 * MAX_SOURCE_BYTES) return incompletePython(path, "Python input exceeds the analysis limit.");
    if (/[\0\uFFFD]/u.test(text)) return incompletePython(path, "Invalid Python source encoding.");
    files.push([path, text.replace(/\r\n?/gu, "\n")]);
  }
  const first = files[0]?.[0];
  if (first === undefined) return { scopes: new Map() };
  const installed = wheelSuite(trackedFiles, readText, generated);
  const worker = fileURLToPath(new URL("./protobuf-python.py", import.meta.url));
  const result = spawnSync("python3", ["-I", "-S", "-B", worker], {
    input: JSON.stringify([files, closed, [...shapes], [...commands], [...inputs].filter(p => p.endsWith(".py")),
      [...generated].filter(p => p.endsWith(".native-api.json") || /\/(?:binding_failure|challenge_rejection|device_token)\.rs$/u.test(p)),
      [...generated].filter(p => p.endsWith(".py")), installed, installed && signedWalletReplay(trackedFiles, readText), readerProgram(trackedFiles, readText)]), encoding: "utf8", timeout: 10_000, maxBuffer: MAX_SOURCE_BYTES,
  });
  if (result.status !== 0 || result.error) {
    const code = result.error && "code" in result.error && result.error.code;
    if (code === "ENOENT") return incompletePython(first, "Install Python 3 and check PATH.");
    if (code === "ETIMEDOUT") return incompletePython(first, "Python analysis timed out. Retry with sufficient resources.");
    return incompletePython(first, "The isolated Python analyzer failed. Check the Python installation and analyzer files.");
  }
  return pythonOperations({ trackedFiles, readText, readBytes, inputs, generated, installed }, decodePython(result.stdout, files, first));
}
/** @param {string} stdout @param {Array<[string, string]>} files @param {string} first
 * @returns {PythonAnalysis} */
function decodePython(stdout, files, first) {
  const malformed = incompletePython(first, "Invalid Python analyzer response.");
  try {
    /** @type {unknown} */
    const data = JSON.parse(stdout);
    if (record(data) && typeof data.invalid === "number" && Number.isSafeInteger(data.invalid)) {
      const invalid = files[data.invalid];
      return invalid ? incompletePython(invalid[0], "Python could not parse this file.") : malformed;
    }
    if (!Array.isArray(data) || data.length !== files.length) return malformed;
    const scopes = new Map();
    for (const [i, [path, source]] of files.entries()) {
      const scope = pythonScope(source, data[i]);
      if (!scope) return malformed;
      scopes.set(path, scope);
    }
    return { scopes };
  } catch {
    return malformed;
  }
}

const JS_LANGUAGES = new Set(["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"]);
const JS_TEST_MEMBERS = new Set([
  "describe", "only", "skip", "todo", "each", "concurrent", "sequential",
  "beforeEach", "afterEach", "beforeAll", "afterAll", "use", "step",
  "fixme", "fail", "slow", "extend", "serial", "parallel",
]);
const JVM_TEST_ANNOTATIONS = new Set([
  "Test", "ParameterizedTest", "RepeatedTest", "TestFactory", "TestTemplate", "RunWith",
]);
const CSHARP_TEST_ATTRIBUTES = new Set([
  "Test", "TestCase", "Fact", "Theory", "TestMethod", "DataTestMethod",
]);
const JVM_TEST_SOURCE_SET = /(?:^|\/)src\/(?:test|androidTest|commonTest|[A-Za-z0-9_]+Test)\//u;
/** @param {readonly import("./protobuf-lex.mjs").Token[]} tokens @param {number} i */
function exposesJsApi(tokens, i) {
  const value = tokens[i]?.value ?? "";
  const before = tokens[i - 1]?.value;
  const after = tokens[i + 1]?.value;
  if (before === "[" && tokens[i]?.literal === "exports" && tokens[i + 3]?.value !== "=" && tokens[i + 2]?.value === "=") return true;
  if (value === "export" && before !== ".") {
    return !(after === "{" && tokens[i + 2]?.value === "}" && tokens[i + 3]?.value !== "from");
  }
  if (value === "exports") return before !== "." || tokens[i - 2]?.value === "module" || (after === "=" && tokens[i + 2]?.value !== "=");
  if (value === "module") return after === "[";
  if (value === "declare") return ["global", "module", "function", "class", "namespace"].includes(after ?? "");
  return (value === "public" || value === "protected") && before !== "." && after !== ":";
}

/** @param {string} value @param {string | undefined} before @param {string | undefined} after */
function exposesSwiftApi(value, before, after) {
  if (before === ".") return false;
  if (["public", "_cdecl", "_silgen_name"].includes(value)) return true;
  return ["package", "open"].includes(value) && /^[A-Za-z_]/u.test(after ?? "");
}

/** @param {string} value @param {string | undefined} before @param {string | undefined} after @param {boolean} jvmSourceSet */
function exposesKotlinApi(value, before, after, jvmSourceSet) {
  if (before === ".") return false;
  // Kotlin permits soft keywords as variable names and member references.
  if (["external", "expect", "actual"].includes(value)) return /^[A-Za-z_@]/u.test(after ?? "");
  if (jvmSourceSet) return false;
  return ["public", "protected"].includes(value) || (value === "open" && /^[A-Za-z_]/u.test(after ?? ""));
}

/** @param {string} value @param {string | undefined} before @param {boolean} jvmSourceSet */
function exposesJavaApi(value, before, jvmSourceSet) {
  if (before === ".") return false;
  return value === "native" || (!jvmSourceSet && (value === "public" || value === "protected"));
}

/** @param {string} value @param {string | undefined} before @param {boolean} suite */
function exposesCSharpApi(value, before, suite) {
  if (before === ".") return false;
  if (["extern", "DllImport", "UnmanagedCallersOnly"].includes(value)) return true;
  return !suite && (value === "public" || value === "protected");
}

/** @param {readonly import("./protobuf-lex.mjs").Token[]} tokens @param {string} language @param {string} path @param {boolean} suite */
function exposesTestApi(tokens, language, path, suite) {
  const jvmSourceSet = JVM_TEST_SOURCE_SET.test(path);
  return tokens.some(({ value }, i) => {
    const before = tokens[i - 1]?.value;
    const after = tokens[i + 1]?.value;
    if (JS_LANGUAGES.has(language)) return exposesJsApi(tokens, i);
    if (language === "swift") return exposesSwiftApi(value, before, after);
    if (language === "kt") return exposesKotlinApi(value, before, after, jvmSourceSet);
    if (language === "java") return exposesJavaApi(value, before, jvmSourceSet);
    if (language === "cs") return exposesCSharpApi(value, before, suite);
    return ["pub", "public", "export", "exports", "protected"].includes(value) && before !== ".";
  });
}

/** @param {ReadonlyArray<{readonly value: string}>} tokens @param {number} i */
function isJsTestCall(tokens, i) {
  const value = tokens[i]?.value ?? "";
  const before = tokens[i - 1]?.value;
  const after = tokens[i + 1]?.value;
  if (before === ".") return false;
  if (value === "assert") return after === ".";
  if (!["test", "describe", "it"].includes(value)) return false;
  return after === "(" ||
    (after === "." && JS_TEST_MEMBERS.has(tokens[i + 2]?.value ?? "") && tokens[i + 3]?.value === "(");
}

/** @param {string} value @param {string | undefined} before */
function isSwiftTestToken(value, before) {
  return value === "XCTestCase" || /^XCTAssert/u.test(value) ||
    ((value === "Test" || value === "Suite") && before === "@") ||
    ((value === "expect" || value === "require") && before === "#");
}

/** @param {ReadonlyArray<{readonly value: string}>} tokens @param {string} language */
function hasTestMarker(tokens, language) {
  return tokens.some(({ value }, i) => {
    const before = tokens[i - 1]?.value;
    if (JS_LANGUAGES.has(language)) return isJsTestCall(tokens, i);
    if (language === "swift") return isSwiftTestToken(value, before);
    if (language === "kt" || language === "java") return JVM_TEST_ANNOTATIONS.has(value) && before === "@";
    return language === "cs" && CSHARP_TEST_ATTRIBUTES.has(value) && before === "[";
  });
}

/** @param {string} path @param {string} source @param {boolean} compiledTest */
export function dedicatedTest(path, source, compiledTest = false) {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES || /[\0\uFFFD]/u.test(source)) return false;
  if (/(?:^|\/)(?:adapters?|wrappers?|facades?)\//iu.test(path)) return false;
  if (path.endsWith(".rs")) return false;
  if (/_test\.go$/u.test(path)) return true;
  const suite = /(?:^|\/)(?:[Tt]ests?|__tests__|[A-Za-z0-9_-]+Tests?|testFixtures)\//u.test(path);
  const named = /(?:^|\/)(?:test_[^/]+|[^/]+(?:\.(?:test|spec)|_tests?))\.\w+$/u.test(path);
  if (!suite && !named) return false;
  const language = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  if ((language === "kt" || language === "java") && /(?:^|\/)src\/main\//u.test(path)) return false;
  if (language === "swift" && /(?:^|\/)Sources\//u.test(path)) return false;
  if (language === "py") return false;
  const tokens = tokenize(source, language, () => {});
  if (exposesTestApi(tokens, language, path, suite)) return false;
  if (language === "swift" && compiledTest && suite && tokens.some((token, i) =>
    token.value === "@" && tokens[i + 1]?.value === "main" && tokens[i + 2]?.value === "private" &&
    tokens[i + 3]?.value === "struct")) return true;
  return hasTestMarker(tokens, language);
}

const sourceExtension = /\.(?:d\.)?[cm]?[jt]sx?$/u;
const maximumEntrypoints = 64;

/** @param {Metadata} pkg @param {string} output */
function closedEntrypoints(pkg, output) {
  if (!record(pkg.exports)) return;
  const keys = Object.keys(pkg.exports);
  if (!keys.length) return;
  const routes = keys.some(key => key.startsWith(".")) ? pkg.exports : { ".": pkg.exports };
  if (!Object.hasOwn(routes, ".")) return;
  /** @type {Set<string>} */
  const targets = new Set();
  for (const [route, conditions] of Object.entries(routes)) {
    if ((route !== "." && !/^\.\/[\w/-]+$/u.test(route)) ||
        !record(conditions) ||
        !Object.keys(conditions).length || Object.keys(conditions).some(k => !/^[a-z][a-z0-9_-]*$/iu.test(k))) return undefined;
    for (const target of Object.values(conditions)) {
      if (typeof target !== "string" || !target.startsWith("./" + output + "/") ||
          !/^\.\/[\w-]+(?:\/[\w-]+)*\.(?:d\.ts|js)$/u.test(target) || target.split("/").includes("node_modules")) return undefined;
      targets.add(target);
      if (targets.size > maximumEntrypoints) return undefined;
    }
  }
  return targets;
}

/** @param {Sources & {manifest: string, readPackageModule: ReadModule}} input */
function compilePackageSurfaces({ manifest, trackedFiles, readText, readPackageModule }) {
  /** @type {unknown} */
  const pkg = JSON.parse(readText(manifest));
  if (!record(pkg)) return undefined;
  const directory = posix.dirname(manifest);
  const layout = packageLayout(pkg, directory, trackedFiles, readText);
  if (!layout) return;
  const { output, source, files } = layout;
  const targets = closedEntrypoints(pkg, output);
  if (!targets) return;
  const dist = posix.join(directory, output) + "/";
  const base = posix.join(directory, source);
  const src = base === "." ? "" : base + "/";
  const nested = [...trackedFiles].filter(p => p !== manifest && p.startsWith(src) && p.endsWith("/package.json"));
  if (nested.some(path => path.startsWith(dist))) return;
  /** @param {string} path */
  const artifact = path => readPackageModule(path, directory, files);
  /** @param {string} path */
  const sourceFor = path => src + path.slice(dist.length).replace(sourceExtension, ".ts");

  // The compiler follows aliases and re-exports in the emitted declaration
  // and JavaScript graphs, then independently follows the tracked source
  // graph. A generated module with no tracked TypeScript counterpart must be
  // present in the checked distribution even for the source graph.
  const emitted = extractTypeScriptPublishedApi({ packageJson: pkg, packageDir: directory, readText: artifact });
  const sourceRoots = [...targets].map(target => {
    const absolute = posix.join(directory, target);
    return trackedFiles.has(sourceFor(absolute)) ? target.replace(sourceExtension, ".ts") : target;
  });
  const tracked = extractTypeScriptPublishedApi({
    packageDir: directory,
    packageJson: { exports: sourceRoots, dependencies: pkg.dependencies },
    readText: path => {
      if (!path.startsWith(dist)) return undefined;
      if (path.endsWith(".ts") && trackedFiles.has(sourceFor(path))) return readText(sourceFor(path));
      return artifact(path);
    },
  });
  /** @type {PublicNames} */
  const publicNames = new Map();
  for (const symbol of [...emitted.symbols, ...tracked.symbols]) {
    if (!symbol.file.startsWith(dist) || ["SourceFile", "ModuleDeclaration"].includes(symbol.kind)) return undefined;
    const source = sourceFor(symbol.file);
    const names = publicNames.get(source) ?? new Set();
    names.add(symbol.originalName);
    publicNames.set(source, names);
  }
  /** @type {PublicNames} */
  const index = new Map();
  for (const path of trackedFiles) {
    if (path.startsWith(dist) || nested.some(p => path.startsWith(posix.dirname(p) + "/"))) continue;
    if (!path.startsWith(src) || !/\.ts$/u.test(path) || /\.d\.ts$/u.test(path)) continue;
    const module = dist + path.slice(src.length, -3);
    if (artifact(module + ".js") === undefined || artifact(module + ".d.ts") === undefined) continue;
    index.set(path, publicNames.get(path) ?? new Set());
  }
  return index;
}

/** @param {Sources & {readPackageModule?: ReadModule}} input */
export function packagePrivateExports({ trackedFiles, readText, readPackageModule }) {
  /** @type {PublicNames} */
  const result = new Map();
  if (typeof readPackageModule !== "function") return result;
  const manifests = [...trackedFiles].filter(path => /(?:^|\/)package\.json$/u.test(path));
  for (const manifest of manifests) {
    try {
      const index = compilePackageSurfaces({ manifest, trackedFiles, readText, readPackageModule });
      for (const [path, names] of index ?? []) result.set(path, names);
    } catch {
      // An incomplete graph supplies no evidence. The ordinary source
      // policy still reports each declaration it cannot verify.
    }
  }
  return result;
}

/** @param {ReadonlyArray<{readonly value: string}>} tokens @param {number} index
 * @param {ReadonlySet<string> | undefined} publicNames */
export function privatePackageDeclaration(tokens, index, publicNames) {
  if (!publicNames) return false;
  let decl = index + 1;
  if (tokens[decl]?.value === "async") decl++;
  const kind = tokens[decl]?.value;
  if (kind !== "const" && kind !== "function" && kind !== "type") return false;
  const name = tokens[decl + 1]?.value;
  if (!name || !/^[A-Za-z_$][\w$]*$/u.test(name) || publicNames.has(name)) return false;
  if (kind === "type") return privateLiteralUnion(tokens, decl);
  if (kind === "const") {
    // A comma can introduce a second declaration under the same export.
    const scopes = [];
    const closing = new Map([["(", ")"], ["[", "]"], ["{", "}"]]);
    for (let i = decl + 2; i < tokens.length; i++) {
      const value = tokens[i]?.value;
      if (value === undefined) return false;
      if (!scopes.length && value === ";") return true;
      if (!scopes.length && [",", "export"].includes(value)) return false;
      const expected = closing.get(value);
      if (expected) scopes.push(expected);
      else if ([")", "]", "}"].includes(value) && value !== scopes.pop()) return false;
    }
    return false;
  }
  return true;
}

// Standalone example programs exercise installed public interfaces. A folder
// name alone cannot establish that role: the package must be non-publishable
// and expose no library, module entrypoint, binary package or build script.
/** @param {ReadonlySet<string>} trackedFiles @param {ReadText} readText
 * @param {ReturnType<typeof import("./cargo-manifests.mjs").cargoManifestReader>} cargo
 */
export function standaloneVerificationExamples(trackedFiles, readText, cargo) {
  /** @type {Set<string>} */
  const result = new Set();
  for (const manifest of trackedFiles) {
    const match = /^(examples\/[\w-]+)\/(Cargo\.toml|package\.json)$/u.exec(manifest);
    if (!match) continue;
    const [, directory, kind] = match;
    if (!directory) continue;
    const rust = kind === "Cargo.toml";
    const closed = rust ? privateExampleCrate(cargo(), directory, trackedFiles)
      : privateExampleModule(readText(manifest), directory, trackedFiles);
    if (!closed) continue;
    const root = directory + "/src/";
    const files = [...trackedFiles].filter(path => path.startsWith(root));
    // A nested package has its own publication boundary.
    if (files.some(path => /\/(?:Cargo\.toml|package\.json)$/u.test(path))) continue;
    for (const path of files) {
      if ((rust ? /\.rs$/u : /\.mjs$/u).test(path)) result.add(path);
    }
  }
  return result;
}

// Cargo accepts dotted, quoted and inline tables. The parsed target graph
// must exclude custom library and build paths even in another package.
/** @param {ReadonlyMap<string, Metadata>} manifests @param {string} directory
 * @param {ReadonlySet<string>} trackedFiles
 */
function privateExampleCrate(manifests, directory, trackedFiles) {
  const manifest = manifests.get(directory);
  const pkg = manifest?.package;
  if (!record(pkg) || typeof pkg.name !== "string" || !pkg.name || pkg.publish !== false ||
      pkg.build !== undefined || pkg.autolib !== undefined || pkg.autobins !== undefined ||
      manifest?.lib !== undefined || trackedFiles.has(directory + "/build.rs") ||
      trackedFiles.has(directory + "/src/lib.rs")) return false;
  const src = directory + "/src/";
  for (const [root, entry] of manifests) {
    const library = record(entry.lib) ? entry.lib.path : undefined;
    const build = record(entry.package) ? entry.package.build : undefined;
    for (const path of [library, build]) {
      if (typeof path === "string" && posix.join(root, path).startsWith(src)) return false;
    }
  }
  return [...trackedFiles].some(path =>
    path.startsWith(src) && /^(?:main\.rs|bin\/[\w-]+(?:\.rs|\/main\.rs))$/u.test(path.slice(src.length)));
}

/** @param {string} manifest @param {string} directory @param {ReadonlySet<string>} trackedFiles */
function privateExampleModule(manifest, directory, trackedFiles) {
  try {
    /** @type {unknown} */
    const pkg = JSON.parse(manifest);
    if (!record(pkg) || pkg.private !== true || pkg.type !== "module" || !record(pkg.scripts)) return false;
    const scripts = pkg.scripts;
    if (typeof scripts.test !== "string" || Object.keys(scripts).length !== 1) return false;
    const test = /^node --test ([\w.-]+\.test\.mjs)$/u.exec(scripts.test);
    const entrypoints = ["main", "module", "browser", "bin", "exports", "files", "types", "typings",
      "build", "typesVersions", "react-native", "directories"];
    return !!test && trackedFiles.has(directory + "/" + test[1]) &&
      (!Object.hasOwn(pkg, "imports") || privateLocalImports(pkg.imports, directory, trackedFiles)) &&
      !entrypoints.some(key => Object.hasOwn(pkg, key)) &&
      !["index.js", "index.json", "index.node"].some(file => trackedFiles.has(directory + "/" + file));
  } catch {
    return false;
  }
}
