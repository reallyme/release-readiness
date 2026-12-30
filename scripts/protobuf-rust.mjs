// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { workerRequestContext } from "./protobuf-framework.mjs";
import { rustStructRole } from "./protobuf-ownership.mjs";
import { MAX_SOURCE_BYTES, nameKey } from "./protobuf-lex.mjs";
import { rustItems, rustTokenGroups, rustTokens } from "./rust-native-declarations.mjs";
import { rustAttributes, exportedFunction, linkage } from "./rust-exports.mjs";
import { topLevel } from "./rust-signatures.mjs";
import { bindAdapterProofs, bindViewAccessors, bindJweCapabilities } from "./jose-views.mjs";
import { bindFailureEnums, bindJoseRuntime, bindJoseClaims } from "./protobuf-jose-rust.mjs";
export { indexGeneratedRust, nativeDeclarations } from "./rust-exports.mjs";
export { indexFunctionChecks, checkedFunctions, bindFunctions } from "./rust-signatures.mjs";
export { createUnknownVisibilityTracker, rustVisibility } from "./rust-visibility.mjs";
export { compiledRoles, stagedTestBuilds } from "./rust-build-evidence.mjs";
export { rustStringData } from "./rust-string-data.mjs";
export { reviewRustApi, rustReviewEnabled } from "./rust-api-review.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens */

// A generated declaration and a compiled caller establish a method signature.
// Neither establishes the spelling that a handwritten match puts on the wire.
const labelMethods = new Set(["as_str", "as_suffix", "identifier", "wire_name", "as_wire_str"]);

/** @param {Tokens} tokens @param {number} start @param {readonly string[]} words */
function sequence(tokens, start, words) {
  return words.every((word, i) => tokens[start + i]?.value === word);
}

// Only a standalone test predicate excludes an item from every library
// build. A disjunction with a production feature can still ship.
/** @param {Tokens} tokens @param {Map<number,number>} pairs
 * @param {{start:number, item:number}} declaration */
function testOnly(tokens, pairs, declaration) {
  let i = declaration.start;
  while (i < declaration.item) {
    if (sequence(tokens, i, ["#", "[", "cfg", "(", "test", ")", "]"])) return true;
    i = (pairs.get(i + 1) ?? declaration.item) + 1;
  }
  return false;
}

/** @param {Tokens} tokens @param {number} start @param {number} end */
function unitVariants(tokens, start, end) {
  const variants = new Set();
  for (let i = start; i < end; i += 2) {
    const name = tokens[i]?.value;
    if (!name || !/^[A-Za-z_]\w*$/u.test(name) || variants.has(name)) return;
    if (i + 1 < end && tokens[i + 1]?.value !== ",") return;
    variants.add(name);
  }
  return variants;
}

/** @param {string} text */
function includedEnums(text) {
  /** @type {Map<string, Set<string>>} */
  const enums = new Map();
  if (!text.includes("enum") || Buffer.byteLength(text) > MAX_SOURCE_BYTES) return enums;
  const tokens = rustTokens(text);
  const pairs = rustTokenGroups(tokens);
  if (!pairs) return enums;
  for (const { item, body, end } of rustItems(tokens, pairs, 0, tokens.length)) {
    if (body !== item + 3 || !sequence(tokens, item, ["pub", "enum"])) continue;
    const name = tokens[item + 2]?.value;
    const variants = unitVariants(tokens, body + 1, end - 1);
    if (name && variants?.size) enums.set(name, variants);
  }
  return enums;
}

// Only a complete literal table is conclusive. Partial matches may select
// policy, compute a value, or choose an error without defining a vocabulary.
/** @param {Tokens} tokens @param {number} start @param {number} end
 * @param {string} owner @param {ReadonlySet<string>} variants */
function literalLabels(tokens, start, end, owner, variants) {
  const seen = new Set();
  for (let i = start; i < end; i += 8) {
    const prefix = tokens[i]?.value;
    const variant = tokens[i + 3]?.value;
    if ((prefix !== "Self" && prefix !== owner) || !sequence(tokens, i + 1, [":", ":"]) ||
        !variant || !variants.has(variant) || seen.has(variant) ||
        !sequence(tokens, i + 4, ["=", ">"]) || tokens[i + 6]?.quote !== '"' ||
        (i + 7 < end && tokens[i + 7]?.value !== ",")) return false;
    seen.add(variant);
  }
  return seen.size === variants.size;
}

/** @param {Tokens} tokens @param {Map<number, number>} pairs
 * @param {import("./rust-native-declarations.mjs").Item} declaration
 * @param {string} owner @param {ReadonlySet<string>} variants
 * @param {import("./protobuf-ownership.mjs").Report} report */
function checkLabelMethods(tokens, pairs, declaration, owner, variants, report) {
  const { body, end } = declaration;
  for (const method of rustItems(tokens, pairs, body + 1, end - 1)) {
    if (tokens[method.item]?.value !== "pub" || testOnly(tokens, pairs, method)) continue;
    const fn = method.item + (tokens[method.item + 1]?.value === "const" ? 2 : 1);
    const name = tokens[fn + 1];
    if (tokens[fn]?.value !== "fn" || !name || !labelMethods.has(name.value)) continue;
    if (!sequence(tokens, method.body - 6, ["-", ">", "&", "'", "static", "str", "{", "match", "self", "{"])) continue;
    const close = pairs.get(method.body + 3);
    if (close === method.end - 2 && literalLabels(tokens, method.body + 4, close, owner, variants)) {
      report(name.line, "handwritten Rust enum wire labels");
    }
  }
}

/** @param {ReadonlySet<string>} generated @param {(path:string)=>string} readText */
export function rustEnumLabels(generated, readText) {
  /** @type {Map<string, ReturnType<typeof includedEnums>>} */
  const cache = new Map();
  /** @param {string} path @param {Tokens} tokens @param {import("./protobuf-ownership.mjs").Report} report */
  return (path, tokens, report) => {
    if (!tokens.some(t => t.value === "include") || !tokens.some(t => labelMethods.has(t.value))) return;
    const pairs = rustTokenGroups(tokens);
    if (!pairs) return;
    const visited = new Set();
    const local = new Map();
    for (const declaration of rustItems(tokens, pairs, 0, tokens.length)) {
      const { item, end } = declaration;
      if (end !== item + 6 || !sequence(tokens, item, ["include", "!", "("])) continue;
      if (testOnly(tokens, pairs, declaration)) continue;
      const file = tokens[item + 3]?.literal;
      if (!file?.endsWith(".rs")) continue;
      const target = posix.join(posix.dirname(path), file);
      if (!generated.has(target) || visited.has(target)) continue;
      visited.add(target);
      const enums = cache.get(target) ?? includedEnums(readText(target));
      cache.set(target, enums);
      for (const [name, variants] of enums) local.set(name, variants);
    }
    if (!local.size) return;
    for (const declaration of rustItems(tokens, pairs, 0, tokens.length)) {
      const { item, body } = declaration;
      if (tokens[item]?.value !== "impl" || body !== item + 2) continue;
      const owner = tokens[item + 1]?.value;
      const variants = local.get(owner);
      if (!owner || !variants || testOnly(tokens, pairs, declaration)) continue;
      checkLabelMethods(tokens, pairs, declaration, owner, variants, report);
    }
  };
}

// A fieldless error named Serialize or Deserialize is a failure category.
// Restrict the evidence to its declaration token. A derive, import, trait
// bound or call elsewhere in the same file still needs independent evidence.
/** @param {import("./protobuf-lex.mjs").Tokens} tokens */
export function errorVariantSites(tokens) {
  const sites = new Set();
  if (!tokens.some(t => t.value === "Serialize" || t.value === "Deserialize")) return sites;
  const header = ["#", "[", "derive", "(", "Debug", ",", "Error", ")", "]", "enum"];
  const attribute = ["#", "[", "error", "(", "<literal>", ")", "]"];
  const complete = topLevel(tokens, start => {
    if (!header.every((value, offset) => tokens[start + offset]?.value === value)) return;
    const name = start + header.length;
    if (!/^[A-Za-z_]\w*Error(?:Reason)?$/u.test(tokens[name]?.value ?? "") || tokens[name + 1]?.value !== "{") return;
    const variants = new Map();
    let i = name + 2;
    while (tokens[i]?.value !== "}") {
      if (!attribute.every((value, offset) => tokens[i + offset]?.value === value)) return;
      i += attribute.length;
      const variant = tokens[i]?.value;
      if (!variant || !/^[A-Za-z_]\w*$/u.test(variant) || variants.has(variant) || tokens[i + 1]?.value !== ",") return;
      variants.set(variant, i);
      i += 2;
    }
    for (const [variant, index] of variants) {
      if (variant === "Serialize" || variant === "Deserialize") sites.add(index);
    }
  });
  if (!complete) sites.clear();
  return sites;
}

// A native proof binds the schema declaration, Rust function pointer and
// implementation in the same module. Type assignments alone cannot verify a
// JS export name or tell two adjacent equal-width parameters apart.
export function schemaNativeChecks(files, generated, readText, lex, reject) {
  const byModule = new Map();
  const cose = files.has("gen/projections/cose.json");
  const schema = cose ? "crates/proto/proto/reallyme/cose/v1/cose.proto" : "crates/proto/proto/reallyme/jose/v1/jose.proto";
  const proofs = ["ffi", "wasm"].map(lane => "crates/" + lane + "/src/generated_contract/abi.rs");
  if (!proofs.some(path => generated.has(path))) return byModule;
  const source = readText(schema);
  const version = cose && /^\/\/ Mobile ABI version: ([1-9]\d*)$/mu.exec(source)?.[1];
  const definitions = cose ? /^\/\/ Mobile ABI version: [1-9]\d*\n((?:\/\/ ABI [^\n]+\n)+)/mu.exec(source) :
    /^((?:\/\/ ABI [^\n]+\n)+)\n(?:\/\/[^\n]*\n)*enum JoseNativeAbiVersion \{[^}]*JOSE_NATIVE_ABI_VERSION_V1 = 1;/mu.exec(source);

  const expected = new Map([
    ["ffi", cose ? 'use crate::c_abi::{Callback, Input, Output, Receipt}; use core::ffi::c_void; ' +
      '#[cfg(feature = "jvm-jni")] use jni::{objects::{JByteArray, JObject},sys::{jboolean, jint},EnvUnowned,}; ' +
      'pub(crate) const ABI_VERSION: i32 = ' + version + ';' : "use crate::JoseOwnedResponse; use jni::{objects::{JByteArray, JObject},sys::{jbyteArray, jint, jlong},EnvUnowned,};"],
    ["wasm", "use js_sys::Uint8Array;"],
  ]);
  const seen = new Set();
  const invalid = () => {
    reject("missing or inconsistent native ABI assignment");
    return new Map();
  };
  if (!definitions || source.match(/^\/\/ ABI /gmu)?.length !== definitions[1].trim().split("\n").length) return invalid();
  if (cose && (Number(version) > 0x7fff_ffff || source.match(/^\/\/ Mobile ABI version:/gmu)?.length !== 1)) return invalid();
  for (const line of definitions[1].trim().split("\n")) {
    const match = /^\/\/ ABI (operation|owned_response|kotlin|wasm|c_abi|jni): ((?:#\[wasm_bindgen\(js_name = \w+\)\] )?pub (?:const )?((?:unsafe )?extern "(?:C|system)" )?fn (\w+)(<'local>)?\(([\w :*<>'&,]*)\) -> (\w+))$/u.exec(line);
    if (!match) return invalid();
    const [, module, declaration, abi, name, lifetime, parameters, result] = match;
    const lane = module === "wasm" ? "wasm" : "ffi";
    if (cose ? !["c_abi", "jni", "wasm"].includes(module) : ["c_abi", "jni"].includes(module)) return invalid();
    if ((module === "c_abi" && !abi?.endsWith('extern "C" ')) ||
        (module === "jni" && abi !== 'extern "system" ')) return invalid();
    if (seen.has(name) || Boolean(abi) !== (lane === "ffi") ||
        declaration.startsWith("#") !== (lane === "wasm")) return invalid();
    seen.add(name);
    const path = "crates/" + lane + "/src/" + (lane === "wasm" ? "operation" : module) + ".rs";
    if (!files.has(path)) return invalid();
    const signature = lex(declaration + ";");
    const { item, attributes } = rustAttributes(signature, 0, reject, 256);
    const entry = exportedFunction(signature, item, linkage(attributes));
    if (!entry || entry.end !== signature.length - 1) return invalid();
    if (!byModule.has(path)) byModule.set(path, new Map());
    byModule.get(path).set(entry.key, entry.signature);
    const target = lane === "wasm" ? "operation" : module;
    const gate = module === "jni" ? '#[cfg(feature = "jvm-jni")] ' : "";
    expected.set(lane, expected.get(lane) + gate + " const _: " + (lifetime ? "for<'local> " : "") +
      (abi ?? "") + "fn(" + parameters + ") -> " + result + " = crate::" + target + "::" + name + ";");
  }
  if (cose && byModule.size !== 3) return invalid();
  for (const [path, required] of byModule) {
    const tokens = lex(readText(path));
    const remaining = new Set(required.keys());
    if (!topLevel(tokens, i => {
      if (tokens[i].value !== "#") return;
      const { item, attributes } = rustAttributes(tokens, i, reject, 256);
      const link = linkage(attributes);
      if (!link || attributes.some(attr => ["cfg", "cfg_attr"].includes(attr[0]?.value))) return;
      const entry = exportedFunction(tokens, item, link);
      if (entry && tokens[entry.end].value === "{" && required.get(entry.key) === entry.signature) {
        remaining.delete(entry.key);
      }
    }) || remaining.size) return invalid();
  }
  // rustfmt may add a trailing parameter comma in a multiline pointer type.
  const canonical = tokens => JSON.stringify(tokens.filter((token, i) =>
    token.value !== "," || tokens[i + 1]?.value !== ")").map(({ value, literal }) => [value, literal]));
  for (const [lane, declarations] of expected) {
    const root = "crates/" + lane + "/src/";
    const proof = root + "generated_contract/abi.rs";
    if (!generated.has(proof) || !files.has(root + "lib.rs") ||
        canonical(lex(readText(proof))) !== canonical(lex(declarations))) return invalid();
    let tokens = lex(readText(root + "lib.rs"));
    // The FFI crate is absent on wasm32. No other condition may disable a proof.
    const nativeOnly = lex('#![cfg(not(target_arch = "wasm32"))]');
    if (lane === "ffi" && canonical(tokens.slice(0, nativeOnly.length)) === canonical(nativeOnly)) {
      tokens = tokens.slice(nativeOnly.length);
    }
    if (cose && lane === "wasm") {
      const prefix = lex('#![forbid(unsafe_code)] #![cfg(target_arch = "wasm32")]');
      if (canonical(tokens.slice(0, prefix.length)) !== canonical(prefix)) return invalid();
      tokens = tokens.slice(prefix.length);
    }
    const gate = cose && lane === "ffi" ? '#[cfg(all(feature = "native", not(target_arch = "wasm32")))] ' : "";
    const binding = lex(gate + '#[path = "generated_contract/abi.rs"] mod abi;');
    let count = 0;
    if (!topLevel(tokens, i => {
      if (tokens[i].value === "#" &&
          canonical(tokens.slice(i, i + binding.length)) === canonical(binding)) count++;
    }) || count !== 1) return invalid();
  }
  return byModule;
}

// Match the start of a unique top-level item, including its attributes.
// An inactive item or a matching fragment inside a macro is not evidence.
export function rustItemMatcher(files, readText, lex) {
  const cache = new Map();
  function unique(path, pattern) {
    if (!files.has(path)) return undefined;
    if (!cache.has(path)) {
      const source = readText(path);
      if (Buffer.byteLength(source) > 8 * 1024 * 1024) return undefined;
      const tokens = lex(source);
      const starts = [];
      if (!topLevel(tokens, i => starts.push(i))) return undefined;
      cache.set(path, { tokens, starts });
    }
    const { tokens, starts } = cache.get(path);
    const parts = lex(pattern);
    const hits = starts.filter(i => parts.every(({ value, literal }, j) =>
      tokens[i + j]?.value === value && tokens[i + j]?.literal === literal));
    return hits.length === 1 ? hits[0] : undefined;
  }
  return unique;
}

// Only the declared source module may forward a named contract limit. Check
// the generated numeric value too, so updating the inventory alone cannot
// silently change the meaning of an otherwise correct symbolic reference.
export function joseRustBindings(files, generated, native, readText, lex, reject) {
  const bindings = new Map();
  const schema = "crates/proto/proto/reallyme/jose/v1/jose.proto";
  const values = "crates/proto/src/generated/contract_values.rs";
  if (!generated.has(values) || !files.has(schema)) return bindings;
  const unique = rustItemMatcher(files, readText, lex);
  const allow = (path, index) => {
    if (!bindings.has(path)) bindings.set(path, new Set());
    bindings.get(path).add(index);
  };
  const source = readText(schema);
  const limits = /^enum JoseContractLimit \{([^}]*)\}/mu.exec(source)?.[1] ?? "";
  const numbers = new Map([...limits.matchAll(/^  JOSE_CONTRACT_LIMIT_([A-Z_0-9]+) = ([1-9]\d*);$/gmu)]
    .map(([, name, value]) => [name, value]));
  const declarations = [...limits.matchAll(/^  \/\/ Rust constant: ([a-z_0-9/]+\.rs)#([A-Z_0-9]+) = ([A-Z_0-9]+)$/gmu)];
  if (declarations.length > 128) {
    reject("too many JOSE limit declarations");
    return bindings;
  }
  for (const [, file, name, target] of declarations) {
    const path = "crates/jose/src/" + file;
    const value = numbers.get(target);
    const index = unique(path, "pub const " + name + ": usize = reallyme_jose_proto::generated::contract_values::" + target + ";");
    if (!value || unique(values, "pub const " + target + ": usize = " + value + ";") === undefined ||
        index === undefined || bindings.get(path)?.has(index)) {
      reject("missing or inconsistent JOSE limit declaration");
      continue;
    }
    allow(path, index);
  }
  const operation = "crates/ffi/src/operation.rs";
  const version = unique(operation, "pub use reallyme_jose_proto::generated::contract_values::NATIVE_ABI_VERSION as JOSE_ABI_VERSION;");
  if (version !== undefined && native.get(operation)?.has(JSON.stringify(["C", "rm_jose_abi_version"])) &&
      source.includes('\n// ABI operation: pub const extern "C" fn rm_jose_abi_version() -> u32\n') &&
      unique(values, "pub const NATIVE_ABI_VERSION: u32 = 1;") !== undefined) allow(operation, version);

  // Opaque C ownership is process-local. A payload field, public storage,
  // conditional definition or unguarded allocation must never qualify.
  const owner = "crates/ffi/src/owned_response.rs";
  const header = "crates/ffi/include/reallyme_jose.h";
  const symbols = native.get(owner);
  if (symbols && files.has(header) &&
      ["view", "release"].every(action => symbols.has(JSON.stringify(["C", "rm_jose_owned_response_" + action + "_v1"]))) &&
      source.includes('\n// ABI owned_response: pub unsafe extern "C" fn rm_jose_owned_response_view_v1(abi_version: u32, owner: *const JoseOwnedResponse, data_out: *mut *const u8, len_out: *mut usize) -> i32\n') &&
      source.includes('\n// ABI owned_response: pub unsafe extern "C" fn rm_jose_owned_response_release_v1(abi_version: u32, owner_slot: *mut *mut JoseOwnedResponse) -> i32\n') &&
      /^typedef struct rm_jose_owned_response rm_jose_owned_response_t;$/mu.test(
        readText(header).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "")) &&
      unique(owner, "use zeroize::{ZeroizeOnDrop, Zeroizing};") !== undefined &&
      unique(owner, "impl ZeroizeOnDrop for JoseOwnedResponse {}") !== undefined) {
    const index = unique(owner, "pub struct JoseOwnedResponse { bytes: Zeroizing<Vec<u8>>, }");
    if (index !== undefined) {
      allow(owner, index);
      allow(owner, index + 1);
    }
  }
  bindAdapterProofs(source, generated, readText, unique, allow, lex, reject);
  bindViewAccessors(source, generated, readText, unique, allow, lex);
  bindJweCapabilities(source, unique, allow, lex);
  bindFailureEnums(source, generated, readText, unique, lex, allow);
  bindJoseClaims(source, generated, readText, unique, lex, allow);
  bindJoseRuntime(source, generated, readText, unique, lex, allow);
  // Generic wire adapters are only valid for the sealed set of generated
  // messages. In particular, Serialize + Message alone is insufficient.
  const wire = "crates/jose/src/wire.rs";
  const names = [...source.matchAll(/^message (Jose[A-Z]\w*) \{/gmu)].map(match => match[1]);
  if (names.length > 512 || !names.includes("JoseOperationRequest") || !names.includes("JoseOperationResponse")) return bindings;
  const sealed = "mod sealed { use super::super::proto::reallyme::jose::v1; " +
    "pub trait Sealed: buffa::Message + serde::Serialize + serde::de::DeserializeOwned + zeroize::ZeroizeOnDrop {} " +
    names.map(name => "impl Sealed for v1::" + name + " {}").join(" ") + " }";
  if (unique(values, sealed) === undefined ||
      unique(values, "pub trait JoseMessage: sealed::Sealed {}") === undefined ||
      unique(values, "impl<T> JoseMessage for T where T: sealed::Sealed {}") === undefined ||
      unique(wire, "pub use reallyme_jose_proto::generated::contract_values::JoseMessage;") === undefined) return bindings;

  const bind = (file, name, declaration) => {
    const path = "crates/jose/src/" + file;
    if (!source.includes("\n// Rust adapter: " + file + "#" + name + "\n")) return;
    const index = unique(path, declaration);
    if (index === undefined) return;
    for (const [offset, token] of lex(declaration).entries()) {
      if (["pub", "fn", "serde_json"].includes(token.value)) allow(path, index + offset);
    }
  };
  const bytes = "Zeroizing<Vec<u8>>";
  bind("wire.rs", "encode_protobuf", "#[must_use] pub fn encode_protobuf<M: JoseMessage>(message: &M) -> " +
    bytes + " { Zeroizing::new(message.encode_to_vec()) }");
  bind("wire.rs", "decode_protobuf", "pub fn decode_protobuf<M: JoseMessage>(bytes: &[u8]) -> JoseWireResult<M> " +
    "{ decode_protobuf_with_limit(bytes, MAX_JOSE_PROTO_MESSAGE_BYTES) }");
  bind("wire.rs", "encode_json", "pub fn encode_json<M: JoseMessage>(message: &M) -> JoseWireResult<" + bytes + `> {
    let mut output = reallyme_jose_proto::SecretBytes::default();
    serde_json::to_writer(&mut output, message)
      .map(|()| output.into_zeroizing())
      .map_err(|_| { JoseWireError::backend_internal(JoseErrorReason::JOSE_ERROR_REASON_BACKEND_JSON_SERIALIZATION,) })
  }`);
  const oversized = "return Err(JoseWireError::primitive_internal(JoseErrorReason::JOSE_ERROR_REASON_COMMON_RESOURCE_LIMIT_EXCEEDED,));";
  const malformed = ".map_err(|_| { JoseWireError::primitive_internal(JoseErrorReason::JOSE_ERROR_REASON_COMMON_MALFORMED_JSON) })?;";
  bind("wire.rs", "decode_json", `pub fn decode_json<M: JoseMessage>(bytes: &[u8]) -> JoseWireResult<M> {
    if bytes.len() > MAX_JOSE_PROTO_JSON_BYTES { ${oversized} }
    reject_duplicate_json_members(bytes)${malformed}
    let message: M = serde_json::from_slice(bytes)${malformed}
    let encoded_len = message.try_encoded_len().ok().and_then(|length| usize::try_from(length).ok());
    if encoded_len.is_none_or(|length| length > MAX_JOSE_PROTO_MESSAGE_BYTES) { ${oversized} }
    Ok(message)
  }`);
  const api = "crates/jose/src/api.rs";
  const module = unique(api, "pub use reallyme_jose_proto::generated::proto::reallyme::jose::v1 as contract;");
  if (module !== undefined) {
    allow(api, module);
    bind("api.rs", "execute", `#[must_use] pub fn execute(request: contract::JoseOperationRequest) -> contract::JoseOperationResponse {
      execute_with_providers(request, &mut BuiltinProviders)
    }`);
    bind("api.rs", "execute_with_providers", `#[must_use] pub fn execute_with_providers(
      request: contract::JoseOperationRequest, providers: &mut dyn OperationProviders,
    ) -> contract::JoseOperationResponse {
      crate::wire::execute_operation_request_with_providers(request, &mut crate::OsSecureRandom, providers,)
    }`);
  }
  return bindings;
}

// Schema name checks run first. A reviewed opaque owner may share a
// suffix with a protocol record, but a field match still needs proof.
/** @param {import("./protobuf-declarations.mjs").Source} source
 * @param {import("./protobuf-declarations.mjs").Scope} state
 * @param {number} i @param {string} name @param {boolean} hasRecord */
export function rustRecordRole({ contract, path, tokens }, state, i, name, hasRecord) {
  if (tokens[i]?.value === "type") {
    return contract.visibility.native.unownedAlias?.(path, i, tokens, contract.names) ? undefined : "suffix";
  }
  if (!hasRecord && contract.reviewedRust.get(path)?.has(i - 1)) return;
  if (!hasRecord && contract.visibility.native.cleanupOwner?.(path, i, tokens)) return;
  const views = contract.names.get(nameKey(name + "View"));
  if (views && /(?:Request|Payload)$/u.test(name) && contract.visibility.native.accessorView(path, i, views)) return;
  const internal = state.pending === "privateStruct";
  if (internal && name.endsWith("Request") && workerRequestContext(tokens, i)) return;
  return rustStructRole(name, { internal, options: contract.visibility.options.get(path) === name,
    bound: contract.visibility.native.bindings.get(path)?.has(i - 1) ?? false });
}
