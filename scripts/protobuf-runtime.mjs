// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { proofSpy } from "./rust-fixtures.mjs";
import { CONTRACT_SUFFIX, MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {import("./protobuf-lex.mjs").RejectAt} RejectAt
 * @typedef {(index: number, parts: readonly string[]) => boolean} Matches
 */

/** @param {Tokens} tokens @param {number} i @param {Matches} matches */
function shadowsJava(tokens, i, matches) {
  // A qualified type annotation does not bind the package name.
  return ![".", "import"].includes(tokens[i - 1]?.value ?? "") &&
    !matches(i - 1, [":", "java", "."]) && !matches(i + 1, [".", "util", ".", "Base64"]);
}

// Kotlin's serialization API and the JDK byte encoder share a method
// name. Match the actual encoder chain, never encodeToString in isolation.
/** @param {Tokens} tokens */
export function kotlinBase64Calls(tokens) {
  /** @type {Set<number>} */
  const sites = new Set();
  /** @type {Matches} */
  const matches = (i, parts) => parts.every((part, n) => tokens[i + n]?.value === part);
  let imported = false;
  for (const [i, token] of tokens.entries()) {
    if (token.value === "java" && shadowsJava(tokens, i, matches)) return;
    if (token.value !== "Base64") continue;
    const qualified = matches(i - 4, ["java", ".", "util", "."]);
    if (qualified && tokens[i - 5]?.value === "import" && !["as", "."].includes(tokens[i + 1]?.value ?? "")) {
      if (imported) return;
      imported = true;
      continue;
    }
    if (qualified ? tokens[i - 5]?.value === "." : !imported || tokens[i - 1]?.value === ".") return;
    if (tokens[i + 1]?.value !== "." || !matches(i + 3, ["(", ")", "."])) return;
    const method = tokens[i + 2]?.value ?? "";
    if (["getDecoder", "getUrlDecoder", "getMimeDecoder"].includes(method)) continue;
    if (!["getEncoder", "getUrlEncoder", "getMimeEncoder"].includes(method)) return;
    const next = matches(i + 6, ["withoutPadding", "(", ")", "."]) ? i + 10 : i + 6;
    if (matches(next, ["encodeToString", "("])) sites.add(next);
  }
  return sites;
}

// Android must instantiate this launcher by its manifest name. Authorize only
// its exact top-level declaration, leaving every member subject to the scan.
const smokeRoot = "packages/kotlin-android/consumer-r8-runtime/src/main/";
const smokePath = smokeRoot + "java/me/really/codec/consumer/r8/ConsumerR8RuntimeActivity.java";

const joseSmoke = smokeRoot + "java/me/really/jose/consumer/r8/";
const joseActivity = joseSmoke + "ConsumerR8RuntimeActivity.java";
const joseVectors = joseSmoke + "AndroidConformanceVectorRunner.java";

/** @param {ReadonlySet<string>} files @param {(path: string) => string} readText */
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
  /** @param {string} source */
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
/** @param {string} path @param {Tokens} tokens @param {number} i */
function fixtureJson(path, tokens, i) {
  if (path !== joseActivity && path !== joseVectors) return false;
  const token = tokens[i];
  if (!token) return false;
  const after = tokens[i + 1]?.value;
  if (path === joseVectors && ["JSONObject", "JSONArray"].includes(token.value)) {
    if (tokens[i - 1]?.value !== "new") return true;
    const call = tokens.slice(i, i + 12).map(part => part.value).join(" ");
    return /^JSONObject \( new String \( (?:encoded|actualBytes) , StandardCharsets \. UTF_8 \) \)$/u.test(call) ||
      (call.startsWith("JSONObject ( ) . put ( <literal> , ") && ["jwtDecodeUnsigned", "compact"].includes(tokens[i + 6]?.literal ?? ""));
  }
  if (after !== "." || token.literal === undefined) return false;
  const literal = token.literal.replace(/\\"/gu, '"');
  if (path === joseActivity) return /^\{"sub":"[a-z0-9-]+"\}$/u.test(literal);
  return path === joseVectors && literal === '{"jwtDecodeUnsigned":';
}

/** @param {Tokens} tokens @param {number} index @param {string} product */
function launcher(tokens, index, product) {
  const values = tokens.slice(0, index).map((token) => token.value).join(" ");
  return values.startsWith("package me . really . " + product + " . consumer . r8 ; ") &&
    values.includes(" import android . app . Activity ;") &&
    tokens.slice(index, index + 7).map((token) => token.value).join(" ") ===
      "public final class ConsumerR8RuntimeActivity extends Activity {";
}

const RUST_EXPORT_ATTRS = new Set(["no_mangle", "export_name", "wasm_bindgen", "link_name"]);

const VISIBILITY_ROOTS = new Set(["crate", "super", "self"]);

/** @param {readonly string[]} path */
function restrictedPath(path) {
  if (path.length === 1) return VISIBILITY_ROOTS.has(path[0] ?? "");
  if (path[0] !== "in" || !VISIBILITY_ROOTS.has(path[1] ?? "")) return false;
  for (let i = 2; i < path.length; i += 3) {
    if (path[i] !== ":" || path[i + 1] !== ":" || !/^[A-Za-z_]\w*$/u.test(path[i + 2] ?? "")) return false;
  }
  return true;
}

/** @param {Tokens} tokens @param {number} close */
function beforeRestrictedVisibility(tokens, close) {
  for (let open = close - 1; open > 0; open--) {
    const value = tokens[open]?.value;
    if (!value || [";", "{", "}", ")"].includes(value)) return null;
    if (value !== "(") continue;
    if (tokens[open - 1]?.value !== "pub") return null;
    const path = tokens.slice(open + 1, close).map(token => token.value);
    return restrictedPath(path) ? open - 2 : null;
  }
  return null;
}

// Export attributes can give an otherwise private item an external name,
// including when nested inside unsafe(...) or cfg_attr(...).
/** @param {Tokens} tokens @param {number} index */
function beforeAttributes(tokens, index) {
  while (tokens[index]?.value === "]") {
    let depth = 1;
    index--;
    while (index >= 0 && depth > 0) {
      const value = tokens[index]?.value;
      if (!value || RUST_EXPORT_ATTRS.has(value)) return null;
      if (value === "]") depth++;
      if (value === "[") depth--;
      index--;
    }
    if (depth !== 0 || tokens[index]?.value !== "#") return null;
    index--;
  }
  return index;
}

/** @param {Tokens} tokens @param {number} itemIndex
 * @param {{allowQualifiers?: boolean, allowOpenBrace?: boolean}} [options] */
function hasRestrictedRustVisibility(tokens, itemIndex, { allowQualifiers = true, allowOpenBrace = false } = {}) {
  let k = itemIndex - 1;
  if (allowQualifiers) {
    while (["const", "async", "unsafe"].includes(tokens[k]?.value ?? "")) k--;
  }
  const visibility = tokens[k]?.value === ")" ? beforeRestrictedVisibility(tokens, k) : k;
  if (visibility === null) return false;
  const before = beforeAttributes(tokens, visibility);
  if (before === null) return false;
  const boundary = tokens[before]?.value;
  return before === -1 || boundary === ";" || boundary === "}" || (allowOpenBrace && boundary === "{");
}

const RUST_ITEM_KEYWORDS = new Set([
  "fn", "struct", "enum", "trait", "type", "const", "static", "unsafe", "async", "extern", "union", "macro", "impl", "mod", "use",
]);

/** @param {Tokens} tokens @param {number} pubIndex @param {readonly string[]} scopes @param {number} parens */
function isPrivateRustStructField(tokens, pubIndex, scopes, parens) {
  if (scopes.at(-1) !== "privateStruct" || parens !== 0) return false;
  const field = tokens[pubIndex + 1]?.value;
  if (!field || !/^[A-Za-z_]\w*$/u.test(field) || RUST_ITEM_KEYWORDS.has(field)) return false;
  if (tokens[pubIndex + 2]?.value !== ":") return false;
  const before = beforeAttributes(tokens, pubIndex - 1);
  return before !== null && (tokens[before]?.value === "{" || tokens[before]?.value === ",");
}

/** @param {Tokens} tokens @param {Matches} matches */
function fuzzBody(tokens, matches) {
  const start = tokens.findIndex((_, i) => matches(i, [
    "fuzz_target", "!", "(", "|", "data", ":", "&", "[", "u8", "]", "|", "{",
  ]));
  if (start < 0) return undefined;
  const first = start + 12;
  /** @type {Set<string>} */
  const calls = new Set();
  let depth = 1;
  for (let i = first; i < tokens.length; i++) {
    const value = tokens[i]?.value;
    if (!value || value === "fn" || value === "fuzz_target") return undefined;
    if (value === "{") depth++;
    if (value === "}" && --depth === 0) {
      if (!matches(i, ["}", ")", ";"])) return undefined;
      return { start, first, end: i, calls };
    }
    if (tokens[i + 1]?.value === "(" && [";", "{", "}"].includes(tokens[i - 1]?.value ?? "")) {
      calls.add(value);
    }
  }
  return undefined;
}

// A wire probe can share an operation helper between binary and JSON lanes.
// Limit this to private functions called directly by the harness, and require
// the very same local to be encoded in both formats in the same scope.
/** @param {Tokens} tokens @param {Matches} matches @param {ReadonlySet<string>} calls */
function pairedEncoders(tokens, matches, calls) {
  /** @type {Set<number>} */
  const encoders = new Set();
  /** @type {Set<string>} */
  const encoded = new Set();
  let depth = 0;
  let helper = false;
  for (const [i, { value }] of tokens.entries()) {
    if (depth === 0 && value === "fn") {
      helper = calls.has(tokens[i + 1]?.value ?? "") && tokens[i + 2]?.value === "(" &&
        hasRestrictedRustVisibility(tokens, i, { allowQualifiers: false });
    }
    if (value === "{") depth++;
    if (value === "}" && --depth === 0) {
      helper = false;
      encoded.clear();
    }
    if (!helper || depth !== 1) continue;
    if (value === "let") {
      const name = tokens[i + 1]?.value === "mut" ? tokens[i + 2]?.value : tokens[i + 1]?.value;
      if (name) encoded.delete(name);
    }
    if (matches(i + 1, [".", "encode_to_vec", "(", ")"])) encoded.add(value);
    if (value === "serde_json" && encoded.has(tokens[i + 6]?.value ?? "") &&
        matches(i - 7, ["if", "let", "Ok", "("]) && matches(i - 2, [")", "="])) encoders.add(i);
  }
  return encoders;
}

// A dedicated cargo-fuzz binary can serialize a generated message for
// round-trip verification. Keep the rest of the source under normal policy.
/** @param {string} path @param {Tokens} tokens @param {string | undefined} manifest
 * @returns {((index: number) => boolean) | undefined} */
function fuzzJsonUse(path, tokens, manifest) {
  const name = /^fuzz\/fuzz_targets\/([a-zA-Z0-9_]+)\.rs$/u.exec(path)?.[1];
  if (!name || !manifest || /"{3}|'{3}/u.test(manifest)) return undefined;
  // Do not accept keys in other tables or strings that look like tables.
  const tables = manifest.split(/^(?=\[)/mu).map((table) => table.split(/\r?\n/u));
  /** @param {string} header @param {string} field */
  const contains = (header, field) => tables.some(([first, ...fields]) =>
    first === header && fields.includes(field));
  if (!contains("[package]", "publish = false") ||
      !contains("[package.metadata]", "cargo-fuzz = true") ||
      !contains("[[bin]]", 'path = "fuzz_targets/' + name + '.rs"')) return undefined;
  /** @type {Matches} */
  const matches = (i, parts) => parts.every((part, n) => tokens[i + n]?.value === part);
  if (!matches(0, ["#", "!", "[", "no_main", "]"]) ||
      !tokens.some((_, i) => matches(i, ["use", "libfuzzer_sys", ":", ":", "fuzz_target", ";"]))) return undefined;
  // A fuzz target may exercise an existing decoder directly against the
  // fuzzer's input. Never grant the same allowance to a helper in the file.
  const body = fuzzBody(tokens, matches);
  if (!body) return undefined;
  const encoders = pairedEncoders(tokens, matches, body.calls);
  /** @param {number} i */
  const identifier = i => /^[a-zA-Z_]\w*$/u.test(tokens[i]?.value ?? "");
  return i => {
    const direct = i >= body.first && i < body.end;
    if (matches(i, ["serde_json", ":", ":", "to_string", "(", "&"]) &&
        identifier(i + 6) && tokens[i + 7]?.value === ")") return direct || encoders.has(i);
    if (matches(i - 1, ["use", "serde_json", ":", ":", "{", "Map", ",", "Number", ",", "Value", "}", ";"])) {
      return i < body.start;
    }
    if (!direct) return false;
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
/** @param {Tokens} tokens @param {number} start */
function internalPolicyObject(tokens, start) {
  if (tokens[start]?.value !== "object" || !["internal", "private"].includes(tokens[start - 1]?.value ?? "") ||
      !tokens[start + 1]?.value.endsWith("Policy") || tokens[start + 2]?.value !== "{") return false;
  let depth = 1;
  let methods = 0;
  for (let j = start + 3; j < tokens.length; j++) {
    const word = tokens[j]?.value;
    if (!word) return false;
    if (word === "{") depth++;
    if (word === "}" && --depth === 0) return methods > 0;
    if (depth !== 1) continue;
    if (["var", "public", "protected", "class", "object", "interface", "@", "override", "by"].includes(word)) return false;
    if (word === "val") {
      const modifier = tokens[j - 1]?.value === "const" ? j - 2 : j - 1;
      if (tokens[modifier]?.value !== "private") return false;
    }
    if (word === "fun") {
      if (!["private", "internal"].includes(tokens[j - 1]?.value ?? "")) return false;
      methods++;
    }
  }
  return false;
}

// A sealed JVM exception hierarchy is a local projection of SDK error
// discriminators. Require a closed constructor, fixed messages and no
// independent branch parameter that could disagree with the reason.
/** @param {Tokens} tokens @param {ReadonlySet<string>} codes @param {RejectAt} rejectAt */
function kotlinJoseExceptions(tokens, codes, rejectAt) {
  /** @type {ReadonlyArray<readonly [string, string, string]>} */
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
  /** @type {Set<number>} */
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

export {
  kotlinJoseExceptions,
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

/** @param {(string|undefined)[]} parts @param {string} root @param {string} item
 * @param {string|undefined} module @param {boolean} qualified */
function importBinding(parts, root, item, module, qualified) {
  if (parts.includes("*")) return "ambiguous";
  if (!parts.includes(item) && !parts.includes(root)) return "other";
  if (parts.slice(0, 3).join("") !== root + "::") return "ambiguous";
  if (!parts.includes(item) || qualified) return "other";
  if (module && parts.slice(3, 6).join("") !== module + "::") return "ambiguous";
  if (parts[parts.indexOf(item) + 1] === ":") return "other";
  const path = parts.slice(module ? 6 : 3);
  if (path.length === 1 && path[0] === item) return "direct";
  const group = path[0] === "{" && path.at(-1) === "}" && path.slice(1, -1).every((part, n) =>
    n % 2 ? part === "," : /^[a-zA-Z_]\w*$/u.test(part ?? ""));
  return group ? "direct" : "ambiguous";
}

// Only a direct, unconditional import can identify a runtime binding.
// A nested binding, wildcard or alternative definition makes it ambiguous.
/** @param {Tokens} tokens @param {string} root @param {string} item @param {string} [module] */
export function runtimeImport(tokens, root, item, module, qualified = false) {
  let found = false;
  let depth = 0;
  for (const [i, { value }] of tokens.entries()) {
    if (value === "{") depth++;
    if (value === "}") depth--;
    if (["macro_rules", "include", "macro"].includes(value)) return false;
    if ((value === root || value === item) &&
        ["mod", "as", "type", "struct", "enum", "trait", "crate", "fn", "union"].includes(tokens[i - 1]?.value ?? "")) {
      return false;
    }
    if (value !== "use") continue;
    const parts = [];
    for (let j = i + 1; j < tokens.length && tokens[j]?.value !== ";"; j++) {
      if (parts.length > 128) return false;
      parts.push(tokens[j]?.value);
    }
    const binding = importBinding(parts, root, item, module, qualified);
    if (binding === "ambiguous") return false;
    if (binding === "other") continue;
    if (depth || found || tokens[i - 1]?.value === "]") return false;
    found = true;
  }
  return qualified || found;
}

// A format selector on tracing-subscriber's own builder has no message
// operand. Never authorize the rest of the chain, including other json calls.
/** @param {Tokens} tokens @param {number} i */
export function tracingFormat(tokens, i) {
  if (tokens[i]?.value !== "json" || tokens[i + 1]?.value !== "(" ||
      tokens[i + 2]?.value !== ")" || tokens[i - 1]?.value !== ".") return false;
  const layer = tokens[i - 4]?.value === "layer";
  const start = i - (layer ? 7 : 4);
  if (start < 0) return false;
  const call = tokens.slice(start, i).map(t => t.value).join("");
  if (call !== (layer ? "fmt::layer()." : "fmt().")) return false;
  if (tokens[start - 1]?.value !== ":") {
    return layer && tokens[start - 1]?.value !== "." && runtimeImport(tokens, "tracing_subscriber", "fmt");
  }
  return tokens[start - 2]?.value === ":" && tokens[start - 3]?.value === "tracing_subscriber" &&
    ![":", "."].includes(tokens[start - 4]?.value ?? "") &&
    runtimeImport(tokens, "tracing_subscriber", "fmt", undefined, true);
}

// A private guard holding a live synchronization primitive is process
// state. The caller must first rule out shared schema names among its
// fields, an equivalent shape, public exposure and contract suffixes.
/** @param {Tokens} tokens @param {number} index */
function synchronizationField(tokens, index) {
  if (tokens[index + 2]?.value !== "{" || tokens[index - 1]?.value === "]" ||
      ![undefined, ";", "}", "{"].includes(tokens[index - 1]?.value)) return false;
  let lock;
  let field;
  for (let j = index + 3; j < tokens.length; j++) {
    const value = tokens[j]?.value;
    if (value === "}") break;
    if (["pub", "#", "!", "{"].includes(value ?? "")) return false;
    if (tokens[j - 1]?.value === ":" && tokens[j - 2]?.value !== ":" &&
        (value === "Mutex" || value === "RwLock") && tokens[j + 1]?.value === "<") {
      lock = value;
      field = tokens[j - 2]?.value;
    }
  }
  if (!lock || !field || !runtimeImport(tokens, "std", lock, "sync")) return false;
  return { lock, field };
}

/** @param {Tokens} tokens @param {number} index
 * @param {import("./protobuf-ownership.mjs").RecordEvidence | undefined} record */
export function privateRuntimeState(tokens, index, record, proof = false) {
  const name = tokens[index + 1]?.value;
  if (!name || CONTRACT_SUFFIX.test(name) || !record || record === "shape" ||
      record.length !== 1 || record[0]?.partial || tokens[index]?.value !== "struct") return false;
  if (proof && runtimeImport(tokens, "core", "Cell", "cell") && proofSpy(tokens, index)) return true;
  return initializedLock(tokens, index, name);
}

/** @param {Tokens} tokens @param {number} index @param {string} name */
function initializedLock(tokens, index, name) {
  const state = synchronizationField(tokens, index);
  if (!state) return false;
  const { field, lock } = state;
  for (const [i, token] of tokens.entries()) {
    if (i === index + 1 || token.value !== name || tokens[i + 1]?.value !== "{") continue;
    let depth = 1;
    for (let j = i + 2; depth && j < tokens.length; j++) {
      if (tokens[j]?.value === "{") depth++;
      if (tokens[j]?.value === "}") depth--;
      if (depth === 1 && tokens[j]?.value === field &&
          tokens.slice(j + 1, j + 7).map(t => t.value).join("") === ":" + lock + "::new(") return true;
    }
  }
  return false;
}
