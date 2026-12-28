// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { includedModuleRoutes, rustItemAttributes, mixedVerificationModule, fuzzEntry, verifyFuzzModels } from "./rust-verification-guards.mjs";
import { metadataDepth, proofOperations, detachedHarnesses, guardedHarnesses } from "./rust-fixtures.mjs";
export { rustItemAttributes };
export { metadataDepth, isolatedRustProbes } from "./rust-fixtures.mjs";
import { posix } from "node:path";
import { installedGraph } from "./sdk-test-programs.mjs";
import { MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {Readonly<{parent: string, test: boolean, module?: string, proof?: boolean, included?: boolean, relocated?: boolean, stem?: string, target?: string}>} Edge
 * @typedef {Map<string, Edge[]>} Graph
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: (path:string) => string,
 * readBytes?: import("./provenance.mjs").ReadBytes, staged?: import("./rust-fixtures.mjs").Tests, scopes?: import("./protobuf-package-surface.mjs").PythonAnalysis["scopes"],
 * generated?: ReadonlySet<string>, generatorInputs?: ReadonlySet<string>, cargo: ReturnType<typeof import("./cargo-manifests.mjs").cargoManifestReader>}>} Sources
 */

/** @param {Graph} graph @param {string} path @param {string} parent @param {boolean} test
 * @param {string} [module] @param {boolean} [proof] */
function connect(graph, path, parent, test, module, proof) {
  graph.get(path)?.push({ parent, test, module, proof });
}

const DEFAULT_TARGET = /(?:^|\/)(?:src\/(?:lib|main|bin\/[^/]+(?:\/main)?)|build|(?:examples|benches)\/[^/]+(?:\/main)?)\.rs$/u;

// A module named build in src/ is not Cargo's implicit package build
// script. Explicit [package].build and other manifest targets already have
// edges. Keep the conservative default for detached or nested packages.
/** @param {string} path @param {ReadonlySet<string>} files */
function defaultTarget(path, files) {
  if (!DEFAULT_TARGET.test(path)) return false;
  if (!/(?:^|\/)src\/build\.rs$/u.test(path)) return true;
  const source = posix.dirname(path);
  return files.has(posix.join(source, "Cargo.toml")) ||
    !files.has(posix.join(source, "..", "Cargo.toml"));
}

/** @param {Tokens} tokens @param {number} index */
export function testModule(tokens, index) {
  if (tokens[index]?.value !== "mod") return;
  const attr = rustItemAttributes(tokens, index);
  if (attr.test && !attr.unresolved) return attr;
}

const CARGO_INCLUDE = ["concat", "!", "(", "env", "!", "(", "<literal>", ")", ","];

/** @param {Tokens} tokens @param {number} index @param {string} close */
function cargoExpression(tokens, index, close) {
  for (const [offset, expected] of CARGO_INCLUDE.entries()) {
    if (tokens[index + 3 + offset]?.value !== expected) return null;
  }
  const variable = tokens[index + 9]?.literal;
  const suffix = tokens[index + 12]?.literal;
  const end = tokens[index + 13]?.value === "," ? index + 14 : index + 13;
  if (!suffix?.startsWith("/") || /[\\\0]/u.test(suffix) || suffix.split("/").includes("..") ||
      tokens[end]?.value !== ")" || tokens[end + 1]?.value !== close) return null;
  if (variable === "OUT_DIR") return { kind: "output", path: "" };
  return variable === "CARGO_MANIFEST_DIR" ? { kind: "manifest", path: posix.normalize(suffix) } : null;
}

/** @param {Tokens} tokens @param {number} index */
function includeTarget(tokens, index) {
  const open = tokens[index + 2]?.value;
  const close = open === "(" ? ")" : open === "{" ? "}" : open === "[" ? "]" : "";
  if (!close) return null;
  const target = tokens[index + 3]?.literal;
  if (target && tokens[index + 4]?.value === close && !posix.isAbsolute(target) && !target.includes("\\")) return { kind: "repo", path: target };
  return cargoExpression(tokens, index, close);
}

/** @param {Graph} graph @param {string} file @param {boolean} test
 * @param {NonNullable<ReturnType<typeof includeTarget>>} target @param {boolean} included */
function connectInclude(graph, file, test, target, included) {
  if (target.kind === "repo") graph.get(posix.join(posix.dirname(file), target.path))?.push({ parent: file, test, included });
  if (target.kind !== "manifest") return;
  // A source can be included by multiple crates. A matching suffix can
  // veto a test classification but cannot prove one on its own.
  for (const candidate of graph.keys()) {
    if (("/" + candidate).endsWith(target.path)) connect(graph, candidate, "", false);
  }
}

/** @typedef {{base: string, dir: string, test: boolean}} ModuleScope */

/** @param {Graph} graph @param {string} file @param {ModuleScope} scope @param {string} name
 * @param {ReturnType<typeof rustItemAttributes>} attr @param {boolean} guarded @param {boolean} direct */
function connectModule(graph, file, scope, name, attr, guarded, direct) {
  for (const path of attr.conditional) graph.get(posix.join(scope.dir, path))?.push({ parent: file, test: guarded, relocated: false });
  const proof = direct && attr.proof && !attr.conditional.length && !attr.unresolved;
  if (attr.path) {
    const relocated = direct && !attr.unresolved && !attr.conditional.length;
    graph.get(posix.join(scope.dir, attr.path))?.push({ parent: file, test: guarded, proof, relocated });
  } else {
    const flat = posix.join(scope.base, name + ".rs");
    const nested = posix.join(scope.base, name, "mod.rs");
    // Only direct, unconditional modules can prove the owner of a crate
    // import. Keep every conditional edge for reachability checks.
    const unique = direct && !attr.attributed && !(graph.has(flat) && graph.has(nested));
    const edge = { parent: file, test: guarded, module: unique ? name : undefined, proof, stem: direct ? name : undefined,
      target: direct && !attr.unresolved && !attr.conditional.length && !(graph.has(flat) && graph.has(nested)) ? attr.target : undefined };
    for (const path of [flat, nested]) graph.get(path)?.push(edge);
  }
}

// Track inline modules as well as file modules. The base for a path
// attribute changes at an inline module boundary, while include! remains
// relative to the file containing the invocation.
/** @param {Graph} graph @param {string} file @param {Tokens} tokens @param {boolean} root */
function collectEdges(graph, file, tokens, root) {
  const dir = posix.dirname(file);
  const base = root || /(?:^|\/)(?:main|lib|mod)\.rs$/u.test(file) ? dir : file.slice(0, -3);
  const outer = { base, dir, test: false };
  const scopes = [outer];
  let child;
  let unresolved;
  let metadata = 0;
  for (const [i, token] of tokens.entries()) {
    metadata = metadataDepth(tokens, i, metadata);
    const scope = scopes.at(-1) ?? outer;
    const direct = scopes.length === 1 && !metadata;
    if (token.value === "{") {
      scopes.push(child ?? scope);
      child = undefined;
    }
    if (token.value === "}") scopes.pop();
    if (token.value === "include" && tokens[i + 1]?.value === "!") {
      const resolved = includeTarget(tokens, i);
      // Later literal inclusions still establish production use even when
      // an earlier dynamic expression leaves other paths unresolved.
      if (resolved) connectInclude(graph, file, scope.test, resolved, direct);
      else if (!scope.test) unresolved ??= token.line;
    }
    if (token.value !== "mod") continue;
    const name = tokens[i + 1]?.value ?? "";
    const delimiter = tokens[i + 2]?.value;
    if (![";", "{"].includes(delimiter ?? "")) continue;
    const attr = rustItemAttributes(tokens, i);
    // A macro can emit a different guard or discard it entirely.
    const guarded = scope.test || (!metadata && attr.test);
    if (!guarded && attr.unresolved) unresolved ??= token.line;
    if (delimiter === "{") {
      if (attr.conditional.length) unresolved ??= token.line;
      const location = attr.path ? posix.join(scope.dir, attr.path) : posix.join(scope.base, name);
      child = { base: location, dir: location, test: guarded };
    } else connectModule(graph, file, scope, name, attr, guarded, direct);
  }
  return unresolved;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** @param {Graph} graph @param {Set<string>} roots @param {ReadonlySet<string>} trackedFiles
 * @param {string} dir @param {string} key @param {unknown} item
 */
function addTarget(graph, roots, trackedFiles, dir, key, item) {
  if (!record(item)) return;
  if (typeof item.path === "string") {
    const path = posix.join(dir, item.path);
    roots.add(path);
    connect(graph, path, "", key === "test");
    return;
  }
  if (key !== "test" || typeof item.name !== "string" || !/^[A-Za-z0-9_-]+$/u.test(item.name)) return;
  const stem = posix.join(dir, "tests", item.name);
  for (const candidate of [stem + ".rs", posix.join(stem, "main.rs")]) {
    if (!trackedFiles.has(candidate)) continue;
    roots.add(candidate);
    connect(graph, candidate, "", true);
  }
}

/** @param {Graph} graph @param {Sources} sources */
function targets(graph, { cargo, trackedFiles }) {
  const roots = new Set();
  for (const [dir, manifest] of cargo()) {
    if (!record(manifest.package)) continue;
    for (const key of ["test", "lib", "bin", "example", "bench"]) {
      const entries = key === "lib" ? [manifest.lib] : manifest[key];
      if (!Array.isArray(entries)) continue;
      for (const item of entries) addTarget(graph, roots, trackedFiles, dir, key, item);
    }
    const build = manifest.package.build;
    if (typeof build === "string") addTarget(graph, roots, trackedFiles, dir, "build", { path: build });
    if (manifest.package.autotests === false) continue;
    const prefix = posix.join(dir, "tests") + "/";
    for (const path of trackedFiles) {
      if (!path.startsWith(prefix) || !/^[^/]+(?:\/main)?\.rs$/u.test(path.slice(prefix.length))) continue;
      roots.add(path);
      connect(graph, path, "", true);
    }
  }
  return roots;
}

// A helper is test-only if every incoming edge is guarded or originates
// in another test-only file. Unattached files and cycles default to governed.
/** @param {Sources} sources @param {(path: string, reason: string) => void} reject */
export function rustTestTargets(sources, reject) {
  return rustSourceGraph(sources, reject).tests;
}

/** @param {Sources} sources @param {(path: string, reason: string) => void} reject */
export function rustSourceRoles(sources, reject) {
  const graph = rustSourceGraph(sources, reject);
  const { tests, inclusions, proofs, unverified } = graph;
  const testHarnesses = new Set();
  /** @type {Set<string>} */
  const harnesses = new Set();
  const assertionFiles = new Set();
  if (unverified || !proofs) return { tests, harnesses, testHarnesses, assertionFiles };
  detachedHarnesses(sources, graph, harnesses, testHarnesses, reject);
  // Require proof operations in addition to a guarded module edge.
  for (const file of proofs) {
    if (tests.has(file)) continue;
    const tokens = tokenize(sources.readText(file), "rs", (line, reason) => reject(file, reason));
    if (!proofOperations(tokens)) continue;
    harnesses.add(file);
    if (inclusions.get(file)?.some(edge => edge.test)) testHarnesses.add(file);
  }
  // A proof can exercise a helper shared with ordinary tests. Keep the
  // harness restrictions on that helper, without exempting its dependencies.
  for (const proof of [...harnesses]) {
    const [edge, other] = inclusions.get(proof) ?? [];
    if (!edge?.proof || other || !proofs.has(proof)) continue;
    const owner = edge.parent;
    const parents = inclusions.get(owner);
    if (parents?.length !== 1 || !parents[0]?.module || sources.generated?.has(owner)) continue;
    if (!mixedVerificationModule(sources.readText(owner))) continue;
    harnesses.add(owner);
    testHarnesses.add(owner);
  }
  addFuzzHarnesses(sources, inclusions, tests, harnesses, assertionFiles, reject);
  return { tests, harnesses, testHarnesses, assertionFiles };
}

/** @param {unknown} runtime */
export function libFuzzerRuntime(runtime) {
  if (typeof runtime === "string") return runtime.length > 0;
  return record(runtime) && typeof runtime.version === "string" && runtime.version.length > 0 &&
    !["package", "path", "git", "optional", "registry"].some(key => key in runtime);
}

/** @param {unknown} pkg */
export function privateFuzzPackage(pkg) {
  return record(pkg) && pkg.publish === false && record(pkg.metadata) && pkg.metadata["cargo-fuzz"] === true;
}

/** @param {Sources} sources @param {Graph} inclusions @param {ReadonlySet<string>} tests
 * @param {Set<string>} harnesses @param {Set<string>} assertionFiles
 * @param {(path: string, reason: string) => void} reject */
function addFuzzHarnesses(sources, inclusions, tests, harnesses, assertionFiles, reject) {
  for (const [dir, manifest] of sources.cargo()) {
    if (!privateFuzzPackage(manifest.package) || !record(manifest.dependencies) || !Array.isArray(manifest.bin)) continue;
    if (!libFuzzerRuntime(manifest.dependencies["libfuzzer-sys"])) continue;
    for (const bin of manifest.bin) {
      if (!record(bin) || typeof bin.path !== "string" || bin.test !== false || bin.bench !== false) continue;
      const file = posix.join(dir, bin.path);
      const edges = inclusions.get(file);
      // A second crate root, include or path load can also use this code in
      // production. Imports need their own independent verification route.
      if (DEFAULT_TARGET.test(file)) continue;
      if (edges?.length !== 1 || edges[0]?.parent !== "" || edges[0]?.test) continue;
      const text = sources.readText(file);
      if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) continue;
      const tokens = tokenize(text, "rs", (line, reason) => reject(file, reason));
      const entry = fuzzEntry(tokens);
      if (entry === "imported") harnesses.add(file);
      if (entry === "qualified") assertionFiles.add(file);
      verifyFuzzModels(file, tokens, entry, { sources, inclusions, tests, assertionFiles });
    }
  }
}

/** @param {Sources} sources @param {(path: string, reason: string) => void} reject */
export function rustSourceGraph(sources, reject) {
  /** @type {Graph} */
  const graph = new Map([...sources.trackedFiles].filter(path => path.endsWith(".rs")).map(path => [path, []]));
  if (!graph.size) return { tests: new Set(), shared: new Set(), reachable: new Set(), inclusions: graph };
  const roots = targets(graph, sources);
  /** @type {Map<string, number>} */
  const dynamic = new Map();
  for (const path of graph.keys()) {
    if (defaultTarget(path, sources.trackedFiles)) {
      // An explicit [[test]] may reuse the default library or binary root.
      // It cannot remove the production target or protect its descendants.
      if (!graph.get(path)?.some(edge => !edge.parent && !edge.test)) connect(graph, path, "", false);
      roots.add(path);
    }
    const text = sources.readText(path);
    if (!/\b(?:mod|include)\b/u.test(text)) continue;
    if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) {
      reject(path, "oversized Rust source prevents module verification");
      continue;
    }
    /** @param {Tokens} items */
    const index = items => {
      const unresolved = collectEdges(graph, path, items, roots.has(path));
      if (unresolved !== undefined && !dynamic.has(path)) dynamic.set(path, unresolved);
    };
    index(tokenize(text, "rs", (_line, reason) => reject(path, reason), sources.generated?.has(path) ? index : undefined));
  }
  includedModuleRoutes(graph, resolveTests(graph, true), sources, reject);
  const tests = resolveTests(graph);
  // Ignore only the guarded route. Its imported source retains production policy.
  const guarded = guardedHarnesses(sources, graph, reject);
  const { shared, reachable } = productionRoutes(graph, new Set([...tests, ...guarded]));
  // Only production inclusions can turn a test helper into a runtime
  // dependency. A test harness may itself load files from its build output.
  for (const file of [...dynamic.keys()].sort()) {
    if (tests.has(file)) continue;
    // Unresolved paths give diagnostic context but cannot prove test-only reachability.
    const unverified = { candidates: tests, file, line: dynamic.get(file) };
    return { tests: new Set(), shared, reachable, unverified, inclusions: graph };
  }
  return { tests, shared, reachable, proofs: resolveTests(graph, true), inclusions: graph };
}

// A byte offset identifies one source location, not one instantiated item.
// Every use, even a second invocation on the same line, can change visibility.
// Children inherit every route to their parent, including cross-crate paths.
/** @param {Graph} graph @param {ReadonlySet<string>} tests */
function productionRoutes(graph, tests) {
  /** @type {Map<string,string[]>} */
  const children = new Map();
  const shared = new Set();
  for (const [file, parents] of graph) {
    const live = parents.filter(edge => !edge.test && !tests.has(edge.parent));
    if (live.length > 1) shared.add(file);
    for (const { parent } of live) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent)?.push(file);
    }
  }
  const reachable = new Set(children.get("") ?? []);
  for (const paths of [shared, reachable]) {
    for (const parent of paths) for (const child of children.get(parent) ?? []) paths.add(child);
  }
  return { shared, reachable };
}

/** @param {Graph} graph */
function resolveTests(graph, includeProofs = false) {
  /** @type {Map<string, string[]>} */
  const children = new Map();
  /** @type {Map<string, number>} */
  const pending = new Map();
  const queue = [];
  for (const [file, parents] of graph) {
    if (!parents.length) continue;
    let dependencies = 0;
    for (const edge of parents) {
      if (edge.test || (includeProofs && edge.proof)) continue;
      dependencies++;
      if (!children.has(edge.parent)) children.set(edge.parent, []);
      children.get(edge.parent)?.push(file);
    }
    if (dependencies) pending.set(file, dependencies);
    else queue.push(file);
  }
  const tests = new Set(queue);
  for (const parent of queue) {
    for (const child of children.get(parent) ?? []) {
      const remaining = (pending.get(child) ?? 0) - 1;
      pending.set(child, remaining);
      if (remaining === 0) {
        tests.add(child);
        queue.push(child);
      }
    }
  }
  return tests;
}

// A native test may compile a separate Swift executable to exercise the
// same fixtures as the Rust consumer. Only explicit compiler inputs owned
// by a verified test target establish this role.
/** @param {Tokens} tokens @param {number} i */
function swiftCompiler(tokens, i) {
  const constructor = tokens.slice(i, i + 7).map(t => t.value).join(" ");
  if (constructor !== "Command : : new ( <literal> )") return false;
  const executable = tokens[i + 5]?.literal;
  if (executable === "swiftc" || executable === "/usr/bin/swiftc") return true;
  if (executable !== "xcrun" && executable !== "/usr/bin/xcrun") return false;
  const method = tokens.slice(i + 7, i + 10).map(t => t.value).join("");
  return (method === ".arg(" && tokens[i + 10]?.literal === "swiftc") ||
    (method === ".args(" && tokens[i + 10]?.value === "[" && tokens[i + 11]?.literal === "swiftc");
}

/** @param {Tokens} tokens */
function swiftInputs(tokens) {
  /** @type {Set<string>} */
  const paths = new Set();
  /** @type {Set<string>} */
  const inputs = new Set();
  let compiler = false;
  for (const [i, token] of tokens.entries()) {
    if ([";", "{", "}", "Command"].includes(token.value)) {
      inputs.clear();
      compiler = token.value === "Command" && swiftCompiler(tokens, i);
    }
    if (!compiler || token.value !== "." || tokens[i + 2]?.value !== "(") continue;
    const call = tokens[i + 1]?.value;
    if (call === "arg") {
      const target = cargoExpression(tokens, i, ")");
      if (target?.kind === "manifest" && target.path.endsWith(".swift")) inputs.add(target.path);
    } else if (call === "spawn" || call === "status" || call === "output") {
      for (const input of inputs) paths.add(input);
      compiler = false;
    }
  }
  return paths;
}

/** @param {Sources} sources @param {ReadonlySet<string>} tests */
export function swiftTestExecutables({ trackedFiles, readText, cargo }, tests) {
  /** @type {Set<string>} */
  const candidates = new Set();
  if (![...trackedFiles].some(path => path.endsWith(".swift"))) return candidates;
  for (const file of tests) {
    const source = readText(file);
    if (!source.includes("swiftc") || !source.includes(".swift")) continue;
    let dir = posix.dirname(file);
    while (dir !== "." && !cargo().has(dir)) dir = posix.dirname(dir);
    if (!record(cargo().get(dir)?.package)) continue;
    for (const input of swiftInputs(tokenize(source, "rs", () => {}))) {
      const target = posix.join(dir, input);
      if (trackedFiles.has(target)) candidates.add(target);
    }
  }
  if (!candidates.size) return candidates;
  // A second build surface or a reference outside the test closure makes
  // exclusive ownership ambiguous. Retain production enforcement there.
  for (const path of trackedFiles) {
    if (tests.has(path)) continue;
    if (/(?:^|\/)(?:Package\.swift|project\.pbxproj)$/u.test(path)) return new Set();
    if (!/\.(?:rs|swift|sh|py|[cm]?[jt]s|ya?ml)$/u.test(path)) continue;
    const source = readText(path);
    for (const target of candidates) {
      if (path !== target && source.includes(posix.basename(target))) candidates.delete(target);
    }
  }
  return candidates;
}

// The published examples are documentation copied into a packaged unit
// test. Require byte identity, the compiled fixture edge, its real test
// consumer and the CI comparison. No implementation or codec is exempt.
/** @param {Sources} sources @param {ReturnType<typeof rustSourceGraph>} graph
 * @param {Map<string,Set<number>>} internal */
export function documentedFixtures(sources, graph, internal) {
  const { trackedFiles, readText } = sources;
  const workflow = ".github/workflows/crates-package-preflight.yml";
  if (!trackedFiles.has("examples/quickstart/snippets.json") || graph.unverified ||
      !installedGraph(trackedFiles, readText)) return graph.tests;
  const checks = readText(workflow);
  const runtime = "crates/runtime/src/";
  const commands = ['cmp "examples/quickstart/rust/src/$file" "$fixtures/$file"', "cargo test --locked", "-p reallyme-identity-runtime"];
  if (!commands.every(term => checks.includes(term))) return graph.tests;
  const tested = new Set(graph.tests);
  for (const [name, parent, caller, call] of /** @type {const} */ ([
    ["import_wallet_credential", "durable_wallet_import", "durable_wallet_import", "store_example::import_received_credential"],
    ["ingest_signed_trust_list", "ingest_trust_list", "trust_list_admission_floor", "ingest_example::ingest_signed_trust_list"],
  ])) {
    const path = "examples/quickstart/rust/src/" + name + ".rs";
    const fixture = "crates/runtime/tests/fixtures/" + name + ".rs";
    const source = runtime + parent + "_tests.rs";
    const consumer = runtime + caller + "_tests.rs";
    const imports = graph.inclusions.get(fixture);
    if (graph.inclusions.get(path)?.length !== 0 || graph.reachable.has(path) ||
        imports?.length !== 1 || imports[0]?.parent !== source || !imports[0].relocated ||
        ![source, fixture, consumer].every(file => graph.tests.has(file) && !graph.reachable.has(file)) ||
        !readText(consumer).includes(call + "(") || !checks.includes(name + ".rs") ||
        !readText("crates/runtime/Cargo.toml").includes('"/tests/fixtures/' + name + '.rs"') ||
        !readText("examples/quickstart/snippets.json").includes('"sourcePath": "' + path + '"') ||
        readText(path) !== readText(fixture)) continue;
    const index = exampleFunction(readText(path), call);
    if (index === undefined || internal.has(path)) continue;
    tested.add(path);
    internal.set(path, new Set([index]));
  }
  return tested;
}

/** @param {string} text @param {string} call */
export function exampleFunction(text, call) {
  let valid = true;
  const tokens = tokenize(text, "rs", () => { valid = false; });
  const index = tokens.findIndex(token => token.value === "pub");
  if (!valid || index < 0 || tokens[index + 1]?.value !== "fn" ||
      tokens[index + 2]?.value !== call.split("::")[1] ||
      tokens.some((token, i) => i !== index && token.value === "pub")) return;
  return index;
}
