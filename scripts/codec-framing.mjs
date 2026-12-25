// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { headerLines } from "./protobuf-lex.mjs";
import { buffaRuntimeMatches } from "./protobuf-buffa.mjs";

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

function indexCustomPolicies(configuredCustom, evidence, source) {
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
}

function jsonPlugin(source) {
  const lines = source.split(/\r?\n/u);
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
  return { plugin, configuredCustom };
}

// A source comment never establishes provenance. A contradictory claim
// cannot explain a guarded codec while the clean build is still missing.
function contradictsSchema(source, files) {
  for (const line of headerLines(source)) {
    if (line.trim() && !line.trimStart().startsWith("//")) break;
    const schema = /^\/\/\s*source:\s*(\S+\.proto)$/u.exec(line.trim())?.[1];
    if (schema && ![...files].some(file => file === schema || file.endsWith("/" + schema))) return true;
  }
  return false;
}

export function codecEvidence(files, readText, verifiedVersion, pending = []) {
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

  const configuration = jsonPlugin(readText("buf.gen.yaml"));
  if (!configuration) return;
  const { plugin, configuredCustom } = configuration;
  // A candidate can explain a blocked binding. Keep it in a separate
  // index that cannot grant any primitive or storage authorization.
  const empty = () => ({ framing: false, coseRequest: false, policies: new Set(), customPolicies: new Map() });
  const candidate = empty();
  let pendingPolicy = false;
  for (const path of pending) {
    if (!path.startsWith(outputDir) || !path.endsWith(".rs")) continue;
    const source = readText(path);
    if (contradictsSchema(source, files)) continue;
    collect(candidate, source, path);
    pendingPolicy = true;
  }
  const verified = {
    ...empty(), output, outputDir, candidate: pendingPolicy ? candidate : undefined,
    index(source, path = output) {
      if (buffaRuntimeMatches(requirement, verifiedVersion)) collect(verified, source, path);
    },
  };
  return verified;

  function collect(evidence, source, path) {
    if (path === outputDir + "reallyme.cose.v1.cose.rs" &&
        plugin.has("      - deny_unknown_json_fields=true") &&
        plugin.has("      - deny_view_json=.reallyme.cose.v1") &&
        plugin.has("      - zeroize_in=.reallyme.cose.v1") &&
        source.includes("\nimpl ::buffa::Message for CoseOperationRequest {") &&
        source.includes("\nimpl<'de> ::serde::Deserialize<'de> for CoseOperationRequest {") &&
        source.includes("\nimpl ::buffa::sensitive::ZeroizeOnDrop for CoseOperationRequest {}")) {
      evidence.coseRequest = true;
    }
    if (path === output) {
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
    indexCustomPolicies(configuredCustom, evidence, source);
  }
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

// Shared validators may carry the caller's typed failure reason. Bind the
// length check and both error paths to that same decoder invocation.
export function boundedMapDecoder(tokens, find, name, reason) {
  const shared = /^([A-Z]\w*)::from\(self\.0\)$/u.exec(reason);
  const fixed = /^([A-Z]\w*)::from\(([A-Z]\w*::[A-Z]\w*\([A-Z]\w*::[A-Z]\w*\)),?\)$/u.exec(reason);
  const error = shared ?? fixed;
  if (!error) return;
  const carrier = shared ? "(ErrorReason)" : "";
  if (!find("struct " + name + carrier + ";")) return;
  const parameter = shared ? ", reason: ErrorReason," : "";
  const signature = "(bytes: &[u8]" + parameter + ") -> Result<(), " + error[1] + "> { ";
  const guard = signature + "if bytes.is_empty() || bytes.len() > ";
  const limit = tokens[find(guard)?.end]?.value;
  if (!/^[A-Z][A-Z_0-9]*$/u.test(limit ?? "")) return;
  const failure = (shared ? "reason" : fixed[2]) + ".into()";
  const decoder = "serde_json::Deserializer::from_slice(bytes); decoder.deserialize_map(" +
    name + (shared ? "(reason)" : "") + ")";
  const input = find(guard + limit + " { return Err(" + failure + "); } let mut decoder = " +
    decoder + ".and_then(|()| decoder.end()).map_err(|_| " + failure + ") }");
  const site = input && find(decoder, input, false);
  if (site) return { end: input.end, decoder: site };
}

export { matcher, owners, storage, decodePath, messages, framing };

// Recursive uniqueness validation is distinct from a map decoder. Bind the
// complete module so no alternate impl, key sink, or stateful callback can
// coexist with the checked visitor. Only the input and seed own codec sites.
export function recursiveKeyGuard(tokens, { find }) {
  const prefix = find("use super::");
  const header = find("use crate::error::{");
  const implementation = find("impl<'de> DeserializeSeed<'de> for");
  const wrapper = find("#[derive(PartialEq, Eq, PartialOrd, Ord, ZeroizeOnDrop)] struct");
  if (prefix?.start !== 0 || !header || !implementation || !wrapper) return [];
  const module = tokens[prefix.end]?.value;
  const bound = tokens[prefix.end + 3]?.value;
  const error = tokens[header.end]?.value;
  const seed = tokens[implementation.end]?.value;
  const key = tokens[wrapper.end]?.value;
  if (!/^[a-z][a-z_0-9]*$/u.test(module ?? "") || !/^MAX_[A-Z0-9_]+$/u.test(bound ?? "") ||
      ![error, seed, key].every(id => /^[A-Z]\w+$/u.test(id ?? ""))) return [];
  const imports = find(`use super::${module}::${bound}; use crate::error::{${error}, ErrorReason};
    use serde::de::{DeserializeSeed, MapAccess, SeqAccess, Visitor};
    use std::collections::BTreeSet; use zeroize::ZeroizeOnDrop;`);
  const validation = find(`pub(super) fn validate(input: &str) -> Result<(), ${error}> {
    if input.is_empty() || input.len() > ${bound} { return Err(ErrorReason::InvalidPayload.into()); }
    let mut decoder = serde_json::Deserializer::from_str(input);
    ${seed}.deserialize(&mut decoder).and_then(|()| decoder.end()).map_err(|_| ErrorReason::InvalidPayload.into())
  }`);
  const types = find(`#[derive(PartialEq, Eq, PartialOrd, Ord, ZeroizeOnDrop)] struct ${key}(String);
    struct ${seed};`);
  const dispatch = find(`impl<'de> DeserializeSeed<'de> for ${seed} { type Value = ();
    fn deserialize<D: serde::Deserializer<'de>>(self, decoder: D) -> Result<(), D::Error> {
      decoder.deserialize_any(self)
    }
  }`);
  const scalar = ["unit", "bool", "i64", "u64", "f64", "str"].map(type => {
    const arg = type === "unit" ? "" : ", _: " + (type === "str" ? "&str" : type);
    return `fn visit_${type}<E>(self${arg}) -> Result<(), E> { Ok(()) }`;
  });
  const description = tokens[find("formatter.write_str(", undefined, false)?.end]?.literal;
  if (!/^[A-Za-z ]{1,100}$/u.test(description ?? "")) return [];
  const visitor = find(`impl<'de> Visitor<'de> for ${seed} {
    type Value = ();
    fn expecting(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
      formatter.write_str("${description}")
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
      let mut names = BTreeSet::new();
      while let Some(key) = map.next_key::<String>()? {
        if !names.insert(${key}(key)) {
          return Err(serde::de::Error::custom(${error}::from(ErrorReason::InvalidPayload,)));
        }
        map.next_value_seed(${seed})?;
      }
      Ok(())
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut sequence: A) -> Result<(), A::Error> {
      while sequence.next_element_seed(${seed})?.is_some() {}
      Ok(())
    }
    ${scalar.join(" ")}
  }`);
  if (!coversValidator(tokens, find, [imports, validation, types, dispatch, visitor])) return [];
  return [validation, dispatch];
}

function coversValidator(tokens, find, pieces) {
  let end = 0;
  for (const piece of pieces) {
    if (!piece || piece.start !== end) return false;
    end = piece.end;
  }
  if (end === tokens.length) return true;
  const testFile = tokens[end + 11]?.literal;
  if (!/^[a-z_0-9]+_tests\.rs$/u.test(testFile ?? "")) return false;
  const tests = find(`#[cfg(test)] #[path = "${testFile}"] mod tests;`);
  return tests?.start === end && tests.end === tokens.length;
}
