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

function transportDeclarations(source) {
  const expected = new Map();
  const seen = new Set();
  const messages = new Set([...source.matchAll(/^message (\w+) \{/gmu)].map(match => match[1]));
  for (const line of source.split("\n")) {
    if (!line.startsWith("// Rust transport adapter:")) continue;
    const declaration = /^\/\/ Rust transport adapter: (api|wire)\.rs#([a-z][a-z0-9_]*) => (\w+) ([a-z ]+)$/u.exec(line);
    if (!declaration || source.includes("/*")) return;
    const [, module, name, message, role] = declaration;
    const route = routes.get(role);
    if (!route || route[0] !== module || route[1] !== message || !messages.has(message) ||
        seen.has(role) || seen.has(module + "::" + name)) return;
    seen.add(role);
    seen.add(module + "::" + name);
    const prefix = module === "api" ? "#[must_use] " : "";
    const target = role === "typed transport" || role === "error" ? route[3] : "crate::operation_contract::" + route[3];
    expected.set(module, (expected.get(module) ?? "") + prefix + "pub fn " + name + route[2] + " { " + target + " }\n");
  }
  return { expected, seen, messages };
}

function bindTransports(expected, generated, unique, matches, bindings) {
  const root = "crates/cose/src/";
  for (const [module, code] of expected) {
    const file = module + "_transport.rs";
    const path = root + module + ".rs";
    if (!generated.has(native + file) ||
        unique(root + "lib.rs", '#[cfg(feature = "wire")] pub mod ' + module + ';') === undefined ||
        unique(path, 'include!("generated_contract/' + file + '");') === undefined) return false;
    if (!matches(native + file, code)) return false;
    if (module === "api") {
      const index = unique(path, "pub use reallyme_cose_proto::generated::proto::reallyme::cose::v1 as contract;");
      if (index === undefined) return false;
      bindings.set(path, new Set([index]));
    }
  }
  return true;
}

function bindSign1(source, generated, unique, matches, bindings, reject) {
  const root = "crates/cose/src/";
  if (generated.has(native + "sign1_verify.rs")) {
    const code = sign1Verification(source);
    if (!code || unique(root + "lib.rs", "pub mod sign1;") === undefined ||
        unique(root + "sign1/mod.rs", '#[cfg(feature = "cose-crypto")] pub(crate) mod verify;') === undefined ||
        unique(root + "sign1/verify.rs", 'include!("../generated_contract/sign1_verify.rs");') === undefined ||
        !matches(native + "sign1_verify.rs", code)) {
      reject("invalid COSE Sign1 verification projection or module binding");
      return false;
    }
  }
  if (generated.has(native + "sign1_create.rs")) {
    const code = sign1Creation(source, unique, bindings);
    if (!code || unique(root + "lib.rs", "pub mod sign1;") === undefined ||
        unique(root + "sign1/mod.rs", '#[cfg(feature = "cose-crypto")] pub(crate) mod sign;') === undefined ||
        unique(root + "sign1/sign.rs", 'include!("../generated_contract/sign1_create.rs");') === undefined ||
        !matches(native + "sign1_create.rs", code)) {
      reject("invalid COSE Sign1 creation projection or module binding");
      return false;
    }
  }
  return true;
}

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
  const transport = transportDeclarations(source);
  if (!transport) return invalid();
  const { expected, seen, messages } = transport;
  // Rustfmt can wrap a call or parameter list and insert a trailing comma.
  const matches = (path, code) => {
    const tokens = text => lex(text).filter((token, i, all) => token.value !== "," || all[i + 1]?.value !== ")");
    const actual = tokens(readText(path));
    const wanted = tokens(code);
    return actual.length === wanted.length && wanted.every((token, i) => token.value === actual[i].value && token.literal === actual[i].literal);
  };
  if (generated.has(native + "alias_checks.rs") &&
      !bindAliases(source, unique, matches, bindings, lex)) {
    reject("invalid COSE alias or compiler identity check");
    return new Map();
  }
  if (!bindSignatures(source, files, readText, bindings, lex)) {
    reject("invalid COSE Rust signatures or compiler checks");
    return new Map();
  }
  if (!bindSign1(source, generated, unique, matches, bindings, reject)) return new Map();
  if (!bindTransports(expected, generated, unique, matches, bindings)) return invalid();
  if (!bindCallbacks(source, unique, bindings, lex, readText)) {
    reject("invalid COSE provider callback, default or compiler binding");
    return new Map();
  }
  // Borrowed providers implement the same wire operation as the generated
  // built-in entry point. The callbacks and their schema roles must already
  // have passed independent port verification before these routes can bind.
  if (seen.has("api::execute") && seen.has("typed builtin") &&
      bindings.has(root + "operation_contract/providers.rs") &&
      bindings.has(root + "operation_contract/provider_transport/transport.rs") &&
      !bindProviderExecution(messages, unique, bindings, lex)) return invalid();
  bindOwners(source, unique, bindings, lex, readText);
  return bindings;
}

// All byte arguments have the same Rust type. A successful compilation cannot
// detect a swapped payload, private key or external AAD, or a detached-mode mixup.
function sign1Creation(source, unique, bindings) {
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
  if (source.split("// Rust adapter: generated_contract/sign1_create.rs#").length !== seen.size + 1) return;
  if (seen.size === variants.size * 2) return code;
  // A provider owns a signing key and cannot cross the wire. Only the two
  // provider adapters can move to Rust, and their dispatch must stay exact.
  if (seen.size !== (variants.size - 1) * 2 ||
      seen.has("cose_sign1_with_signer") || seen.has("cose_sign1_detached_with_signer") ||
      !source.split("\n").includes("// Rust port: sign1/provider.rs#CoseSigner") ||
      !bindProviderSigners(unique, bindings)) return;
  return code;
}

function bindProviderSigners(unique, bindings) {
  const path = "crates/cose/src/sign1/sign.rs";
  const result = " -> Result<Zeroizing<Vec<u8>>, CoseError>";
  const probe = "type CheckProviderSign1 = fn(&dyn CoseSigner, &[u8], Option<&[u8]>, &[u8], CoseSign1EncodeOptions,)";
  if (unique("crates/cose/src/sign1/mod.rs", '#[cfg(feature = "cose-crypto")] mod provider;') === undefined ||
      unique(path, "use super::provider::CoseSigner;") === undefined ||
      unique(path, probe + result + ";") === undefined) return false;
  const indices = new Set();
  for (const mode of ["", "_detached"]) {
    const name = "cose_sign1" + mode + "_with_signer";
    const signature = "pub fn " + name + "(signer: &dyn CoseSigner, payload: &[u8], kid: Option<&[u8]>, " +
      "external_aad: &[u8], options: CoseSign1EncodeOptions,)" + result;
    const body = " { create" + mode + "_cose_sign1(CoseSign1CreateInput::with_signer(" +
      "signer, payload, kid, external_aad, options,)?).map(CoseSign1CreateOutput::into_zeroizing)" +
      ".map_err(CoseFailure::into_native_error) }";
    const index = unique(path, signature + body);
    if (index === undefined || unique(path, "const _: CheckProviderSign1 = self::" + name + ";") === undefined) return false;
    indices.add(index);
  }
  bindings.set(path, indices);
  return true;
}

// A certificate resolution borrows a live verification capability. Only the
// callback-checked record and its one wire result can share these field names.
export function certificateView(path, tokens, index, projected, owners) {
  if (path !== "crates/cose/src/containers/provider.rs" || !projected?.has(index) ||
      tokens[index]?.value !== "struct" || tokens[index + 1]?.value !== "CertificateSelection" ||
      owners.length !== 1) return false;
  const [owner] = owners;
  return owner.path === schema && owner.name === "coseprovidercertificateresult" &&
    owner.kind === "message" && !owner.partial && owner.fields.size === 2 &&
    owner.fields.get("key") === "CoseWorkingKey" && owner.fields.get("endentityder") === "bytes";
}

// Verify the entire forwarding body. In particular a transport failure takes
// precedence over an otherwise successful typed response.
function bindProviderExecution(messages, unique, bindings, lex) {
  const path = "crates/cose/src/api.rs";
  if (!messages.has(response) || !messages.has("CoseProviderCallResponse") ||
      unique(path, "pub use crate::operation_contract::providers::{BuiltinProviders, OperationProviders};") === undefined ||
      unique(path, "pub use crate::operation_contract::provider_transport::ProviderTransport;") === undefined) return false;
  const session = `let session = crate::operation_contract::provider_transport::Session::new(transport);
    let response = crate::operation_contract::execute::execute_typed(request, &session);
    match session.take_failure() {
      Some(error) => crate::operation_contract::response_v2::from_error(
        crate::wire::CoseWireError::from_reason(error.reason()),),
      None => response,
    }`;
  const marker = "#[must_use]";
  const offset = lex(marker).length;
  for (const [role, name, parameters] of [
    ["typed providers", "execute_with_providers", "contract::CoseOperationRequest, &dyn OperationProviders,"],
    ["protobuf providers", "execute_protobuf_with_providers", "&[u8], &dyn OperationProviders"],
    ["json providers", "execute_json_with_providers", "&str, &dyn OperationProviders"],
    ["typed transport", "execute_with_provider_transport", "contract::CoseOperationRequest, &dyn ProviderTransport,"],
  ]) {
    const [, , signature, target] = routes.get(role);
    const body = role === "typed transport" ? session : "crate::operation_contract::" + target;
    const [args, result] = signature.split(" -> ");
    const item = marker + " pub fn " + name + args.slice(0, -1) + ",) -> " + result + " { " + body + " }";
    const probe = "const _: fn(" + parameters + ") -> " + result + " = self::" + name + ";";
    const index = unique(path, item);
    if (index === undefined || unique(path, probe) === undefined) return false;
    bindings.get(path).add(index + offset);
  }
  return true;
}
