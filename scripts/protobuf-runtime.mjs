// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";

// Android must instantiate this launcher by its manifest name. Authorize only
// its exact top-level declaration, leaving every member subject to the scan.
const smokeRoot = "packages/kotlin-android/consumer-r8-runtime/src/main/";
const smokePath = smokeRoot + "java/me/really/codec/consumer/r8/ConsumerR8RuntimeActivity.java";

const joseSmoke = smokeRoot + "java/me/really/jose/consumer/r8/";
const joseActivity = joseSmoke + "ConsumerR8RuntimeActivity.java";
const joseVectors = joseSmoke + "AndroidConformanceVectorRunner.java";

function joseFixture(files, readText) {
  const build = "packages/kotlin-android/consumer-r8-runtime/build.gradle.kts";
  if (![build, joseActivity, joseVectors, "vectors/schema-operations.json"].every(path => files.has(path))) return false;
  const gradle = readText(build).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "");
  if (!/^plugins\s*\{\s*id\("com\.android\.application"\)\s*\}/mu.test(gradle) ||
      !/^\s*applicationId = "me\.really\.jose\.consumer\.r8"\s*$/mu.test(gradle) ||
      !/release\s*\{\s*isMinifyEnabled = true\b/u.test(gradle) ||
      !/sourceSets\.getByName\("main"\)\.assets\.directories\.add\(\s*file\("\.\.\/\.\.\/\.\.\/vectors"\)\.path,?\s*\)/u.test(gradle) ||
      /maven-publish|com\.android\.library|publishing\s*\{/u.test(gradle)) return false;
  const fixture = readText(joseVectors);
  const activity = readText(joseActivity);
  if (Math.max(fixture.length, activity.length) > MAX_SOURCE_BYTES) return false;
  let valid = true;
  const words = source => tokenize(source, "java", () => { valid = false; }).map(token => token.value).join(" ");
  const runner = words(fixture);
  const entry = words(activity);
  return valid && entry.startsWith("package me . really . jose . consumer . r8 ; ") &&
    entry.includes("public final class ConsumerR8RuntimeActivity extends Activity {") &&
    entry.includes("AndroidConformanceVectorRunner . run ( getAssets ( ) ) ;") &&
    runner.startsWith("package me . really . jose . consumer . r8 ; ") &&
    runner.includes("; final class AndroidConformanceVectorRunner {") &&
    runner.includes("static void run ( AssetManager assets ) {") &&
    runner.includes("import org . json . JSONObject ;") &&
    runner.includes("ReallyMeJose . executeWireJsonRequest (") &&
    runner.includes("ReallyMeJose . executeWireRequest (");
}

// Only the minified application reads the cross-language fixture corpus.
// Keep checking public members, other codecs and dynamic JSON fragments.
function fixtureJson(path, tokens, i) {
  if (path !== joseActivity && path !== joseVectors) return false;
  const token = tokens[i];
  const after = tokens[i + 1]?.value;
  if (path === joseVectors && ["JSONObject", "JSONArray"].includes(token.value)) {
    if (tokens[i - 1]?.value !== "new") return true;
    const call = tokens.slice(i, i + 12).map(part => part.value).join(" ");
    return /^JSONObject \( new String \( (?:encoded|actualBytes) , StandardCharsets \. UTF_8 \) \)$/u.test(call) ||
      (call.startsWith("JSONObject ( ) . put ( <literal> , ") && ["jwtDecodeUnsigned", "compact"].includes(tokens[i + 6]?.literal));
  }
  if (after !== "." || token.literal === undefined) return false;
  const literal = token.literal.replace(/\\"/gu, '"');
  if (path === joseActivity) return /^\{"sub":"[a-z0-9-]+"\}$/u.test(literal);
  return path === joseVectors && literal === '{"jwtDecodeUnsigned":';
}

function launcher(tokens, index, product) {
  const values = tokens.slice(0, index).map((token) => token.value).join(" ");
  return values.startsWith("package me . really . " + product + " . consumer . r8 ; ") &&
    values.includes(" import android . app . Activity ;") &&
    tokens.slice(index, index + 7).map((token) => token.value).join(" ") ===
      "public final class ConsumerR8RuntimeActivity extends Activity {";
}

const RUST_EXPORT_ATTRS = new Set(["no_mangle", "export_name", "wasm_bindgen", "link_name"]);

function hasRestrictedRustVisibility(tokens, itemIndex, { allowQualifiers = true, allowOpenBrace = false } = {}) {
  let k = itemIndex - 1;
  if (allowQualifiers) {
    while (k >= 0 && ["const", "async", "unsafe"].includes(tokens[k].value)) k--;
  }
  if (tokens[k]?.value === "pub") return false;
  if (tokens[k]?.value === ")") {
    let open = k - 1;
    while (open >= 0 && tokens[open].value !== "(") {
      if ([";", "{", "}", ")"].includes(tokens[open].value)) return false;
      open--;
    }
    if (open < 1 || tokens[open]?.value !== "(" || tokens[open - 1]?.value !== "pub") return false;
    const inner = tokens.slice(open + 1, k).map((token) => token.value);
    if (inner.length === 1) {
      if (!["crate", "super", "self"].includes(inner[0])) return false;
    } else {
      if (inner.length < 2 || inner[0] !== "in" || !["crate", "super", "self"].includes(inner[1])) return false;
      for (let idx = 2; idx < inner.length; idx += 3) {
        if (inner[idx] !== ":" || inner[idx + 1] !== ":" || !/^[A-Za-z_]\w*$/u.test(inner[idx + 2] ?? "")) return false;
      }
    }
    k = open - 2;
  }
  while (k >= 0 && tokens[k].value === "]") {
    let depth = 1;
    let open = k - 1;
    while (open >= 0 && depth > 0) {
      if (tokens[open].value === "]") depth++;
      else if (tokens[open].value === "[") depth--;
      else if (RUST_EXPORT_ATTRS.has(tokens[open].value)) return false;
      open--;
    }
    if (depth !== 0 || open < 0 || tokens[open].value !== "#") return false;
    k = open - 1;
  }
  return k < 0 || tokens[k].value === ";" || tokens[k].value === "}" || (allowOpenBrace && tokens[k].value === "{");
}

const RUST_ITEM_KEYWORDS = new Set([
  "fn", "struct", "enum", "trait", "type", "const", "static", "unsafe", "async", "extern", "union", "macro", "impl", "mod", "use",
]);

function isPrivateRustStructField(tokens, pubIndex, scopes, parens) {
  if (scopes.at(-1) !== "privateStruct" || parens !== 0) return false;
  const field = tokens[pubIndex + 1]?.value;
  if (!field || !/^[A-Za-z_]\w*$/u.test(field) || RUST_ITEM_KEYWORDS.has(field)) return false;
  if (tokens[pubIndex + 2]?.value !== ":") return false;
  let k = pubIndex - 1;
  while (k >= 0 && tokens[k].value === "]") {
    let depth = 1;
    let open = k - 1;
    while (open >= 0 && depth > 0) {
      if (tokens[open].value === "]") depth++;
      else if (tokens[open].value === "[") depth--;
      open--;
    }
    if (depth !== 0 || open < 0 || tokens[open].value !== "#") return false;
    k = open - 1;
  }
  return k >= 0 && (tokens[k].value === "{" || tokens[k].value === ",");
}

// A dedicated cargo-fuzz binary can serialize a generated message for
// round-trip verification. Keep the rest of the source under normal policy.
function fuzzJsonUse(path, tokens, manifest) {
  const name = /^fuzz\/fuzz_targets\/([a-zA-Z0-9_]+)\.rs$/u.exec(path)?.[1];
  if (!name || !manifest || /"{3}|'{3}/u.test(manifest)) return undefined;
  // Do not accept keys in other tables or strings that look like tables.
  const tables = manifest.split(/^(?=\[)/mu).map((table) => table.split(/\r?\n/u));
  const contains = (header, field) => tables.some(([first, ...fields]) =>
    first === header && fields.includes(field));
  if (!contains("[package]", "publish = false") ||
      !contains("[package.metadata]", "cargo-fuzz = true") ||
      !contains("[[bin]]", 'path = "fuzz_targets/' + name + '.rs"')) return undefined;
  const matches = (i, parts) => parts.every((part, n) => tokens[i + n]?.value === part);
  if (!matches(0, ["#", "!", "[", "no_main", "]"]) ||
      !tokens.some((_, i) => matches(i, ["use", "libfuzzer_sys", ":", ":", "fuzz_target", ";"])) ||
      !tokens.some((_, i) => matches(i, ["fuzz_target", "!", "("]))) return undefined;
  // A fuzz target may exercise an existing decoder directly against the
  // fuzzer's input. Never grant the same allowance to a helper in the file.
  const start = tokens.findIndex((_, i) => matches(i, [
    "fuzz_target", "!", "(", "|", "data", ":", "&", "[", "u8", "]", "|", "{",
  ]));
  const body = new Set();
  if (start >= 0) {
    let depth = 1;
    for (let i = start + 12; i < tokens.length && depth; i++) {
      if (tokens[i].value === "{") depth++;
      if (tokens[i].value === "}") depth--;
      if (depth) body.add(i);
    }
  }
  const identifier = i => /^[a-zA-Z_]\w*$/u.test(tokens[i]?.value ?? "");
  return i => {
    if (matches(i, ["serde_json", ":", ":", "to_string", "(", "&"]) &&
        identifier(i + 6) && tokens[i + 7]?.value === ")") return true;
    if (start < 0) return false;
    if (matches(i - 1, ["use", "serde_json", ":", ":", "{", "Map", ",", "Number", ",", "Value", "}", ";"])) {
      return i < start;
    }
    if (!body.has(i)) return false;
    if (matches(i - 5, ["let", "_", ":", "Result", "<", "serde_json", ":", ":", "Value", ",", "_", ">", "="])) {
      return true;
    }
    return matches(i - 3, ["let", "_", "=", "serde_json", ":", ":", "from_slice", ":", ":", "<"]) &&
      identifier(i + 7) && matches(i + 8, [">", "(", "data", ")", ";"]);
  };
}

// An internal Kotlin object can group filesystem or runtime checks without
// representing a policy value. Reject state exposed to callers, inheritance,
// nested types and serialization. Keep scanning all method bodies as usual.
function internalPolicyObject(tokens, start) {
  if (tokens[start].value !== "object" || !["internal", "private"].includes(tokens[start - 1]?.value) ||
      !tokens[start + 1]?.value.endsWith("Policy") || tokens[start + 2]?.value !== "{") return false;
  let depth = 1;
  let methods = 0;
  for (let j = start + 3; j < tokens.length; j++) {
    const word = tokens[j].value;
    if (word === "{") depth++;
    if (word === "}" && --depth === 0) return methods > 0;
    if (depth !== 1) continue;
    if (["var", "public", "protected", "class", "object", "interface", "@", "override", "by"].includes(word)) return false;
    if (word === "val") {
      const modifier = tokens[j - 1]?.value === "const" ? j - 2 : j - 1;
      if (tokens[modifier]?.value !== "private") return false;
    }
    if (word === "fun") {
      if (!["private", "internal"].includes(tokens[j - 1]?.value)) return false;
      methods++;
    }
  }
  return false;
}

// A sealed JVM exception hierarchy is a local projection of SDK error
// discriminators. Require a closed constructor, fixed messages and no
// independent branch parameter that could disagree with the reason.
function kotlinJoseExceptions(tokens, codes, rejectAt) {
  const variants = [
    ["JoseFailure", "JOSE_FAILURE", "JOSE operation failed"],
    ["InvalidInput", "INVALID_INPUT", "invalid input"],
    ["NativeProviderFailure", "PROVIDER_FAILURE", "native provider failure"],
    ["MalformedProviderResponse", "MALFORMED_PROVIDER_RESPONSE", "malformed provider response"],
  ];
  const declarations = [];
  for (const [name, suffix, message] of variants) {
    const code = "JOSE_SDK_ERROR_CODE_" + suffix;
    if (!codes.has(code)) return undefined;
    const operation = suffix === "JOSE_FAILURE";
    declarations.push("public class " + name + (operation ? "(public val reason: ReallyMeJoseErrorReason)" : "") +
      " : ReallyMeJoseException(" + JSON.stringify(message) + ", JoseSdkErrorCode." + code + ")" +
      (operation ? " { public val branch: ReallyMeJoseErrorBranch get() = reason.branch }" : ""));
  }
  const expected = tokenize("package me.really.jose import me.really.jose.v1.JoseSdkErrorCode " +
    "internal typealias ReallyMeJoseExceptionBase = RuntimeException " +
    "public sealed class ReallyMeJoseException private constructor(message: String, public val code: JoseSdkErrorCode) " +
    ": ReallyMeJoseExceptionBase(message) { " + declarations.join(" ") + " }", "kt", rejectAt);
  const allowed = new Set();
  let j = 0;
  for (const [i, token] of tokens.entries()) {
    if (token.value === "," && tokens[i + 1]?.value === ")") continue;
    const next = expected[j++];
    if (next?.value !== token.value || next.literal !== token.literal || next.quote !== token.quote) return undefined;
    if (token.value === "class" || token.value === "constructor") allowed.add(i);
  }
  return j === expected.length ? allowed : undefined;
}

// Rust permits unit tests beside the implementation. Restrict the
// exception to literals inside a private top-level test-only module.
// Continue checking declarations and codec calls within the module.
function rustTestLiteralIndices(tokens) {
  const prefix = ["#", "[", "cfg", "(", "test", ")", "]", "mod", "tests", "{"];
  const literals = new Set();
  let depth = 0;
  let inTests = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (depth === 0 && token.value === "#" &&
        (i === 0 || [";", "}"].includes(tokens[i - 1].value)) &&
        prefix.every((part, offset) => tokens[i + offset]?.value === part)) {
      i += prefix.length - 1;
      depth = 1;
      inTests = true;
      continue;
    }
    if (["(", "[", "{"].includes(token.value)) depth++;
    if ([")", "]", "}"].includes(token.value)) {
      if (--depth < 0) return undefined;
      if (depth === 0) inTests = false;
    }
    if (inTests && token.value === "<literal>") literals.add(i);
  }
  return depth === 0 ? literals : undefined;
}

export {
  kotlinJoseExceptions,
  rustTestLiteralIndices,
  fuzzJsonUse,
  fixtureJson,
  hasRestrictedRustVisibility,
  internalPolicyObject,
  isPrivateRustStructField,
  smokePath,
  launcher,
  joseActivity,
  smokeRoot,
  joseFixture,
};
