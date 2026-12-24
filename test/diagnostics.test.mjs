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
import { reject, tokenize } from "../scripts/protobuf-lex.mjs";

const finding = Object.freeze({ rule: "CONTRACT-001", file: "a.rs", line: 7, symbol: "Value" });

test("source diagnostics distinguish incomplete evidence from contract and codec violations", () => {
  const collector = createDiagnosticCollector();
  const reasons = new Map([
    ["handwritten ProtoJSON field mapping", "CONTRACT-003"],
    ["handwritten JSON codec", "CONTRACT-003"],
    ["invalid architecture contract JSON", "CONTRACT-005"],
    ["handwritten public API without matching generated native declaration", "CONTRACT-002"],
    ["duplicate contract field set", "CONTRACT-001"],
    ["invalid generated source", "PROVENANCE-004"],
  ]);
  for (const [reason, rule] of reasons) {
    reject(() => {}, "source.rs", 5, reason, collector);
    assert.equal(collector.all().at(-1)?.rule, rule);
  }
  tokenize("/*", "rs", (line, reason) => reject(() => {}, "source.rs", line, reason, collector));
  const incomplete = collector.all().at(-1);
  assert.equal(incomplete?.rule, "EVIDENCE-004");
  assert.equal(incomplete?.classification, "insufficient-verification-evidence");
  assert.equal(incomplete?.severity, "error");
});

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

test("related locations are immutable, validated and included in deduplication", () => {
  const collector = createDiagnosticCollector();
  const site = { file: "src/api.rs", line: 1, column: 2 };
  for (const relatedLocations of [
    null, [], [site, site], [Object.create(site)], [null], [[site]], new Array(1),
    [{ ...site, column: 0 }], [{ ...site, column: 1.2 }], [{ ...site, line: "2" }],
    [{ ...site, file: " " }], [{ ...site, file: { toString: () => assert.fail("unexpected conversion") } }],
  ]) {
    assert.throws(() => collector.add({ ...finding, relatedLocations }), {
      code: POLICY_ERROR_CODES.INVALID_DIAGNOSTIC_FIELD,
    });
  }
  const relatedLocations = [site];
  const first = collector.add({ ...finding, relatedLocations });
  collector.add({ ...finding, relatedLocations: [{ column: 2, file: site.file, line: 1 }] });
  site.column = 17;
  collector.add({ ...finding, relatedLocations });
  relatedLocations.length = 0;
  assert.ok(first.relatedLocations);
  assert.ok(Object.isFrozen(first.relatedLocations) && Object.isFrozen(first.relatedLocations[0]));
  assert.deepEqual(collector.grouped()[0]?.locations.map(loc => loc.column), [2, 17]);
  assert.equal(collector.toJsonReport().summary.errors, 2);
  assert.match(collector.formatHuman(), /src\/api\.rs:1:17/u);
});

test("policy domains stay distinct from severity and evidence in JSON and SARIF", () => {
  const collector = createDiagnosticCollector();
  for (const rule of ["SOURCE-001", "SAFETY-001", "CONTRACT-001", "EVIDENCE-004"]) {
    collector.add({ rule, requirement: "override" });
  }
  const domains = ["maintainability", "security", "security", "verification"];
  assert.deepEqual(collector.all().map(item => item.requirement), domains);
  assert.deepEqual(collector.grouped().map(item => item.requirement).sort(), [...domains].sort());
  assert(collector.all().every(item => item.severity === "error"));
  assert.deepEqual(collector.toSarifReport().runs[0]?.results.map(r => r.properties.requirement), domains);
});
