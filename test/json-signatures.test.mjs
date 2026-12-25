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
