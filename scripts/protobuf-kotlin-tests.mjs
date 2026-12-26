// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { parseCargoDocuments } from "./cargo-manifests.mjs";
import { MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {{files: ReadonlySet<string>, read: (path: string) => string}} Sources
 * @typedef {{api: Set<number>, fixtures: Set<number>}} Evidence
 */

/** @param {string} source */
function parsed(source) {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES || /[\0\uFFFD]/u.test(source)) return;
  let valid = true;
  const tokens = tokenize(source, "kt", () => { valid = false; });
  if (valid) return tokens;
}

/** @param {Tokens} tokens @param {number} start @param {string} words */
function matches(tokens, start, words) {
  return words.split(" ").every((word, offset) => tokens[start + offset]?.value === word);
}

/** @param {Tokens} tokens */
function namespace(tokens) {
  if (tokens[0]?.value !== "package") return;
  const parts = [];
  for (const token of tokens.slice(1)) {
    if (token.line !== tokens[0].line || token.value === ";") break;
    if (parts.length % 2 ? token.value !== "." : !/^[A-Za-z_]\w*$/u.test(token.value)) return;
    parts.push(token.value);
  }
  if (parts.length % 2) return parts.join("");
}

// The base is not itself a suite. Require an actual annotated test in
// every subclass and veto non-test references, including Java callers.
/** @param {Tokens} tokens @param {string} name @param {string} pkg */
function testSubclass(tokens, name, pkg) {
  if (namespace(tokens) !== pkg || !tokens.some((_, i) =>
    matches(tokens, i, "import kotlin . test . Test") && tokens[i + 6]?.value !== "as")) return false;
  const base = tokens.findIndex(t => t.value === name);
  if (tokens[base - 3]?.value !== "class" || !matches(tokens, base - 1, ": " + name + " ( ) {")) return false;
  if (tokens.some((t, i) => (t.value === name && i !== base) || matches(tokens, i, "class Test"))) return false;
  let depth = 1;
  for (let i = base + 4; i < tokens.length && depth; i++) {
    if (depth === 1 && (matches(tokens, i, "@ Test fun") || matches(tokens, i, "@ Test public fun"))) return true;
    if (tokens[i]?.value === "{") depth++;
    if (tokens[i]?.value === "}") depth--;
  }
  return false;
}

/** @param {Sources} sources @param {string} path @param {string} name @param {string} pkg @param {string} root */
function testConsumers({ files, read }, path, name, pkg, root) {
  /** @type {Tokens[]} */
  const suites = [];
  for (const file of files) {
    if (file === path || !/\.(?:java|kt|kts|scala|groovy|gradle)$/u.test(file)) continue;
    const source = read(file);
    if (/\.(?:gradle|gradle\.kts)$/u.test(file) && source.includes(root.slice(root.lastIndexOf("src/"), -1))) return;
    if (!source.includes(name)) continue;
    if (!file.startsWith(root)) return;
    const tokens = parsed(source);
    if (!tokens) return;
    if (!tokens.some(t => t.value === name)) continue;
    if (!file.endsWith(".kt") || !testSubclass(tokens, name, pkg)) return;
    suites.push(tokens);
  }
  return suites.length ? suites : undefined;
}

/** @param {Tokens} tokens @param {number} start */
function testMembers(tokens, start) {
  const api = new Set([start]);
  let depth = 1;
  for (let i = start + 3; i < tokens.length && depth; i++) {
    const value = tokens[i]?.value ?? "";
    if (depth === 1 && value === "protected") {
      const next = tokens[i + 1]?.value ?? "";
      if (["val", "var", "fun"].includes(next)) api.add(i + 1);
      if (["data", "enum"].includes(next) && tokens[i + 2]?.value === "class") api.add(i + 2);
    }
    if (value === "{") depth++;
    if (value === "}") depth--;
  }
  return api;
}

// Negative assertions may corrupt one value in an existing fixture.
// Authorize only that pair of literals, never the containing function.
/** @param {Tokens} suite @param {number} i */
function rejectionArgument(suite, i) {
  if (suite[i + 1]?.value !== "(" || suite[i - 1]?.value !== "(") return false;
  // The value must feed a single invocation directly inside the assertion.
  let start = i - 2;
  while (start > 1 && suite[start - 1]?.value === ".") start -= 2;
  if (suite[--start]?.value !== "{") return false;
  const head = suite.slice(Math.max(0, start - 20), start).map(t => t.value).join(" ");
  if (!/\bassertFailsWith < \w+(?: \. \w+)* >(?: \( message = (?:\w+|<literal>) \))?$/u.test(head)) return false;
  let arg = i + 2;
  while (/^(?:\w+|[.,])$/u.test(suite[arg]?.value ?? "")) arg++;
  return matches(suite, arg, ") ) }");
}

/** @param {readonly Tokens[]} suites @param {string} helper */
function onlyRejections(suites, helper) {
  let seen = false;
  for (const suite of suites) {
    const uses = suite.flatMap((t, i) => t.value === helper ? [i] : []);
    if (!uses.length) continue;
    if (!suite.some((_, i) => matches(suite, i, "import kotlin . test . assertFailsWith") &&
        suite[i + 6]?.value !== "as") || suite.some((_, i) => matches(suite, i, "fun assertFailsWith"))) return false;
    if (!uses.every(i => rejectionArgument(suite, i))) return false;
    seen = true;
  }
  return seen;
}

/** @param {Tokens} tokens @param {Set<number>} api @param {readonly Tokens[]} suites */
function negativeFixtures(tokens, api, suites) {
  /** @type {Set<number>} */
  const sites = new Set();
  const member = /^"([a-zA-Z_]\w*)":"\$(?:\w+|\{\w+\(\w+\)\})"$/u;
  for (const index of api) {
    if (!matches(tokens, index - 1, "protected fun") || tokens[index + 2]?.value !== "(") continue;
    const name = tokens[index + 1]?.value;
    const input = tokens[index + 3]?.value;
    if (!name || !input || !matches(tokens, index + 4, ": String")) continue;
    for (let i = index + 6; i < tokens.length && !api.has(i); i++) {
      if (tokens[i]?.value === "fun") break;
      if (!matches(tokens, i, "return " + input + " . replace ( <literal> , <literal>")) continue;
      const first = member.exec(tokens[i + 5]?.literal ?? "")?.[1];
      const second = member.exec(tokens[i + 7]?.literal ?? "")?.[1];
      if (!first || first !== second || !matches(tokens, tokens[i + 8]?.value === "," ? i + 9 : i + 8, ") }")) continue;
      if (tokens.filter(t => t.value === name).length !== 1 || !onlyRejections(suites, name)) break;
      sites.add(i + 5);
      sites.add(i + 7);
      break;
    }
  }
  return sites;
}

/** @param {Sources} sources @param {string} path @param {Tokens} tokens @param {string} pkg */
function testBase(sources, path, tokens, pkg) {
  const root = /^(?:.*\/)?src\/(?:test|commonTest|androidTest)\/(?:kotlin|java)\//u.exec(path)?.[0];
  if (!root || tokens.some(t => ["public", "external", "expect", "actual", "JvmStatic", "JvmField"].includes(t.value))) return;
  const start = tokens.findIndex((_, i) => matches(tokens, i, "abstract class")) + 1;
  const name = tokens[start + 1]?.value;
  if (!start || !name || tokens[start + 2]?.value !== "{" || !/^[A-Za-z_]\w*$/u.test(name)) return;
  const suites = testConsumers(sources, path, name, pkg, root);
  if (!suites) return;
  const api = testMembers(tokens, start);
  return { api, fixtures: negativeFixtures(tokens, api, suites) };
}

/** @param {Sources} sources @param {string} root @param {string} pkg @param {string} name @param {string} sourceSet */
function registered({ files, read }, root, pkg, name, sourceSet) {
  const build = root + "build.gradle.kts";
  const manifest = root + "src/main/AndroidManifest.xml";
  if (!files.has(build) || !files.has(manifest)) return false;
  const xml = read(manifest).replace(/<!--[\s\S]*?-->/gu, "").replace(/\s+/gu, " ").trim();
  const entry = '<instrumentation android:name=".' + name + '" android:targetPackage="' + pkg + '" />';
  const prefix = /^<manifest xmlns:android="http:\/\/schemas\.android\.com\/apk\/res\/android"> <application(?: android:label="[^"<>]*")? \/> /u.exec(xml);
  if (!prefix || xml.slice(prefix[0].length) !== entry + " </manifest>") return false;
  const tokens = parsed(read(build));
  if (!tokens || tokens.some(t => /publish|com\.android\.library/iu.test(t.literal ?? t.value))) return false;
  const settings = tokens.filter((t, i) => ["namespace", "applicationId"].includes(t.value) &&
    tokens[i + 1]?.value === "=" && tokens[i + 2]?.literal === pkg);
  return new Set(settings.map(t => t.value)).size === 2 &&
    tokens.some((t, i) => t.literal === "com.android.application" && matches(tokens, i - 2, "id (")) &&
    tokens.some((t, i) => t.literal === sourceSet && matches(tokens, i - 6, "kotlin . directories . add ("));
}

// An instrumentation component can read a bundled corpus. Limit the
// evidence to that read, retaining findings for all other JSON operations.
/** @param {Tokens} tokens */
function assetReads(tokens) {
  /** @type {Set<number>} */
  const sites = new Set();
  const json = tokens.flatMap((t, i) => t.value === "JSONObject" ? [i] : []);
  const [imported, call] = json;
  if (json.length !== 2 || imported === undefined || call === undefined ||
      !matches(tokens, imported - 5, "import org . json . JSONObject") || tokens[imported + 1]?.value === "as") return sites;
  const read = "= targetContext . assets . open ( <literal> ) . bufferedReader ( ) . use { it . readText ( ) } val";
  const start = call - read.split(" ").length - 2;
  if (tokens[start - 2]?.value !== "val" || !matches(tokens, start, read) ||
      !matches(tokens, call - 1, "= JSONObject (") || tokens[start - 1]?.value !== tokens[call + 2]?.value ||
      !matches(tokens, call + 3, ") . getJSONArray ( <literal> )")) return sites;
  if (tokens.some((t, i) => t.value === "targetContext" && tokens[i + 1]?.value !== ".")) return sites;
  sites.add(imported);
  sites.add(call);
  return sites;
}

/** @param {Sources} sources @param {string} path @param {Tokens} tokens @param {string} pkg */
function instrumentation(sources, path, tokens, pkg) {
  const parts = /^(.*?)(src\/[\w]*[Tt]est\/kotlin)\//u.exec(path);
  if (!parts?.[2] || tokens.filter(t => t.value === "Instrumentation").length !== 2 ||
      !tokens.some((_, i) => matches(tokens, i, "import android . app . Instrumentation") && tokens[i + 6]?.value !== "as")) return;
  const index = tokens.findIndex((t, i) => t.value === "class" && matches(tokens, i + 2, ": Instrumentation ( ) {"));
  const name = tokens[index + 1]?.value;
  if (index < 0 || !name || !/^[A-Za-z_]\w*$/u.test(name) || !registered(sources, parts[1] ?? "", pkg, name, parts[2])) return;
  if (!tokens.some((_, i) => matches(tokens, i, "finish ( Activity . RESULT_OK")) ||
      !tokens.some((_, i) => matches(tokens, i, "override fun onStart ( )")) ||
      !tokens.some((_, i) => matches(tokens, i, "override fun onCreate ("))) return;
  return { api: new Set([index]), fixtures: assetReads(tokens) };
}

/** @param {ReadonlySet<string>} files @param {(path: string) => string} read @param {ReadonlySet<string>} [commands] */
export function kotlinTestEvidence(files, read, commands) {
  const sources = { files, read };
  /** @type {Map<string, Evidence>} */
  const evidence = new Map();
  for (const path of files) {
    if (!/^(?:.*\/)?src\/\w*[Tt]est\/(?:kotlin|java)\/.*\.kt$/u.test(path)) continue;
    const source = read(path);
    if (!source.includes("abstract") && !source.includes("Instrumentation")) continue;
    const tokens = parsed(source);
    const pkg = tokens && namespace(tokens);
    if (!tokens || !pkg) continue;
    const role = testBase(sources, path, tokens, pkg) ?? instrumentation(sources, path, tokens, pkg);
    if (role) evidence.set(path, role);
  }
  if (commands) nativeTestCallers(files, read, commands, evidence);
  return evidence;
}

// A JVM consumer can test the packaged artifact without a JUnit runner.
// Require an internal entry point, private helpers, real test assertions,
// and a dedicated Gradle execution wired into the verification lifecycle.
/** @param {Tokens} tokens */
function assertionProgram(tokens) {
  if (!tokens.some((_, i) => matches(tokens, i, "import kotlin . test . assertTrue")) ||
      !tokens.some((_, i) => matches(tokens, i, "assertTrue ("))) return false;
  let depth = 0;
  let entries = 0;
  for (const [i, token] of tokens.entries()) {
    if (!depth && token.value === "fun") {
      if (matches(tokens, i - 1, "internal fun main ( args : Array < String > ) {")) entries++;
      else if (tokens[i - 1]?.value !== "private") return false;
    }
    if (!depth && ["object", "class", "val", "var", "interface", "typealias"].includes(token.value)) return false;
    if (token.value === "{") depth++;
    if (token.value === "}") depth--;
  }
  return entries === 1 && depth === 0;
}

/** @param {Tokens} build @param {string} entry @param {string} set */
function verifiedExecution(build, entry, set) {
  const main = build.findIndex((t, i) => t.literal === entry && matches(build, i - 4, "mainClass . set ("));
  const task = build.findLastIndex((_, i) => i < main && matches(build, i, "tasks . register < JavaExec > ("));
  const id = build[task - 2]?.value;
  if (!id || !matches(build, task - 3, "val " + id + " =") || build[task + 7]?.literal !== id ||
      !matches(build, task + 8, ") {")) return false;
  let end = task + 10;
  let depth = 1;
  while (depth && end < build.length) {
    const value = build[end++]?.value;
    if (value === "{") depth++;
    if (value === "}") depth--;
  }
  const uses = build.flatMap((t, i) => t.value === set && matches(build, i + 1, ". output") ? [i] : []);
  const output = uses[0];
  return uses.length === 1 && output !== undefined && main < output && output < end && !depth &&
    matches(build, output - 13, "classpath ( tasks . jar . flatMap { it . archiveFile } ,") &&
    build.some((_, i) => i >= end && matches(build, i, "tasks . check { dependsOn ( " + id + " ) }"));
}

/** @param {Sources} sources @param {string} path */
export function packagedJarTest({ files, read }, path) {
  const parts = /^(.*?)src\/(\w+Test)\/kotlin\/(?:\w+\/)*(\w+)\.kt$/u.exec(path);
  if (!parts?.[2] || !parts[3]) return false;
  const [, root, set, name] = parts;
  const build = root + "build.gradle.kts";
  if (!files.has(build)) return false;
  const tokens = parsed(read(path));
  const gradle = parsed(read(build));
  const pkg = tokens && namespace(tokens);
  if (!gradle || !tokens || !pkg || !assertionProgram(tokens)) return false;
  if (gradle.some(t => t.literal?.includes("src/" + set))) return false;
  return gradle.some((t, i) => t.literal === set && matches(gradle, i - 7, "val " + set + " = sourceSets . create (")) &&
    verifiedExecution(gradle, pkg + "." + name + "Kt", set);
}

/** @param {string} manifest */
function productionBindingsOnly(manifest) {
  const pkg = parseCargoDocuments([manifest])?.[0]?.package;
  if (!pkg || typeof pkg !== "object" || !("name" in pkg) || pkg.name !== "reallyme-mdoc-reader-ffi" ||
      ("build" in pkg && pkg.build !== false) || !("include" in pkg) || !Array.isArray(pkg.include)) return false;
  const include = ["/src/**", "/include/**", "/bindings/android/ReaderRequestEncoder.kt", "/bindings/android/consumer-rules.pro",
    "/bindings/swift/ReaderRequestEncoder.swift", "/bindings/swift/ReaderVerifier.swift", "/bindings/swift/VerifyBatch.swift",
    "/Cargo.toml", "/LICENSE-MIT", "/LICENSE-APACHE", "/NOTICE"];
  return pkg.include.length === include.length && pkg.include.every((p,i) => p === include[i]);
}

// These two JVM programs force exceptions to verify wiping after callbacks.
// The reviewed runner compiles and executes a separate temporary JAR. This
// evidence permits its assertions only, never a public API or an unsafe cast.
/** @param {ReadonlySet<string>} files @param {(path: string) => string} read @param {() => ReadonlySet<string>} commands */
export function nativeAssertions(files, read, commands) {
  const base = "crates/mdoc-ffi/bindings/android/";
  const batch = base + "src/test/kotlin/TestNativeBatch.kt";
  const request = base + "src/test/kotlin/TestNativeRequest.kt";
  const runner = "scripts/check_native_batch.py";
  const manifest = "crates/mdoc-ffi/Cargo.toml";
  const assertions = new Set();
  if (![batch, request, runner, manifest].every(path => files.has(path))) return assertions;
  for (const path of files) {
    if (path === batch || path === request || path === base + "ReaderRequestEncoder.kt") continue;
    if (/\.(?:kt|kts|java|jar|gradle|aar)$/iu.test(path)) return assertions;
  }
  if (!productionBindingsOnly(read(manifest))) return assertions;
  if (!commands().has(runner)) return assertions;
  // Both reviewed drivers run the same temporary consumers. The latter
  // no longer offers the optional machine-readable execution summary.
  if (!["87f8bf7d0f7ac346139f08c5c64558b218cf8ff9d1092cce89b9da161b3c541f",
    "3a1dc9526e7a90c84dcadff06f2ebd58a68df157ba867331ba0c46a6d8c44168"]
    .includes(createHash("sha256").update(read(runner)).digest("hex"))) return assertions;
  const reviewed = new Map([
    [batch, "a12615b67d4094448518da21142aef144367aff5d16469365bda454846c5b3fa"],
    [request, "b7483dbcc5b6d3c971fb0c9233598fdd3b3046784709167ee4884d6ee7a9ba5d"],
    [batchSwift, "d32767d295aff2cbe4622cccab5666dcc3c629923ddf6cd76666b9d07a98ec22"],
    [ffi + "tests/support/create_batch_language_harness.rs", "945167ce66c8b2bb2301d76e61327523587022e53101a4269acb19b12222b511"],
    [ffi + "tests/c/test_native_batch.c", "579fcc53bdd8aff5066d90d3212dbcb4f735b424d1d8ee3483d08cce7b0328d2"],
    [ffi + "tests/test_native_batch.rs", "830b810ee0223a1697300deef2596bf7f1d8ca7be2a68e4d468a34331555ce21"],
  ]);
  for (const [path, hash] of reviewed) {
    if (!files.has(path) || createHash("sha256").update(read(path)).digest("hex") !== hash) return assertions;
  }
  // The remaining callers include the runner's own negative tests. A test
  // directory alone cannot prove that a new caller is isolated.
  const other = new Set(files);
  other.delete(runner);
  for (const path of reviewed.keys()) other.delete(path);
  if (!isolatedNativeConsumers(other, read)) return assertions;
  return new Set([batch, request]);
}

const ffi = "crates/mdoc-ffi/";
const batchSwift = ffi + "bindings/swift/Tests/test_native_batch.swift";
const testReferences = new Map([
  ["scripts/tests/test_native_batch_runner.py", "f65d9e00aec4eb1186e0f400055ec48c74daa96f335c4b12c5f418902aa0e484"],
  ["scripts/tests/test_release_policy.test.mjs", "07e2656b51266e716e6d759ed85d5d65f5426278e959bf9fe0619869529ac174"],
]);

// Check the entire workspace for references from other crates, build scripts
// and package metadata. The published src and include globs also cover files
// with no extension and private header formats.
const binaryFixture = /^(?:fuzz\/seeds\/[\w-]+\/[\w-]+|(?:vectors|contracts)\/[\w/-]+\.(?:bin|binpb|cbor|der))$/u;
const harnessUse = /NativeBatchHarness|TestNative(?:Batch|Request)|\bnativeRun\b|rmdoc_test_run_batch|rmdoc_batch_fixture|rmdoc-native-batch-fixture|language_harness|\btest_native_batch\b/iu;
const testBindings = /(?:bindings\/(?:android\/(?:src\/)?|swift\/)?|android\/src\/|swift\/)(?:tests?\b|[*?])/iu;

/** @param {ReadonlySet<string>} files @param {(path: string) => string} read */
export function isolatedNativeConsumers(files, read) {
  let total = 0;
  for (const path of files) {
    if (/\.swift$/iu.test(path) && !/^crates\/mdoc-ffi\/bindings\/swift\/(?:ReaderRequestEncoder|ReaderVerifier|VerifyBatch|Tests\/test_(?:native_request|verify_link))\.swift$/u.test(path)) return false;
    if (path === ffi + "build.rs") return false;
    if (binaryFixture.test(path)) continue;
    const source = read(path);
    const bytes = Buffer.byteLength(source);
    total += bytes;
    if (bytes > MAX_SOURCE_BYTES || total > 4 * MAX_SOURCE_BYTES || /[\0\uFFFD]/u.test(source)) return false;
    if (!harnessUse.test(source) && !testBindings.test(source.replaceAll("\\", "/"))) continue;
    if (testReferences.get(path) !== createHash("sha256").update(source).digest("hex")) return false;
  }
  return true;
}

// The JNI and Swift test symbols must be visible to their temporary clients.
// Register only the exact tokens from the already authenticated programs.
/** @param {ReadonlySet<string>} files @param {(path:string)=>string} read
 * @param {ReadonlySet<string>} commands @param {Map<string,Evidence>} evidence */
function nativeTestCallers(files, read, commands, evidence) {
  /** @type {Map<string,string>} */
  const sources = new Map();
  const programs = nativeAssertions(files, path => {
    const text = read(path);
    if (path === batchSwift || path.endsWith(".kt")) sources.set(path, text);
    return text;
  }, () => commands);
  if (programs.size !== 2) return;
  /** @type {Map<string,Evidence>} */
  const pending = new Map();
  for (const path of [...programs, batchSwift]) {
    const source = sources.get(path);
    if (!source) return;
    let valid = true;
    const tokens = tokenize(source, path === batchSwift ? "swift" : "kt", () => { valid = false; });
    if (!valid) return;
    const api = new Set();
    for (const [i, token] of tokens.entries()) {
      if (path === batchSwift ? token.value === "_silgen_name" && tokens[i + 2]?.literal === "rmdoc_test_run_batch" :
          matches(tokens, i, "object NativeBatchHarness") || matches(tokens, i, "fun main (") ||
          matches(tokens, i, "fun nativeRun (") || matches(tokens, i, "fun consume (")) api.add(i);
    }
    if (api.size !== (path.endsWith("/TestNativeBatch.kt") ? 4 : 1)) return;
    pending.set(path, { api, fixtures: new Set() });
  }
  for (const [path, role] of pending) evidence.set(path, role);
}
