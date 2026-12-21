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
