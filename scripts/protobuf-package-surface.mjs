// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";
import { posix } from "node:path";
import { extractTypeScriptPublishedApi } from "./typescript-api.mjs";

/** @typedef {Readonly<Record<string, unknown>>} Metadata
 * @typedef {(path: string) => string} ReadText
 * @typedef {(path: string, directory: string, files: ReadonlyArray<string>) => string | undefined} ReadModule
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: ReadText}>} Sources
 * @typedef {Map<string, Set<string>>} PublicNames
 */

/** @param {unknown} value @returns {value is Metadata} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Tooling references can be relevant to a private binding audit without
// turning the tool itself into an exemption from contract ownership.
/** @param {string} path */
export function verificationTool(path) {
  return /(?:^|\/)(?:scripts|tools|xtask)\//u.test(path) &&
    !/(?:^|\/)(?:src|Sources|adapters?|wrappers?|facades?)\//iu.test(path);
}

// Parse without importing the candidate or running its decorators. Erase
// only discovered test definitions. Module helpers, assignments and codecs
// alongside them retain their original line numbers and production checks.
const PYTHON_TEST = String.raw`
import ast, sys
source = sys.stdin.buffer.read().decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")
tree = ast.parse(source)
lines = source.split("\n")
functions = (ast.FunctionDef, ast.AsyncFunctionDef)
fixtures = {"setUp", "tearDown", "setUpClass", "tearDownClass", "asyncSetUp", "asyncTearDown"}

def discard(node):
    for i in range(node.lineno - 1, node.end_lineno):
        lines[i] = ""

def assertion(node):
    if isinstance(node, ast.Assert):
        return True
    return (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
            and node.func.attr.startswith("assert") and isinstance(node.func.value, ast.Name)
            and node.func.value.id == "self")

# A callback used as a mock may return a value. Only returns from
# the discovered case itself make it a possible runtime API.
def returns_value(method):
    pending = list(method.body)
    while pending:
        node = pending.pop()
        if isinstance(node, (ast.ClassDef, *functions)):
            continue
        if isinstance(node, ast.Return) and node.value is not None:
            return True
        pending.extend(ast.iter_child_nodes(node))
    return False

def test_class(node):
    if node.decorator_list or node.keywords or len(node.bases) != 1:
        return False
    base = node.bases[0]
    if not (isinstance(base, ast.Attribute) and base.attr in ("TestCase", "IsolatedAsyncioTestCase")
            and isinstance(base.value, ast.Name) and base.value.id == "unittest"):
        return False
    methods = [m for m in node.body if not (isinstance(m, ast.Expr)
               and isinstance(m.value, ast.Constant) and isinstance(m.value.value, str))]
    if not all(isinstance(m, functions) for m in methods):
        return False
    tests = [m for m in methods if m.name.startswith("test_")]
    if not tests or not any(assertion(n) for n in ast.walk(node)):
        return False
    calls = {n.func.attr for m in tests for n in ast.walk(m)
             if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)
             and isinstance(n.func.value, ast.Name) and n.func.value.id == "self"}
    for m in methods:
        if m.name not in fixtures and m not in tests and m.name not in calls:
            return False
        if m.decorator_list:
            if len(m.decorator_list) != 1 or not isinstance(m.decorator_list[0], ast.Name):
                return False
            if m.name in fixtures and m.decorator_list[0].id != "classmethod":
                return False
            if m.name not in fixtures and (m.name not in calls or m.decorator_list[0].id != "staticmethod"):
                return False
        defaults = [*m.args.defaults, *m.args.kw_defaults]
        if any(d is not None and not isinstance(d, (ast.Constant, ast.Name)) for d in defaults):
            return False
        if m in tests and returns_value(m):
            return False
    return True

bindings = [n for n in ast.walk(tree) if (isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)
            and n.id == "unittest") or (isinstance(n, (ast.ClassDef, *functions)) and n.name == "unittest")
            or (isinstance(n, ast.Attribute) and isinstance(n.ctx, ast.Store)
                and isinstance(n.value, ast.Name) and n.value.id == "unittest")
            or (isinstance(n, ast.alias) and (n.asname or n.name) in ("unittest", "*"))]
unit = len(bindings) == 1 and isinstance(bindings[0], ast.alias)
found = False
for node in tree.body:
    if isinstance(node, ast.Import) and unit and bindings[0] in node.names and bindings[0].name == "unittest":
        found = True
    if isinstance(node, functions) and node.name.startswith("test_") and not node.decorator_list:
        if (not node.args.defaults and not any(node.args.kw_defaults)
                and any(isinstance(n, ast.Assert) for n in node.body)
                and not returns_value(node)):
            discard(node)
    elif found and isinstance(node, ast.ClassDef) and test_class(node):
        discard(node)

remaining = ast.parse("\n".join(lines))
if len(remaining.body) < len(tree.body) and not any(isinstance(n, ast.Name) and n.id == "json" for n in ast.walk(remaining)):
    for node in remaining.body:
        if isinstance(node, ast.Import) and len(node.names) == 1 and node.names[0].name == "json" and not node.names[0].asname:
            if lines[node.lineno-1].strip() == "import json":
                discard(node)
sys.stdout.buffer.write("\n".join(lines).encode("utf-8"))
`;

/** @param {string} path @param {string} source */
export function pythonRuntimeSource(path, source) {
  if (!/(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/u.test(path) ||
      /(?:^|\/)(?:adapters?|wrappers?|facades?)\//iu.test(path) ||
      Buffer.byteLength(source) > MAX_SOURCE_BYTES || /[\0\uFFFD]/u.test(source)) return source;
  const result = spawnSync("python3", ["-I", "-S", "-c", PYTHON_TEST], {
    input: source, encoding: "utf8", timeout: 5_000, maxBuffer: MAX_SOURCE_BYTES,
  });
  if (result.status !== 0 || result.error || !result.stdout) return source;
  // A failed or truncated tool must never turn an input into empty evidence.
  const original = source.split(/\r\n?|\n/u);
  const checked = result.stdout.split("\n");
  if (checked.length !== original.length || !checked.every((line, i) => !line || line === original[i])) return source;
  return result.stdout;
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

/** @param {ReadonlyArray<{readonly value: string}>} tokens @param {number} i */
function exposesJsApi(tokens, i) {
  const value = tokens[i]?.value ?? "";
  const before = tokens[i - 1]?.value;
  const after = tokens[i + 1]?.value;
  if (value === "export" && before !== ".") {
    return !(after === "{" && tokens[i + 2]?.value === "}" && tokens[i + 3]?.value !== "from");
  }
  if (value === "exports") return before !== "." || tokens[i - 2]?.value === "module";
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

/** @param {ReadonlyArray<{readonly value: string}>} tokens @param {string} language @param {string} path @param {boolean} suite */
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
const artifactPath = /^\.\/dist\/[\w-]+(?:\/[\w-]+)*\.(?:d\.ts|js)$/u;
const maximumEntrypoints = 64;

/** @param {Metadata} pkg */
function distributionFiles(pkg) {
  const outsideExports = ["main", "module", "browser", "bin", "imports", "types", "typings", "typesVersions", "react-native", "directories"];
  if (pkg.type !== "module" || !Array.isArray(pkg.files) || pkg.files.length !== 1 ||
      outsideExports.some(key => Object.hasOwn(pkg, key))) return undefined;
  const [directory] = pkg.files;
  return directory === "dist" || directory === "dist/" ? [directory] : undefined;
}

/** @param {Metadata} pkg */
function closedEntrypoints(pkg) {
  if (!record(pkg.exports) || !Object.hasOwn(pkg.exports, ".")) return undefined;
  /** @type {Set<string>} */
  const targets = new Set();
  for (const [route, conditions] of Object.entries(pkg.exports)) {
    if ((route !== "." && !/^\.\/[\w/-]+$/u.test(route)) ||
        !record(conditions) ||
        !Object.keys(conditions).length) return undefined;
    for (const target of Object.values(conditions)) {
      if (typeof target !== "string" || !artifactPath.test(target)) return undefined;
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
  const files = distributionFiles(pkg);
  if (!files) return undefined;
  const targets = closedEntrypoints(pkg);
  if (!targets) return undefined;
  const directory = posix.dirname(manifest);
  const dist = posix.join(directory, "dist") + "/";
  const src = posix.join(directory, "src") + "/";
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
    packageJson: { exports: sourceRoots },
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
 * @param {ReadonlySet<string> | undefined} publicNames
 */
export function privatePackageDeclaration(tokens, index, publicNames) {
  if (!publicNames) return false;
  let decl = index + 1;
  if (tokens[decl]?.value === "async") decl++;
  const kind = tokens[decl]?.value;
  if (kind !== "const" && kind !== "function") return false;
  const name = tokens[decl + 1]?.value;
  if (!name || !/^[A-Za-z_$][\w$]*$/u.test(name) || publicNames.has(name)) return false;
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
    const entrypoints = ["main", "module", "browser", "bin", "exports", "imports", "files", "types", "typings",
      "build", "typesVersions", "react-native", "directories"];
    return !!test && trackedFiles.has(directory + "/" + test[1]) &&
      !entrypoints.some(key => Object.hasOwn(pkg, key)) && !trackedFiles.has(directory + "/index.js");
  } catch {
    return false;
  }
}
