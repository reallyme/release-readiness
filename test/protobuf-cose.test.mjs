// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import {
  check,
  candidate,
  fixture,
  schema,
  root,
  inventory,
  workflow,
  header,
  nativeFixture,
} from "./cose-fixtures.mjs";
import assert from "node:assert/strict";

test("COSE projections bind schema, generator, output and CI evidence", () => {
  check(candidate(fixture()));
  for (const path of [schema, "scripts/generate_cose_contract.mjs", root + "constants.rs", inventory, workflow]) {
    const files = candidate(fixture());
    files.set(path, "changed");
    assert.throws(() => check(files), /projection inventory/u);
  }
  const files = candidate(fixture());
  files.set(root + "extra.rs", header + "pub fn untracked_api() {}");
  assert.throws(() => check(files), /handwritten public API/u);
});

test("missing clean projection and Buf evidence is one prerequisite with every output, distinct from drift", () => {
  const data = fixture();
  data.inputs.set("buf.gen.yaml", "plugins:\n  - local: tool\n    out: sdk\n");
  const files = candidate(data);
  files.set("sdk/index.ts", "// @generated\nexport const x = JSON.parse(input);");
  function collect() {
    const collector = createDiagnosticCollector();
    const failures = [];
    assertProtobufSources({
      trackedFiles: new Set(files.keys()), readText: p => files.get(p), collector, fail: m => failures.push(m),
    });
    assert.ok(failures.length);
    return collector.all();
  }
  const entries = collect();
  assert.ok(!entries.some(d => d.rule === "PROVENANCE-004" || d.rule === "CONTRACT-002"));
  const proof = entries.filter(d => d.rule === "PROVENANCE-005");
  assert.equal(proof.length, 1);
  assert.equal(proof[0].severity, "error");
  assert.equal(proof[0].classification, "insufficient-verification-evidence");
  assert.deepEqual(proof[0].relatedLocations.map(d => d.file), [...data.outputs.keys(), "sdk/index.ts"].sort());
  files.set(root + "key_info.rs", header + "pub struct Invented {}");
  const stale = collect();
  assert.ok(stale.some(d => d.rule === "PROVENANCE-004" && d.file === inventory));
  assert.ok(stale.some(d => d.rule === "CONTRACT-002" && d.file === root + "key_info.rs"));
  files.delete(schema);
  files.delete("sdk/index.ts");
  assert.ok(collect().some(d => d.rule === "PROVENANCE-002"));
});

test("recomputed hashes cannot authorize arbitrary destinations or linkage", () => {
  for (const [file, source] of [["extra.rs", header], ["constants.rs", "pub fn manual() {}"],
    ["constants.rs", header + '#[no_mangle] pub extern "C" fn hidden() {}']]) {
    const data = fixture();
    data.outputs.set(root + file, source);
    const files = candidate(data);
    assert.throws(() => assertProtobufSources({
      trackedFiles: new Set(files.keys()), readText: path => files.get(path), fail: assert.fail,
    }), /projection inventory/u);
  }
});

test("COSE ABI declarations bind argument order, feature gates, version and JS exports", () => {
  check(nativeFixture().files);
  for (const [path, before, after] of [
    ["crates/ffi/src/c_abi.rs", "first: bool, second: bool", "second: bool, first: bool"],
    ["crates/ffi/src/jni.rs", 'extern "system"', 'extern "C"'],
    ["crates/ffi/src/lib.rs", 'feature = "native"', "test"],
    ["crates/ffi/src/generated_contract/abi.rs", "i32 = 6", "i32 = 5"],
    ["crates/ffi/src/generated_contract/abi.rs", 'feature = "jvm-jni"', "test"],
    ["crates/wasm/src/operation.rs", "maxBytes", "other"],
    ["crates/wasm/src/lib.rs", '"wasm32"', '"wasm64"'],
    ["packages/ts/src/wasm-loader.d.ts", "maxBytes: unknown", "maxBytes: number"],
  ]) {
    const { files, inputs, outputs } = nativeFixture();
    files.set(path, files.get(path).replace(before, after));
    if (outputs.has(path)) {
      outputs.set(path, files.get(path));
      files.set(inventory, candidate({ inputs, outputs }).get(inventory));
    }
    assert.throws(() => check(files), /ABI assignment|projection inventory/u, path);
  }
});

function transportFixture(mutate = () => {}) {
  const data = fixture();
  data.inputs.set(schema, data.inputs.get(schema) + "\nmessage CoseOperationRequest {}\nmessage CoseOperationResponseV2 {}\n" +
    "// Rust transport adapter: api.rs#execute_with_providers => CoseOperationRequest typed providers\n" +
    "// Rust transport adapter: wire.rs#decode_operation_response_for_request => CoseOperationResponseV2 paired\n");
  data.outputs.set(root + "api_transport.rs", header +
    "#[must_use] pub fn execute_with_providers(request: contract::CoseOperationRequest, providers: &dyn OperationProviders,) " +
    "-> contract::CoseOperationResponseV2 { crate::operation_contract::execute::execute_typed(request, providers) }");
  data.outputs.set(root + "wire_transport.rs", header +
    "pub fn decode_operation_response_for_request(request: &CoseOperationRequest, bytes: &[u8]) " +
    "-> Result<CoseOperationResponseV2, CoseOperationResponseV2> { crate::operation_contract::response_v2::decode_for_request(request, bytes,) }");
  mutate(data);
  const files = candidate(data);
  files.set("crates/cose/src/lib.rs", '#[cfg(feature = "wire")] pub mod api; #[cfg(feature = "wire")] pub mod wire;');
  files.set("crates/cose/src/api.rs", 'pub use reallyme_cose_proto::generated::proto::reallyme::cose::v1 as contract; include!("generated_contract/api_transport.rs");');
  files.set("crates/cose/src/wire.rs", 'include!("generated_contract/wire_transport.rs");');
  return files;
}

test("COSE transport projections bind schema roles, provider forwarding and request pairing even after rehashing", () => {
  check(transportFixture());
  for (const [path, from, to] of [
    [schema, "typed providers", "typed builtin"],
    [schema, "message CoseOperationRequest", "// message CoseOperationRequest"],
    [schema, "// Rust transport", "/*\n// Rust transport"],
    [root + "api_transport.rs", "request, providers", "request, &BuiltinProviders"],
    [root + "api_transport.rs", "&dyn OperationProviders", "&dyn Other"],
    [root + "wire_transport.rs", "decode_for_request(request, bytes,)", "decode(bytes)"],
    [root + "wire_transport.rs", "request, bytes,", "bytes, request"],
    [root + "wire_transport.rs", "pub fn", "pub fn extra() {} pub fn"],
  ]) {
    const files = transportFixture(({ inputs, outputs }) => {
      const map = path === schema ? inputs : outputs;
      map.set(path, map.get(path).replace(from, to));
    });
    assert.throws(() => check(files), /invalid COSE transport/u);
  }
});

test("COSE transports require the active module, include and exact schema alias", () => {
  for (const [file, from, to] of [
    ["lib", 'feature = "wire"', "test"],
    ["api", "as contract", "as other"],
    ["wire", "include!", "#[cfg(test)] include!"],
    ["api", "include!", "fn decoy() {} // include!"],
  ]) {
    const files = transportFixture();
    const path = "crates/cose/src/" + file + ".rs";
    files.set(path, files.get(path).replace(from, to));
    assert.throws(() => check(files), /invalid COSE transport/u);
  }
  const files = transportFixture();
  const path = "crates/cose/src/api.rs";
  files.set(path, files.get(path) + " pub fn hidden() {}");
  assert.throws(() => check(files), /handwritten public API/u);
});

function signingFixture(mutate = () => {}) {
  const data = fixture();
  let requests = "";
  let results = "";
  let rust = header;
  let number = 1000;
  for (const mode of ["", "_detached"]) {
    for (const profile of ["", "_profile"]) {
      const suffixes = profile ? ["_tagged", "_with_options", "_with_options_and_external_aad", "_with_signer",
        "_with_signature_algorithm", "_with_signature_algorithm_and_external_aad"] : [""];
      for (const suffix of suffixes) {
        const name = "cose_sign1" + mode + suffix;
        requests += "    // Rust adapter: generated_contract/sign1_create.rs#" + name + "\n";
        const signer = suffix === "_with_signer";
        const exact = suffix.startsWith("_with_signature");
        const aad = signer || suffix.endsWith("_aad");
        const options = aad || suffix === "_with_options";
        const signature = [signer ? "signer: &dyn CoseSigner" : exact ? "algorithm: CoseSignatureAlgorithm" : "alg: Algorithm",
          "payload: &[u8]", ...(signer ? [] : ["private_key: &[u8]"]), "kid: Option<&[u8]>"];
        const args = signature.map(item => item.split(":")[0]);
        if (aad) signature.push("external_aad: &[u8]");
        if (options) signature.push("options: CoseSign1EncodeOptions");
        args.push(aad ? "external_aad" : "&[]", options ? "options" : suffix === "_tagged" ? "CoseSign1EncodeOptions::tagged()" : "CoseSign1EncodeOptions::default()");
        const constructor = signer ? "with_signer" : exact ? "with_signature_algorithm" : "new";
        rust += "pub fn " + name + "(" + signature.join(", ") + ") -> Result<Zeroizing<Vec<u8>>, CoseError> { " +
          "create" + mode + "_cose_sign1(CoseSign1CreateInput::" + constructor + "(" + args.join(", ") + ")?)" +
          ".map(CoseSign1CreateOutput::into_zeroizing).map_err(CoseFailure::into_native_error) }\n";
      }
      const field = " sign1_create" + mode + profile + " = " + number++ + ";\n";
      requests += "    CoseSign1Create" + (profile ? "Profile" : mode ? "Detached" : "") + "Request" + field;
      results += "    CoseSign1CreateResult" + field;
    }
  }
  data.inputs.set(schema, data.inputs.get(schema) + "\nmessage CoseOperationRequest {\n  oneof operation {\n" +
    requests + "  }\n}\nmessage CoseOperationResult {\n  oneof result {\n" + results + "  }\n}\n");
  data.outputs.set(root + "sign1_create.rs", rust);
  mutate(data);
  const files = candidate(data);
  files.set("crates/cose/src/lib.rs", "pub mod sign1;");
  files.set("crates/cose/src/sign1/mod.rs", '#[cfg(feature = "cose-crypto")] pub(crate) mod sign;');
  files.set("crates/cose/src/sign1/sign.rs", 'include!("../generated_contract/sign1_create.rs");');
  return files;
}

test("Sign1 binds mode, registration, AAD and key arguments even for identical Rust types", () => {
  check(signingFixture());
  for (const [from, to] of [
    ["payload, private_key", "private_key, payload"],
    ["kid, external_aad", "kid, &[]"],
    ["create_detached_cose_sign1(", "create_cose_sign1("],
    ["with_signature_algorithm(algorithm,", "new(algorithm,"],
    ["with_signer(signer,", "with_signer(other,"],
    ["CoseSign1EncodeOptions::tagged()", "CoseSign1EncodeOptions::default()"],
    ["pub fn cose_sign1(", "#[cfg(test)] pub fn cose_sign1("],
  ]) {
    const files = signingFixture(({ outputs }) => {
      const path = root + "sign1_create.rs";
      outputs.set(path, outputs.get(path).replace(from, to));
    });
    assert.throws(() => check(files), /invalid COSE Sign1/u);
  }
  const files = signingFixture(({ inputs }) => inputs.set(schema, inputs.get(schema).replace(
    "CoseSign1CreateResult sign1_create = 1000;", "CoseSign1CreateResult sign1_create = 1009;")));
  assert.throws(() => check(files), /invalid COSE Sign1/u);
});

function aliasFixture(mutate = () => {}) {
  const data = fixture();
  data.inputs.set(schema, data.inputs.get(schema) +
    "\n// Rust alias: containers/key.rs#KeyView => native.KeyInfo\n" +
    "// Rust alias: containers/error.rs#ContainerError => native.CoseError\n" +
    "// Rust view: error.rs#CoseError\nenum CoseErrorReason {\n  COSE_ERROR_REASON_UNSPECIFIED = 0;\n  COSE_ERROR_REASON_BACKEND_INTERNAL = 301;\n}\n" +
    "// Rust value methods: error.rs#CoseError => CoseErrorReason: reason\n");
  data.outputs.set(root + "mod.rs", header + "mod alias_checks;");
  data.outputs.set(root + "alias_checks.rs", header +
    '#[cfg(feature = "cose-crypto")] const _: fn(crate::containers::KeyView,) -> super::KeyInfo = core::convert::identity;\n' +
    '#[cfg(feature = "cose-crypto")] const _: fn(crate::containers::ContainerError) -> crate::error::CoseError = core::convert::identity;');
  mutate(data);
  const files = candidate(data);
  files.set("crates/cose/src/lib.rs", "mod generated_contract;");
  files.set("crates/cose/src/containers/key.rs", "pub use crate::generated_contract::KeyInfo as KeyView;");
  files.set("crates/cose/src/containers/error.rs", "pub type ContainerError = crate::CoseError;");
  files.set("crates/cose/src/error.rs", "use thiserror::Error; pub use reallyme_cose_proto::generated::proto::reallyme::cose::v1::CoseErrorReason;" +
    '#[non_exhaustive] #[derive(Clone, Copy, Debug, Error, PartialEq, Eq)] #[error("COSE failure: {reason:?}")] ' +
    "pub struct CoseError { reason: CoseErrorReason, } impl CoseError { #[must_use] pub const fn reason(self) -> CoseErrorReason { self.reason } " +
    "pub(crate) const fn from_reason(reason: CoseErrorReason) -> Self { Self { reason: match reason { " +
    "CoseErrorReason::Unspecified => CoseErrorReason::BackendInternal, other => other, }, } } }");
  return files;
}

test("COSE alias checks require the exported identity, feature and closed reason owner", () => {
  check(aliasFixture());
  for (const [from, to] of [["KeyView", "Other"], ["super::KeyInfo", "Other"], ["cose-crypto", "test"],
    ["core::convert::identity", "convert"], ["const _:", "#[cfg(test)] const _:"]]) {
    const files = aliasFixture(({ outputs }) => {
      const path = root + "alias_checks.rs";
      outputs.set(path, outputs.get(path).replace(from, to));
    });
    assert.throws(() => check(files), /invalid COSE alias/u);
  }
  for (const [file, from, to] of [["error", "reason: CoseErrorReason,", "reason: CoseErrorReason, text: String,"],
    ["error", "self.reason", "CoseErrorReason::Unspecified"], ["error", "BackendInternal", "Unspecified"],
    ["containers/error", "crate::CoseError", "Other"], ["containers/key", "KeyInfo", "Other"],
    ["lib", "mod generated_contract;", "#[cfg(test)] mod generated_contract;"]]) {
    const files = aliasFixture();
    const path = "crates/cose/src/" + file + ".rs";
    files.set(path, files.get(path).replace(from, to));
    assert.throws(() => check(files), /invalid COSE alias/u);
  }
});

function signatureFixture(mutate = () => {}) {
  const data = fixture();
  data.inputs.set(schema, data.inputs.get(schema) +
    "\n// Rust value methods: keys/read.rs#KeyInfo => KeyInfo: size, update\n" +
    "message CoseOperationRequest {\n  oneof operation {\n    // Rust adapter: keys/read.rs#read\n    KeyInfo read = 1;\n  }\n}\n" +
    "message CoseOperationResult {\n  oneof result {\n    KeyInfo read = 1;\n  }\n}\n" +
    "// Rust signatures: keys/read.rs\n//   KeyInfo::size(&self) -> usize\n" +
    "//   [wire] KeyInfo::update(mut self, value: bool) -> Self\n" +
    "//   read(key: &[u8], data: &[u8]) -> KeyInfo\n");
  data.outputs.set(root + "check_keys_read.rs", header +
    "const _: fn(&KeyInfo) -> usize = KeyInfo::size;\n" +
    '#[cfg(feature = "wire")] const _: fn(KeyInfo, bool) -> KeyInfo = KeyInfo::update;\n' +
    "const _: fn(&[u8], &[u8]) -> KeyInfo = self::read;");
  mutate(data);
  const files = candidate(data);
  files.set("crates/cose/src/keys/read.rs", 'include!("../generated_contract/check_keys_read.rs");\n' +
    'impl KeyInfo { pub const fn size(&self) -> usize { 0 } #[cfg(feature = "wire")] ' +
    "pub fn update(mut self, value: bool) -> Self { self } }\n" +
    "pub fn read(key: &[u8], data: &[u8],) -> KeyInfo { KeyInfo {} }");
  return files;
}

test("COSE function and method assignments must reach the exact source and ordered signature", () => {
  check(signatureFixture());
  for (const [from, to] of [["include!", "#[cfg(test)] include!"], ["impl KeyInfo", "impl Other"],
    ["&self", "&mut self"], ["usize", "u32"], ["wire", "other"], ["mut self", "self"],
    ["key: &[u8], data:", "data: &[u8], key:"], ["pub fn read", "pub fn rogue() {} pub fn read"]]) {
    const files = signatureFixture();
    const path = "crates/cose/src/keys/read.rs";
    files.set(path, files.get(path).replace(from, to));
    assert.throws(() => check(files), /invalid COSE Rust signatures|handwritten public API/u);
  }
  for (const [path, from, to] of [[schema, "KeyInfo read = 1;", "KeyInfo read = 2;"],
    [schema, "KeyInfo: size, update", "KeyInfo: size"], [schema, "=> KeyInfo:", "=> Absent:"],
    [root + "check_keys_read.rs", "KeyInfo::size", "Other::size"],
    [root + "check_keys_read.rs", "self::read;", "self::read; pub fn rogue() {}"]]) {
    const files = signatureFixture(({ inputs, outputs }) => {
      const map = path === schema ? inputs : outputs;
      map.set(path, map.get(path).replace(from, to));
    });
    assert.throws(() => check(files), /invalid COSE Rust signatures/u);
  }
});

test("native keys retain their private cleanup owner and cannot grow a parallel DTO", () => {
  const data = fixture();
  data.inputs.set(schema, data.inputs.get(schema) +
    "\n// Rust view: key/owned.rs#CoseKey\n// Rust capability owner: key/owned.rs#CoseKey\n");
  const path = "crates/cose/src/key/owned.rs";
  const source = "use zeroize::{Zeroize, ZeroizeOnDrop}; #[must_use] pub struct CoseKey { inner: coset::CoseKey, } " +
    "impl Drop for CoseKey { fn drop(&mut self) { zeroize_cose_key(&mut self.inner); } } impl ZeroizeOnDrop for CoseKey {}";
  const files = candidate(data);
  files.set(path, source);
  check(files);
  for (const [from, to] of [["inner:", "pub inner:"], ["inner:", "other: Vec<u8>, inner:"],
    ["zeroize_cose_key", "ignore"], ["impl Drop", "#[cfg(test)] impl Drop"], ["#[must_use]", "#[derive(Clone)] #[must_use]"]]) {
    files.set(path, source.replace(from, to));
    assert.throws(() => check(files), /handwritten public API/u);
  }
});

test("policy owners may expose exactly the generated policy and checked iterator fold", () => {
  const data = fixture();
  data.inputs.set(schema, data.inputs.get(schema) +
    "\nmessage CoseVerificationPolicy {}\n// Rust view: policy/validate.rs#CosePolicy\n" +
    "// Rust message owner: policy/validate.rs#CosePolicy => CoseVerificationPolicy\n" +
    "// Rust value methods: policy/validate.rs#CosePolicy => CoseVerificationPolicy: with_allowed_algorithms\n");
  const files = candidate(data);
  const path = "crates/cose/src/policy/validate.rs";
  const source = "use reallyme_cose_proto::generated::proto::reallyme::cose::v1::{ CoseByteLimits as ContractLimits, " +
    "CoseSignatureAlgorithm as ContractAlgorithm, CoseVerificationPolicy as ContractPolicy, }; " +
    "#[must_use] #[derive(Debug, Clone)] pub struct CosePolicy { contract: ContractPolicy, } " +
    "impl CosePolicy { pub fn with_allowed_algorithms(mut self, values: impl IntoIterator<Item = Algorithm>,) -> Result<Self, CoseError> { " +
    "self.contract.allowed_algorithms.clear(); self.contract.allow_any_algorithm = false; values.into_iter().try_fold(self, Self::allow_algorithm) } }";
  files.set(path, source);
  check(files);
  for (const [from, to] of [["false", "true"], ["Self::allow_algorithm", "Self::allow_any_algorithm"],
    ["CoseVerificationPolicy as", "Other as"], ["contract: ContractPolicy,", "contract: ContractPolicy, flag: bool,"]]) {
    files.set(path, source.replace(from, to));
    assert.throws(() => check(files), /handwritten public API/u);
  }
});

test("capability ports bind calls to fields, matching results and fail-closed defaults", () => {
  function providerFixture(change = () => {}) {
    const data = fixture();
    data.inputs.set(schema, data.inputs.get(schema) +
      "\nmessage CoseProviderCallRequest {\n    Request verify = 102;\n}\n" +
      "message CoseProviderCallResult {\n    Result verify = 102;\n}\n" +
      "// Rust port: operation_contract/providers.rs#OperationProviders\n" +
      "// Rust port method: operation_contract/providers.rs#OperationProviders.verification_key => CoseProviderCallRequest.verify\n" +
      "// Rust callbacks: operation_contract/providers.rs#OperationProviders\n" +
      "//   verification_key(_handle: u64) -> Result<&dyn VerificationKey, ContainerError>\n");
    data.outputs.set(root + "callback_operation_providers.rs", header +
      "type CheckOperationProvidersVerificationKey = for<'a> fn(&'a dyn OperationProviders, u64) -> Result<&'a dyn VerificationKey, ContainerError>; " +
      "const _: CheckOperationProvidersVerificationKey = |provider, handle| { provider.verification_key(handle) };");
    change(data);
    const files = candidate(data);
    files.set(path, 'include!("../generated_contract/callback_operation_providers.rs"); pub trait OperationProviders { ' +
      "fn verification_key(&self, _handle: u64) -> Result<&dyn VerificationKey, ContainerError> { Err(ContainerErrorReason::Provider.into()) } }");
    return files;
  }
  const path = "crates/cose/src/operation_contract/providers.rs";
  check(providerFixture());
  for (const [from, to] of [["u64", "u32"], ["fn verification_key", "fn hidden(); fn verification_key"],
    ["Err(ContainerErrorReason::Provider.into())", "Ok(&fallback)"], ["include!", "#[cfg(test)] include!"]]) {
    const files = providerFixture();
    files.set(path, files.get(path).replace(from, to));
    assert.throws(() => check(files), /invalid COSE provider/u);
  }
  for (const [key, from, to] of [[schema, "Result verify = 102", "Result verify = 103"],
    [schema, "CoseProviderCallRequest.verify", "CoseProviderCallRequest.sign"],
    [root + "callback_operation_providers.rs", "verification_key(handle)", "verification_key(other)"]]) {
    const files = providerFixture(({ inputs, outputs }) => {
      const map = key === schema ? inputs : outputs;
      map.set(key, map.get(key).replace(from, to));
    });
    assert.throws(() => check(files), /invalid COSE provider/u);
  }
});

test("Sign1 verification keeps payload, AAD, trust and resolver registration distinct", () => {
  const data = fixture();
  const bindings = [];
  let rust = header;
  function adapter(suffix, parameters, result, expression, certificate = false) {
    bindings.push("    // Rust adapter: generated_contract/sign1_verify.rs#cose_verify1" + suffix);
    rust += "pub fn cose_verify1" + suffix + "(cose_bytes: &[u8], " + parameters +
      "public_key_resolver: impl FnOnce(CoseSignatureAlgorithm, " + (certificate ? "&[Vec<u8>]" : "&[u8]") +
      ") -> Option<Vec<u8>>,) -> Result<" + result + ", CoseError> { " + expression + " }\n";
  }
  for (const mode of ["", "_detached"]) {
    const result = mode ? "VerifiedDetachedCoseSign1" : "VerifiedCoseSign1";
    const bytes = mode ? "cose_bytes, payload" : "cose_bytes";
    const params = mode ? "payload: &[u8], " : "";
    const target = "cose_verify1" + mode + "_with_exact_algorithm(" + bytes;
    const defaultCall = target + ", &[], &CosePolicy::default(), public_key_resolver)";
    adapter(mode, params, mode ? "()" : "Zeroizing<Vec<u8>>", defaultCall + (mode ? ".map(|_| ())" : ".map(|verified| verified.payload)"));
    adapter(mode + "_with_metadata", params, result, defaultCall);
    adapter(mode + "_with_policy", params + "policy: &CosePolicy, ", result, target + ", &[], policy, public_key_resolver)");
    const explicit = params + "external_aad: &[u8], policy: &CosePolicy, ";
    adapter(mode + "_with_policy_and_external_aad", explicit, result, target + ", external_aad, policy, public_key_resolver)");
    adapter(mode + "_with_exact_algorithm", explicit, result, "verify" + mode + "_cose_sign1(CoseSign1" +
      (mode ? "Detached" : "") + "VerifyInput::new(" + bytes + ", external_aad, policy), " +
      "|algorithm, kid| resolved_key(public_key_resolver(algorithm, kid)),).map_err(CoseFailure::into_native_error)");
  }
  bindings.push("    CoseSign1VerifyProfileRequest sign1_verify_profile = 1016;");
  adapter("_with_x5chain", "policy: &CosePolicy, ", "VerifiedCoseSign1WithX5Chain",
    "cose_verify1_with_x5chain_and_exact_algorithm(cose_bytes, policy, public_key_resolver)", true);
  adapter("_with_x5chain_and_exact_algorithm", "policy: &CosePolicy, ", "VerifiedCoseSign1WithX5Chain",
    "verify_cose_sign1_x5chain(cose_bytes, policy, public_key_resolver)", true);
  bindings.push("    CoseSign1VerifyProfileRequest sign1_verify_x5chain = 1017;");
  data.inputs.set(schema, data.inputs.get(schema) + "\nmessage CoseOperationRequest {\n  oneof operation {\n" +
    bindings.join("\n") + "\n  }\n}\nmessage CoseOperationResult {\n  oneof result {\n" +
    "    CoseSign1VerifyResult sign1_verify_profile = 1016;\n    CoseSign1X5ChainResult sign1_verify_x5chain = 1017;\n  }\n}\n");
  function verify(source) {
    data.outputs.set(root + "sign1_verify.rs", source);
    const files = candidate(data);
    files.set("crates/cose/src/lib.rs", "pub mod sign1;");
    files.set("crates/cose/src/sign1/mod.rs", '#[cfg(feature = "cose-crypto")] pub(crate) mod verify;');
    files.set("crates/cose/src/sign1/verify.rs", 'include!("../generated_contract/sign1_verify.rs");');
    check(files);
  }
  verify(rust);
  for (const [from, to] of [["payload, external_aad", "external_aad, payload"], ["CoseSignatureAlgorithm", "Algorithm"],
    ["&[Vec<u8>]", "&[u8]"], ["algorithm, kid)", "other, kid)"], ["policy, public_key_resolver)", "&CosePolicy::default(), public_key_resolver)"]]) {
    assert.throws(() => verify(rust.replace(from, to)), /invalid COSE Sign1 verification/u);
  }
});

test("generated signer binds the default registration, callback and unconditional include", () => {
  const path = "crates/cose/src/sign1/provider.rs";
  const output = root + "callback_cose_signer.rs";
  const data = fixture();
  data.inputs.set(schema, data.inputs.get(schema) + `
message CoseProviderSignerDescription {
  CoseWorkingKey key = 1;
}
message CoseProviderCallRequest {
    CoseSigningInput sign = 2;
}
message CoseProviderCallResult {
    CoseOpaqueBytes sign = 2;
}
// Rust port: sign1/provider.rs#CoseSigner
// Rust port method: sign1/provider.rs#CoseSigner.algorithm => CoseProviderSignerDescription.key
// Rust port method: sign1/provider.rs#CoseSigner.cose_algorithm => CoseProviderSignerDescription.key
// Rust port method: sign1/provider.rs#CoseSigner.sign => CoseProviderCallRequest.sign
// Rust callbacks: sign1/provider.rs#CoseSigner
//   algorithm() -> Algorithm
//   cose_algorithm() -> Result<CoseSignatureAlgorithm, CoseSignerError>
//   sign(sig_structure: &[u8]) -> Result<Zeroizing<Vec<u8>>, CoseSignerError>
`);
  const code = header + `
pub trait CoseSigner {
  fn algorithm(&self) -> Algorithm;
  fn cose_algorithm(&self) -> Result<CoseSignatureAlgorithm, CoseSignerError> {
    CoseSignatureAlgorithm::from_crypto_algorithm(self.algorithm()).map_err(|_| CoseSignerError::UnsupportedAlgorithm)
  }
  fn sign(&self, sig_structure: &[u8]) -> Result<Zeroizing<Vec<u8>>, CoseSignerError>;
}
type CheckCoseSignerAlgorithm = for<'a> fn(&'a dyn CoseSigner) -> Algorithm;
const _: CheckCoseSignerAlgorithm = |provider| provider.algorithm();
type CheckCoseSignerCoseAlgorithm = for<'a> fn(&'a dyn CoseSigner) -> Result<CoseSignatureAlgorithm, CoseSignerError>;
const _: CheckCoseSignerCoseAlgorithm = |provider| provider.cose_algorithm();
type CheckCoseSignerSign = for<'a> fn(&'a dyn CoseSigner, &[u8]) -> Result<Zeroizing<Vec<u8>>, CoseSignerError>;
const _: CheckCoseSignerSign = |provider, sig_structure| provider.sign(sig_structure);`;
  const include = 'include!("../generated_contract/callback_cose_signer.rs");';
  function signer(source, declaration) {
    data.outputs.set(output, source);
    return candidate(data).set(path, declaration);
  }
  check(signer(code, include));
  for (const source of [code.replace("self.algorithm()", "other()"), code.replace("fn sign", "fn extra(); fn sign"),
    code.replace("provider.sign(sig_structure)", "provider.sign(&[])")]) {
    assert.throws(() => check(signer(source, include)), /invalid COSE provider/u);
  }
  assert.throws(() => check(signer(code, "#[cfg(test)] " + include)), /invalid COSE provider/u);
});
