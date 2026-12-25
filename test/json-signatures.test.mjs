// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { tokenize } from "../scripts/protobuf-lex.mjs";
import { codecPrimitives } from "../scripts/protobuf-json.mjs";

const owner = "src/lib.rs", model = "src/model.rs";
function verified(text, source, { pinned = true, bound = true, generated = true } = {}) {
  const lex = value => tokenize(value, "rs", assert.fail);
  const tokens = lex(text);
  const sites = new Set();
  if (bound) tokens.forEach((t, i) => { if (t.value === "pub") sites.add(i); });
  const scope = {
    visibility: { native: { bindings: new Map([[owner, sites]]) } },
    references: { hasSerde: () => pinned }, projections: new Set(),
    serde: { readText: () => source, cache: new Map(), symbols: () => [], pending: new Set(),
      generated: new Set(generated ? [model] : []) },
  };
  const result = codecPrimitives(owner, tokens, scope, lex, assert.fail);
  return [...(result.verified ?? [])].map(i => tokens[i].value).filter(value => ["Serialize", "serde_json"].includes(value));
}

test("only proven return bounds can consume a private trait import alongside a generated model", () => {
  const source = "#[derive(serde::Serialize)] struct Document { value: u32 }";
  const text = 'use serde::Serialize; include!("model.rs"); pub fn make() -> impl Serialize { make_private() } ' +
    'pub fn checked() -> Result<impl Serialize, Fault> { Ok(make()) }';
  assert.deepEqual(verified(text, source), ["Serialize", "Serialize", "Serialize"]);
  for (const option of [{ pinned: false }, { generated: false }, { bound: false }]) {
    assert.deepEqual(verified(text, source, option), []);
  }
  for (const mutation of [
    "impl Serialize for Local {}", "fn extra() -> impl Serialize { make() }",
    "fn emit(value: V) { value.serialize(output); }", "#[derive(Serialize)] struct Hidden {}",
    'include!("missing.rs");', "use hidden::*;",
  ]) assert.deepEqual(verified(text + mutation, source), [], mutation);
  assert.deepEqual(verified(text, "struct Document {}"), []);
});

test("a generated value owner and proven borrow can support validation and erasure only", () => {
  const source = "struct Document(Value);";
  const text = 'use serde_json::Value; include!("model.rs"); pub fn inspect(value: &Value) -> bool { ' +
    'match value { Value::String(_) => true, Value::Array(entries) if !entries.is_empty() => true, _ => false } }';
  assert.deepEqual(verified(text, source), ["serde_json"]);
  assert.deepEqual(verified(text, "struct Document(String);"), []);
  assert.deepEqual(verified(text, source, { bound: false }), []);
  for (const mutation of [
    "fn emit() { Value::Object(map); }", "fn decode() { Value::deserialize(data); }",
    "fn read() { json!({}); }", "type Arbitrary = Value;", "pub use serde_json::Value;",
    "fn other() { let constructor = Value::Array; }",
  ]) assert.deepEqual(verified(text + mutation, source), [], mutation);
});

test("redaction-only Debug expansion cannot shadow the Serde derive or supply an additional codec", () => {
  const model = "#[derive(Serialize, Deserialize)] struct Credentials {}";
  const file = `use serde::{Deserialize, Serialize};
    include!("model.rs");
    macro_rules! impl_redacted_debug {
      ($($type_name:ty),+ $(,)?) => {
        $(impl core::fmt::Debug for $type_name {
          fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>,) -> core::fmt::Result {
            formatter.write_str(concat!(stringify!($type_name), "([REDACTED])"))
          }
        })+
      };
    }
    impl_redacted_debug!(Credentials, Settings,);`;
  assert.deepEqual(verified(file, model), ["Serialize"]);
  for (const changed of [
    file.replace("Debug", "Serialize"), file.replace("Settings,", "hidden!(),"),
    file.replace("formatter.write_str", "serialize"), file + "macro_rules! include { () => {} }",
    file.replace("[REDACTED]", "{}"),
  ]) assert.deepEqual(verified(changed, model), []);
});

test("validated accessors do not grant permission to parse or construct values", () => {
  const file = "use serde_json::Value; pub async fn test(input: &Value) -> Option<bool> { input.get(k).and_then(Value::as_bool) }";
  assert.deepEqual(verified(file, ""), ["serde_json"]);
  assert.deepEqual(verified(file, "", { bound: false }), []);
  assert.deepEqual(verified(file, "", { pinned: false }), []);
  for (const bad of [
    "Value::Object(data)", "let writer = Value::String;", "serde_json::from_str(text)",
    "json!({})", "use hidden::*;", "let v: Value = input;", "input.and_then(Value::deserialize)",
  ]) assert.deepEqual(verified(file + "fn append() {" + bad + "}", ""), [], bad);
  const host = 'use serde_json::Value; include!("model.rs"); pub(super) fn check(v: &Value) {}';
  const owned = "pub(super) struct Input(pub(super) Value);";
  assert.deepEqual(verified(host, owned, { bound: false }), ["serde_json"]);
  assert.deepEqual(verified(host, owned, { generated: false }), []);
  assert.deepEqual(verified(host, owned.replace("Value", "String")), []);
});

test("a consuming cleanup pair cannot be reused as a JSON converter", () => {
  const file = `use secrecy::zeroize::{Zeroize, Zeroizing};
    use serde_json::{Map as JsonMap, Value as JsonValue};
    pub(super) fn zeroize_json_map(map: &mut JsonMap<String, JsonValue>) {
      let old = core::mem::take(map);
      for (mut key, mut value) in old {
        key.zeroize();
        zeroize_json_value(&mut value);
      }
    }
    fn zeroize_json_value(value: &mut JsonValue) {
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
    }`;
  assert.deepEqual(verified(file, ""), ["serde_json"]);
  for (const bad of [
    file.replace("key.zeroize();", ""), file.replace("values.clear();", "send(values);"),
    file.replace("zeroize_json_map(map),", "dump(map),"), file + "fn emit(v: JsonValue) {}",
    file + "fn decode() { serde_json::from_str(body); }", "#[cfg(test)] " + file,
  ]) assert.deepEqual(verified(bad, ""), []);
});
