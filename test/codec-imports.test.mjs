// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";

test("fieldless Rust errors distinguish failure names from serialization traits", () => {
  const source = `use thiserror::Error;
#[derive(Debug, Error)]
enum EvidenceErrorReason {
    #[error("invalid fixture")]
    InvalidFixture,
    #[error("serialization failed")]
    Serialize,
    #[error("output failed")]
    Output,
}`;
  function codecs(text) {
    const files = new Map([["spec.proto", "message Evidence {}"], ["src/emit.rs", text]]);
    const collector = createDiagnosticCollector();
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: path => files.get(path),
      collector, fail: () => {} });
    return collector.all().filter(item => item.rule === "CONTRACT-003").map(item => item.line);
  }
  assert.deepEqual(codecs(source), []);
  assert.deepEqual(codecs(source.replace("ErrorReason", "Error").replace("Serialize", "Deserialize")), []);
  for (const operation of [
    "use serde::Serialize;", "#[derive(Deserialize)] struct Row;", "impl Serialize for Row {}",
    "fn write<T: Serialize>() {}", "fn read() { serde_json::from_slice(data); }",
  ]) assert.deepEqual(codecs(source + "\n" + operation), [11], operation);

  for (const uncertain of [
    source.replace("enum", "pub enum"), source.replace("enum", "#[custom] enum"),
    source.replace("Serialize,", "Serialize(u32),"), source.replace("Output,", "Output = 3,"),
    source.replace("Output,", "Serialize,"), source.replace("Output,", "nested!(),"),
    source.replace("Debug, Error", "Debug, Error, Serialize"),
    source.replace('error("serialization failed")', "error(message!())"),
    "expand! { " + source + " }", source.slice(0, -1),
  ]) assert.ok(codecs(uncertain).includes(7), uncertain);
});

test("codec imports require proof and never authorize handwritten uses", () => {
  for (const [file, binding, operation] of [
    ["app.rs", "use serde::{de::value::StrDeserializer,\nDeserialize};", "#[derive(Deserialize)] struct Row;"],
    ["lib.rs", "use serde_json::{Value, json};", "fn payload() { json!({}); }"],
    ["src/handler.rs", "use super::{Id, Deserialize};", "fn read() { serde_json::from_slice(data); }"],
    ["jobs/tool.py", "import json", "json.loads(data)"],
    ["apps/demo/scripts/run.py", "import json as codec", "codec.loads(data)"],
  ]) {
    const scan = source => {
      const files = new Map([["spec.proto", "message Entry {}"], [file, source]]);
      const collector = createDiagnosticCollector();
      const failures = [];
      assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: path => files.get(path),
        collector, fail: message => failures.push(message) });
      const result = collector.all();
      assert.equal(result.length, failures.length);
      assert.ok(result.every(d => d.rule === "CONTRACT-003" && d.severity === "error"));
      return result;
    };
    const imported = scan(binding);
    assert.equal(imported.length, 1);
    assert.equal(imported[0].rootCause, "unverified-codec-import");
    assert.equal(imported[0].classification, "insufficient-verification-evidence");
    const both = scan(binding + "\n" + operation);
    assert.equal(both.length, binding === "import json" ? 1 : 2);
    assert.ok(both.some(d => d.classification === "policy-violation" && d.rootCause === "handwritten-wire-codec"));
  }
});

test("only fully traced Python imports collapse into their blocking call sites", () => {
  function findings(body) {
    const files = new Map([["spec.proto", "message Entry {}"], ["src/api.py", "import json\n" + body]]);
    const collector = createDiagnosticCollector();
    const failures = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: file => files.get(file),
      collector, fail: message => failures.push(message) });
    assert.equal(collector.all().length, failures.length);
    return collector.all().filter(d => d.rule === "CONTRACT-003").map(d => [d.line, d.rootCause]);
  }
  const reported = "handwritten-wire-codec";
  const direct = 'name = "📦"; json.dump(json.loads(data), file)\n';
  assert.deepEqual(findings(direct + "json.load(file)"), [[2, reported], [3, reported]]);
  for (const extra of ["forward(json)", "other = json.dumps", "getattr(json, name)(value)",
    "json = other", "from other import *", "json.loads = custom", "def _read(json): return json",
    'text = f"{json.dumps(value)}"', "json.unknown(value)", "def _read():\n    import other as json"]) {
    assert.ok(findings(direct + extra).some(([line, reason]) => line === 1 && reason === "unverified-codec-import"), extra);
  }
  assert.deepEqual(findings('text = f"{json.dumps(value)}"'), [[1, "unverified-codec-import"]]);
});

function rustFindings(source) {
  const files = new Map([["spec.proto", "message Entry {}"], ["src/main.rs", source]]);
  const collector = createDiagnosticCollector();
  const errors = [];
  assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: file => files.get(file),
    collector, fail: message => errors.push(message) });
  const findings = collector.all();
  assert.equal(findings.length, errors.length);
  assert.ok(findings.every(d => d.severity === "error"));
  return findings.filter(d => d.rule === "CONTRACT-003");
}

test("private Serde imports are resolved only by matching, independently blocked derives", () => {
  const imported = "use serde::{Deserialize, Serialize};\n";
  const row = "#[derive(Debug, Deserialize, Serialize)] struct Row { text: String }";
  for (const [text, line] of [[imported + row, 2], [row + "\n" + imported, 1]]) {
    assert.deepEqual(rustFindings(text).map(d => [d.line, d.rootCause]), [[line, "handwritten-wire-codec"]]);
  }
  const output = "fn save() { serde_json::to_vec(&row); }";
  for (const source of [
    imported + output, imported + row.replace(", Serialize", ""), imported + row.replace("Deserialize", "serde::Deserialize"),
    imported + "#[cfg(test)] " + row, imported + "mod nested { " + row + " }",
    "pub " + imported + row, "#[cfg(unix)] " + imported + row, imported + "fn f() { body.serialize(out); }" + row,
    imported.replace("Serialize", "Serialize as Write") + row, imported + 'include!("model.rs");',
    imported + 'const SOURCE: &str = "#[derive(Deserialize, Serialize)]";',
  ]) assert.ok(rustFindings(source).some(d => d.rootCause === "unverified-codec-import"), source);
  assert.equal(rustFindings(imported + row + "\n" + output).filter(d => d.rootCause === "handwritten-wire-codec").length, 2);
});

test("a JSON Value import must serve only fields of the reported models", () => {
  const imported = "use serde::Deserialize;\nuse serde_json::Value;\n";
  const row = "#[derive(Deserialize)] struct Row { a: Value, b: Option<Value> }";
  assert.deepEqual(rustFindings(imported + row).map(d => d.line), [3]);
  for (const source of [row.replaceAll("Value", "String"), row + " fn get() -> Value { data }",
    row + " struct Other { v: Value }", row + " fn send() { Value::from(data); }",
    row.replace("Deserialize", "Debug"), row.replace("a: Value, b: Option<Value>", "a: crate::Value")]) {
    assert.ok(rustFindings(imported + source).some(d => d.line === 2 && d.rootCause === "unverified-codec-import"), source);
  }
});
