// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { matcher } from "./codec-framing.mjs";

// This trait implementation enforces access control. It discards the
// serializer and cannot inspect the view or produce a serialized value.
function guardedViewRefusal(tokens, lex) {
  const { find, atRoot } = matcher(tokens, lex);
  const refusal = (trailingComma) => `impl<V> serde::Serialize for GuardedOwnedView<V> {
    fn serialize<S: serde::Serializer>(&self, _: S) -> Result<S::Ok, S::Error> {
      Err(serde::ser::Error::custom(crate::error_types::CryptoError::PROVIDER_ACCESS_DENIED${trailingComma}))
    }
  }`;
  const item = find(refusal(",")) ?? find(refusal(""));
  // Reject attached attributes, including procedural macros and cfg gates.
  if (!item || (item.start > 0 && ![";", "}"].includes(tokens[item.start - 1].value))) return;

  const allowed = new Set();
  let importing = false;
  for (let i = 0; i < tokens.length; i++) {
    const { value } = tokens[i];
    if (i >= item.start && i < item.end) {
      if (value === "Serialize" || value === "Serializer") allowed.add(i);
      continue;
    }
    // A module-level macro, include or import can shadow the prelude's Err
    // even after the impl. Follow grouped imports, but ignore local scopes.
    if (!importing && !atRoot(i)) continue;
    if (value === "!" || (value === "#" && tokens[i + 2]?.value !== "cfg")) return;
    if (value === "use") importing = true;
    if (value === ";") importing = false;
    if (importing && value === "*") return;
    if (!["Err", "Result", "serde"].includes(value)) continue;
    if (importing || ["as", "crate", "fn", "mod", "struct", "type", "enum", "const", "static", "mut", "trait", "union"]
      .includes(tokens[i - 1]?.value)) return;
  }
  return allowed;
}

// A framing guard may count bytes and depth, but interpreting named fields
// or rejecting fractional/exponent syntax changes the ProtoJSON contract.
function checkWireGuard(tokens, fields, rejectAt) {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== "b") continue;
    const { literal, quote } = tokens[i + 1] ?? {};
    if (quote === '"' && fields.has(literal.replaceAll("_", "").toLowerCase())) {
      rejectAt(tokens[i].line, "handwritten ProtoJSON field mapping");
    }
    if (quote !== "'" || ![".", "e", "E"].includes(literal)) continue;
    const arm = tokens.slice(i + 2, i + 12).map(({ value }) => value).join(" ");
    if (/^(?:if \w+ )?= > (?:\{ )?return Err \(/u.test(arm)) {
      rejectAt(tokens[i].line, "handwritten ProtoJSON number rule");
    }
  }
}

function cryptoBytesJsonPolicy(tokens, lex) {
  const { find, body, ordered, atRoot } = matcher(tokens, lex);
  if (!find("use buffa::json_helpers::ProtoBytesJson;") ||
      !find("use super::{PrivateBytes, SecretBytes};") ||
      !find("use crate::error_types::CryptoError;") ||
      !find("use zeroize::Zeroizing;")) return [];
  // Reject conditional attributes or prelude shadowing at module root.
  let importing = false;
  for (let i = 0; i < tokens.length; i++) {
    const { value } = tokens[i];
    if (!importing && !atRoot(i)) continue;
    if (value === "#") return [];
    if (value === "use") importing = true;
    if (value === ";") importing = false;
    if (importing && value === "*") return [];
    if (["Err", "Result"].includes(value) &&
        (importing || ["as", "crate", "fn", "mod", "struct", "type", "enum", "const", "static", "mut", "trait", "union"]
          .includes(tokens[i - 1]?.value))) return [];
    if (value === "serde" &&
        !(importing && tokens[i - 1]?.value === "use" && tokens[i + 1]?.value === ":") &&
        (importing || ["as", "crate", "fn", "mod", "struct", "type", "enum", "const", "static", "mut", "trait", "union"]
          .includes(tokens[i - 1]?.value))) return [];
  }
  const privImpl = body(find("impl ProtoBytesJson for PrivateBytes {"));
  const privWrite = find(`fn serialize_json<S: serde::Serializer>(
    _value: &[u8],
    _serializer: S,
  ) -> Result<S::Ok, S::Error> {
    Err(S::Error::custom(CryptoError::PROVIDER_ACCESS_DENIED))
  }`, privImpl);
  const privRead = find(`fn deserialize_json<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
  ) -> Result<Self, D::Error> {
    deserialize_bytes(deserializer).map(Self)
  }`, privImpl);

  const secretImpl = body(find("impl ProtoBytesJson for SecretBytes {"));
  const secretWriteHeader = find(`fn serialize_json<S: serde::Serializer>(
    value: &[u8],
    serializer: S,
  ) -> Result<S::Ok, S::Error> {`, secretImpl);
  const secretWriteBody = body(secretWriteHeader);
  const secretWriteOk = secretWriteBody && ordered(
    secretWriteBody,
    "let mut encoded = Zeroizing::new(Vec::new());",
    "try_reserve_exact(capacity)",
    "STANDARD.encode_slice(value, &mut encoded)",
    "serializer.serialize_str(text)",
  );
  const secretRead = find(`fn deserialize_json<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
  ) -> Result<Self, D::Error> {
    deserialize_bytes(deserializer).map(Self)
  }`, secretImpl);

  const secretSerializeCall = secretWriteBody && find("serializer.serialize_str(text)", secretWriteBody, false);
  if (!privWrite || !privRead || !secretWriteOk || !secretSerializeCall || !secretRead) return [];
  return [
    privWrite,
    privRead,
    secretWriteHeader,
    secretSerializeCall,
    secretRead,
  ];
}

function cryptoTextJsonPolicy(tokens, lex) {
  const { find, body } = matcher(tokens, lex);
  const impl = body(find("impl buffa::json_helpers::ProtoStringJson for SecretString {"));
  if (!impl) return [];
  const write = find("fn serialize_json<S: serde::Serializer>(value: &str, serializer: S) -> Result<S::Ok, S::Error> { serializer.serialize_str(value) }", impl);
  const readHeader = find("fn deserialize_json<'de, D: serde::Deserializer<'de>>(deserializer: D,) -> Result<Self, D::Error> {", impl);
  const readBody = body(readHeader);
  const visitor = body(find("impl<'de> Visitor<'de> for TextVisitor {", readBody));
  const dispatch = find("deserializer.deserialize_any(TextVisitor)", readBody);
  if (!write || !readBody || !find("type Value = SecretString;", visitor) || dispatch?.end !== readBody.end) return [];
  return [write, readHeader, dispatch];
}

function cryptoDeserializeSensitive(tokens, lex) {
  const { find, body, ordered } = matcher(tokens, lex);
  if (!find("use buffa::json_helpers::bytes;") ||
      !find("use zeroize::{Zeroize, Zeroizing};") ||
      !find("use crate::error_types::CryptoError;")) return [];
  const deserializeFn = find("pub(crate) fn deserialize_bytes<'de, D: Deserializer<'de>>(deserializer: D,) -> Result<Zeroizing<Vec<u8>>, D::Error> { deserializer.deserialize_any(BytesVisitor) }");
  if (!deserializeFn) return [];
  for (let i = 0; i < deserializeFn.end; i++) {
    if (tokens[i].value === "#" && tokens[i + 1]?.value === "[" &&
        ["cfg", "cfg_attr"].includes(tokens[i + 2]?.value)) return [];
  }
  const decodeInto = body(find("fn decode_into(value: &str, output: &mut [u8]) -> Result<usize, CryptoError> {"));
  const decodeBytes = body(find("fn decode_bytes(value: &str) -> Result<Zeroizing<Vec<u8>>, CryptoError> {"));
  const visitor = body(find("impl<'de> Visitor<'de> for BytesVisitor {"));
  if (!ordered(decodeInto, "bytes::decode_into::<InvalidEncoding>(value, output)", "output.zeroize()", "CryptoError::PRIMITIVE_INVALID_ENCODING") ||
      !ordered(decodeBytes, "let mut output = Zeroizing::new(Vec::new());", "try_reserve_exact(capacity)",
        "decode_into(value, output.as_mut_slice())?", "output.get_mut(length..)", ".zeroize()", "output.truncate(length);") ||
      !find("type Value = Zeroizing<Vec<u8>>;", visitor) ||
      !ordered(visitor, "let value = Zeroizing::new(value);", "decode_bytes(value.as_str())") ||
      !ordered(visitor, "fn visit_byte_buf<E: SerdeError>(self, value: Vec<u8>) -> Result<Self::Value, E> {", "let _value = Zeroizing::new(value);")) return [];
  const ranges = [
    find("use serde::Deserializer;"),
    find("fn visit_some<D: Deserializer<'de>>(self, _value: D) -> Result<Self::Value, D::Error> {", visitor),
    find("fn visit_newtype_struct<D: Deserializer<'de>>(self, _value: D,) -> Result<Self::Value, D::Error> {", visitor),
    deserializeFn,
  ];
  return ranges.every(Boolean) ? ranges : [];
}

function cryptoJwkDeserialize(tokens, lex) {
  const { find, body, ordered } = matcher(tokens, lex);
  if (!find("use buffa::json_helpers::ProtoStringJson;") ||
      !find("use crate::CryptoError;")) return [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value === "#" && tokens[i + 1]?.value === "[" &&
        ["cfg", "cfg_attr"].includes(tokens[i + 2]?.value)) return [];
  }
  const textImpl = find("impl<'de> Deserialize<'de> for Text { fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> { SecretString::deserialize_json(deserializer).map(Self) } }");
  const jwkVisitor = body(find("impl<'de> Visitor<'de> for JwkVisitor {"));
  const visitMap = body(find("fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<PublicJwkJsonFields, M::Error> {", jwkVisitor));
  const nextKeyImpl = body(find("impl<'de> serde::de::DeserializeSeed<'de> for NextKey {"));
  const nextKeyFn = find("fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {", nextKeyImpl);
  const nextKeyBody = body(nextKeyFn);
  const keysImplHeader = find("impl<'de> Deserialize<'de> for Keys {");
  const keysImplBody = body(keysImplHeader);
  const keysFn = find("fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {", keysImplBody);
  const keysBody = body(keysFn);
  const nextKeyDispatch = find("deserializer.deserialize_map(JwkVisitor { expected: None })", nextKeyBody, false);
  const keysDispatch = find("deserializer.deserialize_any(KeyVisitor)", keysBody, false);
  if (!textImpl ||
      !find("type Value = PublicJwkJsonFields;", jwkVisitor) ||
      !find("reject_scalar_values!();", jwkVisitor) ||
      !ordered(visitMap,
        "while let Some(Text(name)) = map.next_key::<Text>()? {",
        "if super::is_private_member(&name) { return Err(M::Error::custom(CryptoError::PRIMITIVE_INVALID_PARAMETER)); }",
        "record_member::<M::Error>(&mut seen, name)?;",
        "map.next_value::<Option<Text>>()") ||
      !find("type Value = PublicJwkJsonFields;", nextKeyImpl) ||
      !nextKeyDispatch || !keysDispatch ||
      !ordered(nextKeyBody,
        "checked_add(1)",
        "super::Jwks::check_count(next).map_err(D::Error::custom)?;",
        "deserializer.deserialize_map(JwkVisitor { expected: None })") ||
      !ordered(keysBody,
        "type Value = PublicJwksJsonFields;",
        "reject_scalar_values!();",
        "sequence.next_element_seed(NextKey { count: fields.keys.len(), })?")) return [];
  const ranges = [
    find("Deserialize, Deserializer,", undefined, false),
    textImpl,
    nextKeyFn,
    nextKeyDispatch,
    keysImplHeader,
    keysFn,
    keysDispatch,
  ];
  return ranges.every(Boolean) ? ranges : [];
}

// SecretBox owns the complete allocation, including spare capacity. Only
// expose immutable borrows and transfers into another wiping owner.
function secretBoxOwner(path, tokens, contract, lex) {
  const bytes = path === "crates/proto/src/secret_bytes.rs";
  if (!bytes && path !== "crates/proto/src/secret_string.rs") return undefined;
  const kind = bytes ? "Bytes" : "String";
  const owner = "Secret" + kind;
  const policy = contract.codec?.customPolicies.get(owner);
  if (policy?.ownerType !== "crate::" + owner || policy.scalar !== kind.toLowerCase()) return undefined;
  const { find, body } = matcher(tokens, lex);
  const type = bytes ? "Vec<u8>" : "String";
  const borrow = bytes ? "as_slice(&self) -> &[u8]" : "as_str(&self) -> &str";
  const structure = find("pub struct " + owner + "(SecretBox<" + type + ">);");
  const methods = body(find("impl " + owner + " {"));
  const access = find("pub fn " + borrow + " { self.0.expose_secret() }", methods);
  const take = find("pub fn into_zeroizing(mut self) -> Zeroizing<" + type + "> {" +
    " Zeroizing::new(core::mem::take(self.0.expose_secret_mut())) }", methods);
  if (!structure || !access || !take ||
      !find("use secrecy::{ExposeSecret, ExposeSecretMut, SecretBox};") ||
      !find("use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};") ||
      !find("impl Zeroize for " + owner + " { fn zeroize(&mut self) { self.0.zeroize(); } }") ||
      !find("impl ZeroizeOnDrop for " + owner + " {}")) return undefined;
  const attribute = lex("#[must_use]");
  if (tokens.some(({ value }, i) => value === "#" && !attribute.every((part, offset) =>
    tokens[i + offset]?.value === part.value))) return undefined;
  const implementation = body(find("impl buffa::json_helpers::Proto" + kind + "Json for " + owner + " {"));
  const write = bytes
    ? "bytes: &[u8], serializer: S,) -> Result<S::Ok, S::Error> { crate::secret_json_bytes::serialize(bytes, serializer) }"
    : "text: &str, serializer: S) -> Result<S::Ok, S::Error> { serializer.serialize_str(text) }";
  const serialize = find("fn serialize_json<S: serde::Serializer>(" + write, implementation);
  const deserialize = find("fn deserialize_json<'de, D: serde::Deserializer<'de>>(deserializer: D,) -> Result<Self, D::Error> {" +
    " crate::secret_json_" + kind.toLowerCase() + "::deserialize(deserializer) }", implementation);
  if (!serialize || !deserialize) return undefined;
  return { bindings: [structure, access, take], primitives: [serialize, deserialize] };
}

// Do not grant a whole visitor a JSON exemption. Match its bounded storage
// operations, then release just the Serde signature and scalar dispatch.
function secretVisitor(path, tokens, contract, lex) {
  const bytes = path.endsWith("/secret_json_bytes.rs");
  const owner = bytes ? "SecretBytes" : "SecretString";
  if (contract.codec?.customPolicies.get(owner)?.ownerType !== "crate::" + owner) return [];
  const { find, body, ordered } = matcher(tokens, lex);
  const read = find("pub(crate) fn deserialize<'de, D: serde::Deserializer<'de>>(deserializer: D,) -> Result<" + owner + ", D::Error> {");
  const reader = body(read);
  const name = bytes ? "Bytes" : "Text";
  const visitor = body(find("impl Visitor<'_> for " + name + " {", reader));
  const dispatch = find("deserializer.deserialize_any(" + name + ")", reader);
  if (!reader || !find("use zeroize::Zeroizing;") || !find("type Value = " + owner + ";", visitor) ||
      dispatch?.end !== reader.end || tokens.some(token => token.value === "cfg" || token.value === "cfg_attr")) return [];
  const borrowed = body(find("fn visit_str<E: Error>(self, value: &str) -> Result<Self::Value, E> {", visitor));
  const owned = body(find("fn visit_string<E: Error>(self, value: String) -> Result<Self::Value, E> {", visitor));
  if (!bytes) {
    if (!ordered(borrowed, "crate::guarded_decode::copy_with_limit(value.as_bytes(), crate::secret_json_bytes::MAX_JSON_FIELD_BYTES,)",
      "crate::guarded_decode::text(bytes)") ||
        !ordered(owned, "let mut owner = Zeroizing::new(value);", "if owner.len() > crate::secret_json_bytes::MAX_JSON_FIELD_BYTES { return Err(",
          "Ok(core::mem::take(&mut *owner).into())")) return [];
    return [read, dispatch];
  }
  const write = find("pub(crate) fn serialize<S: serde::Serializer>(bytes: &[u8], serializer: S,) -> Result<S::Ok, S::Error> {");
  const writer = body(write);
  const emit = find("serializer.serialize_str(output)", writer);
  if (!writer || emit?.end !== writer.end ||
      !ordered(owned, "let encoded = Zeroizing::new(value);", "self.visit_str(&encoded)") ||
      !ordered(borrowed, "if value.len() > MAX_JSON_FIELD_BYTES { return Err(",
        "let mut decoded = Zeroizing::new(Vec::new());", "decoded.try_reserve_exact(value.len())",
        "decoded.resize(value.len(), 0);", "engine.decode_slice(value, &mut decoded)", "decoded.truncate(length);",
        "Ok(core::mem::take(&mut *decoded).into())") ||
      !ordered(writer, "base64::encoded_len(bytes.len(), true)", "let mut encoded = Zeroizing::new(Vec::new());",
        "encoded.try_reserve_exact(length)", "encoded.resize(length, 0);", "STANDARD.encode_slice(bytes, &mut encoded)",
        "encoded.get(..count)", "core::str::from_utf8(output)")) return [];
  return [read, dispatch, write, emit];
}

function coseAdmission({ find }) {
  const read = find(String.raw`pub(crate) fn decode_json(bytes: &[u8]) -> CoseWireResult<CoseOperationRequest> {
    if bytes.len() > MAX_COSE_PROTO_JSON_BYTES {
      return Err(CoseWireError::primitive_internal(CoseErrorReason::CommonResourceLimitExceeded,));
    }
    if bytes.contains(&b'\\') {
      return Err(CoseWireError::primitive_internal(CoseErrorReason::CommonMalformedJson,));
    }
    let message = serde_json::from_slice::<CoseOperationRequest>(bytes)
      .map_err(|_| CoseWireError::primitive_internal(CoseErrorReason::CommonMalformedJson))?;
    admit_operation(message)
  }`);
  const budget = find(`pub(crate) fn admit_operation(request: CoseOperationRequest,) -> CoseWireResult<CoseOperationRequest> {
    let maximum = u32::try_from(MAX_COSE_PROTO_MESSAGE_BYTES)
      .map_err(|_| CoseWireError::backend_internal(CoseErrorReason::BackendInternal))?;
    match request.try_encoded_len() {
      Ok(length) if length <= maximum => Ok(request),
      _ => Err(CoseWireError::primitive_internal(CoseErrorReason::CommonResourceLimitExceeded,)),
    }
  }`);
  return budget && read ? [read] : [];
}

export {
  guardedViewRefusal,
  checkWireGuard,
  secretBoxOwner,
  secretVisitor,
  coseAdmission,
  cryptoBytesJsonPolicy,
  cryptoTextJsonPolicy,
  cryptoDeserializeSensitive,
  cryptoJwkDeserialize,
};
