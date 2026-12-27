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
  providerFixture,
  executionFixture,
  signatureFixture,
  verificationFixture,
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

function signingFixture(mutate = () => {}, nativeSigner = false) {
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
        if (nativeSigner && suffix === "_with_signer") continue;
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

test("COSE Rust assertions require the approved module, ordered signature and matching wire pair", () => {
  check(signatureFixture());
  const missing = signatureFixture();
  missing.delete("crates/cose/src/algorithm/signature.rs");
  assert.throws(() => check(missing), /invalid COSE Rust signatures/u);
  const method = "algorithm/signature.rs";
  const free = "sign1/build_sign1_signature_structure.rs";
  for (const [file, from, to] of [[method, "impl CoseSignatureAlgorithm", "impl Other"],
    [method, "is_iso(self)", "is_iso(&self)"], [method, "pub const fn", "pub fn"],
    [method, "cose-crypto", "other"], [method, "bool", "u32"],
    [free, "external_aad: &[u8],\n    payload:", "payload: &[u8], external_aad:"],
    [free, "const _:", "#[cfg(test)] const _:"], [free, "type Check", "#[cfg(test)] type Check"],
    [free, "const _:", "#[cfg_attr(test, ignore)] const _:"],
    [free, "usize", "u64"], [free, "self::", "other::"], [free, "pub fn", "pub fn rogue() {} pub fn"]]) {
    const files = signatureFixture();
    const path = "crates/cose/src/" + file;
    files.set(path, files.get(path).replaceAll(from, to));
    assert.throws(() => check(files), /invalid COSE Rust signatures|handwritten public API/u);
  }
  for (const [from, to] of [["= 1018;", "= 1019;"], ["CoseSign1SignatureStructureResult", "OtherResult"],
    ["crypto_algorithm, is_iso", "crypto_algorithm"], ["=> CoseSignatureAlgorithm:", "=> KeyInfo:"]]) {
    assert.throws(() => check(signatureFixture(text => text.replaceAll(from, to))), /invalid COSE Rust signatures/u);
  }
});

test("COSE signature directives and regenerated proof files cannot authorize a Rust API", () => {
  for (const file of ["callback_cose_signer.rs", "check_algorithm_signature.rs"]) {
    const data = fixture();
    data.inputs.set(schema, data.inputs.get(schema).replace("kind.rs", file));
    data.outputs.set(root + file, data.outputs.get(root + "kind.rs"));
    data.outputs.delete(root + "kind.rs");
    assert.throws(() => check(candidate(data)), /projection inventory/u);
  }
  for (const directive of ["signatures: algorithm/signature.rs", "callbacks: sign1/provider.rs#CoseSigner"]) {
    assert.throws(() => check(signatureFixture(text => text + "// Rust " + directive + "\n")), /projection inventory|protobuf marker/u);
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
  const path = "crates/cose/src/operation_contract/providers.rs";
  check(providerFixture());
  for (const [from, to] of [["u64", "u32"], ["fn verification_key", "fn hidden(); fn verification_key"],
    ["Err(ContainerErrorReason::Provider.into())", "Ok(&fallback)"], ["None", "Some(key)"],
    ["Ok(self.mac_key(handle)?)", "Ok(self.mac_key(0)?)"], ["verification_key(handle)", "verification_key(other)"],
    ["type Check", "#[cfg(test)] type Check"], ["const _:", "#[cfg(test)] const _:"]]) {
    const files = providerFixture();
    files.set(path, files.get(path).replaceAll(from, to));
    assert.throws(() => check(files), /invalid COSE provider/u);
  }
  for (const [from, to] of [["CoseValidationResult verify = 102", "CoseValidationResult verify = 103"],
    ["CoseProviderCallRequest.verify_mac", "CoseProviderCallRequest.sign"], ["CoseProviderVerifyRequest", "OtherRequest"],
    [" = 102;", " = 108;"], ["Rust port:", "Rust port method:"],
    ["oneof call", "oneof unrelated"], ["oneof result", "oneof other"],
    ["CoseOpaqueBytes sign = 101;", "CoseOpaqueBytes sign = 101;\n    Other duplicate = 101;"]]) {
    assert.throws(() => check(providerFixture(text => text.replaceAll(from, to))), /invalid COSE provider/u);
  }
});

test("an explicit verification key cannot be substituted for a certificate validator", () => {
  const path = "crates/cose/src/containers/provider.rs";
  check(verificationFixture());
  for (const [from, to] of [
    ["Certificates(&'a dyn CertificateValidator)", "Certificates(&'a dyn VerificationKey)"],
    ["pub key: &'a dyn VerificationKey", "pub key: &'a dyn CertificateValidator"],
    ["pub end_entity_der: &'a [u8]", "pub end_entity_der: &'static [u8]"],
    ["pub struct CertificateSelection", "#[cfg(test)] pub struct CertificateSelection"],
    ["pub enum VerificationSource", "#[cfg(test)] pub enum VerificationSource"],
    ["provider.verify(message, signature)", "provider.verify(signature, message)"],
    ["fn public_key(", "fn injected(); fn public_key("],
    ["pub trait CertificateValidator", "#[cfg(test)] pub trait CertificateValidator"],
    ["type CheckVerificationKeySuite", "#[cfg(test)] type CheckVerificationKeySuite"],
    ["CheckCertificateValidatorResolve =", "CheckOtherResolve ="],
  ]) {
    const files = verificationFixture();
    files.set(path, files.get(path).replace(from, to));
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

function signerProvider(data) {
  data.inputs.set(schema, data.inputs.get(schema) + `
message CoseProviderSignerDescription {
  CoseWorkingKey key = 1;
}
message CoseProviderCallRequest {
  oneof call {
    CoseSigningInput sign = 101;
  }
}
message CoseProviderCallResult {
  oneof result {
    CoseOpaqueBytes sign = 101;
  }
}
// Rust port: sign1/provider.rs#CoseSigner
// Rust port method: sign1/provider.rs#CoseSigner.algorithm => CoseProviderSignerDescription.key
// Rust port method: sign1/provider.rs#CoseSigner.cose_algorithm => CoseProviderSignerDescription.key
// Rust port method: sign1/provider.rs#CoseSigner.sign => CoseProviderCallRequest.sign
`);
  return `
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
}

test("Rust signer binds the default registration and unconditional callback checks", () => {
  const path = "crates/cose/src/sign1/provider.rs";
  const data = fixture();
  const code = signerProvider(data);
  check(candidate(data).set(path, code));
  for (const source of [code.replace("self.algorithm()", "other()"), code.replace("fn sign", "fn extra(); fn sign"),
    code.replace("provider.sign(sig_structure)", "provider.sign(&[])"), code.replaceAll("Algorithm;", "Other;"),
    code.replace("pub trait", "#[cfg(test)] pub trait"), code.replace("const _:", "#[cfg(test)] const _:")]) {
    assert.throws(() => check(candidate(data).set(path, source)), /invalid COSE provider/u);
  }
});

test("local Sign1 providers retain both approved signatures, compiler checks and exact argument order", () => {
  let provider;
  const files = signingFixture(data => { provider = signerProvider(data); }, true);
  files.set("crates/cose/src/sign1/provider.rs", provider);
  const module = "crates/cose/src/sign1/mod.rs";
  files.set(module, '#[cfg(feature = "cose-crypto")] mod provider; ' + files.get(module));
  const path = "crates/cose/src/sign1/sign.rs";
  let source = files.get(path) + `
use super::provider::CoseSigner;
type CheckProviderSign1 = fn(&dyn CoseSigner, &[u8], Option<&[u8]>, &[u8], CoseSign1EncodeOptions,)
    -> Result<Zeroizing<Vec<u8>>, CoseError>;`;
  for (const mode of ["", "_detached"]) {
    source += `
pub fn cose_sign1${mode}_with_signer(
    signer: &dyn CoseSigner, payload: &[u8], kid: Option<&[u8]>, external_aad: &[u8], options: CoseSign1EncodeOptions,
) -> Result<Zeroizing<Vec<u8>>, CoseError> {
    create${mode}_cose_sign1(CoseSign1CreateInput::with_signer(signer, payload, kid, external_aad, options,)?)
        .map(CoseSign1CreateOutput::into_zeroizing).map_err(CoseFailure::into_native_error)
}
const _: CheckProviderSign1 = self::cose_sign1${mode}_with_signer;`;
  }
  check(files.set(path, source));
  for (const [from, to] of [
    ["signer, payload, kid, external_aad", "signer, external_aad, kid, payload"],
    ["create_detached_cose_sign1(", "create_cose_sign1("],
    ["signer: &dyn CoseSigner", "signer: &mut dyn CoseSigner"],
    ["const _: CheckProviderSign1", "#[cfg(test)] const _: CheckProviderSign1"],
    ["self::cose_sign1_detached_with_signer", "self::cose_sign1_with_signer"],
    ["use super::provider", "use crate::other"],
  ]) assert.throws(() => check(files.set(path, source.replace(from, to))), /invalid COSE Sign1/u);
});

test("a borrowed verifier requires the exact, unique certificate result", () => {
  for (const field of ["string end_entity_der = 2;", "bytes end_entity_der = 3;", "bytes chain = 2;"]) {
    assert.throws(() => check(verificationFixture(source =>
      source.replace("bytes end_entity_der = 2;", field))), /invalid COSE provider/u);
  }
  assert.throws(() => check(verificationFixture(source =>
    source + "\nmessage Other { CoseWorkingKey key = 1; bytes end_entity_der = 2; }\n")), /duplicate contract field set/u);
});

test("provider execution preserves callback failure precedence, dispatch and independent borrows", () => {
  const path = "crates/cose/src/api.rs";
  const files = executionFixture();
  const api = files.get(path);
  check(files);
  for (const [from, to] of [
    ["execute_typed(request, providers)", "execute_typed(request, &BuiltinProviders)"],
    ["execute_proto_with_providers(bytes, providers)", "execute_json_with_providers(bytes, providers)"],
    ["Session::new(transport)", "Session::new(other)"],
    ["Some(error) =>", "None =>"],
    ["None => response", "None => default_response()"],
    ["&dyn ProviderTransport", "&mut dyn ProviderTransport"],
    ["self::execute_json_with_providers", "self::execute_protobuf_with_providers"],
    ["const _: fn(", "#[cfg(test)] const _: fn("],
    ["operation_contract::providers::", "other::providers::"],
  ]) {
    assert.ok(api.includes(from));
    assert.throws(() => check(files.set(path, api.replace(from, to))), /invalid COSE transport/u);
  }
});
