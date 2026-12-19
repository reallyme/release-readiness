// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { bindFunctions, indexFunctionChecks, rustItemMatcher } from "./protobuf-rust.mjs";
import { buffaGeneratorVersion } from "./protobuf-buffa.mjs";
import { createHash } from "node:crypto";

export const coseInventory = "gen/projections/cose.json";
const schema = "crates/proto/proto/reallyme/cose/v1/cose.proto";
const workflow = ".github/workflows/protobuf-ci.yml";
const native = "crates/cose/src/generated_contract/";
const companion = "crates/proto/src/contract_extensions.rs";
const license = "// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited\n" +
  "// SPDX-License-Identifier: MIT OR Apache-2.0\n\n";
const projection = license + "// Generated from cose.proto. Regenerate with scripts/generate_cose_contract.mjs.\n";
const buffa = Symbol("Buffa projection");

// Derive eligible destinations independently. An inventory cannot grant
// generated status to a new file just by listing its name and current hash.
function destinations(source) {
  const outputs = new Map([[companion, license + "// Generated from cose.proto; this companion does not modify Buffa output.\n"]]);
  if (/^\/\/ (?:Mobile ABI version:|ABI )/mu.test(source)) {
    outputs.set("packages/ts/src/wasm-loader.d.ts", projection);
    for (const lane of ["ffi", "wasm"]) outputs.set("crates/" + lane + "/src/generated_contract/abi.rs", projection);
  }
  for (const [, owner] of source.matchAll(/^\/\/ Rust callbacks: [a-z_0-9/]+\.rs#([A-Z]\w*)$/gmu)) {
    const path = native + callbackFile(owner);
    if (outputs.has(path)) return undefined;
    outputs.set(path, projection);
  }
  for (const [, file] of source.matchAll(/^\/\/ Rust signatures: ([a-z0-9_]+\/[a-z0-9_]+\.rs)$/gmu)) {
    const path = native + "check_" + file.replace("/", "_");
    if (outputs.has(path)) return undefined;
    outputs.set(path, projection);
  }
  if (/^\/\/ Rust alias:/mu.test(source)) outputs.set(native + "alias_checks.rs", projection);
  if (source.includes("// Rust adapter: generated_contract/sign1_verify.rs#")) outputs.set(native + "sign1_verify.rs", projection);
  if (source.includes("// Rust adapter: generated_contract/sign1_create.rs#")) outputs.set(native + "sign1_create.rs", projection);
  for (const [, module] of source.matchAll(/^\/\/ Rust transport adapter: (api|wire)\.rs#/gmu)) {
    outputs.set(native + module + "_transport.rs", projection);
  }
  for (const file of ["mod.rs", "constants.rs", "error_aliases.rs"]) outputs.set(native + file, projection);
  for (const [prefix, ext] of [
    ["packages/swift/Sources/", ".swift"],
    ["packages/kotlin/src/main/kotlin/me/really/cose/", ".kt"],
  ]) {
    outputs.set(prefix + "CoseErrorReason" + ext, license + "// Generated from CoseErrorReason in cose.proto.\n");
    outputs.set(prefix + "Sign1Contract" + ext, license + "// Generated from reallyme/cose/v1/cose.proto. Do not edit.\n");
  }
  if (source.includes("// WASM factory: createCose => CoseOperationRequest CoseOperationResponseV2\n")) {
    if (!sdkBranches(source)) return undefined;
    outputs.set("packages/ts/src/wasm-contract.ts", license + "// Generated from reallyme/cose/v1/cose.proto. Do not edit.\n");
  }
  const adapters = /^  (?:selectors|payloads|borrowed) \{\n    file: "([a-z0-9_]+\.rs)"\n    name: "\w+"$/gmu;
  const records = /^\/\/ Rust (?:closed value: |byte limits: |projection: \{"binding":"[a-z0-9_/]+\.rs#)(\w+)(?:"|$)/gmu;
  for (const [, file] of source.matchAll(adapters)) {
    if (outputs.has(native + file)) return undefined;
    outputs.set(native + file, buffa);
  }
  for (const [, name] of source.matchAll(records)) {
    const file = native + name.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase() + ".rs";
    if (outputs.has(file)) return undefined;
    outputs.set(file, projection);
  }
  return outputs;
}

// The shared runner must not execute consumer code to discover projections.
// Independent regeneration in the protobuf job proves provenance. The
// canonical inventory binds those results to the same inputs in other jobs.
export function coseProjections(files, readText, fail) {
  if (!files.has(coseInventory)) return [];
  const invalid = () => {
    fail("invalid or stale COSE schema projection inventory");
    return [];
  };
  const inputs = [
    "buf.yaml", "buf.gen.yaml", "rust-toolchain.toml",
    "scripts/generate_cose_contract.mjs", "scripts/generate_mobile_errors.mjs", "scripts/generate_native_abi.mjs",
    "scripts/generate_native_projections.mjs", "scripts/generate_native_records.mjs",
    "scripts/generate_sdk_sign1.mjs", "scripts/native_adapter_bindings.mjs",
    "scripts/schema_contract.mjs", "scripts/release-readiness/operation-contract-routing.mjs",
    ...[...files].filter(path => /^crates\/proto\/proto\/.+\.proto$/u.test(path)),
  ];
  if (!inputs.includes(schema) || !inputs.every(path => files.has(path)) || !files.has(workflow) ||
      !/^      - name: Check release readiness generated freshness\n        run: node \.release-readiness\/scripts\/run-consumer-check\.mjs --generated-freshness$/mu.test(readText(workflow))) {
    return invalid();
  }
  if (Buffer.byteLength(readText(schema)) > 8 * 1024 * 1024) return invalid();
  const outputs = destinations(readText(schema));
  if (!outputs || outputs.size > 512 || Buffer.byteLength(readText(coseInventory)) > 128 * 1024) return invalid();
  let generatorVersion;
  for (const [path, header] of outputs) {
    if (!files.has(path)) return invalid();
    const text = readText(path);
    if (Buffer.byteLength(text) > 8 * 1024 * 1024 ||
        /[\0\uFFFD]|\b(?:no_mangle|export_name|wasm_bindgen|link_name|_cdecl|_silgen_name)\b/u.test(text)) return invalid();
    if (header === buffa) {
      // One generation run must produce the complete set of native adapters.
      const version = buffaGeneratorVersion(text);
      if (!version || (generatorVersion && version !== generatorVersion)) return invalid();
      generatorVersion = version;
    } else if (!text.startsWith(header)) return invalid();
  }
  const loader = "packages/ts/src/wasm-loader.d.ts";
  if (outputs.has(loader)) {
    const symbols = [...readText(schema).matchAll(/^\/\/ ABI wasm: #\[wasm_bindgen\(js_name = ([a-zA-Z_]\w*)\)\]/gmu)].map(match => match[1]);
    const expected = [projection, 'declare module "*reallyme_cose_wasm.js" {', "  const init: unknown;", "  export default init;",
      ...symbols.map(name => "  export const " + name + ": unknown;"), "}", ""].join("\n");
    if (!symbols.length || new Set(symbols).size !== symbols.length || readText(loader) !== expected) return invalid();
  }
  const entries = paths => [...paths].sort().map(path => [path, createHash("sha256").update(readText(path)).digest("hex")]);
  const expected = { version: 1, inputs: entries(inputs), outputs: entries(outputs.keys()) };
  if (readText(coseInventory) !== JSON.stringify(expected, null, 2) + "\n") return invalid();
  return [...outputs.keys()];
}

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

function envelope(source, message, field) {
  const body = new RegExp("^message " + message + " \\{([\\s\\S]*?)^\\}", "mu").exec(source)?.[1] ?? "";
  return new RegExp("^  oneof " + field + " \\{\\n([\\s\\S]*?)^  \\}", "mu").exec(body)?.[1] ?? "";
}

// A generator digest cannot prove that an input and its output use the same
// oneof tag. Resolve each mobile and WASM route inside its own envelope.
function sdkBranches(source) {
  if (source.includes("/*")) return false;
  const operation = envelope(source, "CoseOperationRequest", "operation");
  const result = envelope(source, "CoseOperationResult", "result");
  const call = envelope(source, "CoseProviderCallRequest", "call");
  const reply = envelope(source, "CoseProviderCallResult", "result");
  const outcome = envelope(source, "CoseOperationResponseV2", "outcome");
  function number(body, type, field) {
    const rows = body.split("\n").filter(line => line.startsWith("    " + type + " " + field + " = "));
    return rows.length === 1 ? / = ([1-9]\d*);$/u.exec(rows[0])?.[1] : undefined;
  }
  const tags = new Set();
  for (const [branch, input, output] of [
    ["sign1_prepare_external", "CoseSign1PrepareExternalRequest", "CoseSign1SignatureStructureResult"],
    ["sign1_finish_external", "CoseSign1FinishExternalRequest", "CoseSign1CreateResult"],
    ["sign1_verify_external", "CoseSign1VerifyProfileRequest", "CoseSign1X5ChainResult"],
  ]) {
    const tag = number(operation, input, branch);
    if (!tag || tags.has(tag) || tag !== number(result, output, branch)) return false;
    tags.add(tag);
  }
  const sign = number(call, "CoseSigningInput", "sign");
  return sign && sign === number(reply, "CoseOpaqueBytes", "sign") &&
    number(envelope(source, "CoseSigningInput", "input"), "CoseOpaqueBytes", "message") &&
    number(outcome, "CoseOperationResult", "result") === "1" && number(outcome, "CoseError", "error") === "2";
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

const proto = "reallyme_cose_proto::generated::proto::reallyme::cose::v1::";
const crateRoot = "crates/cose/src/";

// Aliases introduce public spellings. Require a schema declaration, a simple
// re-export or type alias, and a compiler identity check at the exported path.
function bindAliases(source, unique, matches, bindings, lex) {
  if (source.includes("/*") || unique(crateRoot + "lib.rs", "mod generated_contract;") === undefined ||
      unique(native + "mod.rs", "mod alias_checks;") === undefined) return false;
  const allow = (path, index) => {
    if (!bindings.has(path)) bindings.set(path, new Set());
    bindings.get(path).add(index);
  };
  const targets = new Map();
  for (const [, name] of source.matchAll(/^\/\/ Rust (?:closed enum|closed value|byte limits): (\w+)$/gmu)) {
    targets.set("native." + name, "super::" + name);
  }
  for (const [, name] of source.matchAll(/^(?:message|enum) (\w+) \{/gmu)) targets.set("proto." + name, proto + name);
  if (/^message CoseType \{\n  oneof value \{/mu.test(source)) targets.set("proto.CoseType.value", proto + "cose_type::Value");
  if (bindReasonOwner(source, unique, allow, lex)) targets.set("native.CoseError", "crate::error::CoseError");
  const seen = new Set();
  let code = "";
  for (const line of source.split("\n")) {
    if (!line.startsWith("// Rust alias:")) continue;
    const binding = /^\/\/ Rust alias: ((?:containers|iso18013|key|mac0|policy|sign1)\/[a-z_0-9]+|wire)\.rs#([A-Z]\w*) => ([\w.]+)$/u.exec(line);
    if (!binding || seen.size >= 128) return false;
    const [, file, alias, kind] = binding;
    const target = targets.get(kind);
    const module = file === "policy/typ" ? "policy::typ" : file.split("/")[0];
    const publicName = "crate::" + module + "::" + alias;
    if (!target || seen.has(publicName)) return false;
    seen.add(publicName);
    const path = crateRoot + file + ".rs";
    const type = target.split("::").at(-1);
    const origins = target.startsWith("super::") ? ["crate::generated_contract::" + type, "crate::containers::" + type,
      "crate::algorithm::" + type, type] : [target];
    if (kind === "native.CoseError") origins.push("crate::CoseError", "CoseError");
    if (kind === "proto.CoseErrorReason") origins.push("crate::error::CoseErrorReason");
    const hits = origins.flatMap(origin => [
      unique(path, "pub use " + origin + " as " + alias + ";"),
      unique(path, "pub type " + alias + " = " + origin + ";"),
    ]).filter(index => index !== undefined);
    if (hits.length !== 1) return false;
    allow(path, hits[0]);
    const feature = module === "wire" ? "wire" : ["policy::typ", "key"].includes(module) ? undefined : "cose-crypto";
    if (feature) code += '#[cfg(feature = "' + feature + '")] ';
    code += "const _: fn(" + publicName + ") -> " + target + " = core::convert::identity;\n";
  }
  if (!code || !matches(native + "alias_checks.rs", code)) return false;
  if (seen.has("crate::wire::CoseErrorProto") && /^message CoseError \{\n  oneof error \{/mu.test(source)) {
    const path = crateRoot + "wire.rs";
    const index = unique(path, "pub use " + proto + "__buffa::oneof::cose_error as cose_error_proto;");
    if (index !== undefined) allow(path, index);
  }
  return true;
}

// The native failure is a private-field view of one generated reason, not
// the wire error envelope. No second reason enum or diagnostic payload fits.
function bindReasonOwner(source, unique, allow, lex) {
  const path = crateRoot + "error.rs";
  if (!source.includes("\n// Rust view: error.rs#CoseError\nenum CoseErrorReason {") ||
      !source.includes("\n// Rust value methods: error.rs#CoseError => CoseErrorReason: reason\n") ||
      unique(path, "pub use " + proto + "CoseErrorReason;") === undefined ||
      unique(path, "use thiserror::Error;") === undefined) return false;
  const owner = '#[non_exhaustive] #[derive(Clone, Copy, Debug, Error, PartialEq, Eq)] ' +
    '#[error("COSE failure: {reason:?}")] pub struct CoseError { reason: CoseErrorReason, }';
  const view = "impl CoseError { #[must_use] pub const fn reason(self) -> CoseErrorReason { self.reason } " +
    "pub(crate) const fn from_reason(reason: CoseErrorReason) -> Self { Self { reason: match reason { " +
    "CoseErrorReason::Unspecified => CoseErrorReason::BackendInternal, other => other, }, } } }";
  for (const pattern of [owner, view]) {
    const start = unique(path, pattern);
    if (start === undefined) return false;
    for (const [offset, token] of lex(pattern).entries()) {
      if (["pub", "struct"].includes(token.value)) allow(path, start + offset);
    }
  }
  return true;
}

// COSE companion files have an authenticated inventory separate from Buf's
// output roots. Only the exact set of schema assignments may enter the shared
// Rust signature checker. In particular an include cannot authorize siblings.
function bindSignatures(source, files, readText, unique, matches, bindings, lex) {
  if (!source.includes("// Rust signatures:")) return true;
  if (source.includes("/*")) return false;
  const values = new Set();
  for (const [, path, owner, message, names] of source.matchAll(/^\/\/ Rust value methods: ([\w/]+\.rs)#(\w+) => (\w+): ([\w, ]+)$/gmu)) {
    if (!new RegExp("^(?:message|enum) " + message + " \\{", "mu").test(source)) return false;
    for (const name of names.split(", ")) values.add(path + "#" + owner + "::" + name);
  }
  const requests = /^message CoseOperationRequest \{([\s\S]*?)^\}/mu.exec(source)?.[1] ?? "";
  const results = /^message CoseOperationResult \{([\s\S]*?)^\}/mu.exec(source)?.[1] ?? "";
  const paired = new Set([...results.matchAll(/^    \w+ (\w+ = \d+;)$/gmu)].map(match => match[1]));
  const operations = new Set();
  for (const [, comments, field] of requests.matchAll(/^((?:    \/\/[^\n]*\n)+)    \w+ (\w+ = \d+;)$/gmu)) {
    if (!paired.has(field)) continue;
    for (const [, entry] of comments.matchAll(/^    \/\/ Rust adapter: ([\w/]+\.rs#\w+)$/gmu)) operations.add(entry);
  }
  let count = 0;
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("// Rust signatures:")) continue;
    const file = /^\/\/ Rust signatures: ([a-z0-9_]+\/[a-z0-9_]+\.rs)$/u.exec(lines[i])?.[1];
    if (!file) return false;
    const path = crateRoot + file;
    const proof = "check_" + file.replace("/", "_");
    if (!files.has(path) || unique(path, 'include!("../generated_contract/' + proof + '");') === undefined) return false;
    const signatures = new Map();
    const aliases = new Map();
    let code = "";
    while (lines[i + 1]?.startsWith("//   ")) {
      const row = /^\/\/   (?:\[(wire|cose-crypto)\] )?(?:([A-Z]\w*)::)?([a-z]\w*)\(([^()]*)\) -> (.+)$/u.exec(lines[++i]);
      if (!row || ++count > 512 || row[0].length > 1024) return false;
      const [, feature, owner, name, inputs, result] = row;
      const target = (owner ?? "self") + "::" + name;
      if (signatures.has(target) || (!operations.has(file + "#" + name) && !values.has(file + "#" + target))) return false;
      const parameters = inputs ? inputs.split(", ") : [];
      const types = [];
      for (const parameter of parameters) {
        if (owner && !types.length && /^(?:mut |&)?self$/u.test(parameter)) {
          types.push((parameter.startsWith("&") ? "&" : "") + owner);
        } else {
          const type = /^(?:mut )?[a-z]\w*: (.+)$/u.exec(parameter)?.[1];
          if (!type) return false;
          types.push(type);
        }
      }
      if ([...types, result].some(type => !/^[\w&' :,<>[\]()]+$/u.test(type.replaceAll("[u8; 32]", "[u8]")))) return false;
      if (feature) code += '#[cfg(feature = "' + feature + '")] ';
      const signature = "fn(" + types.join(", ") + ") -> " + (owner ? result.replace(/\bSelf\b/gu, owner) : result);
      if (!feature && types.length >= 2 && result.startsWith("Result<") && !aliases.has(signature)) {
        const alias = "Check" + (owner ?? "") + name.split("_").map(part => part.charAt(0).toUpperCase() + part.slice(1)).join("");
        aliases.set(signature, alias);
        code += "type " + alias + " = " + signature + ";\n";
      }
      code += "const _: " + (aliases.get(signature) ?? signature) + " = " + target + ";\n";
      signatures.set(target, lex(name + "(" + inputs + ") -> " + result + " {"));
    }
    if (!code || !matches(native + proof, code)) return false;
    const types = new Map();
    const methods = new Map();
    const entries = indexFunctionChecks(lex(readText(native + proof)));
    if (entries.length !== signatures.size) return false;
    for (const entry of entries) {
      if (entry.owner) methods.set(entry.owner + "::" + entry.name, entry);
      else types.set(entry.name, entry);
    }
    const tokens = lex(readText(path));
    const verified = new Set();
    bindFunctions(tokens, types, verified, methods);
    const indices = bindings.get(path) ?? new Set();
    for (const index of verified) {
      if (tokens[index].value !== "fn") continue;
      const name = tokens[index + 1].value;
      // Type equality alone cannot detect permutations of same-typed arguments.
      const candidates = [...signatures].filter(([key]) => key.endsWith("::" + name));
      if (candidates.length !== 1) return false;
      const [key, expected] = candidates[0];
      let cursor = index + 1;
      for (const part of expected) {
        if (part.value === ")" && tokens[cursor]?.value === ",") cursor++;
        if (part.value !== tokens[cursor++]?.value) return false;
      }
      signatures.delete(key);
      indices.add(tokens[index - 1].value === "const" ? index - 2 : index - 1);
    }
    if (signatures.size) return false;
    bindings.set(path, indices);
  }
  return true;
}

// Capability owners have no public storage. Check the specific backing value
// and its cleanup contract, rather than exempting declarations by name.
function bindOwners(source, unique, bindings, lex, readText) {
  if (source.includes("/*")) return;
  const metadata = new Set(source.split("\n"));
  const declared = (kind, file, name) => metadata.has("// Rust " + kind + ": " + file + ".rs#" + name);
  function bind(file, name, declaration, evidence) {
    const path = crateRoot + file + ".rs";
    if (!declared("view", file, name) || evidence.some(item => unique(path, item) === undefined)) return;
    const start = unique(path, declaration);
    if (start === undefined) return;
    const indices = bindings.get(path) ?? new Set();
    for (const [offset, token] of lex(declaration).entries()) {
      if (token.value === "pub" || token.value === "struct") indices.add(start + offset);
    }
    bindings.set(path, indices);
  }
  for (const [file, name, fields, extra] of [
    ["containers/agreement_key", "AgreementKey", "pub(super) received: InspectedPeerKey, pub(super) normalized: Zeroizing<Vec<u8>>,", "use zeroize::{ZeroizeOnDrop, Zeroizing};"],
    ["containers/peer_key", "ValidatedPeerKey", "key: InspectedPeerKey,", "use zeroize::ZeroizeOnDrop;"],
    ["containers/provider", "CryptoVerificationKey", "suite: SignatureSuite, context: Zeroizing<[u8; 32]>, verifier: Iso18013CryptoVerifier,", "use zeroize::{ZeroizeOnDrop, Zeroizing};"],
    ["iso18013/provider", "Iso18013CryptoVerifier", "suite: Iso18013SignatureSuite, public_key: Zeroizing<Vec<u8>>,", "use zeroize::{ZeroizeOnDrop, Zeroizing};"],
    ["key/owned", "CoseKey", "inner: coset::CoseKey,", "use zeroize::{Zeroize, ZeroizeOnDrop};"],
    ["mac0/key", "CoseMacKey", "algorithm: CoseMacAlgorithm, secret: SecretBox<HmacKey>,", "use secrecy::{ExposeSecret, SecretBox};"],
  ]) {
    if (!declared("capability owner", file, name)) continue;
    const evidence = [extra, "impl ZeroizeOnDrop for " + name + " {}"];
    if (name === "CoseKey") evidence.push("impl Drop for CoseKey { fn drop(&mut self) { zeroize_cose_key(&mut self.inner); } }");
    if (name === "CoseMacKey") evidence.push("use reallyme_crypto::hmac::{self, HmacKey};", "use zeroize::{ZeroizeOnDrop, Zeroizing};");
    bind(file, name, (name === "CoseKey" ? "#[must_use] " : "") + "pub struct " + name + " { " + fields + " }", evidence);
  }
  for (const [file, name, port, owner] of [
    ["containers/normalize_agreement_key", "CryptoAgreementKeyProvider", "AgreementKeyProvider", "containers/agreement_key"],
    ["containers/peer_key", "CryptoPeerKeyValidator", "PeerKeyValidator", "containers/peer_key"],
    ["operation_contract/providers", "BuiltinProviders", "OperationProviders", "operation_contract/providers"],
  ]) {
    if (declared("capability owner", file, name) && declared("port", owner, port)) {
      bind(file, name, "pub struct " + name + ";", ["impl " + port + " for " + name + " {"]);
    }
  }
  const policy = "policy/validate";
  const options = "sign1/encode_options";
  if (declared("message owner", policy, "CosePolicy => CoseVerificationPolicy") && /^message CoseVerificationPolicy \{/mu.test(source)) {
    bind(policy, "CosePolicy", "#[must_use] #[derive(Debug, Clone)] pub struct CosePolicy { contract: ContractPolicy, }",
      ["use " + proto + "{ CoseByteLimits as ContractLimits, CoseSignatureAlgorithm as ContractAlgorithm, CoseVerificationPolicy as ContractPolicy, };"]);
    bindPolicyIterators(source, unique, bindings, lex, readText);
  }
  if (declared("message owner", options, "CoseSign1EncodeOptions => CoseSign1Options") && /^message CoseSign1Options \{/mu.test(source) &&
      unique(crateRoot + "api.rs", "pub use " + proto.slice(0, -2) + " as contract;") !== undefined) {
    bind(options, "CoseSign1EncodeOptions",
      "#[must_use] #[derive(Clone, Debug, Eq, PartialEq)] pub struct CoseSign1EncodeOptions { contract: crate::api::contract::CoseSign1Options, }", []);
  }
  const cert = "containers/read_headers";
  if (declared("borrowed view", cert, "CertificateHeaders") && declared("value methods", cert,
    "CertificateHeaders => CoseProviderCertificateRequest: certificates, placement, sha256_thumbprint") &&
    /^message CoseProviderCertificateRequest \{/mu.test(source)) {
    bind(cert, "CertificateHeaders", "pub struct CertificateHeaders<'a> { certificates: [&'a [u8]; MAX_COSE_X5CHAIN_CERTIFICATES], " +
      "count: usize, placement: Option<X5ChainHeaderPlacement>, thumbprint: Option<&'a [u8; 32]>, } " +
      "impl CertificateHeaders<'_> { pub fn certificates(&self) -> impl ExactSizeIterator<Item = &[u8]> { self.certificates.iter().take(self.count).copied() } " +
      "#[must_use] pub const fn placement(&self) -> Option<X5ChainHeaderPlacement> { self.placement } " +
      "#[must_use] pub const fn sha256_thumbprint(&self) -> Option<&[u8; 32]> { self.thumbprint } }", []);
  }
}

// Opaque iterators cannot be represented by a function pointer. Require the
// exact projection or fallible fold through the checked single-item builder.
function bindPolicyIterators(source, unique, bindings, lex, readText) {
  const path = crateRoot + "policy/validate.rs";
  const indices = bindings.get(path);
  if (!indices) return;
  const start = unique(path, "impl CosePolicy {");
  if (start === undefined) return;
  const declared = new Set(/^\/\/ Rust value methods: policy\/validate\.rs#CosePolicy => CoseVerificationPolicy: (.+)$/mu.exec(source)?.[1].split(", "));
  const patterns = new Map();
  patterns.set("allowed_cose_algorithms", "pub fn allowed_cose_algorithms(&self) -> impl Iterator<Item = CoseSignatureAlgorithm> + '_ " +
    "{ exact_signature_registrations(&self.contract.allowed_algorithms) }");
  for (const [suffix, item] of [["algorithms", "Algorithm"], ["cose_algorithms", "CoseSignatureAlgorithm"]]) {
    patterns.set("with_allowed_" + suffix, "pub fn with_allowed_" + suffix + "(mut self, values: impl IntoIterator<Item = " + item + ">,) " +
      "-> Result<Self, CoseError> { self.contract.allowed_algorithms.clear(); self.contract.allow_any_algorithm = false; " +
      "values.into_iter().try_fold(self, Self::allow_" + suffix.slice(0, -1) + ") }");
  }
  const tokens = lex(readText(path));
  let depth = 1;
  for (let i = start + 3; i < tokens.length && depth; i++) {
    if (depth === 1 && tokens[i].value === "pub" && ["{", "}"].includes(tokens[i - 1].value)) {
      const name = tokens[i + 2]?.value;
      if (declared.has(name) && patterns.has(name) && lex(patterns.get(name)).every((part, j) =>
        part.value === tokens[i + j]?.value && tokens[i + j].literal === undefined)) indices.add(i);
    }
    if (["{", "(", "["].includes(tokens[i].value)) depth++;
    if (["}", ")", "]"].includes(tokens[i].value)) depth--;
  }
}

function callbackFile(owner) {
  return "callback_" + owner.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase() + ".rs";
}

// The default provider has no authority. Keep its negative outcomes and the
// existing MAC-key adapter explicit so a new fallback cannot be added silently.
function callbackDefault(owner, name) {
  if (owner === "CoseSigner" && name === "cose_algorithm") {
    return "{ CoseSignatureAlgorithm::from_crypto_algorithm(self.algorithm()).map_err(|_| CoseSignerError::UnsupportedAlgorithm) }";
  }
  if (owner !== "OperationProviders") return ";";
  if (name === "resolve_sign1_key") return "{ None }";
  if (name === "resolve_x5chain_key") return "{ Err(crate::CoseError::KeyNotResolved) }";
  if (name === "mac_verifier") return "{ Ok(self.mac_key(handle)?) }";
  return "{ Err(ContainerErrorReason::Provider.into()) }";
}

function bindCallbacks(source, unique, matches, bindings, lex, readText) {
  if (!source.includes("// Rust callbacks:")) return true;
  if (source.includes("/*")) return false;
  const lines = source.split("\n");
  const ports = new Set();
  const methods = new Set();
  const messages = new Map([...source.matchAll(/^message (\w+) \{([\s\S]*?)^\}/gmu)].map(([, name, body]) => [name, body]));
  for (const line of lines) {
    if (line.startsWith("// Rust port: ")) ports.add(line.slice("// Rust port: ".length));
    if (!line.startsWith("// Rust port method: ")) continue;
    const method = /^\/\/ Rust port method: ([\w/]+\.rs#\w+\.\w+) => (CoseProvider\w+)(?:\.(\w+))?$/u.exec(line);
    if (!method || methods.has(method[1]) || methods.size >= 128 || !messages.has(method[2])) return false;
    const [, id, message, field] = method;
    if (field) {
      const number = new RegExp("^ +\\w+ " + field + " = (\\d+);$", "mu").exec(messages.get(message))?.[1];
      if (!number || (message === "CoseProviderCallRequest" &&
          !new RegExp("^    \\w+ " + field + " = " + number + ";$", "mu").test(messages.get("CoseProviderCallResult") ?? ""))) return false;
    }
    methods.add(id);
  }
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("// Rust callbacks:")) continue;
    const header = /^\/\/ Rust callbacks: ([a-z_0-9/]+\.rs)#([A-Z]\w*)$/u.exec(lines[i]);
    if (!header || !ports.delete(header[1] + "#" + header[2])) return false;
    const [, file, owner] = header;
    const path = crateRoot + file;
    const proof = callbackFile(owner);
    const relative = "../".repeat(file.split("/").length - 1) + "generated_contract/" + proof;
    const declaration = "pub trait " + owner + " {";
    const index = unique(path, declaration);
    if (unique(path, 'include!("' + relative + '");') === undefined) return false;
    let trait = declaration;
    let code = "";
    while (lines[i + 1]?.startsWith("//   ")) {
      const entry = /^\/\/   ([a-z]\w*)\(([^()]*)\) -> ([\w&' :,<>[\]();]+)$/u.exec(lines[++i]);
      if (!entry || entry[0].length > 1024 || !methods.delete(file + "#" + owner + "." + entry[1])) return false;
      const [, name, args, result] = entry;
      if (result.replaceAll("[u8; 32]", "").includes(";")) return false;
      trait += "fn " + name + "(&self" + (args ? ", " + args : "") + ") -> " + result + callbackDefault(owner, name);
      const alias = "Check" + owner + name.split("_").map(part => part.charAt(0).toUpperCase() + part.slice(1)).join("");
      const types = ["&'a dyn " + owner];
      const names = [];
      for (const argument of args ? args.split(", ") : []) {
        const parameter = /^_?([a-z]\w*): ([\w&' :<>[\]]+)$/u.exec(argument);
        if (!parameter) return false;
        names.push(parameter[1]);
        types.push(parameter[2]);
      }
      code += "type " + alias + " = for<'a> fn(" + types.join(", ") + ") -> " +
        result.replaceAll("&", "&'a ").replaceAll("'_", "'a") + "; const _: " + alias + " = |" +
        ["provider", ...names].join(", ") + "| provider." + name + "(" + names.join(", ") + ");\n";
    }
    if (owner === "CoseSigner") {
      if (file !== "sign1/provider.rs" || index !== undefined || !code ||
          !matches(native + proof, trait + "}" + code)) return false;
      continue;
    }
    if (index === undefined || !code || !matches(native + proof, code)) return false;
    const tokens = lex(readText(path));
    let cursor = index;
    for (const token of lex(trait + "}")) {
      if (token.value === ")" && tokens[cursor]?.value === ",") cursor++;
      if (token.value !== tokens[cursor++]?.value) return false;
    }
    if (!bindings.has(path)) bindings.set(path, new Set());
    bindings.get(path).add(index);
  }
  return !ports.size && !methods.size;
}

// Exact registration and kid are one authorization decision. The certificate
// callback has a different trust boundary and must receive the full path.
function sign1Verification(source) {
  if (source.includes("/*")) return undefined;
  const requests = envelope(source, "CoseOperationRequest", "operation");
  const results = new Set(envelope(source, "CoseOperationResult", "result").split("\n"));
  let code = "";
  for (const [branch, output] of [["profile", "CoseSign1VerifyResult"], ["x5chain", "CoseSign1X5ChainResult"]]) {
    const field = "sign1_verify_" + branch;
    const row = new RegExp("^((?:    // [^\\n]*\\n)+)    CoseSign1VerifyProfileRequest " + field + " = (\\d+);$", "mu").exec(requests);
    if (!row || !results.has("    " + output + " " + field + " = " + row[2] + ";")) return undefined;
    const names = new Set([...row[1].matchAll(/^    \/\/ Rust adapter: generated_contract\/sign1_verify\.rs#(\w+)$/gmu)].map(m => m[1]));
    const chain = branch === "x5chain";
    const resolver = "public_key_resolver: impl FnOnce(CoseSignatureAlgorithm, " + (chain ? "&[Vec<u8>]" : "&[u8]") + ") -> Option<Vec<u8>>";
    function add(name, args, result, expression) {
      if (!names.delete(name)) return;
      code += "pub fn " + name + "(cose_bytes: &[u8], " + args + resolver + ") -> Result<" + result + ", CoseError> { " + expression + " }\n";
    }
    if (names.size !== (chain ? 2 : 10)) return undefined;
    if (chain) {
      for (const exact of [false, true]) {
        add("cose_verify1_with_x5chain" + (exact ? "_and_exact_algorithm" : ""), "policy: &CosePolicy, ", "VerifiedCoseSign1WithX5Chain",
          (exact ? "verify_cose_sign1_x5chain" : "cose_verify1_with_x5chain_and_exact_algorithm") + "(cose_bytes, policy, public_key_resolver)");
      }
    } else for (const detached of [false, true]) {
      const base = detached ? "cose_verify1_detached" : "cose_verify1";
      const metadata = detached ? "VerifiedDetachedCoseSign1" : "VerifiedCoseSign1";
      const params = detached ? "payload: &[u8], " : "";
      const args = detached ? "cose_bytes, payload, " : "cose_bytes, ";
      const exact = base + "_with_exact_algorithm";
      const delegate = (aad, policy) => exact + "(" + args + aad + ", " + policy + ", public_key_resolver)";
      const defaults = delegate("&[]", "&CosePolicy::default()");
      add(base, params, detached ? "()" : "Zeroizing<Vec<u8>>", defaults + (detached ? ".map(|_| ())" : ".map(|verified| verified.payload)"));
      add(base + "_with_metadata", params, metadata, defaults);
      add(base + "_with_policy", params + "policy: &CosePolicy, ", metadata, delegate("&[]", "policy"));
      const explicit = params + "external_aad: &[u8], policy: &CosePolicy, ";
      add(base + "_with_policy_and_external_aad", explicit, metadata, delegate("external_aad", "policy"));
      add(exact, explicit, metadata, (detached ? "verify_detached_cose_sign1(CoseSign1DetachedVerifyInput" : "verify_cose_sign1(CoseSign1VerifyInput") +
        "::new(" + args + "external_aad, policy), |algorithm, kid| resolved_key(public_key_resolver(algorithm, kid))).map_err(CoseFailure::into_native_error)");
    }
    if (names.size) return undefined;
  }
  return source.split("// Rust adapter: generated_contract/sign1_verify.rs#").length === 13 ? code : undefined;
}
