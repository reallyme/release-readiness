// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { tokenize } from "../scripts/protobuf-lex.mjs";
import { generatedBindings } from "../scripts/protobuf-bindings.mjs";
import { codecPrimitives } from "../scripts/protobuf-json.mjs";

const owner = "src/lib.rs", model = "src/model.rs";
function verified(text, source, { references, pinned = true, bound = true, generated = true,
  names = ["Serialize", "serde_json"] } = {}) {
  const lex = value => tokenize(value, "rs", assert.fail);
  const tokens = lex(text);
  const sites = new Set();
  if (bound) tokens.forEach((t, i) => { if (t.value === "pub") sites.add(i); });
  const scope = {
    visibility: { native: { bindings: new Map([[owner, sites]]) } },
    references: references ?? { hasSerde: () => pinned }, projections: new Set(),
    serde: { readText: () => source, cache: new Map(), symbols: () => [], pending: new Set(),
      generated: new Set(generated ? [model] : []) },
  };
  const result = codecPrimitives(owner, tokens, scope, lex, assert.fail);
  return [...(result.verified ?? [])].map(i => tokens[i].value).filter(value => names.includes(value));
}

test("borrowed depth validation spends one unit for every array and object", () => {
  const source = `use serde_json::Value as JsonValue;
    use crate::{ModelError, ModelErrorReason};
    pub(crate) fn validate_json_depth(value: &JsonValue, remaining: usize,) -> Result<(), ModelError> {
      if !value.is_array() && !value.is_object() { return Ok(()); }
      let remaining = remaining.checked_sub(1)
        .ok_or_else(|| ModelError::new(ModelErrorReason::JsonDepthExceeded))?;
      match value {
        JsonValue::Array(values) => { for child in values { validate_json_depth(child, remaining)?; } }
        JsonValue::Object(map) => { for child in map.values() { validate_json_depth(child, remaining)?; } }
        _ => {}
      }
      Ok(())
    }`;
  const names = ["serde_json", "JsonValue"];
  const expected = ["serde_json", "JsonValue", "JsonValue", "JsonValue", "JsonValue"];
  assert.deepEqual(verified(source, "", { names }), expected);
  assert.deepEqual(verified(source.replaceAll("ModelError", "InputError"), "", { names }), expected);
  assert.deepEqual(verified(source, "", { names, pinned: false }), []);
  for (const change of [
    ["pub(crate)", "pub"], ["use serde_json", "pub use serde_json"],
    ["&JsonValue", "&mut JsonValue"], ["&&", "||"], ["checked_sub(1)", "checked_sub(0)"],
    ["checked_sub", "saturating_sub"], ["ModelError::new", "OtherError::new"],
    ["map.values()", "map.values().skip(1)"], ["in values", "in values.iter().take(1)"],
    ["validate_json_depth(child", "process(child"], ["remaining)?;", "remaining);"],
    ["_ => {}", "_ => { let copy = JsonValue::Array(Vec::new()); }"],
    ["match value", "let copy = value.clone(); match value"],
    ["use crate", "#[cfg(test)] use crate"], ["fn validate", "unsafe fn validate"],
    ["use crate", "use crate::hooks::*; use crate"],
    ["Ok(())\n    }", "Ok(())\n    } fn parse(v: &str) { serde_json::from_str(v); }"],
    ["Ok(())\n    }", "Ok(())\n    } struct Extra;"],
  ]) {
    const altered = source.replace(...change);
    assert.notEqual(altered, source);
    assert.deepEqual(verified(altered, "", { names }), [], change[1]);
  }
});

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

test("metadata comparisons release only borrowed uses and complete pattern arms", () => {
  const text = `use serde_json::{Map as JsonMap, Value as JsonValue};
    fn equal(expected: &JsonMap<String, JsonValue>, actual: &JsonMap<String, JsonValue>) -> bool {
      let k = "item";
      let (Some(left), Some(right)) = (expected.get(k), actual.get(k)) else { return false; };
      match (left, right) {
        (JsonValue::Null, JsonValue::Null) => {}
        (JsonValue::String(a), JsonValue::String(b)) if a == b => {}
        _ => return false,
      }
      expected.get(k).and_then(JsonValue::as_str).is_some()
    }`;
  assert.deepEqual(verified(text, ""), ["serde_json"]);
  assert.deepEqual(verified(text, "", { pinned: false }), []);
  for (const mutation of [
    "pub " + text, text.replace("fn equal", "pub fn equal"),
    text.replace("&JsonMap", "JsonMap"), text.replace("-> bool", "-> JsonValue"),
    text.replace("as_str", "from_str"), text + "fn build() { let x = JsonValue::Array(items); }",
    text + "fn make() { let v = (JsonValue::Null, JsonValue::Null); }",
    text + "fn parse() { serde_json::from_slice(input); }",
    text + "fn parse() { json!({}); }", text + "use other::*;",
    text.replace("JsonValue::String(b)", "JsonValue::Number(b)"),
  ]) assert.deepEqual(verified(mutation, ""), [], mutation);
});

test("opaque storage and erasure cannot certify construction or codec calls", () => {
  const source = `use serde_json::Value;
    use zeroize::{Zeroize, ZeroizeOnDrop};
    pub struct Verified(Value);
    impl Verified {
      pub(crate) fn new(value: Value) -> Self { Self(value) }
      pub const fn value(&self) -> &Value { &self.0 }
    }
    impl Drop for Verified {
      fn drop(&mut self) { zeroize_json_strings(&mut self.0); }
    }
    pub(crate) fn zeroize_json_strings(value: &mut Value) {
      match value.take() {
        Value::String(mut text) => text.zeroize(),
        Value::Array(mut values) => values.iter_mut().for_each(zeroize_json_strings),
        Value::Object(values) => {
          for (mut name, mut child) in values {
            name.zeroize();
            zeroize_json_strings(&mut child);
          }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
      }
    }`;
  assert.deepEqual(verified(source, ""), ["serde_json"]);
  assert.deepEqual(verified(source, "", { pinned: false }), []);
  assert.deepEqual(verified(source + 'include!("other.rs");', ""), []);
  for (const mutation of [
    source.replace("Verified(Value)", "Verified(pub Value)"), source.replace("pub(crate) fn new", "pub fn new"),
    source.replace("&Value", "Value"), source.replace("name.zeroize();", ""),
    source.replace("impl Drop", "#[cfg(test)] impl Drop"), source.replace("self.0);", "self.1);"),
    source + "fn emit() { Value::Object(fields); }", source + "fn emit() { use serde_json::to_vec; }",
    source + "fn parse() { from_slice(data); }", source + "type Alias = Value;",
  ]) assert.deepEqual(verified(mutation, ""), [], mutation);
});

test("role checks cover only the borrowed JSON parameter and the read-only method pointer", () => {
  const text = "use serde_json::{Map as JsonMap, Value as JsonValue}; " +
    "fn validate(meta: &JsonMap<String, JsonValue>) -> bool { meta.get(key).and_then(JsonValue::as_str).is_some() }";
  assert.deepEqual(verified(text, ""), ["serde_json"]);
  assert.deepEqual(verified(text, "", { pinned: false }), []);
  const lookup = text.slice(0, text.indexOf("fn validate")) +
    'fn validate(meta: &JsonValue) -> Result<(), Fault> { let map = meta.get("options")' +
    '.and_then(JsonValue::as_object).ok_or_else(fault)?; check(map) }';
  assert.deepEqual(verified(lookup, ""), ["serde_json"]);
  assert.deepEqual(verified(lookup.replace("as_object", "Object"), ""), []);
  assert.deepEqual(verified(lookup.replace(".ok_or_else", ".cloned().ok_or_else"), ""), []);
  const copy = "fn ids() { matches.map(<[QueryId]>::to_vec); }";
  assert.deepEqual(verified(text + copy, ""), ["serde_json"]);
  for (const mutation of [
    text + copy.replace("<[QueryId]>::", "serde_json::"),
    text + "fn encode() { to_vec(value); }",
    "pub " + text, "#[cfg(test)] " + text,
    text.replace("&JsonMap", "JsonMap"),
    text.replace("JsonValue::as_str", "JsonValue::from"),
    text.replace("JsonValue::as_str", "JsonValue::String"),
    text.replace("bool", "JsonValue"),
    text + "fn write() { serde_json::to_writer(out, obj); }",
    text + "fn make() { let value = JsonValue::String(s); }",
    text + "fn make() { let value = JsonValue::Object(map); }",
    text + "fn call() { emit!(JsonValue::Null); }",
    text + "fn call() { serde_json::from_slice(data); }",
    text + "fn call() { json!({}); }",
    text + "fn call() { let x = JsonMap::new(); }",
    text + "type Alias = JsonValue;",
    text + 'include!("other.rs");',
    text + "use crate::*;",
  ]) assert.deepEqual(verified(mutation, ""), [], mutation);
});

test("fully qualified inspection requires registry references and leaves all codec calls blocking", () => {
  const text = "fn check(meta: &serde_json::Map<String, serde_json::Value>) -> bool { " +
    "meta.get(key).and_then(serde_json::Value::as_str).is_some() }";
  assert.equal(verified(text, "").length, 3);
  assert.deepEqual(verified(text, "", { pinned: false }), []);
  for (const mutation of [
    text.replace("&serde_json", "serde_json"),
    text.replace("::as_str", "::String"),
    text.replace("::as_str", "::from"),
    "use proxy as serde_json; " + text,
    text + "fn change() { let x = serde_json::Value::Object(values); }",
    "macro_rules! proxy { () => {" + text + "} }",
  ]) assert.deepEqual(verified(mutation, ""), [], mutation);
});

test("private Value imports cover only borrowed map parameters and string lookups", () => {
  const text = `use serde_json::Value;
    include!("model.rs");
    fn field<'a>(map: &'a serde_json::Map<String, Value>, key: &str) -> Option<&'a str> {
      map.get(key).and_then(Value::as_str)
    }
    fn lookup(map: &serde_json::Map<String, Value>) -> Option<&str> { field(map, "id") }
    fn label(value: &Value) -> Option<&str> { value.get("label").and_then(Value::as_str) }`;
  const modelSource = "struct Model { id: u64 }";
  assert.deepEqual(verified(text, modelSource), ["serde_json", "serde_json", "serde_json"]);
  const projected = text.slice(0, text.indexOf("fn label")) + `fn label(value: &Value) -> Result<Option<&str>, ()> {
    let value = value.as_object().ok_or(())?;
    Ok(value.get("label").and_then(Value::as_str))
  }`;
  assert.deepEqual(verified(projected, modelSource), ["serde_json", "serde_json", "serde_json"]);
  assert.deepEqual(verified(text, modelSource, { pinned: false }), []);
  assert.deepEqual(verified(text, modelSource, { generated: false }), []);
  for (const altered of [
    text.replace("use serde_json", "pub use serde_json"),
    "use other as serde_json; " + text,
    text.replace("map: &serde_json", "map: serde_json"),
    text.replace("&'a serde_json", "&'a mut serde_json"),
    text.replace("String, Value>", "String, Other>"),
    text.replace("value: &Value", "value: Value"),
    text.replace("Value::as_str", "Value::String"),
    text.replaceAll("Value::as_str", "other"),
    text.replace("map.get(key)", "serde_json::from_str(key)"),
    text.replace("map.get(key)", "let copy = map.clone(); map.get(key)"),
    text.replace("field(map,", "other::field(map,"),
    text.replace("field(map,", "forward(map,"),
    text.replace("field(map,", "let field = capture; field(map,"),
    text.replace("field(map,", "let copy = map.to_owned(); field(map,"),
    projected.replace("value.get", "value.clone().get"),
    text.replace("fn field", "pub fn field"),
    text.replace("fn field", "unsafe fn field"),
    text.replace("value.get", "capture(value); value.get"),
    text + "fn create() -> Value { Value::Null }",
    text + "use Value as Json;",
    text + "use serde_json::from_slice as decode;",
    text + "struct Stored<'a> { map: &'a serde_json::Map<String, Value> }",
    text + "mod inner { fn next(v: &Value) {} }",
  ]) {
    assert.notEqual(altered, text);
    assert.deepEqual(verified(altered, modelSource), [], altered);
  }
});

test("destructuring claims is not permission to construct new values", () => {
  const text = "use serde_json::Value as JsonValue; fn valid(input: &JsonValue) -> bool { " +
    "let JsonValue::Array(values) = input else { return false; }; !values.is_empty() }";
  assert.deepEqual(verified(text, ""), ["serde_json"]);
  for (const mutation of [
    text.replace("let JsonValue", "let value = JsonValue"),
    text.replace("input: &", "input: "),
    text.replace("let JsonValue", "let mapped = wrap!(JsonValue"),
    text.replace("values) = input else", "values); if false"),
    text + "impl From<Foo> for JsonValue {}",
  ]) assert.deepEqual(verified(mutation, ""), [], mutation);
});

function cleanupEvidence(source, zeroize, serde_json = "1") {
  const cargo = () => new Map([[".", { package: {}, dependencies: { serde_json, zeroize } }]]);
  const references = generatedBindings(new Set(), assert.fail, cargo, assert.fail);
  return verified(source, "", { references });
}

test("the iterative cleanup role requires both key and value clearing and forbids extra codecs", () => {
  const text = `use serde_json::Value as JsonValue;
    use zeroize::Zeroize;
    enum Children { Array(std::vec::IntoIter<JsonValue>), Object(serde_json::map::IntoIter), }
    impl Children {
      fn next_value(&mut self) -> Option<JsonValue> {
        match self {
          Self::Array(values) => values.next(),
          Self::Object(entries) => {
            let (mut key, item) = entries.next()?;
            zeroize_sensitive_string(&mut key);
            Some(item)
          }
        }
      }
    }
    fn zeroize_sensitive_string(value: &mut String) { value.zeroize(); }
    pub(crate) fn zeroize_json_value(value: &mut JsonValue) {
      let mut current = value.take();
      let mut pending = Vec::new();
      loop {
        match current {
          JsonValue::Array(items) => pending.push(Children::Array(items.into_iter())),
          JsonValue::Object(map) => pending.push(Children::Object(map.into_iter())),
          JsonValue::String(mut text) => zeroize_sensitive_string(&mut text),
          JsonValue::Null | JsonValue::Bool(_) | JsonValue::Number(_) => {}
        }
        while let Some(children) = pending.last_mut() {
          if let Some(item) = children.next_value() { current = item; break; }
          pending.pop();
        }
        if pending.is_empty() { return; }
      }
    }`;
  assert.equal(cleanupEvidence(text, "1").length, 2);
  assert.deepEqual(cleanupEvidence(text), []);
  for (const changed of [
    text.replace("value.zeroize();", ""),
    text.replace("value.zeroize();", "return; value.zeroize();"),
    text.replace("value.zeroize();", "let copy = value.clone(); value.zeroize();"),
    text.replace("zeroize_sensitive_string(&mut key);", "if false { zeroize_sensitive_string(&mut key); }"),
    text.replace("let mut current", "if value.is_array() { return; } let mut current"),
    text.replace("pending.pop();", "return; pending.pop();"),
    text + "mod zeroize { pub trait Zeroize {} }",
    text.replace("zeroize_sensitive_string(&mut key);", ""),
    text.replace("value.take()", "value.clone()"),
    text.replace("pending.pop();", "pending.pop(); JsonValue::Null;"),
    text.replace("pending.pop();", "pending.pop(); serde_json::to_vec(value);"),
    text.replace("impl Children", "#[cfg(test)] impl Children"),
    text + "fn extra() { serde_json::from_slice(input); }",
  ]) assert.deepEqual(cleanupEvidence(changed, "1"), [], changed);
});

test("a self-contained iterator can wipe keys and strings directly without authorizing a codec", () => {
  const text = `use serde_json::Value as JsonValue;
    use zeroize::Zeroize;
    enum Children { Array(std::vec::IntoIter<JsonValue>), Object(serde_json::map::IntoIter), }
    impl Children {
      fn next_value(&mut self) -> Option<JsonValue> {
        match self {
          Self::Array(items) => items.next(),
          Self::Object(entries) => {
            let (mut key, item) = entries.next()?;
            key.zeroize();
            Some(item)
          }
        }
      }
    }
    pub(crate) fn zeroize_json_value(value: &mut JsonValue) {
      let mut pending = Vec::new();
      let mut current = value.take();
      loop {
        match current {
          JsonValue::String(mut text) => text.zeroize(),
          JsonValue::Array(items) => pending.push(Children::Array(items.into_iter())),
          JsonValue::Object(map) => pending.push(Children::Object(map.into_iter())),
          JsonValue::Null | JsonValue::Bool(_) | JsonValue::Number(_) => {}
        }
        current = loop {
          let Some(children) = pending.last_mut() else { return; };
          if let Some(child) = children.next_value() { break child; }
          pending.pop();
        };
      }
    }`;
  const observed = text.replace("key.zeroize()", "zeroize_sensitive_string(&mut key)")
    .replace("text.zeroize()", "zeroize_sensitive_string(&mut text)") + `
    fn zeroize_sensitive_string(value: &mut String) {
      let observe_test_zeroization = cfg!(test) && value == TEST_ZEROIZE_SENTINEL;
      value.zeroize();
      if observe_test_zeroization {
        ZEROIZE_OBSERVATION.with(|observation| {
          let (observed, cleared) = observation.get();
          observation.set((observed.saturating_add(1), cleared + usize::from(value.is_empty()),));
        });
      }
    }
    pub(crate) const TEST_ZEROIZE_SENTINEL: &str = "cleanup-test";
    std::thread_local! {
      pub(crate) static ZEROIZE_OBSERVATION: std::cell::Cell<(usize, usize)> =
        const { std::cell::Cell::new((0, 0)) };
    }`;
  assert.deepEqual(cleanupEvidence(observed, "1"), ["serde_json", "serde_json"]);
  assert.deepEqual(cleanupEvidence(observed, { path: "replacement" }), []);
  for (const changed of [
    observed.replace("value.zeroize();", "if observe_test_zeroization { value.zeroize(); }"),
    observed.replace("value.zeroize();", "if !value.is_empty() { return; } value.zeroize();"),
    observed.replace("value.is_empty()", "capture(value)"),
    observed.replace('"cleanup-test"', 'lookup()'),
    observed.replace("let (mut key, item)", "if false { return None; } let (mut key, item)"),
    observed.replace("pending.pop();", "pending.clear();"),
    observed + "trait Extra {}",
  ]) assert.deepEqual(cleanupEvidence(changed, "1"), []);
  for (const name of ["zeroize_json_value", "zeroize_json_strings"]) {
    const direct = text.replace("zeroize_json_value", name);
    assert.deepEqual(cleanupEvidence(direct, "1"), ["serde_json", "serde_json"]);
    for (const dependency of [undefined, { path: "other", version: "1" }, { package: "other", version: "1" }]) {
      assert.deepEqual(cleanupEvidence(direct, dependency), []);
      assert.deepEqual(cleanupEvidence(direct, "1", dependency ?? null), []);
    }
    for (const altered of [
      direct.replace("key.zeroize();", "if false { key.zeroize(); }"),
      direct.replace("text.zeroize()", "text.clear()"),
      direct.replace("value.take()", "value.clone()"),
      direct.replace("break child;", "send(child);"),
      direct.replace("pending.pop();", "return;"),
      direct.replace("impl Children", "#[cfg(test)] impl Children"),
      direct.replace("pub(crate)", "pub"),
      direct + "fn encode(v: JsonValue) { serde_json::to_vec(&v); }",
      "mod zeroize { pub trait Zeroize {} }" + direct,
    ]) assert.deepEqual(cleanupEvidence(altered, "1"), []);
  }
});

test("an inspection-only crate needs registry serde_json without an unused serde dependency", () => {
  const text = "use serde_json::Value as JsonValue; fn check(value: &JsonValue) -> bool {" +
    " value.get(key).and_then(JsonValue::as_str).is_some() }";
  function runtime(dep, manifest = {}, files = [], workspace = {}) {
    const cargo = () => new Map([[".", { package: {}, workspace, dependencies: { serde_json: dep }, ...manifest }]]);
    return generatedBindings(new Set(files), assert.fail, cargo, assert.fail);
  }
  const references = runtime("1");
  assert.deepEqual(verified(text, "", { references }), ["serde_json"]);
  assert.deepEqual(verified(text, "", {
    references: runtime({ workspace: true }, {}, [], { dependencies: { serde_json: "1" } }),
  }), ["serde_json"]);
  assert.ok(!references.hasSerde(owner));
  assert.ok(!references.hasJsonRuntime("detached.rs"));
  for (const candidate of [
    runtime({ workspace: true }), runtime({ version: "1", git: "remote" }),
    runtime(undefined), runtime({ version: "1", package: "other" }), runtime({ version: "1", path: "../proxy" }),
    runtime({ version: "1", registry: "other" }), runtime("1", { patch: {} }),
    runtime("1", {}, [".cargo/config.toml"]), runtime("1", { lib: { path: "main.rs" } }),
    runtime("1", { target: { other: { dependencies: { serde_json: "1" } } } }),
  ]) assert.deepEqual(verified(text, "", { references: candidate }), []);
  for (const mutation of [
    text + " fn decode() { serde_json::from_str(input); }", text + " use serde::Serialize;",
    text + " fn emit() { let _ = JsonValue::String(item); }", text + " fn encode() { send!(value); }",
  ]) assert.deepEqual(verified(mutation, "", { references }), []);
});
