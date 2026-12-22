// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";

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
