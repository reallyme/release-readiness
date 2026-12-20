// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { verifyPublishedPackagePolicy } from "../scripts/package-verification.mjs";
import { hasRequiredRunStep } from "../scripts/core-workflow-steps.mjs";
import {
  createDependencyResolutionSnapshot, resolveEnforcementStage, verifyDependencyResolutionSnapshot,
} from "../scripts/dependency-stages.mjs";
import { buildEcosystemDifferentialReport, ECOSYSTEM_CORPUS_ROLES } from "../scripts/ecosystem-regression.mjs";

const command = "npm run test:consumer-pack";
const workflow = `jobs:
  verify:
    steps:
      - name: Smoke
        run: ${command}
`;

test("package policy requires a complete API, canonical file list and actual consumer step", () => {
  const pkg = {
    name: "sdk",
    publishedSymbols: ["Verify"], requiredContractSymbols: ["Verify"], generatedContractSymbols: ["Verify"],
    packagedFiles: ["index.js", "package.json"], requiredFiles: ["index.js"],
    cleanConsumer: { workflow: "ci.yml", step: "Smoke", command, consumerProjectPath: "consumer/package.json" },
  };
  const check = spec => verifyPublishedPackagePolicy({
    packages: [spec], trackedFiles: new Set(["ci.yml", "consumer/package.json"]), readText: () => workflow,
  }).ok;
  assert.equal(check(pkg), true);
  assert.equal(check({ name: "sdk" }), false);
  for (const field of ["publishedSymbols", "generatedContractSymbols", "requiredContractSymbols", "packagedFiles", "cleanConsumer"]) {
    assert.equal(check({ ...pkg, [field]: undefined }), false);
  }
  for (const file of [".env", "../index.js", "dir/../secret", "./index.js", "/index.js"]) {
    assert.equal(check({ ...pkg, packagedFiles: [...pkg.packagedFiles, file], allowedExtraFiles: [file] }), false);
  }
});

test("a workflow must execute its evidence command in the same blocking step", () => {
  const check = text => hasRequiredRunStep("ci.yml", text, "Smoke", command);
  assert.equal(check(workflow), true);
  for (const bypass of [
    workflow.replace(command, "echo " + command),
    workflow.replace(command, command + " || true"),
    workflow.replace("run:", "continue-on-error: true\n        run:"),
    workflow.replace("steps:", "if: false\n    steps:"),
    workflow.replace("run:", "run: echo hello\n      - name: Other\n        run:"),
  ]) assert.equal(check(bypass), false);
});

test("the environment cannot be downgraded and resolution snapshots are compared in both directions", () => {
  for (const stage of ["", "development", "constructor"]) {
    assert.throws(() => resolveEnforcementStage(stage, { RELEASE_READINESS_STAGE: "ci" }), { code: "INVALID_STAGE" });
  }
  const snapshotPath = "resolution.json";
  const lock = "Cargo.lock";
  const approvedVersions = { owner: "1.0.0" };
  const snapshot = createDependencyResolutionSnapshot({ lockfiles: [lock], approvedVersions, readText: () => "data" });
  const check = (observedVersions, extra = [], input = snapshot) => verifyDependencyResolutionSnapshot({
    snapshotPath, observedVersions, trackedFiles: new Set([snapshotPath, lock, ...extra]),
    readText: path => path === snapshotPath ? JSON.stringify(input) : "data",
  }).ok;
  assert.equal(check(approvedVersions), true);
  assert.equal(check({}), false);
  assert.equal(check({ ...approvedVersions, extra: "1.0.0" }), false);
  assert.equal(check(approvedVersions, ["sub/package-lock.json"]), false);
  assert.equal(check(approvedVersions, [], { ...snapshot, lockfiles: [...snapshot.lockfiles, ...snapshot.lockfiles] }), false);
});

test("ecosystem deltas retain duplicates and require coverage and review before release", () => {
  const repositories = Object.keys(ECOSYSTEM_CORPUS_ROLES).map(name => ({
    name, baselineDiagnostics: [], candidateDiagnostics: [],
  }));
  const check = entries => buildEcosystemDifferentialReport({
    baselineVersion: "0.9.24", candidateVersion: "0.10.0", repositories: entries,
  });
  assert.equal(check(repositories).readyForRelease, true);
  assert.equal(check(repositories.slice(1)).readyForRelease, false);
  assert.throws(() => check([{ name: "ssi", baselineDiagnostics: [] }]), { code: "INVALID_ARGUMENT" });
  const issue = { rule: "CONTRACT-001", file: "lib.rs", message: "duplicate" };
  repositories[0].baselineDiagnostics.push(issue, issue);
  repositories[0].candidateDiagnostics.push(issue);
  const delta = check(repositories);
  assert.equal(delta.totals.removedTotal, 1);
  assert.equal(delta.totals.byClassification["unreviewed-removal"], 1);
  assert.equal(delta.readyForRelease, false);
});
