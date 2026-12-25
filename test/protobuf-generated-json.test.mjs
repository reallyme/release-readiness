// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { cargoManifestReader } from "../scripts/cargo-manifests.mjs";
import { dependencyRoot } from "../scripts/protobuf-bindings.mjs";
import { analyzeProtobufBindings } from "../scripts/protobuf-source.mjs";
import { generatedJsonSymbols } from "../scripts/rust-generated-json.mjs";
import { rustTokens } from "../scripts/rust-native-declarations.mjs";
import { rustSourceGraph } from "../scripts/rust-targets.mjs";

const consumer = "crates/claims/src/lib.rs";
const schema = "crates/proto/proto/identity/json/v1/value.proto";
const entry = "crates/proto/src/generated.rs";
const directory = "crates/proto/src/generated/buffa/";
const modulePath = directory + "identity.json.v1.mod.rs";
const body = directory + "identity.json.v1.value.rs";
const prefix = "reallyme_ssi_proto::generated::json::";
const binding = "use " + prefix + "JsonValue;";
const accept = "fn check(_: &JsonValue) {}";
const inspector = "scripts/architecture/inspector/src/";
const inspection = inspector + "generated/";
const model = "use crate::model::{Observation, PathFact, Rule, RustFacts, UseFact};";

function fixture(source, extra = {}, generated = [modulePath, body]) {
  const files = new Map(Object.entries({
    "crates/proto/Cargo.toml": '[package]\nname="reallyme-ssi-proto"',
    "crates/proto/src/lib.rs": "pub mod generated;",
    [entry]: '#[path = "generated/buffa/identity.json.v1.mod.rs"] pub mod json;',
    [schema]: "package identity.json.v1; message JsonValue {}",
    [modulePath]: 'include!("identity.json.v1.value.rs");',
    [body]: "pub struct JsonValue {} impl ::buffa::Message for JsonValue {}",
    "crates/claims/Cargo.toml": '[package]\nname="claims"\n[dependencies]\nreallyme-ssi-proto={path="../proto"}',
    [consumer]: source,
    ...extra,
  }));
  const trackedFiles = new Set(files.keys());
  const readText = path => files.get(path);
  const cargo = cargoManifestReader(trackedFiles, readText);
  const sources = { trackedFiles, readText, cargo, generated: new Set(generated) };
  const graph = rustSourceGraph(sources, assert.fail);
  const ranges = generatedJsonSymbols(sources, graph,
    dir => dependencyRoot(cargo(), dir, "reallyme-ssi-proto") === "crates/proto");
  return {
    sites(path = consumer) {
      const tokens = rustTokens(readText(path));
      return ranges(path, tokens).map(({ start, end }) => tokens.slice(start, end).map(t => t.value).join(""));
    },
    codecs() {
      const errors = [];
      analyzeProtobufBindings({ ...sources, fail: e => errors.push(e) }, sources.generated);
      return errors.filter(e => e.includes(consumer) && /codec/iu.test(e));
    },
  };
}

test("a reproduced Buffa type has no effect on adjacent Serde or unrelated paths", () => {
  const source = 'use ' + prefix + '{__buffa::oneof::json_value::Kind, JsonValue};\n' + accept;
  const valid = fixture(source);
  assert.deepEqual(valid.sites(), ["JsonValue", "JsonValue"]);
  assert.deepEqual(valid.codecs(), []);
  for (const statement of ["x.serialize(writer);", "serde_json::to_vec(&x);", "other::JsonValue::read();"]) {
    const mixed = fixture(source + "\nfn write() { " + statement + " }");
    assert.deepEqual(mixed.sites(), valid.sites());
    assert.ok(mixed.codecs().length, statement);
  }
  assert.deepEqual(fixture("fn check(_: " + prefix + "JsonValue) {}").sites(), ["JsonValue"]);
});

test("Cargo identity, schema, public module, generated include and implementation are all required", () => {
  for (const extra of [
    { "crates/claims/Cargo.toml": '[package]\nname="claims"\n[dependencies]\nreallyme-ssi-proto="1"' },
    { "crates/proto/Cargo.toml": '[package]\nname="reallyme-ssi-proto"\n[lib]\nname="other"' },
    { "crates/proto/src/lib.rs": '#[path="alternate.rs"] pub mod generated;' },
    { [entry]: 'emit!{#[path = "generated/buffa/identity.json.v1.mod.rs"] pub mod json;}' },
    { [modulePath]: 'include!("different.rs");' },
    { [body]: "pub struct JsonValue {}" },
    { [schema]: "package other; message JsonValue {}" },
  ]) assert.deepEqual(fixture(binding + accept, extra).sites(), []);
  for (const proof of [[body], [modulePath], []]) {
    const incomplete = fixture(binding + accept, {}, proof);
    assert.deepEqual(incomplete.sites(), []);
    assert.ok(incomplete.codecs().length);
  }
});

test("unrelated imports, shadows and nested scopes cannot prove an unqualified JSON name", () => {
  for (const decoy of [
    "use serde_json::Value as JsonValue;", "use other::JsonValue;", "type JsonValue = Other;",
    "use other as reallyme_ssi_proto;", "use foreign::*;", "struct JsonValue;",
    "fn mask<JsonValue>(_: JsonValue) {}",
  ]) assert.deepEqual(fixture(binding + decoy + accept).sites(), [], decoy);
  for (const decoy of ["quote!(" + binding + ");", "mod child {" + binding + "}"]) {
    assert.deepEqual(fixture(decoy + accept).sites(), []);
  }
  assert.deepEqual(fixture(binding + "mod child {" + accept + "}").sites(), ["JsonValue"]);
  assert.deepEqual(fixture('fn local() {' + binding + accept + '}' + accept).sites(), ["JsonValue", "JsonValue"]);
  assert.deepEqual(fixture("use " + prefix + "JsonValue as Model;" + accept).sites(), ["JsonValue"]);
});

test("only identical cfg gates share an import with a guarded function", () => {
  const guard = '#[cfg(all(test, feature="native"))]';
  const source = "#![cfg(any(test,kani))]" + guard + binding + guard + "pub(crate) " + accept +
    '#[cfg(all(test, feature="wasm"))]' + accept + accept;
  assert.deepEqual(fixture(source).sites(), ["JsonValue", "JsonValue"]);
});

test("literal includes share imports, whereas a module needs its own super binding", () => {
  const part = "crates/claims/src/part.rs";
  const other = "crates/claims/src/other.rs";
  const files = { [part]: binding, [other]: accept };
  assert.deepEqual(fixture('include!("part.rs"); include!("other.rs");', files).sites(other), ["JsonValue"]);
  assert.deepEqual(fixture('mod part; mod other;', files).sites(other), []);
  assert.deepEqual(fixture(binding + 'mod other;', { [other]: "use super::JsonValue;" + accept }).sites(other),
    ["JsonValue", "JsonValue"]);
});

test("inspector rule labels must bind to regenerated constants and an observation call", () => {
  const path = inspector + "rust.rs";
  const module = inspection + "ssi.inspection.v1.mod.rs";
  const facts = inspection + "ssi.inspection.v1.syntax.rs";
  const report = "self.observation(Rule::JsonBuilder, span, detail);";
  const files = {
    [inspector + "main.rs"]: "mod generated; mod rust; use generated::ssi::inspection::v1 as model;",
    [path]: model + "fn read() {" + report + "other(Rule::JsonBuilder, data);}",
    [inspection + "mod.rs"]: 'pub mod ssi { pub mod inspection { pub mod v1 { use super::*; include!("ssi.inspection.v1.mod.rs"); } } }',
    [module]: 'include!("ssi.inspection.v1.syntax.rs");',
    [facts]: "pub enum Rule { RULE_JSON_BUILDER } impl Rule { pub const JsonBuilder: Self = Self::RULE_JSON_BUILDER; }",
    "crates/proto/tools/inspection/ssi/inspection/v1/syntax.proto":
      "package ssi.inspection.v1; enum Rule { RULE_JSON_BUILDER = 1; }",
  };
  const generated = [inspection + "mod.rs", module, facts];
  assert.deepEqual(fixture("", files, generated).sites(path), ["JsonBuilder"]);
  assert.deepEqual(fixture("", files, [facts, module]).sites(path), []);
  assert.deepEqual(fixture("", { ...files, [path]: files[path] + "type Rule = Other;" }, generated).sites(path), []);
  assert.deepEqual(fixture("", { ...files, [path]: files[path] + "use other::Rule;" }, generated).sites(path), []);
  const decoy = files[facts].replace("impl Rule", "impl Other");
  assert.deepEqual(fixture("", { ...files, [facts]: decoy }, generated).sites(path), []);
  assert.deepEqual(fixture("", { ...files, [facts]: "pub enum Rule {}" }, generated).sites(path), []);
});
