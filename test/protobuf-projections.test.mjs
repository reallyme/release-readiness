// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";
import assert from "node:assert/strict";
import {
  diagnostics,
  fixture,
  schema,
  generator,
  workflow,
  output,
  source,
  inventory,
  nativeDiagnostics,
  nativeFixture,
} from "./projection-fixtures.mjs";

test("distributed projections require a complete inventory and a freshness lane", () => {
  assert.deepEqual(diagnostics(fixture()), []);
  for (const path of [schema, generator, workflow, output]) {
    const files = fixture();
    files.set(path, path === workflow ? "" : files.get(path) + "\n");
    const failures = diagnostics(files);
    assert.ok(failures.some(message => message.includes("stale schema projection")));
    assert.ok(failures.some(message => message.includes("handwritten public API")));
  }
});

test("a copied banner, extra output, forged path, or linkage attribute cannot grant ownership", () => {
  const files = fixture();
  const forged = fixture(output, "pub struct Other;\n" + source);
  const errors = [];
  assertProtobufSources({ trackedFiles: new Set(forged.keys()), readText: path => forged.get(path), fail: m => errors.push(m) });
  assert.ok(errors.some(message => message.includes("lacks verified regeneration")));
  assert.ok(errors.some(message => message.includes("handwritten public API")));
  files.set("crates/ffi/src/generated_contract/extra.rs", source);
  assert.ok(diagnostics(files).some(message => message.includes("extra.rs")));
  for (const candidate of [
    fixture("crates/ffi/src/operation.rs"),
    fixture("crates/ffi/src/generated_contract/extra.rs"),
    fixture("crates/jose/src/jws/verify.Unbound.rs"),

    fixture(output, source + "#[unsafe(no_mangle)] pub extern \"C\" fn export() {}"),
  ]) assert.ok(diagnostics(candidate).some(message => message.includes("stale schema projection")));
});

test("malformed or ambiguous inventories fail closed", () => {
  const files = fixture();
  const raw = files.get(inventory);
  for (const invalid of ["{", "null", " ".repeat(131073), raw.replace("{", '{"version":1,'),
    raw.replace(output, "../" + output), raw.replace("inputs", "omitted")]) {
    files.set(inventory, invalid);
    assert.ok(diagnostics(files).some(message => message.includes("stale schema projection")));
  }
});

test("JOSE native signatures bind the exported symbol and compiled assignments", () => {
  assert.deepEqual(nativeDiagnostics(nativeFixture()), []);
  for (const [path, from, to] of [
    ["ffi/src/lib.rs", "mod abi;", "#[cfg(test)] mod abi;"],
    ["ffi/src/lib.rs", 'not(target_arch = "wasm32")', "test"],
    ["ffi/src/operation.rs", "pub const", "pub"],
    ["ffi/src/operation.rs", "#[unsafe(no_mangle)]", ""],
    ["wasm/src/operation.rs", "js_name = execute", "js_name = other"],
    ["wasm/src/operation.rs", "&Uint8Array", "&mut Uint8Array"],
    ["wasm/src/generated_contract/abi.rs", "operation::execute", "other::execute"],
    ["ffi/src/generated_contract/abi.rs", "const _:", "#[cfg(test)] const _:"],
    ["ffi/src/generated_contract/abi.rs", "u32", "i32"],
  ]) {
    const files = nativeFixture();
    const target = "crates/" + path;
    files.set(target, files.get(target).replace(from, to));
    assert.ok(nativeDiagnostics(files).some(message => message.includes("native ABI assignment")), path);
  }
});

test("JOSE limit aliases require the declared path, generated value and exact reference", () => {
  const values = "crates/proto/src/generated/contract_values.rs";
  const path = "crates/jose/src/wire.rs";
  const files = nativeFixture();
  files.set(schema, files.get(schema) + "enum JoseContractLimit {\n" +
    "  // Rust constant: wire.rs#MAX_MESSAGE = COMPACT_BYTES\n  JOSE_CONTRACT_LIMIT_COMPACT_BYTES = 100;\n}\n");
  files.set(values, source.slice(0, source.indexOf("pub enum")) +
    "pub const COMPACT_BYTES: usize = 100;\npub const NATIVE_ABI_VERSION: u32 = 1;\n");
  files.set(path, "pub const MAX_MESSAGE: usize = reallyme_jose_proto::generated::contract_values::COMPACT_BYTES;");
  const operation = "crates/ffi/src/operation.rs";
  files.set(operation, files.get(operation) +
    "\npub use reallyme_jose_proto::generated::contract_values::NATIVE_ABI_VERSION as JOSE_ABI_VERSION;");
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [file, from, to] of [
    [path, "COMPACT_BYTES;", "COMPACT_BYTES + 1;"],
    [path, "pub const", "#[cfg(test)] pub const"],
    [path, "MAX_MESSAGE", "OTHER"],
    [operation, "as JOSE_ABI_VERSION", "as OTHER"],
    [values, "= 100;", "= 101;"],
    [values, "pub const", "#[cfg(test)] pub const"],
    [schema, "wire.rs#", "elsewhere.rs#"],
  ]) {
    const changed = new Map(files);
    changed.set(file, files.get(file).replace(from, to));
    assert.ok(nativeDiagnostics(changed).length, file);
  }
});

test("only an opaque wipe-owned allocation may back the JOSE view and release exports", () => {
  const values = "crates/proto/src/generated/contract_values.rs";
  const header = "crates/ffi/include/reallyme_jose.h";
  const owner = "crates/ffi/src/owned_response.rs";
  const proof = "crates/ffi/src/generated_contract/abi.rs";
  const files = nativeFixture();
  files.set(values, source.slice(0, source.indexOf("pub enum")) + "pub const NATIVE_ABI_VERSION: u32 = 1;\n");
  files.set(header, "typedef struct rm_jose_owned_response rm_jose_owned_response_t;");
  files.set(owner, "use zeroize::{ZeroizeOnDrop, Zeroizing};\npub struct JoseOwnedResponse { bytes: Zeroizing<Vec<u8>>, }\n" +
    "impl ZeroizeOnDrop for JoseOwnedResponse {}\n");
  for (const [action, args] of [
    ["view", "abi_version: u32, owner: *const JoseOwnedResponse, data_out: *mut *const u8, len_out: *mut usize"],
    ["release", "abi_version: u32, owner_slot: *mut *mut JoseOwnedResponse"],
  ]) {
    const name = "rm_jose_owned_response_" + action + "_v1";
    const declaration = 'pub unsafe extern "C" fn ' + name + "(" + args + ") -> i32";
    files.set(schema, files.get(schema).replace("// ABI wasm:", "// ABI owned_response: " + declaration + "\n// ABI wasm:"));
    files.set(owner, files.get(owner) + "#[unsafe(no_mangle)] " + declaration + " { 0 }\n");
    files.set(proof, files.get(proof) + 'const _: unsafe extern "C" fn(' + args + ") -> i32 = crate::owned_response::" + name + ";\n");
  }
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [path, from, to] of [
    [owner, "bytes:", "pub bytes:"],
    [owner, "Zeroizing<Vec<u8>>", "Vec<u8>"],
    [owner, "pub struct", "#[derive(Clone)] pub struct"],
    [owner, "impl ZeroizeOnDrop", "impl Other"],
    [header, "typedef", "// typedef"],
  ]) {
    const changed = new Map(files);
    changed.set(path, files.get(path).replace(from, to));
    assert.ok(nativeDiagnostics(changed).some(message => message.includes("handwritten")), path);
  }
});

test("JOSE wire helpers require sealed generated messages and both byte budgets", () => {
  const values = "crates/proto/src/generated/contract_values.rs";
  const wire = "crates/jose/src/wire.rs";
  const api = "crates/jose/src/api.rs";
  const files = nativeFixture();
  files.set(schema, files.get(schema) + `
// Rust adapter: wire.rs#decode_json
// Rust adapter: wire.rs#encode_json
// Rust adapter: api.rs#execute
message JoseOperationRequest {}
message JoseOperationResponse {}
`);
  files.set(values, source.slice(0, source.indexOf("pub enum")) + `
    mod sealed {
      use super::super::proto::reallyme::jose::v1;
      pub trait Sealed: buffa::Message + serde::Serialize + serde::de::DeserializeOwned + zeroize::ZeroizeOnDrop {}
      impl Sealed for v1::JoseOperationRequest {}
      impl Sealed for v1::JoseOperationResponse {}
    }
    pub trait JoseMessage: sealed::Sealed {}
    impl<T> JoseMessage for T where T: sealed::Sealed {}
  `);
  files.set(api, `pub use reallyme_jose_proto::generated::proto::reallyme::jose::v1 as contract;
    #[must_use] pub fn execute(request: contract::JoseOperationRequest) -> contract::JoseOperationResponse {
      execute_with_providers(request, &mut BuiltinProviders)
    }`);
  const malformed = "JoseWireError::primitive_internal(JoseErrorReason::JOSE_ERROR_REASON_COMMON_MALFORMED_JSON)";
  const limit = "return Err(JoseWireError::primitive_internal(JoseErrorReason::JOSE_ERROR_REASON_COMMON_RESOURCE_LIMIT_EXCEEDED,));";
  files.set(wire, `pub use reallyme_jose_proto::generated::contract_values::JoseMessage;
    pub fn decode_json<M: JoseMessage>(bytes: &[u8]) -> JoseWireResult<M> {
      if bytes.len() > MAX_JOSE_PROTO_JSON_BYTES { ${limit} }
      reject_duplicate_json_members(bytes).map_err(|_| { ${malformed} })?;
      let message: M = serde_json::from_slice(bytes).map_err(|_| { ${malformed} })?;
      let encoded_len = message.try_encoded_len().ok().and_then(|length| usize::try_from(length).ok());
      if encoded_len.is_none_or(|length| length > MAX_JOSE_PROTO_MESSAGE_BYTES) { ${limit} }
      Ok(message)
    }
    pub fn encode_json<M: JoseMessage>(message: &M) -> JoseWireResult<Zeroizing<Vec<u8>>> {
      let mut output = reallyme_jose_proto::SecretBytes::default();
      serde_json::to_writer(&mut output, message).map(|()| output.into_zeroizing())
        .map_err(|_| { JoseWireError::backend_internal(JoseErrorReason::JOSE_ERROR_REASON_BACKEND_JSON_SERIALIZATION,) })
    }`);
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [path, from, to] of [
    [schema, "wire.rs#decode_json", "other.rs#decode_json"],
    [values, "mod sealed", "pub mod sealed"],
    [values, " + zeroize::ZeroizeOnDrop", ""],
    [values, "impl Sealed for v1::JoseOperationResponse {}", ""],
    [wire, "M: JoseMessage", "M: Message"],
    [wire, "reject_duplicate_json_members", "ignore_duplicates"],
    [wire, "MAX_JOSE_PROTO_JSON_BYTES", "usize::MAX"],
    [wire, "MAX_JOSE_PROTO_MESSAGE_BYTES", "usize::MAX"],
    [wire, "reallyme_jose_proto::SecretBytes", "Vec"],
    [api, "as contract", "as unrelated"],
    [api, "BuiltinProviders", "UnverifiedProvider"],
  ]) {
    const changed = new Map(files);
    changed.set(path, files.get(path).replace(from, to));
    assert.ok(nativeDiagnostics(changed).length, from);
  }
});

test("borrowed ECDH capabilities require private storage, exact construction and matching curve dispatch", () => {
  const files = nativeFixture();
  const values = "crates/proto/src/generated/contract_values.rs";
  files.set(values, source.slice(0, source.indexOf("pub enum")) + "pub const NATIVE_ABI_VERSION: u32 = 1;\n");
  const file = "jwe/encrypt/key_management.rs";
  const path = "crates/jose/src/" + file;
  files.set(schema, files.get(schema) + `
    // Rust adapter: jwe/decrypt.rs#decrypt_compact_jwe_bytes
    // Rust adapter: jwe/decrypt.rs#decrypt_compact_jwe_json
    JoseJweDecryptWithProviderRequest jwe_decrypt_with_provider = 3012;
// Rust capability: jwe/decrypt.rs#JweContentEncryptionKeyResolver
// Rust capability: ${file}#P256EcdhEsJweKeyResolver
message JoseJweDecryptWithProviderRequest {
  string compact = 1;
  JoseJwePolicy policy = 2;
  optional uint64 provider_handle = 3;
}
`);
  const adapter = "crates/jose/src/jwe/decrypt.rs";
  const execute = "crates/jose/src/operation_contract/jwe/execute.rs";
  const params = "(compact_jwe: &str, policy: &CompactJwePolicy<'_>, key_resolver: &dyn JweContentEncryptionKeyResolver,) " +
    "-> Result<Zeroizing<Vec<u8>>, JweError>";
  files.set(adapter, "pub trait JweContentEncryptionKeyResolver { fn resolve_content_encryption_key(" +
    "&self, header: &CompactJweProtectedHeader, encrypted_key: &[u8],) -> Result<Zeroizing<Vec<u8>>, JweError>; } " +
    "pub fn decrypt_compact_jwe_bytes" + params + " { crate::operation_contract::jwe::decrypt_jwe(compact_jwe, policy, key_resolver) }");
  const decoder = "crates/jose/src/reject_duplicate_json_members.rs";
  files.set(decoder, `pub(crate) fn decode_unique_json<T: serde::de::DeserializeOwned>(bytes: &[u8],)
      -> Result<T, DuplicateJsonMemberError> {
      reject_duplicate_json_members(bytes)?;
      serde_json::from_slice(bytes).map_err(|_| DuplicateJsonMemberError)
    }`);
  files.set(adapter, files.get(adapter) + `
    use crate::reject_duplicate_json_members::decode_unique_json;
    pub fn decrypt_compact_jwe_json<T: DeserializeOwned>(compact_jwe: &str,
      policy: &CompactJwePolicy<'_>, key_resolver: &dyn JweContentEncryptionKeyResolver,
    ) -> Result<T, JweError> {
      let plaintext = crate::operation_contract::jwe::decrypt_jwe(compact_jwe, policy, key_resolver)?;
      decode_unique_json(&plaintext).map_err(|_| JweError::InvalidPayloadJson)
    }`);
  files.set(execute, "pub(crate) fn decrypt_jwe" + params + " { decrypt_compact_jwe_bytes_core(compact_jwe, policy, key_resolver) }");
  files.set(path, `pub struct P256EcdhEsJweKeyResolver<'a> { recipient_private_key: &'a [u8], }
    impl<'a> P256EcdhEsJweKeyResolver<'a> {
      #[must_use] pub const fn new(recipient_private_key: &'a [u8]) -> Self { Self { recipient_private_key, } }
    }
    impl JweContentEncryptionKeyResolver for P256EcdhEsJweKeyResolver<'_> {
      fn resolve_content_encryption_key(&self, header: &CompactJweProtectedHeader, encrypted_key: &[u8],)
          -> Result<Zeroizing<Vec<u8>>, JweError> {
        resolve_ecdh_es_cek(header, encrypted_key, self.recipient_private_key, p256_public_key_from_jwk,
          reallyme_crypto::p256::derive_p256_shared_secret,)
      }
    }`);
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [target, from, to] of [
    [schema, "#decrypt_compact_jwe_json", "#other"],
    [adapter, "decode_unique_json(&plaintext)", "decode_unique_json(&other)"],
    [adapter, "policy, key_resolver)?", "default_policy, key_resolver)?"],
    [decoder, "reject_duplicate_json_members(bytes)?;", ""],
    [schema, "#P256", "#P384"],
    [schema, "optional uint64", "bytes"],
    [schema, "3012", "3011"],
    [schema, "// Rust capability: jwe/decrypt", "/*\n// Rust capability: jwe/decrypt"],
    [schema, "message JoseJweDecrypt", "message Other {}\nmessage JoseJweDecrypt"],
    [adapter, "Zeroizing<Vec<u8>>", "Vec<u8>"],
    [adapter, "compact_jwe, policy", "compact_jwe, &default_policy"],
    [execute, "decrypt_compact_jwe_bytes_core", "other_core"],
    [path, "recipient_private_key:", "pub recipient_private_key:"],
    [path, "&'a [u8]", "Vec<u8>"],
    [path, "Self { recipient_private_key,", "Self { recipient_private_key: &[],"],
    [path, "derive_p256", "derive_p384"],
    [path, "impl Jwe", "#[cfg(test)] impl Jwe"],
    [path, "pub struct", "#[derive(Debug)] pub struct"],
    [path, "pub struct", "pub fn unrelated() {} pub struct"],
  ]) {
    const changed = new Map(files);
    changed.set(target, files.get(target).replace(from, to));
    assert.ok(nativeDiagnostics(changed).length, from);
  }
});

test("sealed Kotlin exceptions require schema codes, fixed messages and a reason-derived branch", () => {
  const files = fixture();
  const path = "packages/kotlin/src/main/kotlin/me/really/jose/Errors.kt";
  files.set(schema, `enum JoseSdkErrorCode {
    JOSE_SDK_ERROR_CODE_INVALID_INPUT = 100;
    JOSE_SDK_ERROR_CODE_PROVIDER_FAILURE = 210;
    JOSE_SDK_ERROR_CODE_MALFORMED_PROVIDER_RESPONSE = 220;
    JOSE_SDK_ERROR_CODE_JOSE_FAILURE = 400;
  }`);
  files.set(path, `package me.really.jose
    import me.really.jose.v1.JoseSdkErrorCode
    internal typealias ReallyMeJoseExceptionBase = RuntimeException
    public sealed class ReallyMeJoseException private constructor(message: String, public val code: JoseSdkErrorCode,) :
      ReallyMeJoseExceptionBase(message) {
        public class JoseFailure(public val reason: ReallyMeJoseErrorReason) :
          ReallyMeJoseException("JOSE operation failed", JoseSdkErrorCode.JOSE_SDK_ERROR_CODE_JOSE_FAILURE) {
            public val branch: ReallyMeJoseErrorBranch get() = reason.branch
        }
        public class InvalidInput : ReallyMeJoseException("invalid input", JoseSdkErrorCode.JOSE_SDK_ERROR_CODE_INVALID_INPUT)
        public class NativeProviderFailure :
          ReallyMeJoseException("native provider failure", JoseSdkErrorCode.JOSE_SDK_ERROR_CODE_PROVIDER_FAILURE)
        public class MalformedProviderResponse :
          ReallyMeJoseException("malformed provider response", JoseSdkErrorCode.JOSE_SDK_ERROR_CODE_MALFORMED_PROVIDER_RESPONSE,)
    }`);
  files.delete(inventory);
  files.delete(output);
  assert.deepEqual(diagnostics(files), []);
  for (const [target, from, to] of [
    [schema, " = 220;", " = 0;"],
    [schema, " = 220;", " = 210;"],
    [schema, " = 220;", " = 22 /* split */ 0;"],
    [schema, " = 220;", " = 2147483648;"],
    [schema, "JOSE_SDK_ERROR_CODE_INVALID_INPUT", "option JOSE_SDK_ERROR_CODE_INVALID_INPUT"],
    [schema, "enum JoseSdkErrorCode", "message Wrapper { enum JoseSdkErrorCode"],
    [schema, "JOSE_SDK_ERROR_CODE_JOSE_FAILURE", "// JOSE_SDK_ERROR_CODE_JOSE_FAILURE"],
    [path, "private constructor", "protected constructor"],
    [path, "reason.branch", "ReallyMeJoseErrorBranch.PRIMITIVE"],
    [path, "MalformedProviderResponse", "MalformedProviderResponse(val raw: String)"],
    [path, "invalid input", "invalid input $payload"],
    [path, "CODE_INVALID_INPUT", "CODE_PROVIDER_FAILURE"],
  ]) {
    const changed = new Map(files);
    changed.set(target, files.get(target).replace(from, to));
    assert.ok(diagnostics(changed).length, from);
  }
});

test("native view accessors preserve the included field type and identity", () => {
  const files = nativeFixture();
  const output = "crates/jose/src/jwe/encrypt.CompactJweEncryptRequest.rs";
  const path = "crates/jose/src/jwe/encrypt.rs";
  files.set(schema, files.get(schema) + "// Rust view: jwe/encrypt.rs#CompactJweEncryptRequest\n");
  const banner = source.slice(0, source.indexOf("pub enum"));
  files.set("crates/proto/src/generated/contract_values.rs", banner + "pub const NATIVE_ABI_VERSION: u32 = 1;\n");
  files.set(output, banner + "pub struct CompactJweEncryptRequest<'a> {\n    apu: Option<&'a [u8]>,\n    apv: Option<&'a [u8]>,\n}\n");
  files.set(path, `include!("encrypt.CompactJweEncryptRequest.rs");
    impl<'a> CompactJweEncryptRequest<'a> {
      #[must_use] pub const fn new(apu: Option<&'a [u8]>, apv: Option<&'a [u8]>,) -> Self { Self { apu, apv, } }
      #[must_use] pub const fn apu(&self) -> Option<&'a [u8]> { self.apu }
      #[must_use] pub const fn with_apv(mut self, apv: &'a [u8]) -> Self { self.apv = Some(apv); self }
    }`);
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [target, from, to] of [
    [path, "include!", "#[cfg(test)] include!"],
    [path, "self.apu", "self.apv"],
    [path, "self.apv =", "self.apu ="],
    [path, "Some(apv);", "Some(apv); self.apu = None;"],
    [path, "Self { apu,", "Self { apu: apv,"],
    [path, "impl<'a>", "#[cfg(test)] impl<'a>"],
    [path, "fn apu", "fn alias"],
    [output, "apu: Option", "apu: Other"],
    [output, "pub struct", "#[cfg(test)] pub struct"],
    [output, "pub struct", "mod hidden { pub struct"],
    [schema, "jwe/encrypt.rs#", "jwe/decrypt.rs#"],
  ]) {
    const changed = new Map(files);
    changed.set(target, files.get(target).replace(from, to));
    assert.ok(nativeDiagnostics(changed).length, from);
  }
});

test("request constructors bind by field identity and only default absent options", () => {
  const files = nativeFixture();
  const output = "crates/jose/src/jwe/encrypt.CompactJweEncryptRequest.rs";
  const path = "crates/jose/src/jwe/encrypt.rs";
  files.set(schema, files.get(schema) + "// Rust view: jwe/encrypt.rs#CompactJweEncryptRequest\n");
  const banner = source.slice(0, source.indexOf("pub enum"));
  files.set("crates/proto/src/generated/contract_values.rs", banner + "pub const NATIVE_ABI_VERSION: u32 = 1;\n");
  files.set(output, banner + `pub struct CompactJweEncryptRequest<'a> {
    enc: Algorithm,
    plaintext: &'a [u8],
    apu: Option<&'a [u8]>,
}
`);
  files.set(path, `include!("encrypt.CompactJweEncryptRequest.rs");
    impl<'a> CompactJweEncryptRequest<'a> {
      #[must_use] pub const fn new(plaintext: &'a [u8], enc: Algorithm) -> Self {
        Self { plaintext, enc, apu: None, }
      }
    }`);
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [from, to] of [
    ["enc: Algorithm", "enc: Other"],
    ["enc: Algorithm", "enc: Algorithm, enc: Algorithm"],
    ["enc: Algorithm", "enc: Algorithm, apu: Option<&'a [u8]>"],
    ["plaintext, enc,", "plaintext, plaintext,"],
    ["plaintext, enc,", "plaintext,"],
    ["apu: None", "apu: Some(plaintext)"],
    ["apu: None", "apu: None, ..other"],
    ["Self { plaintext", "Self { audit(); plaintext"],
  ]) {
    const changed = new Map(files);
    changed.set(path, files.get(path).replace(from, to));
    assert.ok(nativeDiagnostics(changed).length, to);
  }
});

test("claim validators may borrow parsed JSON without obtaining a codec exemption", () => {
  const files = nativeFixture();
  const path = "crates/jose/src/jwt/validate_temporal_claims.rs";
  const view = "crates/jose/src/jwt/validate_temporal_claims.JwtTemporalValidationPolicy.rs";
  const banner = source.slice(0, source.indexOf("pub enum"));
  files.set(schema, files.get(schema) + "// Rust view: jwt/validate_temporal_claims.rs#JwtTemporalValidationPolicy\n");
  files.set("crates/proto/src/generated/contract_values.rs", banner + "pub const NATIVE_ABI_VERSION: u32 = 1;\n");
  files.set(view, banner + "#[derive(Serialize, Deserialize)]\npub struct JwtTemporalValidationPolicy {\n    exp: bool,\n}\n");
  files.set(path, `use serde::{Deserialize, Serialize};
    use serde_json::Value as JsonValue;
    include!("validate_temporal_claims.JwtTemporalValidationPolicy.rs");
    fn validate(payload: &JsonValue) -> bool { payload.is_object() }`);
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [target, from, to] of [
    [path, "&JsonValue", "JsonValue"],
    [path, "&JsonValue", "&mut JsonValue"],
    [path, "payload.is_object()", "serde_json::to_vec(payload).is_ok()"],
    [path, "payload.is_object()", "JsonValue::Array(entries).is_array()"],
    [path, "fn validate", "#[derive(Serialize)] struct Extra; fn validate"],
    [path, "include!", "#[cfg(test)] include!"],
    [view, "#[derive(Serialize, Deserialize)]", ""],
  ]) {
    const changed = new Map(files);
    changed.set(target, files.get(target).replace(from, to));
    assert.ok(nativeDiagnostics(changed).length, from);
  }
});

test("included JOSE view proofs bind only the declared owner and exact receiver", () => {
  const files = nativeFixture();
  const output = "crates/jose/src/jwe/encrypt.CompactJweEncryptRequest.rs";
  const path = "crates/jose/src/jwe/encrypt.rs";
  files.set(schema, files.get(schema) + "// Rust view: jwe/encrypt.rs#CompactJweEncryptRequest\n");
  const banner = source.slice(0, source.indexOf("pub enum"));
  files.set("crates/proto/src/generated/contract_values.rs", banner + "pub const NATIVE_ABI_VERSION: u32 = 1;\n");
  const proof = "const _: fn(CompactJweEncryptRequest) -> Vec<u8> = CompactJweEncryptRequest::into_bytes;";
  files.set(output, banner + "pub struct CompactJweEncryptRequest {\n    bytes: Vec<u8>,\n    data: Zeroizing<Vec<u8>>,\n}\n" + proof + "\n");
  files.set(path, `include!("encrypt.CompactJweEncryptRequest.rs");
    impl CompactJweEncryptRequest {
      #[must_use] pub fn data(&self) -> &[u8] { self.data.as_slice() }
      pub fn into_bytes(self) -> Vec<u8> { self.bytes }
    }`);
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [target, from, to] of [
    [path, "self.data", "self.bytes"],
    [path, "(self)", "(&self)"],
    [path, "Vec<u8>", "Vec<i8>"],
    [path, "impl ", "#[cfg(test)] impl "],
    [path, "include!", "#[cfg(test)] include!"],
    [output, proof, proof + "\n" + proof],
    [output, proof, "#[cfg(test)] " + proof],
    [output, proof, ""],
    [output, "CompactJweEncryptRequest::", "Other::"],
  ]) {
    const changed = new Map(files);
    changed.set(target, files.get(target).replace(from, to));
    assert.ok(nativeDiagnostics(changed).length, from);
  }
  const alias = "type Transfer = fn(CompactJweEncryptRequest) -> Vec<u8>;";
  const assignment = "const _: Transfer = CompactJweEncryptRequest::into_bytes;";
  for (const declaration of [alias, "pub " + alias, "#[cfg(test)] " + alias, alias + "\n" + alias,
    alias.replace("Vec<u8>", "Vec<u16>")]) {
    const changed = new Map(files);
    changed.set(output, files.get(output).replace(proof, declaration + "\n" + assignment));
    assert.equal(nativeDiagnostics(changed).length === 0, declaration === alias, declaration);
  }
  files.set(output, files.get(output).replace("Vec<u8>", "Vec<u16>"));
  assert.ok(diagnostics(files).some(message => message.includes("stale")));
});
