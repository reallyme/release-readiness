// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { inspectedBorrows } from "./borrowed-json.mjs";
import { MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";
import { topLevel } from "./rust-signatures.mjs";
import { matcher } from "./codec-framing.mjs";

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

export {
  jsonValueCleanup,
  joseBoundedSerialize,
  joseDuplicateMemberGuard,
  verifiedProjectionJsonValue,
};

// A proof of the public signature establishes the type of a parameter or
// result. It must never authorize a trait implementation or conversion.
function checkedSignatures(tokens, bindings) {
  const bounds = [];
  let borrowed = false;
  for (const start of bindings) {
    if (tokens[start]?.value !== "pub" || tokens[start + 1]?.value !== "fn") continue;
    let i = start + 2;
    while (i < tokens.length && !["{", ";", "}"].includes(tokens[i].value)) i++;
    if (tokens[i]?.value !== "{") continue;
    const signature = tokens.slice(start, i).map(t => t.value).join(" ");
    if (/^pub fn \w+ \( \w+ : & Value (?:,|\))/u.test(signature)) borrowed = true;
    if (/\) - > impl Serialize$/u.test(signature)) bounds.push(i - 1);
    if (/\) - > Result < impl Serialize , \w+ >$/u.test(signature)) bounds.push(i - 4);
  }
  return { borrowed, bounds };
}

// Values may be borrowed for validation, inspected in match arms or
// consumed for cleanup. A variant constructor is not a match pattern.
function valueRead(tokens, i) {
  const prev = tokens[i - 1]?.value;
  const next = tokens[i + 1]?.value;
  if (prev === ":" && tokens[i - 2]?.value !== ":") return [",", ")", "="].includes(next);
  if (prev === "&" && [",", ")", ">"].includes(next)) return [":", "<"].includes(tokens[i - 2]?.value);
  if (prev === "<" && next === ">") return tokens[i - 2]?.value === "Vec";
  if (next !== ":" || tokens[i + 2]?.value !== ":") return false;
  const suffix = tokens.slice(i + 3, i + 18).map(t => t.value).join(" ");
  if (suffix.startsWith("as_str )")) return prev === "(" && tokens[i - 2]?.value === "and_then";
  if (!["{", ",", "|", "}"].includes(prev)) return false;
  return /^(?:Null|(?:String|Array|Object|Bool|Number) \( (?:mut )?\w+ \)) (?:\||= >|if ! \w+ \. is_empty \( \) = >)/u.test(suffix);
}

export function signatureImports(tokens, scope, bindings, included, serde) {
  const models = new Set();
  for (const file of included) {
    const source = serde.readText(file);
    if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return [];
    let invalid = false;
    const parts = tokenize(source, "rs", () => { invalid = true; });
    if (invalid || !topLevel(parts, i => {
      const head = parts.slice(i, i + 12).map(t => t.value).join(" ");
      if (/^struct \w+ \( Value \) ;/u.test(head)) models.add("Value");
      if (/^# \[ derive \( serde : : Serialize \) \] struct \w+$/u.test(head)) models.add("Serialize");
    })) return [];
  }

  const { bounds, borrowed } = checkedSignatures(tokens, bindings);
  if (tokens.some(t => ["serialize", "deserialize", "json", "macro_rules", "macro_use"].includes(t.value))) return [];
  if (scope.value && borrowed && models.has("Value") && !scope.ranges.length &&
      tokens.every((t, i) => t.value !== "Value" || i === scope.value.end - 2 || valueRead(tokens, i))) {
    return [scope.value];
  }
  const range = scope.ranges[0];
  if (!range || scope.ranges.length !== 1 || !bounds.length || !models.has("Serialize") ||
      tokens.slice(range.start, range.end).map(t => t.value).join(" ") !== "use serde : : Serialize ;") return [];
  const selected = new Set([range.end - 2, ...bounds]);
  if (tokens.some((t, i) => t.value === "Serialize" && !selected.has(i))) return [];
  return [range, ...bounds.map(start => ({ start, end: start + 1 }))];
}

// A Value import belongs to a reported model only when it supplies a
// field type on that model. An unrelated derive is insufficient.
export function recordValueFields(tokens, item, fields) {
  if (tokens[item].value !== "struct" || tokens[item + 2]?.value !== "{") return;
  for (let i = item + 3; i < tokens.length; i++) {
    if (["{", "}"].includes(tokens[i].value)) return;
    if (tokens[i].value !== ":" || tokens[i - 1]?.value === ":") continue;
    const optional = tokens[i + 1]?.value === "Option" && tokens[i + 2]?.value === "<";
    const index = i + (optional ? 3 : 1);
    if (tokens[index]?.value !== "Value" || (optional && tokens[index + 1]?.value !== ">")) continue;
    if ([",", "}"].includes(tokens[index + (optional ? 2 : 1)]?.value)) fields.add(index);
  }
}

// Redaction can coexist with generated derives. Require the complete macro
// body and a single list of concrete type names. The expansion cannot bind
// names, pull in a second model or refer to the imported Serde traits.
export function redactionMacro(tokens, lex) {
  if (!tokens.some(t => t.value === "macro_rules")) return;
  const { find } = matcher(tokens, lex);
  const definition = find(`macro_rules! impl_redacted_debug {
    ($($type_name:ty),+ $(,)?) => {
      $(impl core::fmt::Debug for $type_name {
        fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>,) -> core::fmt::Result {
          formatter.write_str(concat!(stringify!($type_name), "([REDACTED])"))
        }
      })+
    };
  }`);
  if (!definition) return;
  const names = tokens.flatMap((t, i) => t.value === "impl_redacted_debug" ? [i] : []);
  if (names.length !== 2 || names[1] !== definition.end) return;
  const values = tokens.slice(definition.end, definition.end + 256).map(t => t.value).join(" ");
  if (/^impl_redacted_debug ! \( (?:[A-Z]\w* , )+[A-Z]\w* (?:, )?\) ;(?: |$)/u.test(values)) return definition.start;
}

// A private borrowed read cannot justify exposing an owned JSON value,
// producing a new object or decoding bytes. Only release the import site.
function borrowedAccess(tokens, scope, bindings, included, serde) {
  const range = scope?.value;
  if (!range || scope.ranges.length || included.some(file => !serde.generated.has(file))) return [];
  const access = inspectedValues(tokens, range);
  if (!access) return [];
  if (access.views && bindings?.size && !included.length) return [range];
  if (access.borrows && included.length && privateOwner(included, serde)) return [range];
  return [];
}

function inspectedValues(tokens, range) {
  let views = 0;
  let borrows = 0;
  for (const [i, token] of tokens.entries()) {
    if (["serde", "serialize", "deserialize", "json", "macro_use", "macro_rules"].includes(token.value)) return;
    if (token.value === "serde_json" && i !== range.start + 1) return;
    if (token.value !== "Value" || i === range.end - 2) continue;
    const param = tokens.slice(Math.max(0, i - 2), i + 2).map(t => t.value).join(" ");
    if ((param === ": & Value ," || param === ": & Value )") &&
        tokens[i-4]?.value === "(" && tokens[i-6]?.value === "fn") { borrows++; continue; }
    const access = tokens.slice(Math.max(0, i - 3), i + 5).map(t => t.value).join(" ");
    if (!/^\. and_then \( Value : : (?:as_str|as_bool) \)$/u.test(access)) return;
    views++;
  }
  return { views, borrows };
}

function privateOwner(included, serde) {
  // The private generated owner supplies the type to the validation logic.
  for (const file of included) {
    const source = serde.readText(file);
    if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return false;
    let invalid = false;
    const parts = tokenize(source, "rs", () => { invalid = true; });
    if (invalid) return false;
    let owner = false;
    if (!topLevel(parts, start => {
      const head = parts.slice(start, start + 14).map(t => t.value).join(" ");
      if (/^pub \( super \) struct \w+ \( pub \( super \) Value \) ;$/u.test(head)) owner = true;
    })) return false;
    if (owner) return true;
  }
  return false;
}

// This pair consumes keys and strings from an already parsed value. Match
// both bodies, not just the cleanup names or a subset of the match arms.
export function eraseMap(tokens, lex) {
  if (!tokens.some(t => t.value === "JsonMap")) return [];
  const { find } = matcher(tokens, lex);
  const types = find("use serde_json::{Map as JsonMap, Value as JsonValue};");
  if (!types || !find("use secrecy::zeroize::{Zeroize, Zeroizing};")) return [];
  const map = find(`pub(super) fn zeroize_json_map(map: &mut JsonMap<String, JsonValue>) {
    let old = core::mem::take(map);
    for (mut key, mut value) in old {
      key.zeroize();
      zeroize_json_value(&mut value);
    }
  }`);
  const value = find(`fn zeroize_json_value(value: &mut JsonValue) {
    match value {
      JsonValue::String(text) => text.zeroize(),
      JsonValue::Array(values) => {
        for item in values.iter_mut() { zeroize_json_value(item); }
        values.clear();
      }
      JsonValue::Object(map) => zeroize_json_map(map),
      JsonValue::Null | JsonValue::Bool(_) | JsonValue::Number(_) => {
        *value = JsonValue::Null;
      }
    }
  }`);
  if (!map || !value) return [];
  const ranges = [types, map, value];
  for (const [i, t] of tokens.entries()) {
    if (["macro_rules", "macro_use", "include", "serde", "serialize", "deserialize"].includes(t.value)) return [];
    if (["JsonValue", "JsonMap", "serde_json"].includes(t.value) &&
        !ranges.some(r => r.start <= i && i < r.end)) return [];
    if (t.value === "#" && i < value.start && ["cfg", "cfg_attr"].includes(tokens[i + 2]?.value)) return [];
  }
  return ranges;
}

function retainedOwner(tokens, i, name, { find, body }, covered) {
  const tuple = tokens[i+2]?.value === "(";
  const definition = body(find("pub struct " + name + (tuple ? "(" : "{")));
  const methods = body(find("impl " + name + " {"));
  const drop = body(find("impl Drop for " + name + " {"));
  if (!definition || !methods || !drop) return false;
  const slot = tokens.findIndex((t, j) => j >= definition.start && j < definition.end && t.value === "Value");
  if (slot < 0) return false;
  const field = tuple ? "0" : tokens[slot-2]?.value;
  if (tuple ? definition.end - definition.start !== 1 :
      !/^[a-z_]\w*$/u.test(field) || !["{", ","].includes(tokens[slot-3]?.value) ||
      tokens[slot-1]?.value !== ":" || tokens[slot+1]?.value !== ",") return false;
  if (!find("fn drop(&mut self) { zeroize_json_strings(&mut self." + field + ");", drop)) return false;
  const args = body(find("pub(crate) fn new(", methods));
  if (!args) return false;
  const arg = find((tuple ? "value" : field) + ": Value", args);
  const getter = find("(&self) -> &Value { &self." + field + " }", methods);
  if (!arg || !getter || ![",", ")"].includes(tokens[arg.end]?.value)) return false;
  covered.add(slot);
  covered.add(arg.end - 1);
  covered.add(getter.start + 7);
  return true;
}

// A retained tree is not a reader. Require a private storage slot, an
// immutable getter and the corresponding erasure in Drop for each owner.
// This proves only the import, never ownership of the declarations.
function retainedTrees(tokens, range, lex) {
  const { find, body } = matcher(tokens, lex);
  const clear = find('pub(crate) fn zeroize_json_strings(value: &mut Value) {' +
    'match value.take() { Value::String(mut text) => text.zeroize(),' +
    'Value::Array(mut values) => values.iter_mut().for_each(zeroize_json_strings),' +
    'Value::Object(values) => { for (mut name, mut child) in values {' +
    'name.zeroize(); zeroize_json_strings(&mut child); } }' +
    'Value::Null | Value::Bool(_) | Value::Number(_) => {} } }');
  if (!clear || !find("use zeroize::{Zeroize, ZeroizeOnDrop};")) return [];
  // Bound repeated whole-module searches even on adversarial declarations.
  const ownerSearchLimit = 8;
  if (tokens.filter(t => t.value === "struct").length > ownerSearchLimit || tokens.some(t => t.value === "cfg")) return [];
  const covered = new Set([range.end - 2]);
  let owners = 0;
  for (const [i, token] of tokens.entries()) {
    if (token.value !== "struct" || tokens[i-1]?.value !== "pub") continue;
    const name = tokens[i+1]?.value;
    if (!/^[A-Za-z_]\w*$/u.test(name)) continue;
    if (retainedOwner(tokens, i, name, { find, body }, covered)) owners++;
  }
  if (!owners || tokens.some((t, i) => t.value === "Value" && !covered.has(i) &&
      (i < clear.start || i >= clear.end))) return [];
  return [range];
}

function borrowedValue(before, after) {
  if (/[:(,] & (?:' \w+ )?$/u.test(before + " ") && /^JsonValue (?:,|\))/u.test(after) ||
      /[:<] & (?:' \w+ )?\[$/u.test(before) && /^JsonValue \]/u.test(after)) return true;
  if (/\. (?:and_then|map) \($/u.test(before) && /^JsonValue : : (?:as_str|as_array) \)/u.test(after)) return true;
  if (/[{,}] Some \($/u.test(before) &&
      /^JsonValue : : Array \( (\w+) \) \) if ! \1 \. is_empty \( \) = > \1 \. as_slice \( \) ,/u.test(after)) return true;
  return false;
}

// Comparisons consume borrowed input. Variant patterns are permitted only
// as complete match arms, so constructing a value in an expression cannot
// inherit permission from a comparison elsewhere in the same function.
function comparisonUses(tokens, range) {
  const values = tokens.map(t => t.value);
  const sites = [range];
  let comparisons = 0;
  let borrows = 0;
  for (let i = 0; i < values.length; i++) {
    if (i >= range.start && i < range.end) continue;
    if (values[i] !== "JsonValue" && values[i] !== "JsonMap") continue;
    const before = values.slice(Math.max(0, i - 7), i).join(" ");
    const after = values.slice(i, i + 26).join(" ");
    if (/[:(,] & (?:' \w+ )?$/u.test(before + " ") && /^JsonMap < String , JsonValue > (?:,|\))/u.test(after)) {
      sites.push({ start: i, end: i + 1 }, { start: i + 4, end: i + 5 });
      i += 4;
      borrows++;
      continue;
    }
    if (values[i] === "JsonMap") return [];
    if (borrowedValue(before, after)) {
      sites.push({ start: i, end: i + 1 });
      continue;
    }
    if (!/[{}] \($/u.test(before)) return [];
    const pair = /^JsonValue : : (Array|Object|Bool|Number|String) \( (\w+) \) , JsonValue : : \1 \( (\w+) \) \) (?:if \2 = = \3 )?= > \{/u.test(after);
    if (!pair && !/^JsonValue : : Null , JsonValue : : Null \) = > \{ \}/u.test(after)) return [];
    const second = i + (pair ? 8 : 5);
    sites.push({ start: i, end: i + 1 }, { start: second, end: second + 1 });
    i = second;
    comparisons++;
  }
  return borrows && comparisons ? sites : [];
}

// Borrowed serde_json values need only their defining runtime. Never use
// that narrower dependency proof for a Serde trait or generated model.
export function verifiedInspection(tokens, scope, included, serde, lex, { serdePair, bindings, hasZeroize }) {
  if (scope.ranges.length) return [];
  const borrowed = inspectedBorrows(tokens, scope, included, serde, lex, hasZeroize);
  if (borrowed.length || !serdePair) return borrowed;
  if (included.some(file => !serde.generated.has(file))) return [];
  const inspected = inspectedJson(tokens, scope, included, lex);
  return inspected.length ? inspected : borrowedAccess(tokens, scope, bindings, included, serde);
}

function inspectedJson(tokens, scope, included, lex) {
  const { find } = matcher(tokens, lex);
  const range = scope.value ?? find("use serde_json::{Map as JsonMap, Value as JsonValue};");
  if (!range || range.start && ![";", "}"].includes(tokens[range.start - 1]?.value)) return [];
  const blocked = new Set(["serde", "Serialize", "Deserialize", "serialize", "deserialize", "json",
    "from_slice", "from_str", "from_reader", "from_value", "to_value", "to_writer", "to_vec", "cfg_attr"]);
  for (const [i, t] of tokens.entries()) {
    if (t.value === "serde_json" && i !== range.start + 1) return [];
    if (blocked.has(t.value) && !(t.value === "to_vec" && tokens[i-1]?.value === ".")) return [];
  }
  if (scope.value) return retainedTrees(tokens, range, lex);
  if (included.length || tokens.some(t => ["struct", "enum", "trait", "type", "static", "insert"].includes(t.value))) return [];
  return comparisonOnly(tokens) ? comparisonUses(tokens, range) : [];
}

function comparisonOnly(tokens) {
  // Pure comparison helpers return decisions, a borrowed slice or unit.
  // A public entry point, output document or nested macro needs its own proof.
  for (const [i, t] of tokens.entries()) {
    if (t.value === "pub" && tokens[i+1]?.value !== "(") return false;
    if (t.value === "!" && tokens[i+1]?.value !== "=" && /^[a-zA-Z_]\w*$/u.test(tokens[i-1]?.value) && tokens[i-1]?.value !== "if") return false;
    if (t.value === "-" && tokens[i+1]?.value === ">") {
      const result = tokens.slice(i+2, i+21).map(part => part.value).join(" ");
      if (!/^(?:bool|Result < (?:bool|\( \)|Option < & ' \w+ \[ JsonValue \] >) , \w+ >) \{/u.test(result)) return false;
    }
  }
  return true;
}
