// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";
import { createDiagnosticCollector, PolicyError } from "../scripts/diagnostics.mjs";

test("invalid source readers stop verification before an inventory can be accepted", () => {
  for (const value of [undefined, null, new Uint8Array(), { toString: () => assert.fail("unexpected conversion") }]) {
    const collector = createDiagnosticCollector();
    assert.throws(() => assertProtobufSources({
      trackedFiles: new Set(["contract.proto"]), readText: () => value, collector,
      fail: () => assert.fail("a reader failure is not a policy violation"),
    }), PolicyError);
    const [issue] = collector.all();
    assert.equal(issue?.rule, "EVIDENCE-004");
    assert.equal(issue?.file, "contract.proto");
    assert.equal(collector.hasErrors(), true);
  }
});

test("collecting native declaration failures also checks adjacent items", () => {
  const files = new Map([
    ["schema/ledger.proto", 'syntax = "proto3"; message Transfer {}'],
    ["src/bridge.rs", "#[wasm_bindgen]\npub struct Draft {}\npub fn adjacent() {}"],
  ]);
  const findings = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: (path) => files.get(path),
    fail: (reason) => findings.push(reason),
  });
  assert.ok(findings.some((reason) => reason.includes(":1 ") && /without matching generated native declaration/u.test(reason)));
  assert.ok(findings.some((reason) => reason.includes(":3 ") && /handwritten public API/u.test(reason)));
});

test("pending generation cannot authorize an ABI export or establish handwritten authorship", () => {
  const signature = '#[unsafe(no_mangle)] pub extern "C" fn version() -> u32 { 1 }';
  const files = new Map([
    ["schema.proto", "message Transfer {}"],
    ["buf.gen.yaml", "plugins:\n  - local: tool\n    out: target-api\n"],
    ["target-api/native.rs", "// @generated\n" + signature],
    ["target-api/manual.rs", signature],
    ["src/bridge.rs", "// @generated\n" + signature],
  ]);
  const collector = createDiagnosticCollector();
  const errors = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: p => files.get(p), collector, fail: m => errors.push(m),
    provenanceManifestPath: "proof/manifest.json",
  });
  const report = collector.all();
  assert.equal(errors.length, report.length);
  assert.ok(report.every(d => d.severity === "error"));
  assert.equal(report.filter(d => d.rule === "PROVENANCE-005").length, 1);
  const abi = report.filter(d => d.rule === "CONTRACT-002" && d.message.includes("matching generated native"));
  assert.equal(abi.length, 3);
  const candidate = abi.find(d => d.file === "target-api/native.rs");
  assert.equal(candidate.classification, "insufficient-verification-evidence");
  assert.equal(candidate.authoritativeSource, "proof/manifest.json");
  assert.equal(candidate.rootCause, "unverified-native-export");
  assert.equal(candidate.line, 2);
  assert.ok(abi.every(d => d === candidate || d.classification === "policy-violation"));
});
