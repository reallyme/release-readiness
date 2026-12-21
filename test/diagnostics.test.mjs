// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  createDiagnosticCollector,
  POLICY_ERROR_CODES,
  PolicyError,
} from "../scripts/diagnostics.mjs";

const finding = Object.freeze({ rule: "CONTRACT-001", file: "a.rs", line: 7, symbol: "Value" });

test("the order of observations cannot hide a blocking diagnostic", () => {
  for (const order of [["warning", "error"], ["error", "warning"]]) {
    const collector = createDiagnosticCollector();
    for (const severity of order) {
      collector.add({ ...finding, severity });
      collector.add({ severity, ...finding });
    }
    assert.equal(collector.hasErrors(), true);
    assert.deepEqual(collector.toJsonReport().summary, {
      total: 2, errors: 1, warnings: 1, notes: 0, rootCauses: 2,
    });
    const [run] = collector.toSarifReport().runs;
    assert.ok(run);
    assert.deepEqual(run.results.map(result => result.level), order);
    assert.match(collector.formatHuman(), /\(error\/contract-ownership\)/u);
  }
});

test("distinct evidence, remedies and weights survive deduplication", () => {
  const collector = createDiagnosticCollector();
  collector.add(finding);
  collector.add({ ...finding, relatedFindings: 3 });
  collector.add({ ...finding, classification: "insufficient-verification-evidence" });
  collector.add({ ...finding, remediation: "resolve-ownership" });
  collector.add({ ...finding, authoritativeSource: "one.proto" });
  collector.add({ ...finding, authoritativeSource: "two.proto" });
  assert.equal(collector.all().length, 6);
  assert.deepEqual(collector.grouped().map(group => group.relatedFindings), [4, 1, 1, 1, 1]);
});

test("identical short names in different files need a shared source for grouping", () => {
  for (const authoritativeSource of [null, "", "  ", "shared.proto"]) {
    const collector = createDiagnosticCollector();
    for (const file of ["one.rs", "two.rs"]) collector.add({ ...finding, file, authoritativeSource });
    assert.equal(collector.grouped().length, authoritativeSource === "shared.proto" ? 1 : 2);
  }
});

test("invalid diagnostic inputs are rejected without invoking their string conversion", () => {
  const collector = createDiagnosticCollector();
  const invalid = { toString: () => assert.fail("unexpected conversion") };
  for (const key of ["rule", "classification", "severity"]) {
    const code = key === "rule" ? POLICY_ERROR_CODES.UNKNOWN_DIAGNOSTIC_RULE : POLICY_ERROR_CODES.INVALID_DIAGNOSTIC_FIELD;
    assert.throws(() => collector.add({ ...finding, [key]: invalid }), { name: "PolicyError", code });
  }
  assert.deepEqual(collector.all(), []);
});

test("individual and grouped finding counts must be exact positive integers", () => {
  const collector = createDiagnosticCollector();
  for (const relatedFindings of [null, 0, -1, 1.5, "1", Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => collector.add({ ...finding, relatedFindings }), PolicyError);
  }
  collector.add({ ...finding, relatedFindings: Number.MAX_SAFE_INTEGER });
  collector.add({ ...finding, line: 8 });
  assert.throws(collector.toJsonReport, { code: POLICY_ERROR_CODES.INVALID_DIAGNOSTIC_FIELD });
  assert.throws(collector.formatHuman, PolicyError);
});
