// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  buildEcosystemDifferentialReport,
  diffRepositoryDiagnostics,
  ECOSYSTEM_CORPUS_ROLES,
} from "../scripts/ecosystem-regression.mjs";

const versions = { baselineVersion: "0.9.24", candidateVersion: "0.10.0" };
const finding = { rule: "CONTRACT-001", file: "src/lib.rs", line: 7 };
const repositories = Object.keys(ECOSYSTEM_CORPUS_ROLES).map(name => ({
  name,
  baselineDiagnostics: name === "codec" ? [finding] : [],
  candidateDiagnostics: [],
}));

test("a change of evidence or remedy cannot count as an unchanged finding", () => {
  for (const change of [
    { classification: "insufficient-verification-evidence" },
    { remediation: "verify-schema-owner" },
    { authoritativeSource: "other.proto" },
    { relatedFindings: 2 },
    { severity: "warning" },
  ]) {
    const diff = diffRepositoryDiagnostics({
      ...versions, repository: "codec", baselineDiagnostics: [finding, finding],
      candidateDiagnostics: [{ ...change, ...finding }, { ...finding }],
    });
    assert.equal(diff.summary.unchanged, 1);
    assert.equal(diff.summary.added, 1);
    assert.equal(diff.summary.removed, 1);
    assert.equal(diff.summary.netDelta, 0);
  }
});

test("removed evidence cannot clear a release using an addition label or inherited approval", () => {
  const corrected = { removedClassification: "corrected-false-positive" };
  /** @param {unknown} ruleMetadata */
  const report = ruleMetadata => buildEcosystemDifferentialReport({ ...versions, repositories, ruleMetadata });
  assert.equal(report({ "CONTRACT-001": corrected }).readyForRelease, true);
  assert.equal(report({ "CONTRACT-001": { removedClassification: "changed-evidence-requirement" } }).readyForRelease, false);
  for (const metadata of [
    Object.create({ "CONTRACT-001": corrected }),
    { "CONTRACT-001": Object.create(corrected) },
    { "CONTRACT-001": { removedClassification: "new-rule" } },
    { "CONTRACT-001": { removedClassification: "stronger-existing-rule" } },
    { "CONTRACT-001": { removedClassification: "misspelled" } },
    null,
  ]) assert.throws(() => report(metadata), { code: "INVALID_ARGUMENT" });
});

test("corpus comparisons reject empty repository names, sparse data and inherited inventories", () => {
  for (const name of ["", "   ", "codec\n", "codec\u0000"]) {
    assert.throws(() => buildEcosystemDifferentialReport({
      ...versions, repositories: [{ name, baselineDiagnostics: [], candidateDiagnostics: [] }],
    }), { code: "INVALID_ARGUMENT" });
  }
  for (const invalid of [
    Array(1),
    [Object.create({ name: "codec", baselineDiagnostics: [], candidateDiagnostics: [] })],
    [{ name: "codec", baselineDiagnostics: Array(1), candidateDiagnostics: [] }],
  ]) {
    assert.throws(() => buildEcosystemDifferentialReport({ ...versions, repositories: invalid }),
      { code: "INVALID_ARGUMENT" });
  }
});
