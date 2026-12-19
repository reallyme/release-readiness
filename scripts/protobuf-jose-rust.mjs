// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";

export function bindJsonReferences(path, tokens, patterns, allow, lex) {
  for (const pattern of patterns) {
    const parts = lex(pattern);
    const offset = parts.findIndex(token => ["JsonValue", "serde_json"].includes(token.value));
    if (offset < 0) continue;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].value !== parts[offset].value ||
          !parts.every((part, j) => tokens[i - offset + j]?.value === part.value)) continue;
      for (const [j, token] of parts.entries()) {
        if (["JsonValue", "serde_json"].includes(token.value)) allow(path, i - offset + j);
      }
    }
  }
}

// Bind only the public tokens of an exact, unconditional Rust item. Private
// ownership guards can be prerequisites without exposing any new surface.
function joseItem(path, pattern, unique, lex, allow) {
  const start = unique(path, pattern);
  if (start === undefined) return false;
  for (const [offset, token] of lex(pattern).entries()) {
    if (["pub", "serde_json", "JsonValue", "Serialize", "Deserialize", "Deserializer", "Serializer"].includes(token.value)) {
      allow(path, start + offset);
    }
  }
  return true;
}

export function preparedKeyOwner(path, unique, lex, allow) {
  const owner = `pub struct PreparedJweEncryptionKey {
    pub(super) alg: JweKeyManagementAlgorithm, pub(super) cek: Zeroizing<Vec<u8>>,
    pub(super) encrypted_key: Zeroizing<Vec<u8>>, pub(super) epk: Option<JsonValue>,
  }`;
  const cleanup = `impl Drop for PreparedJweEncryptionKey {
    fn drop(&mut self) {
      if let Some(epk) = self.epk.take() { crate::zeroize_json::zeroize_json_value(epk); }
    }
  }`;
  const methods = `impl PreparedJweEncryptionKey {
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
  }`;
  return unique(path, cleanup) !== undefined && unique(path, "impl zeroize::ZeroizeOnDrop for PreparedJweEncryptionKey {}") !== undefined &&
    unique(path, owner) !== undefined && joseItem(path, methods, unique, lex, allow) && joseItem(path, owner, unique, lex, allow);
}

// The compiler checks exhaustiveness of the generated match. Independently
// require a bijection between its arms, the schema annotations and the
// native variants. Arbitrary payload types are never error context.
export function bindFailureEnums(source, generated, readText, unique, lex, allow) {
  const base = "crates/jose/src/";
  const mapping = base + "map_failure.rs";
  if (source.includes("/*") || !generated.has(mapping) || unique(base + "lib.rs", '#[cfg(any(feature = "native", feature = "wasm"))] mod map_failure;') === undefined) return;
  const reasons = /^enum JoseErrorReason \{([^{}]*)\}/mu.exec(source)?.[1];
  if (!reasons) return;
  const arms = lex(readText(mapping));
  const positions = new Map();
  for (const [i, token] of arms.entries()) {
    if (arms[i + 1]?.value !== ":" || arms[i + 2]?.value !== ":") continue;
    const key = token.value + "::" + arms[i + 3]?.value;
    if (!positions.has(key)) positions.set(key, []);
    positions.get(key).push(i);
  }
  const identities = new Map();
  for (const [, annotations, reason] of reasons.matchAll(/((?:^  \/\/ Rust failure: [^\n]+\n)+)^  (JOSE_ERROR_REASON_[A-Z0-9_]+) = [1-9]\d*;/gmu)) {
    for (const [, identity] of annotations.matchAll(/Rust failure: (\w+::\w+(?:\(_\))?)\n/gu)) {
      if (identities.has(identity)) return;
      identities.set(identity, reason);
    }
  }
  for (const [file, name] of [
    ["wire", "JoseWireErrorConstructionError"], ["jwe/error", "JweError"], ["jwt/error", "JwtError"],
    ["jwk/error", "JwkThumbprintErrorReason"], ["jws/transport/error", "JwsTransportErrorReason"],
    ["jws/suites/eddsa", "JwsEddsaError"], ["jws/suites/es256", "JwsEs256Error"],
  ]) {
    const path = base + file + ".rs";
    const derive = name === "JwtError" || name === "JweError" ? "Debug, Error" :
      name.endsWith("Reason") ? "Debug, Error, PartialEq, Eq" : "Debug, Clone, Copy, Eq, Error, PartialEq";
    const attributes = "#[derive(" + derive + ")] #[non_exhaustive]";
    const start = unique(path, attributes + " pub enum " + name + " {");
    if (start === undefined) continue;
    const index = start + lex(attributes).length;
    const tokens = lex(readText(path));
    const expected = new Set([...identities.keys()].filter(key => key.startsWith(name + "::")));
    if (!expected.size) continue;
    let cursor = index + 4;
    const eat = text => {
      const pattern = lex(text);
      if (!pattern.every((token, j) => tokens[cursor + j]?.value === token.value)) return false;
      cursor += pattern.length;
      return true;
    };
    while (expected.size && eat("#[error(") && tokens[cursor]?.literal !== undefined) {
      cursor++;
      if (!eat(")]")) break;
      const variant = tokens[cursor++]?.value;
      let identity = name + "::" + variant;
      if (name === "JwtError" && (eat("(JwtTemporalClaim)") || eat("(JwtRegisteredClaim)"))) identity += "(_)";
      if (!eat(",") || !expected.has(identity)) break;
      const reason = identities.get(identity);
      const branch = reason.startsWith("JOSE_ERROR_REASON_PROVIDER_") ? "provider" :
        reason.startsWith("JOSE_ERROR_REASON_BACKEND_") ? "backend" : "primitive";
      const target = name === "JoseWireErrorConstructionError" ? "JoseErrorReason::" + reason :
        "JoseWireError::" + branch + "_internal(JoseErrorReason::" + reason + ")";
      const hits = positions.get(identity.replace("(_)", "")) ?? [];
      if (hits.length !== 1) break;
      const matches = text => lex(text).every((part, j) => arms[hits[0] + j]?.value === part.value);
      const prefix = identity + " => ";
      if (![target, target.replace(/\)$/u, ",)")].some(value =>
        matches(prefix + value + ",") || matches(prefix + "{ " + value + " }"))) break;
      expected.delete(identity);
    }
    if (!expected.size && eat("}")) allow(path, index);
  }
}

// The contract transports caller-owned JSON as bytes. A typed adapter may
// serialize a caller value through the bounded writer, or deserialize the
// same bytes returned by the corresponding validated operation.
export function bindJoseClaims(source, generated, readText, unique, lex, allow) {
  if (source.includes("/*")) return;
  const base = "crates/jose/src/";
  const path = file => base + file + ".rs";
  const bind = (file, pattern) => joseItem(path(file), pattern, unique, lex, allow);
  const has = (file, pattern) => unique(path(file), pattern) !== undefined;
  const included = (file, view) => generated.has(path(file + "." + view)) &&
    has(file, 'include!("' + posix.basename(file) + "." + view + '.rs");');
  const annotated = (file, view) => source.split("\n").includes("// Rust view: " + file + ".rs#" + view);
  const date = "jwt/datatype/numeric_date";
  if (annotated(date, "NumericDate") && included(date, "NumericDate") &&
      readText(path(date + ".NumericDate")).includes("\npub struct NumericDate(pub i64);\n")) {
    bind(date, `impl NumericDate {
      #[must_use] pub const fn new(seconds: i64) -> Self { Self(seconds) }
      #[must_use] pub const fn as_i64(&self) -> i64 { self.0 }
    }`);
  }
  const any = "jwt/claims/any";
  if (annotated(any, "AnyClaims") && included(any, "AnyClaims") &&
      readText(path(any + ".AnyClaims")).includes("\npub struct AnyClaims(pub BTreeMap<String, JsonValue>);\n") &&
      has(any, `impl Drop for AnyClaims { fn drop(&mut self) {
        for (mut key, value) in core::mem::take(&mut self.0) { key.zeroize(); zeroize_json_value(value); }
      } }`) && has(any, "impl zeroize::ZeroizeOnDrop for AnyClaims {}")) {
    bind(any, "use crate::JsonValue;");
    bind("lib", '#[cfg(any(feature = "native", feature = "wasm"))] pub use serde_json::Value as JsonValue;');
    bind(any, `impl AnyClaims {
      #[must_use] pub fn get(&self, key: &str) -> Option<&JsonValue> { self.0.get(key) }
      pub fn insert(&mut self, mut key: String, value: JsonValue) {
        if let Some(existing) = self.0.get_mut(&key) {
          key.zeroize(); zeroize_json_value(core::mem::replace(existing, value)); return;
        }
        self.0.insert(key, value);
      }
    }`);
  }
  const audience = "jwt/claims/deserialize_audience";
  if (included(audience, "AudienceWire") && included("jwt/claims/registered", "RegisteredClaims")) {
    bind(audience, "use serde::{Deserialize, Deserializer, Serialize, Serializer};");
    bind(audience, `pub(super) fn deserialize_audience<'de, D>(deserializer: D,) -> Result<Option<Vec<StringOrURI>>, D::Error>
      where D: Deserializer<'de>, {
        let wire = Option::<AudienceWire>::deserialize(deserializer)?;
        Ok(match wire { Some(AudienceWire::Single(audience)) => Some(vec![audience]),
          Some(AudienceWire::Multiple(audiences)) => Some(audiences), None => None, })
      }`);
    bind(audience, `pub(super) fn serialize_audience<S>(audiences: &Option<Vec<StringOrURI>>, serializer: S,)
      -> Result<S::Ok, S::Error> where S: Serializer, {
        match audiences.as_deref() { Some([audience]) => audience.serialize(serializer),
          Some(audiences) => audiences.serialize(serializer), None => serializer.serialize_none(), }
      }`);
    bind("operation_contract/jwt/execute", `pub(crate) fn parse_registered_claims(claims_json: &[u8],)
      -> Result<crate::jwt::RegisteredClaims, JwtError> {
      if claims_json.iter().copied().find(|byte| !byte.is_ascii_whitespace()) != Some(b'{') {
        return Err(JwtError::InvalidClaims);
      }
      crate::jwt::reject_duplicate_object_members(claims_json)?;
      serde_json::from_slice(claims_json).map_err(|_| JwtError::Serialization)
    }`);
  }
  const header = "jwe/validate_header";
  if (included(header, "RawCompactJweProtectedHeader") && included(header, "reader") &&
      included(header, "CompactJweProtectedHeader")) {
    bind(header, "use serde_json::Map;");
    bind(header, `impl<'de> Deserialize<'de> for CompactJweProtectedHeader {
      fn deserialize<D>(deserializer: D) -> Result<Self, D::Error> where D: serde::Deserializer<'de>, {
        let raw = RawCompactJweProtectedHeader::deserialize(deserializer)?;
        Self::try_from(raw).map_err(serde::de::Error::custom)
      }
    }`);
  }
  if (included("jws/encode_x509_protected_header", "X509ProtectedHeader")) {
    bind("jws/encode_x509_protected_header", "use serde::Serialize;");
  }
  if (generated.has(path("jwk/borrow_contract_members")) && included("jwk/thumbprint_sha256", "JwkThumbprintMembers")) {
    bind("jwk/borrow_json_members", "use serde_json::{Map, Value};");
    const writer = "jwk/encode_required_members";
    bind(writer, "use serde::Serialize;");
    bind(writer, `pub(super) fn encode_fields(canonical: &impl Serialize, fields: &[&str],)
      -> Result<Zeroizing<Vec<u8>>, JwkThumbprintErrorReason> {
      for value in fields {
        if value.is_empty() { return Err(JwkThumbprintErrorReason::MissingMember); }
        if value.len() > MAX_JWK_THUMBPRINT_MEMBER_BYTES { return Err(JwkThumbprintErrorReason::MemberTooLarge); }
      }
      let mut counter = CountBytes::default();
      serde_json::to_writer(&mut counter, canonical).map_err(|_| JwkThumbprintErrorReason::LengthOverflow)?;
      encode_measured(canonical, counter.0)
    }`);
    bind(writer, `fn encode_measured(canonical: &impl Serialize, measured: usize,)
      -> Result<Zeroizing<Vec<u8>>, JwkThumbprintErrorReason> {
      let mut bytes = Zeroizing::new(Vec::new());
      bytes.try_reserve_exact(measured).map_err(|_| JwkThumbprintErrorReason::Allocation)?;
      bytes.resize(measured, 0);
      let mut remaining = bytes.as_mut_slice();
      serde_json::to_writer(&mut remaining, canonical).map_err(|_| JwkThumbprintErrorReason::Serialization)?;
      if !remaining.is_empty() { return Err(JwkThumbprintErrorReason::Serialization); }
      Ok(bytes)
    }`);
  }
  const strict = "jwt/strict_json";
  const parse = `pub(crate) fn parse_sensitive_json(bytes: &[u8]) -> Result<SensitiveJsonValue, JwtError> {
    reject_duplicate_object_members(bytes)?; deserialize_unique_json(UniqueJson(bytes))
  }`;
  if (!has(strict, parse) || !has(strict, "pub(super) struct UniqueJson<'a>(&'a [u8]);") ||
      !has(strict, "impl UniqueJson<'_> { pub(super) const fn bytes(&self) -> &[u8] { self.0 } }") ||
      !has(strict, "impl Drop for SensitiveJsonValue { fn drop(&mut self) { zeroize_json_value(self.0.take()); } }") ||
      !has(strict, "use crate::reject_duplicate_json_members::reject_duplicate_json_members as reject_duplicates;") ||
      !has(strict, "pub(crate) fn reject_duplicate_object_members(bytes: &[u8]) -> Result<(), JwtError> { reject_duplicates(bytes).map_err(|_| JwtError::InvalidClaims) }")) return;
  bind(strict, "use serde_json::Value as JsonValue;");
  bind(strict, "pub(crate) struct SensitiveJsonValue(JsonValue);");
  bind(strict, `impl SensitiveJsonValue {
    pub(crate) fn as_object_mut(&mut self) -> Option<&mut serde_json::Map<String, JsonValue>> { self.0.as_object_mut() }
    #[cfg(kani)] pub(super) fn from_parsed_model(value: JsonValue) -> Self { Self(value) }
  }`);
  bind(strict, "impl core::ops::Deref for SensitiveJsonValue { type Target = JsonValue; fn deref(&self) -> &Self::Target { &self.0 } }");
  bind(strict, `pub(super) fn deserialize_unique_json(input: UniqueJson<'_>,) -> Result<SensitiveJsonValue, JwtError> {
    serde_json::from_slice(input.bytes()).map(SensitiveJsonValue).map_err(|_| JwtError::Serialization)
  }`);
  bind("jwt/error", "impl From<serde_json::Error> for JwtError { fn from(_: serde_json::Error) -> Self { JwtError::Serialization } }");
  const jwk = "operation_contract/protobuf/jwt_jwk";
  if (has(jwk, "use crate::jwt::strict_json::parse_sensitive_json;") && bind(jwk, "use serde_json::Value as JsonValue;")) {
    bindJsonReferences(path(jwk), lex(readText(path(jwk))), [
      ": &mut serde_json::Map<String, JsonValue>,", ": &JsonValue,",
      "Some(JsonValue::String(value)) => Ok(Some(WipeString(core::mem::take(value)))),",
    ], allow, lex);
  }
  if (has("jwt/verify", '#[cfg(kani)] #[path = "verify_proofs.rs"] mod proofs;') &&
      has("jwt/verify_proofs", '#[path = "verify_claims_proofs.rs"] mod claims;') &&
      bind("jwt/verify_claims_proofs", "use serde_json::{Map, Value};")) {
    bindJsonReferences(path("jwt/verify_claims_proofs"), lex(readText(path("jwt/verify_claims_proofs"))),
      ["#[kani::stub(serde_json::Map::get, lookup_claim)]"], allow, lex);
  }
  if (!bind(strict, `pub(super) fn serialize_claims_or_header<T: serde::Serialize>(value: &T,)
    -> Result<crate::Zeroizing<Vec<u8>>, JwtError> {
    crate::serialize_bounded::encode(value, super::MAX_COMPACT_JWT_BYTES, JwtError::InputTooLarge, JwtError::Serialization,)
  }`)) return;
  bindJwtAdapters(source, bind, included);
}

function bindJwtAdapters(source, bind, included) {
  const routes = new Map();
  for (const [, comments, request] of source.matchAll(/((?:^    \/\/ Rust adapter: [^\n]+\n)+)^    (JoseJwt\w+Request) \w+ = \d+;/gmu)) {
    for (const line of comments.trimEnd().split("\n")) routes.set(line.slice("    // Rust adapter: ".length), request);
  }
  function fn(file, request, name, signature) {
    if (routes.get("jwt/" + file + ".rs#" + name) === "JoseJwt" + request + "Request") {
      bind("jwt/" + file, "pub fn " + name + signature);
    }
  }
  fn("unsigned", "EncodeUnsigned", "encode_unsigned_jwt", `<Claims: Serialize>(claims: &Claims) -> Result<String, JwtError> {
    let claims_json = super::strict_json::serialize_claims_or_header(claims)?;
    crate::operation_contract::jwt::encode_unsigned_jwt(&claims_json)
  }`);
  fn("unsigned", "DecodeUnsigned", "decode_unsigned_jwt", `<Claims: DeserializeOwned>(jwt: &str) -> Result<Claims, JwtError> {
    let payload_bytes = crate::operation_contract::jwt::decode_unsigned_jwt(jwt)?;
    serde_json::from_slice(&payload_bytes).map_err(|_| JwtError::InvalidJwtFormat)
  }`);
  for (const provider of [false, true]) {
    const request = provider ? "SignWithProvider" : "Sign";
    const key = provider ? "signer" : "private_key";
    const arg = key + (provider ? ": &dyn Signer" : ": &[u8]");
    const name = "encode_signed_jwt" + (provider ? "_with_signer" : "");
    const options = name + (provider ? "_and" : "_with") + "_header_options";
    const prefix = "<C: Serialize>(claims: &C, jwk: &Jwk, " + arg + ",";
    if (routes.get("jwt/sign.rs#" + name) === "JoseJwt" + request + "Request") bind("jwt/sign", "use serde::Serialize;");
    fn("sign", request, name, prefix + ") -> Result<String, JwtError> { " + options +
      "(claims, jwk, " + key + ", &JwtHeaderEncodeOptions::jwt()" + (provider ? "," : "") + ") }");
    fn("sign", request, options, prefix + "header_options: &JwtHeaderEncodeOptions,) -> Result<String, JwtError> { " +
      "let payload_json = super::strict_json::serialize_claims_or_header(claims)?; crate::operation_contract::jwt::sign_jwt" +
      (provider ? "_with_signer" : "") + "(&payload_json, jwk, " + key + ", header_options) }");
  }
  if (!included("jwt/verify", "adapters")) return;
  for (const policy of [false, true]) {
    const mode = policy ? "with_claims_validation" : "signature_only";
    const explicit = mode + (policy ? "_and" : "_with") + "_header_validation";
    const args = "jwt, jwk, public_key," + (policy ? "now_unix, claims_policy," : "");
    const prefix = "<C: DeserializeOwned>(jwt: &str, jwk: &Jwk, public_key: &[u8]," +
      (policy ? "now_unix: u64, claims_policy: JwtClaimsValidationPolicy<'_>," : "");
    fn("verify", "Verify", "decode_verify_jwt_" + mode, prefix + ") -> Result<C, JwtError> { decode_verify_jwt_" +
      explicit + "(" + args + "&JwtHeaderValidationOptions::standard_jwt(),) }");
    fn("verify", "Verify", "decode_verify_jwt_" + explicit, prefix +
      "header_validation: &JwtHeaderValidationOptions<'_>,) -> Result<C, JwtError> { let payload = decode_verify_jwt_claims_json_" +
      explicit + "(" + args + "header_validation,)?; serde_json::from_slice(&payload).map_err(|_| JwtError::Serialization) }");
  }
}

// Borrowed frame members must expose slices of the original compact input.
// Keep the splitter private and verify each public getter independently.
export function bindJoseRuntime(source, generated, readText, unique, lex, allow) {
  if (source.includes("/*")) return;
  const root = "crates/jose/src/";
  const path = file => root + file + ".rs";
  const has = (file, pattern) => unique(path(file), pattern) !== undefined;
  const bind = (file, pattern) => joseItem(path(file), pattern, unique, lex, allow);
  const lines = new Set(source.split("\n"));
  const adapter = (file, name) => lines.has("// Rust adapter: " + file + ".rs#" + name);
  const proof = file => generated.has(path(file + ".adapters")) &&
    has(file, 'include!("' + posix.basename(file) + '.adapters.rs");');
  const frame = "jws/transport/frame";
  if (proof(frame) && source.includes(`// Rust view: jws/transport/frame.rs#UnauthenticatedCompactJwsView
message JoseJwsTransportFrameResult {
  uint64 protected_header_end = 1;
  uint64 payload_end = 2;
  uint64 signature_start = 3;
}`)) {
    const fields = ["protected_header", "payload", "signature", "signing_input"];
    const name = "UnauthenticatedCompactJwsView<'a>";
    const declaration = "pub struct " + name + " { " + fields.map(field => field + ": &'a str,").join(" ") + " }";
    const header = "impl<'a> " + name + " {";
    const start = unique(path(frame), header);
    if (start !== undefined && bind(frame, declaration)) {
      const tokens = lex(readText(path(frame)));
      let depth = 1;
      for (let i = start + lex(header).length; i < tokens.length && depth; i++) {
        if (tokens[i].value === "{") depth++;
        if (tokens[i].value === "}") depth--;
        if (depth !== 1 || tokens[i].value !== "#" || tokens[i - 1].value !== "}") continue;
        const field = tokens[i + 7]?.value;
        if (fields.includes(field) && lex("#[must_use] pub const fn " + field + "(&self) -> &'a str { self." + field + " }")
          .every((token, j) => tokens[i + j]?.value === token.value)) allow(path(frame), i + 4);
      }
    }
  }
  const provider = "jws/provider";
  if (proof(provider)) {
    if (adapter(provider, "sign_compact_jws_with_provider")) {
      bind(provider, `pub fn sign_compact_jws_with_provider<E: From<JoseWireError>>(
        request: &JoseJwsSignWithProviderRequest,
        signer: impl FnOnce(JoseExternalJwsAlgorithm, &[u8]) -> Result<Zeroizing<Vec<u8>>, E>,
      ) -> Result<JoseCompactResult, E> {
        let prepared = prepare_compact_jws(request)?;
        let signature = signer(prepared.algorithm(), prepared.signing_input())?;
        prepared.complete(&signature).map_err(E::from)
      }`);
    }
    if (adapter(provider, "verify_compact_jws_with_provider") && bind(provider,
      `pub fn verify_compact_jws_with_provider<E: From<JoseWireError>, T>(
        request: &JoseJwsVerifyWithProviderRequest,
        verifier: impl FnOnce(JoseExternalJwsAlgorithm, &[u8], &JoseInspectedCompactJws) -> Result<T, E>,
      ) -> Result<(JoseVerifyResult, T), E> {
        let input = request.input.as_option().ok_or_else(invalid_compact)?;
        let mut parsed = inspect_compact_jws(input)?;
        let algorithm = validate_header(&parsed.protected_header_json, request.allow_embedded_jwk)?;
        if required_width(algorithm).is_some_and(|width| parsed.signature.len() != width) {
          return Err(primitive(Reason::JwsBadRawSignature).into());
        }
        let signing_input_len = usize::try_from(parsed.signing_input_len).map_err(|_| length_overflow())?;
        let signing_input = input.compact.as_str().as_bytes().get(..signing_input_len).ok_or_else(invalid_compact)?;
        let outcome = verifier(algorithm.into(), signing_input, &parsed)?;
        let authenticated = JoseVerifyResult::default()
          .with_protected_header_json(core::mem::take(&mut parsed.protected_header_json))
          .with_payload(core::mem::take(&mut parsed.payload));
        Ok((authenticated, outcome))
      }`)) {
      bindJsonReferences(path(provider), lex(readText(path(provider))), [
        ".get(HEADER_ALG).and_then(serde_json::Value::as_str)", ".get(KEY_KTY).and_then(serde_json::Value::as_str)",
      ], allow, lex);
    }
  }
  const wire = "wire";
  const check = ["Primitive", "Provider", "Backend"].map(branch =>
    "JoseWireErrorBranch::" + branch + " => matches!(assigned, Some(JoseErrorBranch::" + branch + ")),").join(" ");
  if (lines.has("// Rust view: wire.rs#JoseWireError") && generated.has(path("map_failure")) &&
      has(wire, `const fn reason_is_valid_for_branch(branch: JoseWireErrorBranch, reason: JoseErrorReason) -> bool {
        use reallyme_jose_proto::generated::contract_values::error_branch;
        use reallyme_jose_proto::generated::proto::reallyme::jose::v1::JoseErrorBranch;
        let assigned = error_branch(reason); match branch { ${check} }
      }`) && bind(wire, `#[derive(Debug, Clone, Copy, Eq, Error, PartialEq)] #[error("JOSE wire boundary error")]
        pub struct JoseWireError { branch: JoseWireErrorBranch, reason: JoseErrorReason, }`)) {
    bind(wire, `impl JoseWireError {
      #[must_use] pub const fn branch(self) -> JoseWireErrorBranch { self.branch }
      #[must_use] pub const fn reason(self) -> JoseErrorReason { self.reason }
      pub const fn try_new(branch: JoseWireErrorBranch, reason: JoseErrorReason,)
        -> Result<Self, JoseWireErrorConstructionError> {
        if !reason_is_valid_for_branch(branch, reason) { return Err(JoseWireErrorConstructionError::BranchReasonMismatch); }
        Ok(Self { branch, reason })
      }`);
    if (lines.has("// Rust view: wire.rs#JoseWireResult")) bind(wire, "pub type JoseWireResult<T> = Result<T, JoseWireError>;");
  }
  const response = "wire/operation_response";
  if (!proof(response) || !lines.has("message JoseOperationRequest {")) return;
  const providers = "operation_contract/providers";
  if (lines.has("// Rust capability: operation_contract/providers.rs#OperationProviders") &&
      has(providers, "const fn unavailable() -> JoseWireError { JoseWireError::provider_internal(JoseErrorReason::ProviderUnavailable) }")) {
    const defaults = [
      "signer(&self, _handle: NonZeroU64) -> JoseWireResult<&dyn Signer>",
      "sign_compact_jws(&self, _handle: NonZeroU64, _algorithm: JoseExternalJwsAlgorithm, _signing_input: &[u8],) -> JoseWireResult<Zeroizing<Vec<u8>>>",
      "verify_compact_jws(&self, _handle: NonZeroU64, _algorithm: JoseExternalJwsAlgorithm, _signing_input: &[u8], _input: &JoseInspectedCompactJws,) -> JoseWireResult<()>",
      "jwe_encryptor(&mut self, _handle: NonZeroU64,) -> JoseWireResult<&mut dyn JweContentEncryptionKeyEncryptor>",
      "jwe_resolver(&self, _handle: NonZeroU64,) -> JoseWireResult<&dyn JweContentEncryptionKeyResolver>",
    ];
    if (bind(providers, "pub trait OperationProviders { " + defaults.map(method =>
      "fn " + method + " { Err(unavailable()) }").join(" ") + " }") &&
        lines.has("// Rust capability: operation_contract/providers.rs#BuiltinProviders") &&
        has(providers, "impl OperationProviders for BuiltinProviders {}")) bind(providers, "pub struct BuiltinProviders;");
  }
  function execute(name, signature) {
    if (adapter(response, name)) bind(response, "#[must_use] pub fn " + name + "<R: SecureRandom + ?Sized>" + signature);
  }
  execute("execute_operation_request", `(request: JoseOperationRequest, rng: &mut R,) -> JoseOperationResponse {
    execute_operation_request_with_providers(request, rng, &mut BuiltinProviders)
  }`);
  execute("execute_operation_request_with_providers", `(mut request: JoseOperationRequest, rng: &mut R,
    providers: &mut dyn OperationProviders,) -> JoseOperationResponse {
    if let Err(error) = validate_request_policy::validate_request_limit(&request) { return boundary_response(error); }
    let Some(mut operation) = request.operation.take() else {
      return boundary_response(JoseWireError::primitive_internal(JoseErrorReason::JOSE_ERROR_REASON_COMMON_MISSING_OPERATION,));
    };
    match &mut operation {`);
  for (const [suffix, input, codec] of [["", "request_bytes", "protobuf"], ["_json", "request_json", "json"]]) {
    execute("execute_operation" + suffix + "_v1", `(${input}: &[u8], rng: &mut R,) -> Zeroizing<Vec<u8>> {
      let response = match decode_${codec}(${input}) {
        Ok(request) => execute_operation_request(request, rng), Err(error) => boundary_response(error),
      };
      encode_response_or_error(response)
    }`);
  }
}
