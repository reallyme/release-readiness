// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import {
  nativeFixture,
  source,
  schema,
  nativeDiagnostics,
  fixture,
  diagnostics,
  inventory,
  hash,
} from "./projection-fixtures.mjs";
import assert from "node:assert/strict";

test("native operation proofs require a unique schema binding and exact compiled signature", () => {
  const files = nativeFixture();
  const path = "crates/jose/src/jws/provider.rs";
  const output = "crates/jose/src/jws/provider.adapters.rs";
  const banner = source.slice(0, source.indexOf("pub enum"));
  files.set(schema, files.get(schema) + "// Rust adapter: jws/provider.rs#inspect\n");
  files.set("crates/proto/src/generated/contract_values.rs", banner + "pub const NATIVE_ABI_VERSION: u32 = 1;\n");
  files.set(output, banner + "type Inspect = fn(&[u8]) -> bool;\nconst _: Inspect = self::inspect;\n");
  files.set(path, 'include!("provider.adapters.rs"); pub fn inspect(bytes: &[u8]) -> bool { !bytes.is_empty() }');
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [target, before, after] of [
    [schema, "#inspect", "#other"],
    [schema, "provider.rs", "other.rs"],
    [path, "include!", "#[cfg(test)] include!"],
    [path, "pub fn", "#[cfg(test)] pub fn"],
    [path, "&[u8]", "&mut [u8]"],
    [output, "self::", "other::"],
    [output, "bool;", "bool; pub fn extra() {}"],
    [output, "bool;", "bool; type Other = bool;"],
    [output, "type Inspect", "pub type Inspect"],
    [output, "const _", "#[cfg(test)] const _"],
  ]) {
    const changed = new Map(files);
    changed.set(target, files.get(target).replace(before, after));
    assert.ok(nativeDiagnostics(changed).length, after);
  }
});

test("application JSON encryption retains duplicate checks, byte budgets and provider dispatch", () => {
  const files = nativeFixture();
  const path = "crates/jose/src/jwe/encrypt.rs";
  const key = "crates/jose/src/jwe/encrypt/key_management.rs";
  const execute = "crates/jose/src/operation_contract/jwe/execute.rs";
  files.set("crates/proto/src/generated/contract_values.rs", source.slice(0, source.indexOf("pub enum")) +
    "pub const NATIVE_ABI_VERSION: u32 = 1;\n");
  files.set(schema, files.get(schema) + `
    // Rust adapter: jwe/encrypt.rs#encrypt_compact_jwe_bytes
    // Rust adapter: jwe/encrypt.rs#encrypt_compact_jwe_json
    JoseJweEncryptWithProviderRequest jwe_encrypt_with_provider = 3011;
// Rust capability: jwe/encrypt/key_management.rs#JweContentEncryptionKeyEncryptor
message JoseJweEncryptWithProviderRequest {
  JoseJweEncryptRequest parameters = 1;
  optional uint64 provider_handle = 2;
}
`);
  files.set(key, `pub trait JweContentEncryptionKeyEncryptor {
    fn prepare_content_encryption_key(&mut self, request: &CompactJweEncryptRequest<'_>,)
      -> Result<PreparedJweEncryptionKey, JweError>;
  }`);
  const signature = `<R: SecureRandom + ?Sized>(request: &CompactJweEncryptRequest<'_>,
    key_encryptor: &mut dyn JweContentEncryptionKeyEncryptor, rng: &mut R,) -> Result<String, JweError>`;
  files.set(execute, `pub(crate) fn encrypt_jwe${signature} { encrypt_compact_jwe_bytes_core(request, key_encryptor, rng) }`);
  files.set(path, `use serde::Serialize;
    pub fn encrypt_compact_jwe_bytes${signature} {
      crate::operation_contract::jwe::encrypt_jwe(request, key_encryptor, rng)
    }
    pub fn encrypt_compact_jwe_json<T: Serialize, R: SecureRandom + ?Sized>(
      payload: &T, enc: JweContentEncryptionAlgorithm, key_encryptor: &mut dyn JweContentEncryptionKeyEncryptor,
      rng: &mut R,
    ) -> Result<String, JweError> {
      let plaintext = crate::serialize_bounded::encode(
        payload, MAX_DECOMPRESSED_JWE_BYTES, JweError::InputTooLarge, JweError::InvalidPayloadJson,
      )?;
      crate::reject_duplicate_json_members::reject_duplicate_json_members(&plaintext)
        .map_err(|_| JweError::InvalidPayloadJson)?;
      crate::operation_contract::jwe::encrypt_jwe(
        &CompactJweEncryptRequest::new(&plaintext, enc), key_encryptor, rng,
      )
    }`);
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [before, after] of [
    ["MAX_DECOMPRESSED_JWE_BYTES", "usize::MAX"],
    ["&plaintext)", "&other)"],
    ["new(&plaintext, enc)", "new(&other, enc)"],
    ["key_encryptor, rng,", "key_encryptor, other,"],
    ["serialize_bounded", "unchecked"],
    ["use serde::Serialize;", "use serde::Serialize; use serde_json;"],
  ]) {
    const changed = new Map(files);
    changed.set(path, files.get(path).replace(before, after));
    assert.ok(nativeDiagnostics(changed).length, after);
  }
});

test("documented header projections bind exact getters and passive ephemeral key references", () => {
  const files = nativeFixture();
  const path = "crates/jose/src/jwe/validate_header.rs";
  const keys = "crates/jose/src/jwe/encrypt/ec_keys.rs";
  const view = "crates/jose/src/jwe/validate_header.CompactJweProtectedHeader.rs";
  const banner = source.slice(0, source.indexOf("pub enum"));
  files.set(schema, files.get(schema) + `// Rust view: jwe/validate_header.rs#CompactJweProtectedHeader
message JoseJweProtectedHeader {
  // Rust field: jwe/validate_header.rs#CompactJweProtectedHeader.epk = epk_json
  optional bytes epk_json = 7;
}
`);
  files.set("crates/proto/src/generated/contract_values.rs", banner + "pub const NATIVE_ABI_VERSION: u32 = 1;\n");
  files.set(view, banner + `pub struct CompactJweProtectedHeader {
    /// Optional key.
    pub epk: Option<JsonValue>,
    pub typ: Option<String>,
}
`);
  files.set(path, `use crate::JsonValue;
    include!("validate_header.CompactJweProtectedHeader.rs");
    impl CompactJweProtectedHeader {
      #[must_use] pub fn typ(&self) -> Option<&str> { self.typ.as_deref() }
    }`);
  files.set(keys, "use crate::JsonValue; fn read(jwk: &JsonValue) -> bool { jwk.is_object() }");
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [target, from, to] of [
    [schema, "optional bytes", "optional string"],
    [schema, "message JoseJweProtectedHeader", "message Other"],
    [view, "epk: Option<JsonValue>", "epk: Option<String>"],
    [path, "self.typ", "self.kid"],
    [keys, "&JsonValue", "&mut JsonValue"],
    [keys, "use crate", "pub use crate"],
    [keys, "jwk.is_object()", "JsonValue::Array(vec![]).is_object()"],
    [keys, "jwk.is_object()", "serde_json::from_slice(bytes)"],
  ]) {
    const changed = new Map(files);
    changed.set(target, files.get(target).replace(from, to));
    assert.ok(nativeDiagnostics(changed).length > 0, to);
  }
});

test("verified generated JSON projections allow to_value while rejecting arbitrary JSON construction or shadowing", () => {
  const projPath = "crates/jose/src/jwe/validate_ephemeral_key.PublicEphemeralJwk.rs";
  const projSource = "// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited\n//\n" +
    "// SPDX-License-Identifier: MIT OR Apache-2.0\n\n" +
    "// Derived from the protobuf contract. Change the schema and regenerate.\n\n" +
    "#[derive(serde::Serialize)]\npub(super) struct PublicEphemeralJwk<'a> { pub(super) kty: &'a str }\n";
  const caller = "crates/jose/src/jwe/encrypt/ec_keys.rs";
  const validCaller = `use crate::jwe::validate_ephemeral_key::PublicEphemeralJwk;
use crate::JsonValue;

pub(super) fn to_epk(kty: &str) -> Result<JsonValue, ()> {
    serde_json::to_value(PublicEphemeralJwk { kty }).map_err(|_| ())
}
`;
  const files = fixture(projPath, projSource);
  files.set(caller, validCaller);
  assert.deepEqual(diagnostics(files), []);

  for (const [label, mutated] of [
    ["arbitrary json! macro", validCaller + 'fn bad() { let _ = serde_json::json!({"kty": "EC"}); }\n'],
    ["JsonValue constructor", validCaller + "fn bad() -> JsonValue { JsonValue::Null }\n"],
    ["serde_json::from_str", validCaller + "fn bad(s: &str) { let _ = serde_json::from_str::<()>(s); }\n"],
    ["unverified struct", validCaller.replace("PublicEphemeralJwk { kty }", "OtherStruct { kty }")],
    ["local shadowing struct", "struct PublicEphemeralJwk<'a> { kty: &'a str }\n" + validCaller],
    ["missing import", validCaller.replace("use crate::jwe::validate_ephemeral_key::PublicEphemeralJwk;\n", "")],
  ]) {
    const changed = new Map(files);
    changed.set(caller, mutated);
    assert.ok(diagnostics(changed).length > 0, label);
  }
});

test("native errors require a total generated match to the same schema reasons", () => {
  const files = nativeFixture();
  const path = "crates/jose/src/jwe/error.rs";
  const map = "crates/jose/src/map_failure.rs";
  const lib = "crates/jose/src/lib.rs";
  const banner = source.slice(0, source.indexOf("pub enum"));
  files.set("crates/proto/src/generated/contract_values.rs", banner + "pub const NATIVE_ABI_VERSION: u32 = 1;\n");
  files.set(schema, files.get(schema) + `enum JoseErrorReason {
  // Rust failure: JweError::InvalidHeader
  JOSE_ERROR_REASON_JWE_INVALID_HEADER = 101;
}
`);
  files.set(lib, '#[cfg(any(feature = "native", feature = "wasm"))] mod map_failure;');
  files.set(path, '#[derive(Debug, Error)] #[non_exhaustive] pub enum JweError { #[error("invalid")] InvalidHeader, }');
  files.set(map, banner + `pub(crate) const fn jwe(error: &JweError) -> JoseWireError {
    match error { JweError::InvalidHeader => JoseWireError::primitive_internal(JoseErrorReason::JOSE_ERROR_REASON_JWE_INVALID_HEADER), }
  }`);
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [target, from, to] of [
    [map, "primitive_internal", "provider_internal"],
    [map, "JWE_INVALID_HEADER", "OTHER"],
    [map, "JweError::InvalidHeader", "_"],
    [schema, "InvalidHeader", "Other"],
    [lib, "native", "test"],
    [path, "InvalidHeader,", "InvalidHeader(String),"],
    [path, "InvalidHeader,", 'InvalidHeader, #[error("extra")] Extra,'],
    [path, "pub enum", "#[cfg(test)] pub enum"],
  ]) {
    const changed = new Map(files);
    changed.set(target, files.get(target).replace(from, to));
    assert.ok(nativeDiagnostics(changed).length, to);
  }
});

test("provider output remains protected on every failed validation", () => {
  const files = nativeFixture();
  const key = "crates/jose/src/jwe/encrypt/key_management.rs";
  files.set("crates/proto/src/generated/contract_values.rs", source.slice(0, source.indexOf("pub enum")) +
    "pub const NATIVE_ABI_VERSION: u32 = 1;\n");
  files.set(schema, files.get(schema) + `
    // Rust adapter: jwe/encrypt.rs#encrypt_compact_jwe_bytes
    // Rust adapter: jwe/encrypt.rs#encrypt_compact_jwe_json
    JoseJweEncryptWithProviderRequest jwe_encrypt_with_provider = 3011;
// Rust capability: jwe/encrypt/key_management.rs#JweContentEncryptionKeyEncryptor
// Rust capability: jwe/encrypt/key_management.rs#PreparedJweEncryptionKey
message JoseJweEncryptWithProviderRequest {
  JoseJweEncryptRequest parameters = 1;
  optional uint64 provider_handle = 2;
}
`);
  files.set(key, `pub trait JweContentEncryptionKeyEncryptor {
    fn prepare_content_encryption_key(&mut self, request: &CompactJweEncryptRequest<'_>,)
      -> Result<PreparedJweEncryptionKey, JweError>;
  }`);
  files.set(key, files.get(key) + `
  pub struct PreparedJweEncryptionKey {
    pub(super) alg: JweKeyManagementAlgorithm, pub(super) cek: Zeroizing<Vec<u8>>,
    pub(super) encrypted_key: Zeroizing<Vec<u8>>, pub(super) epk: Option<JsonValue>,
  }
  impl Drop for PreparedJweEncryptionKey {
    fn drop(&mut self) {
      if let Some(epk) = self.epk.take() { crate::zeroize_json::zeroize_json_value(epk); }
    }
  }
  impl zeroize::ZeroizeOnDrop for PreparedJweEncryptionKey {}
  impl PreparedJweEncryptionKey {
    pub(crate) const fn algorithm(&self) -> JweKeyManagementAlgorithm { self.alg }
    pub(crate) fn ephemeral_curve(&self) -> Option<&str> {
      self.epk.as_ref().and_then(|value| value.get(crate::jwk::member_names::KEY_CRV)).and_then(JsonValue::as_str)
    }
    pub fn new(alg: JweKeyManagementAlgorithm, cek: Zeroizing<Vec<u8>>, encrypted_key: Vec<u8>,
      epk: Option<JsonValue>,) -> Result<Self, JweError> {
      let prepared = Self { alg, cek, encrypted_key: Zeroizing::new(encrypted_key), epk, };
      validate_encrypted_key_segment(alg, prepared.encrypted_key.len())?;
      validate_jwe_header_structure(alg, prepared.epk.is_some(), false, false)?;
      if let Some(epk) = prepared.epk.as_ref() { PublicEphemeralJwk::try_from(epk)?; }
      Ok(prepared)
    }
  }`);
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [from, to] of [
    ["zeroize_json_value(epk)", "forget(epk)"],
    ["cek: Zeroizing<Vec<u8>>", "cek: Vec<u8>"],
    ["PublicEphemeralJwk::try_from(epk)?;", ""],
    ["prepared.encrypted_key.len()", "0"],
    ["prepared.epk.is_some()", "false"],
  ]) {
    const changed = new Map(files);
    changed.set(key, files.get(key).replace(from, to));
    assert.ok(nativeDiagnostics(changed).length, from);
  }
});

test("JWT typed adapters must preserve the validated bytes, policy and wipe owner", () => {
  const files = nativeFixture();
  const strict = "crates/jose/src/jwt/strict_json.rs";
  const verify = "crates/jose/src/jwt/verify.rs";
  const banner = source.slice(0, source.indexOf("pub enum"));
  files.set("crates/proto/src/generated/contract_values.rs", banner + "pub const NATIVE_ABI_VERSION: u32 = 1;\n");
  files.set(schema, files.get(schema) + `
    // Rust adapter: jwt/verify.rs#decode_verify_jwt_with_claims_validation_and_header_validation
    // Rust adapter: jwt/verify.rs#decode_verify_jwt_claims_json_with_claims_validation_and_header_validation
    JoseJwtVerifyRequest jwt_verify = 2003;
`);
  files.set(strict, `use crate::reject_duplicate_json_members::reject_duplicate_json_members as reject_duplicates;
    pub(crate) struct SensitiveJsonValue(JsonValue);
    impl Drop for SensitiveJsonValue { fn drop(&mut self) { zeroize_json_value(self.0.take()); } }
    pub(super) struct UniqueJson<'a>(&'a [u8]);
    impl UniqueJson<'_> { pub(super) const fn bytes(&self) -> &[u8] { self.0 } }
    pub(crate) fn reject_duplicate_object_members(bytes: &[u8]) -> Result<(), JwtError> {
      reject_duplicates(bytes).map_err(|_| JwtError::InvalidClaims)
    }
    pub(crate) fn parse_sensitive_json(bytes: &[u8]) -> Result<SensitiveJsonValue, JwtError> {
      reject_duplicate_object_members(bytes)?; deserialize_unique_json(UniqueJson(bytes))
    }
    pub(super) fn deserialize_unique_json(input: UniqueJson<'_>,) -> Result<SensitiveJsonValue, JwtError> {
      serde_json::from_slice(input.bytes()).map(SensitiveJsonValue).map_err(|_| JwtError::Serialization)
    }
    pub(super) fn serialize_claims_or_header<T: serde::Serialize>(value: &T,)
      -> Result<crate::Zeroizing<Vec<u8>>, JwtError> {
      crate::serialize_bounded::encode(value, super::MAX_COMPACT_JWT_BYTES, JwtError::InputTooLarge, JwtError::Serialization,)
    }`);
  const operation = "decode_verify_jwt_claims_json_with_claims_validation_and_header_validation";
  files.set("crates/jose/src/jwt/verify.adapters.rs", banner +
    "type Verify = fn(&str, &Jwk, &[u8], u64, JwtClaimsValidationPolicy<'_>, &JwtHeaderValidationOptions<'_>,) -> Result<Zeroizing<Vec<u8>>, JwtError>;\nconst _: Verify = self::" + operation + ";\n");
  files.set(verify, `include!("verify.adapters.rs");
    pub fn ${operation}(jwt: &str, jwk: &Jwk, public_key: &[u8], now_unix: u64,
      claims_policy: JwtClaimsValidationPolicy<'_>, header_validation: &JwtHeaderValidationOptions<'_>,)
      -> Result<Zeroizing<Vec<u8>>, JwtError> { verify_claims(jwt, jwk, public_key, now_unix, claims_policy, header_validation) }
    pub fn decode_verify_jwt_with_claims_validation_and_header_validation<C: DeserializeOwned>(
      jwt: &str, jwk: &Jwk, public_key: &[u8], now_unix: u64, claims_policy: JwtClaimsValidationPolicy<'_>,
      header_validation: &JwtHeaderValidationOptions<'_>,) -> Result<C, JwtError> {
      let payload = ${operation}(jwt, jwk, public_key, now_unix, claims_policy, header_validation,)?;
      serde_json::from_slice(&payload).map_err(|_| JwtError::Serialization)
    }`);
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [target, before, after] of [
    [strict, "reject_duplicate_object_members(bytes)?;", ""],
    [strict, "zeroize_json_value", "forget"],
    [strict, "UniqueJson(bytes)", "UniqueJson(other)"],
    [strict, "input.bytes()", "other"],
    [strict, "super::MAX_COMPACT_JWT_BYTES", "usize::MAX"],
    [verify, "now_unix, claims_policy, header_validation,)?", "0, other, header_validation,)?"],
    [verify, "&payload", "jwt.as_bytes()"],
    [schema, "JoseJwtVerifyRequest", "JoseJwtSignRequest"],
  ]) {
    const changed = new Map(files);
    changed.set(target, files.get(target).replace(before, after));
    assert.ok(nativeDiagnostics(changed).length, before);
  }
});

test("a borrowed frame exposes only the exact encoded slices", () => {
  const files = nativeFixture();
  const file = "crates/jose/src/jws/transport/frame.rs";
  const banner = source.slice(0, source.indexOf("pub enum"));
  files.set("crates/proto/src/generated/contract_values.rs", banner + "pub const NATIVE_ABI_VERSION: u32 = 1;\n");
  files.set(schema, files.get(schema) + `// Rust adapter: jws/transport/frame.rs#frame_compact_jws_unauthenticated
// Rust view: jws/transport/frame.rs#UnauthenticatedCompactJwsView
message JoseJwsTransportFrameResult {
  uint64 protected_header_end = 1;
  uint64 payload_end = 2;
  uint64 signature_start = 3;
}
`);
  files.set("crates/jose/src/jws/transport/frame.adapters.rs", banner +
    "type Frame = fn(&str) -> UnauthenticatedCompactJwsView<'_>;\nconst _: Frame = self::frame_compact_jws_unauthenticated;\n");
  files.set(file, `include!("frame.adapters.rs");
    pub fn frame_compact_jws_unauthenticated(value: &str) -> UnauthenticatedCompactJwsView<'_> { split(value) }
    pub struct UnauthenticatedCompactJwsView<'a> {
      protected_header: &'a str, payload: &'a str, signature: &'a str, signing_input: &'a str,
    }
    impl<'a> UnauthenticatedCompactJwsView<'a> {
      fn internal(&self) {}
      #[must_use] pub const fn payload(&self) -> &'a str { self.payload }
    }`);
  assert.deepEqual(nativeDiagnostics(files), []);
  for (const [target, from, to] of [
    [schema, "payload_end", "other"],
    [file, "self.payload", "self.signature"],
    [file, "signature: &'a str", "signature: String"],
    [file, "fn internal", "pub fn internal"],
    [file, "impl<'a>", "#[cfg(test)] impl<'a>"],
  ]) {
    const changed = new Map(files);
    changed.set(target, files.get(target).replace(from, to));
    assert.ok(nativeDiagnostics(changed).length, from);
  }
});

function sdkFixture() {
  const files = nativeFixture();
  const banner = source.slice(0, source.indexOf("pub enum"));
  const generated = [
    "crates/proto/src/generated/contract_values.rs", "packages/swift/Sources/ReallyMeJOSE/Domain.swift",
    "packages/swift/Sources/ReallyMeJOSE/ContractValues.swift", "packages/kotlin/src/main/kotlin/me/really/jose/Domain.kt",
    "packages/kotlin/src/main/kotlin/me/really/jose/ContractValues.kt", "packages/ts/src/sdk-models.ts",
    "packages/ts/src/contract-verification.ts", "packages/ts/src/facade-shapes.ts", "packages/ts/src/proto/contract-values.ts",
  ];
  for (const name of generated) files.set(name, banner + "// " + name + "\n");
  const routes = [
    ["JwsSign", "jws_sign"], ["JwsVerify", "jws_verify"], ["JwtSign", "jwt_sign"], ["JwtVerify", "jwt_verify"],
    ["JwtEncodeUnsigned", "jwt_encode_unsigned"], ["JwtDecodeUnsigned", "jwt_decode_unsigned"],
    ["JweEncrypt", "jwe_encrypt"], ["JweDecrypt", "jwe_decrypt"],
  ];
  const envelope = kind => "message JoseOperation" + kind + " {\n  oneof " + (kind === "Request" ? "operation" : "response") +
    " {\n" + routes.map(([name, key], i) => "    Jose" + name + kind + " " + key + " = " + (1000 + i) + ";").join("\n") +
    "\n  }\n}\n";
  files.set(schema, files.get(schema) + `// Swift capability: Domain.swift#ReallyMeJOSESignatureProvider
// Kotlin capability: Domain.kt#ReallyMeJoseSignatureProvider
// TypeScript capability: sdk-models.ts#ReallyMeJoseSignatureProvider
// TypeScript capability: sdk-models.ts#ReallyMeJoseWasmProvider
// WASM transport: executeOperation = protobuf
// WASM transport: executeOperationJson = protojson
message JoseExternalSignatureInput {
}
message JoseExternalSignatureCompleteRequest {
}
` + envelope("Request") + envelope("Response") + routes.map(([name]) =>
    "message Jose" + name + "Request {\n" + (name === "JwsSign" ?
      "  JoseSignatureAlgorithm algorithm = 1;\n  bytes private_key = 2;\n  bytes payload = 3;" : "  string compact = 1;") +
    "\n}\n").join(""));
  const report = changed => {
    const index = JSON.parse(changed.get(inventory));
    index.inputs = index.inputs.map(([path]) => [path, hash(changed.get(path))]);
    index.outputs = generated.concat([...files.keys()].filter(path => path.includes("/generated_contract/")))
      .sort().map(path => [path, hash(changed.get(path))]);
    changed.set(inventory, JSON.stringify(index, null, 2) + "\n");
    return diagnostics(changed);
  };
  return { files, report };
}

test("mobile adapters bind input ownership, operation selectors and response identity", () => {
  const { files, report } = sdkFixture();
  const swift = "packages/swift/Sources/ReallyMeJOSE/ReallyMeJOSE.swift";
  const kt = "packages/kotlin/src/main/kotlin/me/really/jose/ReallyMeJose.kt";
  files.set(swift, `public struct ReallyMeJOSE: Sendable {
    public func signJWS(algorithm: ReallyMeJOSESignatureAlgorithm, privateKey: [UInt8], payload: [UInt8])
        throws(ReallyMeJOSEError) -> String {
      var operation = ReallyMeProtoJoseJwsSignRequest()
      operation.algorithm = protoSignatureAlgorithm(algorithm)
      operation.privateKey = ReallyMeJOSEMemory.ownedData(privateKey)
      operation.payload = ReallyMeJOSEMemory.ownedData(payload)
      var request = ReallyMeProtoJoseOperationRequest()
      request.operation = .jwsSign(operation)
      var response = try execute(&request)
      guard case .jwsSign(let selected)? = response.response, selected.unknownFields.data.isEmpty
        else { throw ReallyMeJOSEError.malformedProviderResponse }
      switch selected.outcome {
      case .result(let result): return result.compact
      case .error(let error): throw try sdkError(error)
      case nil: throw ReallyMeJOSEError.malformedProviderResponse
      }
    }
  }`);
  files.set(kt, `public object ReallyMeJose {
    @JvmStatic public fun signJws(algorithm: ReallyMeJoseSignatureAlgorithm, privateKey: ByteArray, payload: ByteArray): String =
      withOwned(privateKey, payload) { owned ->
        val operation = JoseJwsSignRequest.newBuilder().setAlgorithm(protoSignatureAlgorithm(algorithm))
          .setPrivateKey(wrap(owned[0])).setPayload(wrap(owned[1])).build()
        execute(JoseOperationRequest.newBuilder().setJwsSign(operation).build()) { response ->
          if (response.responseCase != JoseOperationResponse.ResponseCase.JWS_SIGN) malformed()
          val selected = response.jwsSign
          requireClean(selected)
          when (selected.outcomeCase) {
            JoseJwsSignResponse.OutcomeCase.RESULT -> compact(selected.result)
            JoseJwsSignResponse.OutcomeCase.ERROR -> throw sdkError(selected.error)
            else -> malformed()
          }
        }
      }
  }`);
  assert.deepEqual(report(files), []);
  for (const [target, from, to] of [
    [schema, "Response jws_sign = 1000", "Response jws_sign = 999"],
    [swift, "ownedData(privateKey)", "ownedData(payload)"],
    [swift, "var operation", 'return "bypass"\nvar operation'],
    [swift, "case .jwsSign", "case .jwsVerify"],
    [swift, "public func", "#if false\npublic func"],
    [kt, "owned[0]", "owned[1]"],
    [kt, "privateKey: ByteArray", "privateKey: String"],
    [kt, ".setJwsSign(", ".setJwsVerify("],
    [kt, "requireClean(selected)", "/* requireClean(selected) */"],
    [kt, "public object", "public fun other() {} public object"],
  ]) {
    const changed = new Map(files);
    changed.set(target, files.get(target).replace(from, to));
    assert.ok(report(changed).some(message => message.includes("handwritten public API")), from);
  }
});

test("the WASM byte adapters bind the limit and encoding to the exported method", () => {
  const { files, report } = sdkFixture();
  const boundary = "packages/ts/src/boundary.ts";
  const index = "packages/ts/src/index.ts";
  files.set(index, 'export { executeOperation, executeOperationJson } from "./boundary.js";');
  files.set(boundary, `const execute = (provider: ReallyMeJoseWasmProvider, input: Uint8Array, maximum: number, json: boolean,): Uint8Array => {
    const request = borrowBytes(input);
    if (request.length > maximum) { resourceLimit(); }
    const raw = json ? provider.executeOperationJson(request) : provider.executeOperation(request);
    const result = borrowBytes(raw, ReallyMeJoseSdkErrorCode.PROVIDER_FAILURE);
    ensureIndependentBytes(result, [request]);
    if (result.length === 0 || result.length > MAX_JOSE_RESPONSE_BYTES) {
      result.fill(0);
      throw new ReallyMeJoseError(ReallyMeJoseSdkErrorCode.PROVIDER_FAILURE);
    }
    return result;
  };
  export const executeOperation = (request: Uint8Array): Uint8Array =>
    execute(requireReallyMeJoseWasmProvider(), request, COMPACT_BYTES, false,);
  export const executeOperationJson = (request: Uint8Array): Uint8Array =>
    execute(requireReallyMeJoseWasmProvider(), request, PROTO_JSON_BYTES, true,);`);
  assert.deepEqual(report(files), []);
  for (const [target, from, to] of [
    [boundary, "COMPACT_BYTES", "PROTO_JSON_BYTES"],
    [boundary, "true,", "false,"],
    [boundary, "ensureIndependentBytes(result, [request]);", ""],
    [boundary, "result.fill(0)", "result.fill(1)"],
    [index, "./boundary.js", "./other.js"],
    [index, "executeOperation,", "other,"],
    [schema, "executeOperationJson = protojson", "executeOperationJson = protobuf"],
  ]) {
    const changed = new Map(files);
    changed.set(target, files.get(target).replace(from, to));
    assert.ok(report(changed).some(message => message.includes("handwritten public API")), from);
  }
});
