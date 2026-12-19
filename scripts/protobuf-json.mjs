// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { buffaGeneratorVersion, buffaRuntimeMatches } from "./protobuf-buffa.mjs";

const decodePath = "crates/codec/src/json/decode.rs";
const owners = new Map([
  ["crates/proto/src/guarded/json_bytes.rs", "Bytes"],
  ["crates/proto/src/guarded/json_string.rs", "String"],
]);
const messages = ["CodecJsonDecodeRequest", "CodecJsonDecodeResult", "CodecJsonLimits", "CodecJsonValue"];
const output = "crates/proto/src/generated/buffa/reallyme.codec.v1.codec.rs";
const outputDir = "crates/proto/src/generated/buffa/";

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

// Recognize the reviewed inline Cargo dependency form only. The Rust import
// name is shared with an unrelated package and cannot identify the runtime.
function dependency(manifest, section) {
  let active = false;
  for (const line of manifest.split(/\r?\n/u)) {
    const text = line.trim();
    if (text.startsWith("[")) active = text === section;
    if (active && /^buffa\s*=/u.test(text)) return text;
  }
  return "";
}

export function codecEvidence(files, readText) {
  if (!files.has("buf.gen.yaml") || !files.has("Cargo.toml")) return undefined;
  const runtime = dependency(readText("Cargo.toml"), "[workspace.dependencies]");
  const codecRuntime = /^buffa\s*=\s*\{\s*package\s*=\s*"reallyme-buffa",\s*version\s*=\s*"([=^]\d+\.\d+\.\d+)",\s*features\s*=\s*\["json",\s*"zeroize"\]\s*\}$/u.exec(runtime)?.[1];
  const bareRuntime = /^buffa\s*=\s*\{\s*package\s*=\s*"reallyme-buffa",\s*version\s*=\s*"([=^]\d+\.\d+\.\d+)",\s*default-features\s*=\s*false\s*\}$/u.exec(runtime)?.[1];
  const requirement = codecRuntime ?? bareRuntime;
  if (!requirement) return undefined;
  const usesRuntime = (path) => files.has(path) &&
    /^buffa\s*=\s*\{\s*workspace\s*=\s*true(?:,\s*optional\s*=\s*true)?\s*\}$/u.test(
      dependency(readText(path), "[dependencies]"));
  if (!usesRuntime("crates/proto/Cargo.toml")) return undefined;
  if (!codecRuntime) {
    const protoManifest = readText("crates/proto/Cargo.toml");
    if (!protoManifest.includes('"buffa/json"') || !protoManifest.includes('"buffa/zeroize"')) return undefined;
  }

  const lines = readText("buf.gen.yaml").split(/\r?\n/u);
  const start = lines.indexOf("  - local: protoc-gen-reallyme-buffa");
  if (start < 0) return undefined;
  const plugin = new Set();
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (!line.startsWith("    ")) break;
    plugin.add(line);
  }
  const hasZeroize = plugin.has("      - zeroize=true") ||
    [...plugin].some((line) => /^      - zeroize_in=\.[\w.]+$/u.test(line));
  if (!plugin.has("    out: crates/proto/src/generated/buffa") || !plugin.has("    opt:") ||
      !plugin.has("      - json=true") || !hasZeroize) return undefined;

  const configuredCustom = new Map();
  for (const line of plugin) {
    const match = /^      - (bytes|string)_type_custom_in=\.[\w.]+=([A-Za-z_][\w:]*)$/u.exec(line);
    if (!match) continue;
    const [, scalar, ownerType] = match;
    if (!plugin.has("      - json_policy_type=" + ownerType)) continue;
    const typeName = ownerType.split("::").at(-1);
    configuredCustom.set(ownerType, { scalar, ownerType, typeName });
  }

  const evidence = {
    output,
    outputDir,
    framing: false,
    coseRequest: false,
    policies: new Set(),
    customPolicies: new Map(),
    index(source, path = output) {
      if (!buffaRuntimeMatches(requirement, buffaGeneratorVersion(source))) return;
      if (path === outputDir + "reallyme.cose.v1.cose.rs" &&
          source.includes("\n// source: reallyme/cose/v1/cose.proto\n") &&
          plugin.has("      - deny_unknown_json_fields=true") &&
          plugin.has("      - deny_view_json=.reallyme.cose.v1") &&
          plugin.has("      - zeroize_in=.reallyme.cose.v1") &&
          source.includes("\nimpl ::buffa::Message for CoseOperationRequest {") &&
          source.includes("\nimpl<'de> ::serde::Deserialize<'de> for CoseOperationRequest {") &&
          source.includes("\nimpl ::buffa::sensitive::ZeroizeOnDrop for CoseOperationRequest {}")) {
        evidence.coseRequest = true;
      }
      if (path === output && /^\/\/ source: reallyme\/codec\/v1\/codec\.proto$/mu.test(source.slice(0, 1024))) {
        evidence.framing = usesRuntime("crates/codec/Cargo.toml") &&
          messages.every((name) => source.includes("\nimpl ::buffa::Message for " + name + " {"));
        for (const kind of owners.values()) {
          const scalar = kind.toLowerCase();
          const owner = "crate::guarded::Secret" + kind;
          if (plugin.has("      - " + scalar + "_type_custom_in=.reallyme.codec.v1=" + owner) &&
              plugin.has("      - json_policy_type=" + owner) &&
              source.includes("__requires_wipe_owner::<" + owner + ">();") &&
              source.includes("::buffa::json_helpers::" + scalar + "_policy::deserialize(d)")) {
            evidence.policies.add(kind);
          }
        }
      }
      for (const { scalar, ownerType, typeName } of configuredCustom.values()) {
        if (evidence.customPolicies.has(typeName)) continue;
        const fieldPattern = new RegExp(
          "\\bpub\\s+[a-z_]\\w*\\s*:\\s*(?:::core::option::Option<|::buffa::alloc::vec::Vec<)?" + escapeRegExp(ownerType) + "\\b",
          "u",
        );
        const policyPattern = new RegExp(
          "::buffa::json_helpers::(?:opt_)?" + scalar + "_policy::deserialize\\(d\\)",
          "u",
        );
        if (source.includes("__requires_wipe_owner::<" + ownerType + ">();") &&
            fieldPattern.test(source) &&
            policyPattern.test(source)) {
          evidence.customPolicies.set(typeName, { scalar, ownerType });
        }
      }
    },
  };
  return evidence;
}

// Match Rust tokens, never comments or quoted source. A sequence must occur
// once within its enclosing item. Only the matched codec tokens are released.
function matcher(tokens, lex) {
  const ends = new Map();
  const stack = [];
  const depths = [];
  for (let i = 0; i < tokens.length; i++) {
    depths.push(stack.length);
    if (["{", "(", "["].includes(tokens[i].value)) stack.push(i);
    if (["}", ")", "]"].includes(tokens[i].value)) ends.set(stack.pop(), i);
  }
  const root = { start: 0, end: tokens.length, depth: 0 };
  function find(code, scope = root, direct = true) {
    if (!scope) return null;
    const pattern = lex(code);
    let match = null;
    for (let i = scope.start; i + pattern.length <= scope.end; i++) {
      if (direct && depths[i] !== scope.depth) continue;
      if (!pattern.every(({ value, literal }, j) =>
        tokens[i + j].value === value && tokens[i + j].literal === literal)) continue;
      if (match) return null;
      match = { start: i, end: i + pattern.length };
    }
    return match;
  }
  function body(header) {
    if (!header) return null;
    const end = ends.get(header.end - 1);
    return end === undefined ? null : { start: header.end, end, depth: depths[header.end - 1] + 1 };
  }
  function ordered(scope, ...patterns) {
    let cursor = scope?.start;
    for (const code of patterns) {
      const item = find(code, scope, false);
      if (!item || item.start < cursor) return false;
      cursor = item.end;
    }
    return true;
  }
  return { find, body, ordered, atRoot: (index) => depths[index] === 0 };
}

function rawValueFraming({ find, body, ordered }) {
  const decode = body(find("fn decode(input: &[u8], limits: Option<&Limits>) -> Result<DecodeResult, JsonError> {"));
  const parse = body(find("fn parse(raw: &RawValue, budget: &mut Budget, depth: usize) -> Result<Value, JsonError> {"));
  const visitor = body(find("impl<'de> Visitor<'de> for ObjectVisitor<'_> {"));
  const map = body(find("fn visit_map<A: MapAccess<'de>>(self, mut input: A) -> Result<Kind, A::Error> {", visitor));
  const borrow = "let raw: &RawValue = serde_json::from_slice(input).map_err(|_| invalid_json())?;";
  const parser = "let mut parser = serde_json::Deserializer::from_str(text);";
  if (!ordered(decode, "let mut budget = Budget::new(limits)?;", "if input.len() > budget.input { return Err(",
      "budget.scan(input.len())?;", borrow, "let value = parse(raw, &mut budget, 0)?;",
      "Ok(DecodeResult { value: MessageField::some(value), })") ||
      !ordered(parse, "let text = raw.get();", "budget.scan(text.len())?;", "budget.node()?;",
        "string::decode(text, budget)?", "let next = depth.checked_add(1).ok_or_else(overflow)?;",
        "if next > budget.depth { return Err(", parser, "parser.deserialize_seq(ArrayVisitor {",
        "parser.deserialize_map(ObjectVisitor {", "parser.end().map_err(|_| invalid_json())?;") ||
      !ordered(map, "input.next_key::<&RawValue>()?", "let name = string::decode(raw.get(), self.budget)",
        "if member.name == name { return Err(self.budget.reject(JsonError::new(" +
        "R::CODEC_ERROR_REASON_CANONICAL_JSON_DUPLICATE_PROPERTY,", "input.next_value::<&RawValue>()?")) return [];
  return [find("use serde::Deserializer;"), find("use serde_json::value::RawValue;"),
    find(borrow, decode), find(parser, parse, false),
    find("parser.deserialize_seq(ArrayVisitor {", parse, false),
    find("parser.deserialize_map(ObjectVisitor {", parse, false)];
}

// Single-pass streaming O(N) guarded JSON decoding using DeserializeSeed and
// serde_json::Deserializer::from_slice without O(D*N) RawValue re-lexing.
function streamingFraming({ find, body, ordered }) {
  const decode = body(find("fn decode(input: &[u8], limits: Option<&Limits>) -> Result<DecodeResult, JsonError> {"));
  const seed = body(find("impl<'de> DeserializeSeed<'de> for ValueSeed<'_> {"));
  const deserialize = body(find("fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {", seed));
  const visitor = body(find("impl<'de> Visitor<'de> for ValueVisitor<'_> {"));
  const seq = body(find("fn visit_seq<A: SeqAccess<'de>>(self, mut input: A) -> Result<Value, A::Error> {", visitor));
  const map = body(find("fn visit_map<A: MapAccess<'de>>(self, mut input: A) -> Result<Value, A::Error> {", visitor));
  const parser = "let mut parser = serde_json::Deserializer::from_slice(input);";
  if (!ordered(decode, "let mut budget = Budget::new(limits)?;", "if input.len() > budget.input { return Err(",
      "budget.scan(input.len())?;", parser, "ValueSeed",
      "parser.end().map_err(|_| invalid_json())?;",
      "Ok(DecodeResult { value: MessageField::some(value), })") ||
      !ordered(deserialize, "self.budget.node()", "deserializer.deserialize_any(ValueVisitor {") ||
      !ordered(seq, "checked_add(1)", "self.budget.depth", "input.next_element_seed(ValueSeed {") ||
      !ordered(map, "checked_add(1)", "self.budget.depth",
        "R::CODEC_ERROR_REASON_CANONICAL_JSON_DUPLICATE_PROPERTY", "input.next_value_seed(ValueSeed {")) {
    return [];
  }
  const ranges = [
    find("use serde::de::DeserializeSeed;"),
    find("use serde::Deserializer;"),
    find("fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {", seed),
    find(parser, decode, false),
    find("DeserializeSeed::deserialize(", decode, false),
    find("deserializer.deserialize_any(ValueVisitor {", deserialize, false),
    find("input.next_element_seed(ValueSeed {", seq, false),
    find("input.next_value_seed(ValueSeed {", map, false),
  ];
  const nextKeySeed = find("input.next_key_seed(", map, false);
  if (nextKeySeed) ranges.push(nextKeySeed);
  return ranges;
}

function framing(match) {
  const legacy = rawValueFraming(match);
  if (legacy.length > 0) return legacy;
  return streamingFraming(match);
}

function storage({ find, body }, kind) {
  const owner = "Secret" + kind;
  const trait = "Proto" + kind + "Json";
  if (!find("use super::" + owner + ";") || !find("use buffa::json_helpers::" + trait + ";")) return [];
  const implementation = body(find("impl " + trait + " for " + owner + " {"));
  const bytes = kind === "Bytes";
  const argument = bytes ? "value: &[u8], serializer: S," : "text: &str, serializer: S";
  const scalar = bytes ? "serializer.collect_str(&Base64Text(value))" : "serializer.serialize_str(text)";
  const write = find("fn serialize_json<S: serde::Serializer>(" + argument +
    ") -> Result<S::Ok, S::Error> { " + scalar + " }", implementation);
  const read = find("fn deserialize_json<'de, D: serde::Deserializer<'de>>(deserializer: D,) -> Result<Self, D::Error> {",
    implementation);
  const reader = body(read);
  const visitor = body(find("impl<'de> serde::de::Visitor<'de> for Visitor {", reader));
  const dispatch = find("deserializer.deserialize_any(Visitor)", reader);
  if (!write || !reader || !find("type Value = " + owner + ";", visitor) || dispatch?.end !== reader.end) return [];
  return [write, read, dispatch];
}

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

function jsonValueCleanup(tokens, lex) {
  const { find, body, ordered } = matcher(tokens, lex);
  const importZeroize = find("use zeroize::Zeroize;");
  const importJsonValue = find("use crate::JsonValue;");
  const childrenEnum = find("enum Children { Array(std::vec::IntoIter<JsonValue>), Object(serde_json::map::IntoIter), }");
  const childrenImpl = body(find("impl Children {"));
  const wiperHeader = find("pub(crate) fn zeroize_json_value(mut value: JsonValue) {");
  const wiperBody = body(wiperHeader);
  if (!importZeroize || !importJsonValue || !childrenEnum || !childrenImpl || !wiperBody) return [];
  if (!ordered(childrenImpl, "fn next_value(&mut self) -> Option<JsonValue> {", "key.zeroize();") ||
      !ordered(wiperBody,
        "JsonValue::String(mut text) => text.zeroize(),",
        "JsonValue::Array(items) => parents.push(Children::Array(items.into_iter())),",
        "JsonValue::Object(fields) => parents.push(Children::Object(fields.into_iter())),")) return [];
  // Reject conditional compilation or any JSON parsing/serialization in the non-test portion.
  const forbidden = new Set([
    "from_str", "from_slice", "from_reader", "to_string", "to_vec", "to_writer",
    "Serialize", "Deserialize", "Serializer", "Deserializer",
  ]);
  for (let i = 0; i <= wiperBody.end; i++) {
    const value = tokens[i].value;
    if (value === "#" && tokens[i + 1]?.value === "[" && ["cfg", "cfg_attr"].includes(tokens[i + 2]?.value)) return [];
    if (forbidden.has(value) || (value === "json" && tokens[i + 1]?.value === "!")) return [];
  }
  const ranges = [
    importJsonValue,
    childrenEnum,
    find("fn next_value(&mut self) -> Option<JsonValue> {", childrenImpl),
    wiperHeader,
    { start: wiperBody.start, end: wiperBody.end + 1 },
  ];
  // Allow an optional trailing #[cfg(test)] mod tests { ... } block testing the destructor.
  const testMod = find("#[cfg(test)] mod tests {");
  const testBody = body(testMod);
  if (testBody && testBody.start > wiperBody.end) {
    ranges.push({ start: testBody.start, end: testBody.end + 1 });
  }
  return ranges.every(Boolean) ? ranges : [];
}

function joseBoundedSerialize(tokens, lex) {
  const { find, body, ordered } = matcher(tokens, lex);
  const importSecret = find("use reallyme_jose_proto::SecretBytes;");
  const importSerialize = find("use serde::Serialize;");
  const importZeroizing = find("use crate::Zeroizing;");
  const encodeHeader = find("pub(crate) fn encode<T: Serialize, E>(value: &T, limit: usize, too_large: E, invalid: E,) -> Result<Zeroizing<Vec<u8>>, E> {");
  const encodeBody = body(encodeHeader);
  const writeImpl = body(find("impl Write for BoundedOutput {"));
  const writeBody = body(find("fn write(&mut self, chunk: &[u8]) -> io::Result<usize> {", writeImpl));
  if (!importSecret || !importSerialize || !importZeroizing || !encodeBody || !writeBody) return [];
  for (let i = 0; i <= writeImpl.end; i++) {
    if (tokens[i].value === "#" && tokens[i + 1]?.value === "[" &&
        ["cfg", "cfg_attr"].includes(tokens[i + 2]?.value)) return [];
  }
  const toWriter = find("let result = serde_json::to_writer(&mut output, value);", encodeBody, false);
  if (!toWriter ||
      !ordered(encodeBody,
        "let mut output = BoundedOutput { bytes: SecretBytes::default(), limit, failure: None, };",
        "let result = serde_json::to_writer(&mut output, value);",
        "Some(io::ErrorKind::FileTooLarge) => Err(too_large),",
        "output.bytes.into_zeroizing()") ||
      !ordered(writeBody,
        "if let Some(kind) = self.failure { return Err(kind.into()); }",
        "self.bytes.len().checked_add(chunk.len()).is_none_or(|len| len > self.limit)",
        "self.failure = Some(io::ErrorKind::FileTooLarge);",
        "self.bytes.write(chunk)")) return [];
  return [importSerialize, encodeHeader, toWriter];
}

function joseDuplicateMemberGuard(tokens, lex) {
  const { find, body, ordered } = matcher(tokens, lex);
  const importZeroize = find("use zeroize::Zeroize;");
  const importSerde = find("use serde::{Deserialize, Deserializer as _};");
  const rejectHeader = find("pub(crate) fn reject_duplicate_json_members(bytes: &[u8]) -> Result<(), DuplicateJsonMemberError> {");
  const rejectBody = body(rejectHeader);
  const decodeHeader = find("pub(crate) fn decode_unique_json<T: serde::de::DeserializeOwned>(bytes: &[u8],) -> Result<T, DuplicateJsonMemberError> {");
  const decodeBody = body(decodeHeader);
  const dropImpl = find("impl Drop for SensitiveString { fn drop(&mut self) { self.0.zeroize(); } }");
  const sensitiveDe = find("impl<'de> Deserialize<'de> for SensitiveString { fn deserialize<D>(deserializer: D) -> Result<Self, D::Error> where D: serde::Deserializer<'de>, { String::deserialize(deserializer).map(Self) } }");
  const seedImpl = find("impl<'de> DeserializeSeed<'de> for DuplicateRejectingJson { type Value = (); fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error> where D: serde::Deserializer<'de>, { deserializer.deserialize_any(self) } }");
  const visitorImpl = body(find("impl<'de> Visitor<'de> for DuplicateRejectingJson {"));
  const visitString = body(find("fn visit_string<E>(self, mut value: String) -> Result<Self::Value, E> {", visitorImpl));
  const visitSome = find("fn visit_some<D>(self, deserializer: D) -> Result<Self::Value, D::Error> where D: serde::Deserializer<'de>, { deserializer.deserialize_any(DuplicateRejectingJson) }", visitorImpl);
  const visitMap = body(find("fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error> where A: MapAccess<'de>, {", visitorImpl));
  if (!importZeroize || !importSerde || !rejectBody || !decodeBody || !dropImpl ||
      !sensitiveDe || !seedImpl || !visitString || !visitSome || !visitMap) return [];
  for (let i = 0; i <= visitorImpl.end; i++) {
    if (tokens[i].value === "#" && tokens[i + 1]?.value === "[" &&
        ["cfg", "cfg_attr"].includes(tokens[i + 2]?.value)) return [];
  }
  const fromSliceDe = find("let mut deserializer = serde_json::Deserializer::from_slice(bytes);", rejectBody, false);
  const deserializeAny = find("deserializer.deserialize_any(DuplicateRejectingJson)", rejectBody, false);
  const decodeFromSlice = find("serde_json::from_slice(bytes)", decodeBody, false);
  if (!fromSliceDe || !deserializeAny || !decodeFromSlice ||
      !ordered(rejectBody,
        "let mut deserializer = serde_json::Deserializer::from_slice(bytes);",
        "deserializer.deserialize_any(DuplicateRejectingJson)",
        "deserializer.end()") ||
      !ordered(decodeBody,
        "reject_duplicate_json_members(bytes)?;",
        "serde_json::from_slice(bytes)") ||
      !find("value.zeroize();", visitString, false) ||
      !ordered(visitMap,
        "let mut seen = BTreeSet::new();",
        "while let Some(key) = map.next_key::<SensitiveString>()? {",
        "if !seen.insert(key) { return Err(serde::de::Error::custom(DuplicateJsonMemberError)); }",
        "map.next_value_seed(DuplicateRejectingJson)?;")) return [];
  const ranges = [importSerde, fromSliceDe, deserializeAny, decodeFromSlice, sensitiveDe, seedImpl, visitSome];
  const testMod = find("#[cfg(test)] mod tests {");
  const testBody = body(testMod);
  if (testBody && testBody.start > visitorImpl.end) {
    ranges.push({ start: testBody.start, end: testBody.end + 1 });
  }
  return ranges;
}

function verifiedProjectionJsonValue(tokens, projections) {
  if (!projections?.size) return [];
  const projectionTypes = new Set();
  for (const projPath of projections) {
    const match = /\.([A-Z]\w+)\.rs$/u.exec(projPath);
    if (match) projectionTypes.add(match[1]);
  }
  if (projectionTypes.size === 0) return [];
  // Only recognize files that serialize a verified generated projection struct
  // via `serde_json::to_value(VerifiedProjection { ... })` and never construct
  // arbitrary JsonValue objects, maps, or json! macros.
  const ranges = [];
  const usedTypes = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i].value;
    if (value === "json" && tokens[i + 1]?.value === "!") return [];
    if (value === "JsonValue" && tokens[i + 1]?.value === ":" && tokens[i + 2]?.value === ":") return [];
    if (value === "serde_json") {
      if (tokens[i + 1]?.value === ":" && tokens[i + 2]?.value === ":" &&
          tokens[i + 3]?.value === "to_value" && tokens[i + 4]?.value === "(" &&
          projectionTypes.has(tokens[i + 5]?.value) && tokens[i + 6]?.value === "{") {
        usedTypes.add(tokens[i + 5].value);
        ranges.push({ start: i, end: i + 1 });
      } else {
        return [];
      }
    }
  }
  if (usedTypes.size === 0) return [];
  for (const typeName of usedTypes) {
    let imported = false;
    for (let i = 0; i < tokens.length; i++) {
      const value = tokens[i].value;
      if ((value === "struct" || value === "enum" || value === "type") && tokens[i + 1]?.value === typeName) {
        return [];
      }
      if (value === "use") {
        for (let j = i + 1; j < tokens.length && tokens[j].value !== ";"; j++) {
          if (tokens[j].value === typeName) imported = true;
        }
      }
    }
    if (!imported) return [];
  }
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value === "JsonValue") ranges.push({ start: i, end: i + 1 });
  }
  return ranges;
}

function verifiedProjectionSerdeImports(path, tokens, projections, lex) {
  if (!projections?.size) return [];
  const dir = posix.dirname(path);
  let hasVerifiedInclude = false;
  let depth = 0;
  let hasCfg = false;
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i].value;
    if (depth === 0 && value === "#" && tokens[i + 1]?.value === "[") {
      let cursor = i + 2;
      let bDepth = 1;
      while (cursor < tokens.length && bDepth > 0) {
        if (tokens[cursor].value === "[") bDepth++;
        else if (tokens[cursor].value === "]") bDepth--;
        cursor++;
      }
      if (["cfg", "cfg_attr"].includes(tokens[i + 2]?.value)) hasCfg = true;
      i = cursor - 1;
      continue;
    }
    if (depth === 0 && value === "include" && tokens[i + 1]?.value === "!" &&
        tokens[i + 2]?.value === "(" && tokens[i + 3]?.quote === '"' &&
        tokens[i + 4]?.value === ")" && tokens[i + 5]?.value === ";") {
      const relative = tokens[i + 3].literal;
      if (!hasCfg && relative.endsWith(".reader.rs") && projections.has(posix.join(dir, relative))) {
        hasVerifiedInclude = true;
      }
      hasCfg = false;
    }
    if (depth === 0 && (value === ";" || value === "}")) hasCfg = false;
    if (["{", "(", "["].includes(value)) depth++;
    else if (["}", ")", "]"].includes(value)) depth--;
    if (depth < 0) return [];
  }
  if (!hasVerifiedInclude) return [];
  const { find } = matcher(tokens, lex);
  const ranges = [
    find("use serde::Deserialize;"),
    find("use serde::Serialize;"),
    find("use serde::{Deserialize, Serialize};"),
    find("use serde::{Serialize, Deserialize};"),
  ].filter(Boolean);
  return ranges;
}

export function codecPrimitives(path, tokens, contract, lex, rejectAt) {
  if (path === "crates/proto/src/guarded_view.rs") return guardedViewRefusal(tokens, lex);
  if (path === "crates/proto/src/wire.rs") checkWireGuard(tokens, contract.fieldsByName, rejectAt);
  const kind = owners.get(path);
  let ranges;
  const secretBox = secretBoxOwner(path, tokens, contract, lex);
  if (secretBox) {
    ranges = secretBox.primitives;
  } else if (path === "crates/jose/src/zeroize_json.rs") {
    ranges = jsonValueCleanup(tokens, lex);
  } else if (path === "crates/jose/src/serialize_bounded.rs") {
    ranges = joseBoundedSerialize(tokens, lex);
  } else if (path === "crates/jose/src/reject_duplicate_json_members.rs") {
    ranges = joseDuplicateMemberGuard(tokens, lex);
  } else if (path === "crates/proto/src/secret_json_bytes.rs" || path === "crates/proto/src/secret_json_string.rs") {
    ranges = secretVisitor(path, tokens, contract, lex);
  } else if (path === "crates/cose/src/wire.rs" && contract.codec?.coseRequest &&
      contract.names.has("coseoperationrequest") && contract.codec.customPolicies.has("SecretBytes") &&
      contract.codec.customPolicies.has("SecretString")) {
    ranges = coseAdmission(matcher(tokens, lex));
  } else if (kind) {
    if (!contract.codec?.policies.has(kind)) return undefined;
    ranges = storage(matcher(tokens, lex), kind);
  } else if (path === "crates/proto/src/guarded/json.rs") {
    if (!contract.codec?.customPolicies?.has("PrivateBytes") ||
        !contract.codec?.customPolicies?.has("SecretBytes")) return undefined;
    ranges = cryptoBytesJsonPolicy(tokens, lex);
  } else if (path === "crates/proto/src/guarded/text.rs") {
    if (!contract.codec?.customPolicies?.has("SecretString")) return undefined;
    ranges = cryptoTextJsonPolicy(tokens, lex);
  } else if (path === "crates/proto/src/deserialize_sensitive.rs") {
    if (!contract.codec?.customPolicies?.has("PrivateBytes") ||
        !contract.codec?.customPolicies?.has("SecretBytes")) return undefined;
    ranges = cryptoDeserializeSensitive(tokens, lex);
  } else if (path === "crates/jwk/src/jwk/deserialize.rs") {
    if (!contract.codec?.customPolicies?.has("SecretString") ||
        !contract.names.has("publicjwkjsonfields") ||
        !contract.names.has("publicjwksjsonfields")) return undefined;
    ranges = cryptoJwkDeserialize(tokens, lex);
  } else if (path === decodePath && contract.codec?.framing &&
      messages.every((name) => contract.names.has(name.toLowerCase()))) {
    ranges = framing(matcher(tokens, lex));
  } else {
    const projectionImports = verifiedProjectionSerdeImports(path, tokens, contract.projections, lex);
    const projectionJson = verifiedProjectionJsonValue(tokens, contract.projections);
    ranges = [...projectionImports, ...projectionJson];
    if (ranges.length === 0) return undefined;
  }
  const allowed = new Set();
  for (const range of ranges) {
    if (!range) return undefined;
    for (let i = range.start; i < range.end; i++) {
      allowed.add(i);
    }
  }
  // Importing Serde also makes trait calls available elsewhere in the file.
  // Only the scalar dispatch and the bounded visitors/seed may use them.
  for (let i = 0; i < tokens.length; i++) {
    if (!allowed.has(i) && tokens[i - 1]?.value === "." && /^(?:de)?serialize(?:_|$)/u.test(tokens[i].value)) {
      rejectAt(tokens[i].line, "handwritten JSON codec");
    }
  }
  return allowed;
}

function cryptoStorageBindings(path, tokens, contract, lex, bindings) {
  const custom = contract.codec?.customPolicies;
  if (!custom?.size) return;
  if (path === "crates/proto/src/guarded/bytes.rs" &&
      custom.get("SecretBytes")?.scalar === "bytes" &&
      custom.get("PrivateBytes")?.scalar === "bytes") {
    const allowedAttrs = ["#[derive(Default)]", "#[must_use]"].map(lex);
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].value !== "#") continue;
      const isDocAttr = tokens[i + 1]?.value === "[" && tokens[i + 2]?.value === "doc" &&
        tokens[i + 3]?.value === "=" && tokens[i + 4]?.value === "$doc" &&
        tokens[i + 5]?.value === "]";
      if (!isDocAttr && !allowedAttrs.some((pattern) =>
        pattern.every(({ value }, offset) => tokens[i + offset]?.value === value))) return;
    }
    const { find, body } = matcher(tokens, lex);
    const dep = find("use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};");
    if (!dep) return;
    let importing = false;
    for (let i = 0; i < tokens.length; i++) {
      const name = tokens[i].value;
      const previous = tokens[i - 1]?.value;
      if (name === "use") importing = true;
      if (name === ";") importing = false;
      if (importing && name === "*") return;
      if (name === "Drop" && previous !== "impl") return;
      if (name === "zeroize" && i !== dep.start + 1 && previous !== "." && previous !== "fn") return;
    }
    const macroBody = body(find("macro_rules! byte_owner {"));
    if (!macroBody) return;
    const structure = find("pub struct $name(pub(super) Zeroizing<Vec<u8>>);", macroBody, false);
    const implementation = body(find("impl $name {", macroBody, false));
    if (!structure || !implementation ||
        !find("impl Zeroize for $name { fn zeroize(&mut self) { self.clear(); } }", macroBody, false) ||
        !find("impl ZeroizeOnDrop for $name {}", macroBody, false) ||
        !find("impl ProtoBytes for $name {", macroBody, false) ||
        !find("byte_owner!(SecretBytes,", undefined, true) ||
        !find("byte_owner!(PrivateBytes,", undefined, true)) return;
    bindings.add(structure.start);
    const methods = [
      "pub fn as_slice(&self) -> &[u8] { self.0.as_slice() }",
      "pub fn as_mut_slice(&mut self) -> &mut [u8] { self.0.as_mut_slice() }",
      "pub fn try_from_slice(value: &[u8]) -> Result<Self, CryptoError> {",
      "pub fn try_reserve_exact(&mut self, additional: usize) -> Result<(), CryptoError> {",
      "pub fn extend_from_slice(&mut self, value: &[u8]) -> Result<(), CryptoError> {",
      "pub fn resize(&mut self, length: usize, value: u8) -> Result<(), CryptoError> {",
      "pub fn push(&mut self, value: u8) -> Result<(), CryptoError> {",
      "pub fn clear(&mut self) { self.0.zeroize(); }",
      "pub fn into_zeroizing(self) -> Zeroizing<Vec<u8>> { self.0 }",
    ];
    for (const method of methods) {
      const item = find(method, implementation);
      if (item) bindings.add(item.start);
    }
    return;
  }
  if (path === "crates/proto/src/guarded/text.rs" && custom.get("SecretString")?.scalar === "string") {
    const allowedAttrs = ["#[derive(Default)]", "#[must_use]"].map(lex);
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].value === "#" && !allowedAttrs.some((pattern) =>
        pattern.every(({ value }, offset) => tokens[i + offset]?.value === value))) return;
    }
    const { find, body } = matcher(tokens, lex);
    const dep = find("use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};");
    if (!dep) return;
    let importing = false;
    for (let i = 0; i < tokens.length; i++) {
      const name = tokens[i].value;
      const previous = tokens[i - 1]?.value;
      if (name === "use") importing = true;
      if (name === ";") importing = false;
      if (importing && name === "*") return;
      if (name === "Drop" && previous !== "impl") return;
      if (name === "zeroize" && i !== dep.start + 1 && previous !== "." && previous !== "fn" && tokens[i + 1]?.value !== ":") return;
    }
    const structure = find("pub struct SecretString(Zeroizing<String>);");
    const implementation = body(find("impl SecretString {"));
    if (!structure || !implementation ||
        !find("impl Zeroize for SecretString { fn zeroize(&mut self) { self.0.zeroize(); } }") ||
        !find("impl ZeroizeOnDrop for SecretString {}") ||
        !find("impl ProtoString for SecretString {")) return;
    bindings.add(structure.start);
    const asStr = find("pub fn as_str(&self) -> &str { self.0.as_str() }", implementation);
    if (asStr) bindings.add(asStr.start);
  }
}

function guardedViewBindings(tokens, lex, bindings) {
  if (!guardedViewRefusal(tokens, lex)) return;
  const { find, body, ordered } = matcher(tokens, lex);
  if (!find("use buffa::sensitive::{GuardedOwnedView as BuffaOwnedView, GuardedViewError};") ||
      !find("impl<V: zeroize::ZeroizeOnDrop> zeroize::ZeroizeOnDrop for GuardedOwnedView<V> {}")) return;
  const structure = find("pub struct GuardedOwnedView<V> { inner: BuffaOwnedView<V>, }");
  const decodeImpl = body(find("impl<V: ViewLifetimeParametric> GuardedOwnedView<V> {"));
  const reborrowImpl = body(find("impl<V: ViewReborrow> GuardedOwnedView<V> {"));
  const decodeWithOptionsHeader = find("pub fn decode_with_options(bytes: Bytes, options: &DecodeOptions) -> Result<Self, DecodeError> {", decodeImpl);
  const decodeWithOptionsBody = body(decodeWithOptionsHeader);
  const admissionBody = body(find("fn admission_options() -> DecodeOptions {"));
  const countIn = (scope, name) => tokens.slice(scope.start, scope.end).filter((token) => token.value === name).length;
  const exactLimits = (scope) =>
    countIn(scope, "with_max_message_size") === 1 &&
    countIn(scope, "with_recursion_limit") === 1 &&
    countIn(scope, "reject_unknown_fields") === 1 &&
    countIn(scope, "allow_unknown_fields") === 0;
  if (!structure || !decodeImpl || !reborrowImpl || !decodeWithOptionsBody || !admissionBody ||
      !exactLimits(decodeWithOptionsBody) || !exactLimits(admissionBody) ||
      !ordered(decodeWithOptionsBody,
        "options.max_message_size().min(MAX_CRYPTO_PROTO_MESSAGE_BYTES)",
        ".with_max_message_size(limit)",
        ".with_recursion_limit(options.recursion_limit().min(CRYPTO_PROTO_RECURSION_LIMIT))",
        ".reject_unknown_fields()",
        "BuffaOwnedView::decode(&bytes, &options)") ||
      !ordered(admissionBody,
        ".with_recursion_limit(CRYPTO_PROTO_RECURSION_LIMIT)",
        ".with_max_message_size(MAX_CRYPTO_PROTO_MESSAGE_BYTES)",
        ".reject_unknown_fields()")) return;
  bindings.add(structure.start);
  const decodeFn = find("pub fn decode(bytes: Bytes) -> Result<Self, DecodeError> { Self::decode_with_options(bytes, &admission_options()) }", decodeImpl);
  const fromOwnedFn = find("pub fn from_owned(message: &V::Owned) -> Result<Self, DecodeError> {", decodeImpl);
  const fromOwnedBody = body(fromOwnedFn);
  const viewFn = find("pub fn view(&self) -> &V::Reborrowed<'_> { self.inner.view() }", reborrowImpl);
  const toOwnedFn = find("pub fn to_owned_message(&self) -> Result<V::Owned, DecodeError> { self.inner.to_owned_message() }", reborrowImpl);
  const bytesFn = find("pub fn bytes(&self) -> &[u8] { self.inner.bytes() }", reborrowImpl);
  if (decodeFn) bindings.add(decodeFn.start);
  bindings.add(decodeWithOptionsHeader.start);
  if (fromOwnedFn && fromOwnedBody && find("BuffaOwnedView::from_owned(message, &admission_options())", fromOwnedBody, false)) {
    bindings.add(fromOwnedFn.start);
  }
  if (viewFn) bindings.add(viewFn.start);
  if (toOwnedFn) bindings.add(toOwnedFn.start);
  if (bytesFn) bindings.add(bytesFn.start);
}

// These are the storage owners configured for Buffa, not message types.
// Check each inherent method including its body. This must never grant
// permission to a public field, allocation-growing accessor or JSON method.
export function storageBindings(path, tokens, contract, lex, bindings) {
  if (path === "crates/proto/src/guarded_view.rs") {
    guardedViewBindings(tokens, lex, bindings);
    return;
  }
  const secretBox = secretBoxOwner(path, tokens, contract, lex);
  if (secretBox) {
    for (const item of secretBox.bindings) bindings.add(item.start);
    return;
  }
  cryptoStorageBindings(path, tokens, contract, lex, bindings);
  const kind = path === "crates/proto/src/guarded/bytes.rs" ? "Bytes" :
    path === "crates/proto/src/guarded/string.rs" ? "String" : undefined;
  if (!kind || !contract.codec?.policies.has(kind)) return;
  // This exception covers only the reviewed owner modules. A conditional
  // import, trait impl or method can leave a production build without wiping.
  // Permit only their inert attributes, including inside nested items.
  const attributes = ["#[derive(Default, Eq)]", "#[must_use]"].map(lex);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value === "#" && !attributes.some((pattern) =>
      pattern.every(({ value }, offset) => tokens[i + offset]?.value === value))) return;
  }
  const { find, body } = matcher(tokens, lex);
  const dependency = find("use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};");
  if (!dependency) return;
  // The prelude destructor and the wiping dependency must resolve to their
  // original names. A local trait or import alias can silently replace them.
  let importing = false;
  for (let i = 0; i < tokens.length; i++) {
    const name = tokens[i].value;
    const previous = tokens[i - 1]?.value;
    // Includes, macros and glob imports can introduce an unseen Drop.
    if (name === "use") importing = true;
    if (name === ";") importing = false;
    if (importing && name === "*") return;
    if (name === "!" && (previous === "macro_rules" ||
        (/^[\p{ID_Start}_]/u.test(previous ?? "") && !["if", "while", "return"].includes(previous) &&
          ["(", "[", "{"].includes(tokens[i + 1]?.value)))) return;
    if (name === "Drop" && previous !== "impl") return;
    if (name === "zeroize" && i !== dependency.start + 1 && previous !== "." && previous !== "fn") return;
  }
  // An inherent zeroize method would take precedence over the trait in Drop.
  const zeroizers = tokens.filter(({ value }, i) => value === "zeroize" && tokens[i - 1]?.value === "fn");
  if (zeroizers.length !== 1) return;
  const owner = "Secret" + kind;
  const storage = kind === "Bytes" ? "Vec<u8>" : "String";
  const structure = find("pub struct " + owner + "(" + storage + ");");
  const implementation = body(find("impl " + owner + " {"));
  if (!structure || !implementation ||
      !find("impl Zeroize for " + owner + " { fn zeroize(&mut self) { self.0.zeroize(); } }") ||
      !find("impl Drop for " + owner + " { fn drop(&mut self) { self.zeroize(); } }") ||
      !find("impl ZeroizeOnDrop for " + owner + " {}")) return;
  bindings.add(structure.start);
  const views = kind === "Bytes" ? [
    "pub fn as_slice(&self) -> &[u8] { &self.0 }",
    "pub fn as_mut_slice(&mut self) -> &mut [u8] { &mut self.0 }",
    "pub fn capacity(&self) -> usize { self.0.capacity() }",
  ] : ["pub fn as_str(&self) -> &str { &self.0 }"];
  for (const method of [...views, "pub fn clear(&mut self) { self.zeroize(); }",
    "pub fn into_zeroizing(mut self) -> Zeroizing<" + storage + "> { Zeroizing::new(core::mem::take(&mut self.0)) }"]) {
    const item = find(method, implementation);
    if (item) bindings.add(item.start);
  }
}
