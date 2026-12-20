// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { companion, schema, native, envelope } from "./cose-projections.mjs";
import { rustItemMatcher } from "./protobuf-rust.mjs";
import { bindAliases, bindSignatures, bindOwners } from "./cose-native.mjs";
import { sign1Verification, bindCallbacks } from "./cose-callbacks.mjs";
export { coseInventory, coseProjections } from "./cose-projections.mjs";

// A fresh digest does not prove which dispatcher receives a request. Compare
// complete Rust items, including argument order and the error return type.
const response = "CoseOperationResponseV2";
const routes = new Map([
  ["typed builtin", ["api", "CoseOperationRequest", "(request: contract::CoseOperationRequest) -> contract::CoseOperationResponseV2",
    "execute::execute_typed(request, &crate::api::BuiltinProviders)"]],
  ["typed providers", ["api", "CoseOperationRequest", "(request: contract::CoseOperationRequest, providers: &dyn OperationProviders) -> contract::CoseOperationResponseV2",
    "execute::execute_typed(request, providers)"]],
  ["typed transport", ["api", "CoseOperationRequest", "(request: contract::CoseOperationRequest, transport: &dyn ProviderTransport) -> contract::CoseOperationResponseV2",
    "execute_callback(request, transport)"]],
  ["protobuf providers", ["api", "CoseOperationRequest", "(bytes: &[u8], providers: &dyn OperationProviders) -> zeroize::Zeroizing<Vec<u8>>",
    "execute::execute_proto_with_providers(bytes, providers)"]],
  ["json providers", ["api", "CoseOperationRequest", "(json: &str, providers: &dyn OperationProviders) -> zeroize::Zeroizing<Vec<u8>>",
    "execute::execute_json_with_providers(json, providers)"]],
  ["protobuf builtin", ["wire", "CoseOperationRequest", "(bytes: &[u8]) -> Zeroizing<Vec<u8>>",
    "execute::execute_proto_with_providers(bytes, &crate::api::BuiltinProviders)"]],
  ["json builtin", ["wire", "CoseOperationRequest", "(json: &str) -> Zeroizing<Vec<u8>>",
    "execute::execute_json_with_providers(json, &crate::api::BuiltinProviders)"]],
  ["response", ["wire", response, "(bytes: &[u8]) -> Result<CoseOperationResponseV2, CoseOperationResponseV2>",
    "response_v2::decode(bytes)"]],
  ["paired", ["wire", response, "(request: &CoseOperationRequest, bytes: &[u8]) -> Result<CoseOperationResponseV2, CoseOperationResponseV2>",
    "response_v2::decode_for_request(request, bytes)"]],
  ["error", ["wire", "CoseError", "(bytes: &[u8]) -> Result<CoseErrorProto, CoseOperationResponseV2>", "decode_validated_error(bytes)"]],
]);

export function coseRustBindings(files, generated, readText, lex, reject) {
  const bindings = new Map();
  if (!generated.has(companion)) return bindings;
  const source = readText(schema);
  const unique = rustItemMatcher(files, readText, lex);
  const root = "crates/cose/src/";
  const invalid = () => {
    reject("invalid COSE transport projection or module binding");
    return new Map();
  };
  const expected = new Map();
  const seen = new Set();
  const messages = new Set([...source.matchAll(/^message (\w+) \{/gmu)].map(match => match[1]));
  for (const line of source.split("\n")) {
    if (!line.startsWith("// Rust transport adapter:")) continue;
    const declaration = /^\/\/ Rust transport adapter: (api|wire)\.rs#([a-z][a-z0-9_]*) => (\w+) ([a-z ]+)$/u.exec(line);
    if (!declaration || source.includes("/*")) return invalid();
    const [, module, name, message, role] = declaration;
    const route = routes.get(role);
    if (!route || route[0] !== module || route[1] !== message || !messages.has(message) ||
        seen.has(role) || seen.has(module + "::" + name)) return invalid();
    seen.add(role);
    seen.add(module + "::" + name);
    const prefix = module === "api" ? "#[must_use] " : "";
    const target = role === "typed transport" || role === "error" ? route[3] : "crate::operation_contract::" + route[3];
    expected.set(module, (expected.get(module) ?? "") + prefix + "pub fn " + name + route[2] + " { " + target + " }\n");
  }
  // Rustfmt can wrap a call or parameter list and insert a trailing comma.
  const matches = (path, code) => {
    const tokens = text => lex(text).filter((token, i, all) => token.value !== "," || all[i + 1]?.value !== ")");
    const actual = tokens(readText(path));
    // Rustfmt encloses long single-expression closures in a block. Accept
    // only the braces around one simple provider call with identifier arguments.
    if (path.startsWith(native + "callback_")) {
      for (let i = 1; i < actual.length; i++) {
        if (actual[i - 1].value !== "|" || actual[i].value !== "{" || actual[i + 1]?.value !== "provider") continue;
        let end = i + 2;
        while (end < actual.length && /^[a-z0-9_.,()]+$/u.test(actual[end].value)) end++;
        if (actual[end]?.value !== "}" || actual[end + 1]?.value !== ";") return false;
        actual.splice(end, 1);
        actual.splice(i, 1);
      }
    }
    const wanted = tokens(code);
    return actual.length === wanted.length && wanted.every((token, i) => token.value === actual[i].value && token.literal === actual[i].literal);
  };
  if (generated.has(native + "alias_checks.rs") &&
      !bindAliases(source, unique, matches, bindings, lex)) {
    reject("invalid COSE alias or compiler identity check");
    return new Map();
  }
  if (!bindSignatures(source, files, readText, unique, matches, bindings, lex)) {
    reject("invalid COSE Rust signatures or compiler checks");
    return new Map();
  }
  if (generated.has(native + "sign1_verify.rs")) {
    const code = sign1Verification(source);
    if (!code || unique(root + "lib.rs", "pub mod sign1;") === undefined ||
        unique(root + "sign1/mod.rs", '#[cfg(feature = "cose-crypto")] pub(crate) mod verify;') === undefined ||
        unique(root + "sign1/verify.rs", 'include!("../generated_contract/sign1_verify.rs");') === undefined ||
        !matches(native + "sign1_verify.rs", code)) {
      reject("invalid COSE Sign1 verification projection or module binding");
      return new Map();
    }
  }
  if (generated.has(native + "sign1_create.rs")) {
    const code = sign1Creation(source);
    if (!code || unique(root + "lib.rs", "pub mod sign1;") === undefined ||
        unique(root + "sign1/mod.rs", '#[cfg(feature = "cose-crypto")] pub(crate) mod sign;') === undefined ||
        unique(root + "sign1/sign.rs", 'include!("../generated_contract/sign1_create.rs");') === undefined ||
        !matches(native + "sign1_create.rs", code)) {
      reject("invalid COSE Sign1 creation projection or module binding");
      return new Map();
    }
  }
  for (const [module, code] of expected) {
    const file = module + "_transport.rs";
    const path = root + module + ".rs";
    if (!generated.has(native + file) ||
        unique(root + "lib.rs", '#[cfg(feature = "wire")] pub mod ' + module + ';') === undefined ||
        unique(path, 'include!("generated_contract/' + file + '");') === undefined) return invalid();
    if (!matches(native + file, code)) return invalid();
    if (module === "api") {
      const index = unique(path, "pub use reallyme_cose_proto::generated::proto::reallyme::cose::v1 as contract;");
      if (index === undefined) return invalid();
      bindings.set(path, new Set([index]));
    }
  }
  if (!bindCallbacks(source, unique, matches, bindings, lex, readText)) {
    reject("invalid COSE provider callback, default or compiler binding");
    return new Map();
  }
  bindOwners(source, unique, bindings, lex, readText);
  return bindings;
}

// All byte arguments have the same Rust type. A successful compilation cannot
// detect a swapped payload, private key or external AAD, or a detached-mode mixup.
function sign1Creation(source) {
  if (source.includes("/*")) return undefined;
  const requests = envelope(source, "CoseOperationRequest", "operation");
  const results = new Set(envelope(source, "CoseOperationResult", "result").split("\n"));
  const key = "payload: &[u8], private_key: &[u8], kid: Option<&[u8]>";
  const primitive = "alg: Algorithm, " + key;
  const exact = "algorithm: CoseSignatureAlgorithm, " + key;
  const options = ", options: CoseSign1EncodeOptions";
  const aad = ", external_aad: &[u8]" + options;
  const raw = "new(alg, payload, private_key, kid, ";
  const registered = "with_signature_algorithm(algorithm, payload, private_key, kid, ";
  const defaults = "&[], CoseSign1EncodeOptions::default()";
  const variants = new Map([
    ["", [primitive, raw + defaults]],
    ["_tagged", [primitive, raw + "&[], CoseSign1EncodeOptions::tagged()"]],
    ["_with_options", [primitive + options, raw + "&[], options"]],
    ["_with_options_and_external_aad", [primitive + aad, raw + "external_aad, options"]],
    ["_with_signature_algorithm", [exact, registered + defaults]],
    ["_with_signature_algorithm_and_external_aad", [exact + aad, registered + "external_aad, options"]],
    ["_with_signer", ["signer: &dyn CoseSigner, payload: &[u8], kid: Option<&[u8]>" + aad,
      "with_signer(signer, payload, kid, external_aad, options"]],
  ]);
  const seen = new Set();
  let code = "";
  for (const mode of ["", "_detached"]) {
    const prefix = "cose_sign1" + mode;
    const target = "create" + mode + "_cose_sign1";
    for (const profile of ["", "_profile"]) {
      const field = "sign1_create" + mode + profile;
      const type = profile ? "Profile" : mode ? "Detached" : "";
      const pattern = new RegExp("^((?:    // Rust adapter: generated_contract/sign1_create\\.rs#\\w+\\n)+)" +
        "    CoseSign1Create" + type + "Request " + field + " = (\\d+);$", "mu");
      const match = pattern.exec(requests);
      if (!match || !results.has("    CoseSign1CreateResult " + field + " = " + match[2] + ";")) return undefined;
      for (const [, name] of match[1].matchAll(/#(\w+)/gu)) {
        const suffix = name.slice(prefix.length);
        const variant = variants.get(suffix);
        if (!name.startsWith(prefix) || !variant || seen.has(name) || Boolean(profile) !== Boolean(suffix)) return undefined;
        seen.add(name);
        code += "pub fn " + name + "(" + variant[0] + ") -> Result<Zeroizing<Vec<u8>>, CoseError> { " +
          target + "(CoseSign1CreateInput::" + variant[1] + ")?)" +
          ".map(CoseSign1CreateOutput::into_zeroizing).map_err(CoseFailure::into_native_error) }\n";
      }
    }
  }
  return seen.size === variants.size * 2 && source.split("// Rust adapter: generated_contract/sign1_create.rs#").length === seen.size + 1
    ? code : undefined;
}
