// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {{files: ReadonlySet<string>, read: (path: string) => string}} Sources
 * @typedef {{api: Set<number>, assets: Set<number>}} Evidence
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
  let found = false;
  for (const file of files) {
    if (file === path || !/\.(?:java|kt|kts|scala|groovy|gradle)$/u.test(file)) continue;
    const source = read(file);
    if (/\.(?:gradle|gradle\.kts)$/u.test(file) && source.includes(root.slice(root.lastIndexOf("src/"), -1))) return false;
    if (!source.includes(name)) continue;
    if (!file.startsWith(root)) return false;
    const tokens = parsed(source);
    if (!tokens) return false;
    if (!tokens.some(t => t.value === name)) continue;
    if (!file.endsWith(".kt") || !testSubclass(tokens, name, pkg)) return false;
    found = true;
  }
  return found;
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

/** @param {Sources} sources @param {string} path @param {Tokens} tokens @param {string} pkg */
function testBase(sources, path, tokens, pkg) {
  const root = /^(?:.*\/)?src\/(?:test|commonTest|androidTest)\/(?:kotlin|java)\//u.exec(path)?.[0];
  if (!root || tokens.some(t => ["public", "external", "expect", "actual", "JvmStatic", "JvmField"].includes(t.value))) return;
  const start = tokens.findIndex((_, i) => matches(tokens, i, "abstract class")) + 1;
  const name = tokens[start + 1]?.value;
  if (!start || !name || tokens[start + 2]?.value !== "{" || !/^[A-Za-z_]\w*$/u.test(name)) return;
  if (!testConsumers(sources, path, name, pkg, root)) return;
  return { api: testMembers(tokens, start), assets: new Set() };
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
  return { api: new Set([index]), assets: assetReads(tokens) };
}

/** @param {ReadonlySet<string>} files @param {(path: string) => string} read */
export function kotlinTestEvidence(files, read) {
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
  return evidence;
}
