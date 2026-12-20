// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { matcher } from "./codec-framing.mjs";
import { posix } from "node:path";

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

export {
  jsonValueCleanup,
  joseBoundedSerialize,
  joseDuplicateMemberGuard,
  verifiedProjectionSerdeImports,
  verifiedProjectionJsonValue,
};
