// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { groupDiagnosticsByRootCause } from "./diagnostics.mjs";

// Policy versioning and ecosystem-wide differential regression analysis.
// Compares baseline vs candidate release-readiness findings across the
// representative ReallyMe corpus before a policy release is adopted.

export const ECOSYSTEM_CORPUS_ROLES = Object.freeze({
  crypto: "Security-sensitive primitives and native SDKs",
  codec: "Encoding, parsing and canonicalization",
  jose: "Protocol and SDK contracts",
  cose: "Binary protocol contracts",
  buffa: "Generation and runtime",
  ssi: "Large-scale domain architecture",
  "release-readiness": "Self-compliance",
});

export const DELTA_CLASSIFICATIONS = Object.freeze([
  "new-rule",
  "stronger-existing-rule",
  "corrected-false-positive",
  "corrected-false-negative",
  "changed-evidence-requirement",
]);

function diagnosticKey(item) {
  return JSON.stringify([
    item.rule,
    item.file ?? null,
    item.line ?? null,
    item.symbol ?? null,
    item.rootCause ?? null,
  ]);
}

function classifyAddedFinding(finding, baselineRules, ruleMetadata) {
  const meta = ruleMetadata[finding.rule];
  if (meta?.classification !== undefined && DELTA_CLASSIFICATIONS.includes(meta.classification)) {
    return meta.classification;
  }
  if (finding.classification === "insufficient-verification-evidence" ||
      finding.category === "verification-evidence" ||
      finding.category === "generated-provenance") {
    return "changed-evidence-requirement";
  }
  if (!baselineRules.has(finding.rule)) {
    return "new-rule";
  }
  return "stronger-existing-rule";
}

function classifyRemovedFinding(finding, ruleMetadata) {
  const meta = ruleMetadata[finding.rule];
  if (meta?.removedClassification !== undefined &&
      DELTA_CLASSIFICATIONS.includes(meta.removedClassification)) {
    return meta.removedClassification;
  }
  return "corrected-false-positive";
}

// Produce a structured differential report comparing baseline vs candidate
// diagnostics for a single repository.
export function diffRepositoryDiagnostics({
  repository,
  baselineVersion,
  candidateVersion,
  baselineDiagnostics = [],
  candidateDiagnostics = [],
  baselineRuleCatalog = null,
  ruleMetadata = {},
}) {
  const baselineRules = new Set(
    baselineRuleCatalog ?? baselineDiagnostics.map((item) => item.rule),
  );
  const baselineByKey = new Map(baselineDiagnostics.map((item) => [diagnosticKey(item), item]));
  const candidateByKey = new Map(candidateDiagnostics.map((item) => [diagnosticKey(item), item]));

  const added = [];
  const removed = [];
  const unchangedCount = { count: 0 };

  for (const [key, item] of candidateByKey) {
    if (baselineByKey.has(key)) {
      unchangedCount.count += 1;
    } else {
      added.push({
        ...item,
        deltaClassification: classifyAddedFinding(item, baselineRules, ruleMetadata),
      });
    }
  }
  for (const [key, item] of baselineByKey) {
    if (!candidateByKey.has(key)) {
      removed.push({
        ...item,
        deltaClassification: classifyRemovedFinding(item, ruleMetadata),
      });
    }
  }

  const countsByClassification = Object.fromEntries(DELTA_CLASSIFICATIONS.map((k) => [k, 0]));
  for (const item of [...added, ...removed]) {
    countsByClassification[item.deltaClassification] =
      (countsByClassification[item.deltaClassification] ?? 0) + 1;
  }

  return {
    repository,
    role: ECOSYSTEM_CORPUS_ROLES[repository] ?? "consumer",
    baselineVersion,
    candidateVersion,
    summary: {
      baselineCount: baselineDiagnostics.length,
      candidateCount: candidateDiagnostics.length,
      unchanged: unchangedCount.count,
      added: added.length,
      removed: removed.length,
      netDelta: candidateDiagnostics.length - baselineDiagnostics.length,
      byClassification: countsByClassification,
    },
    addedRootCauses: groupDiagnosticsByRootCause(added),
    removedRootCauses: groupDiagnosticsByRootCause(removed),
    added,
    removed,
  };
}

// Aggregate differential reports across the entire ReallyMe ecosystem corpus.
export function buildEcosystemDifferentialReport({
  baselineVersion,
  candidateVersion,
  repositories = [],
  baselineRuleCatalog = null,
  ruleMetadata = {},
  requireFullCorpus = false,
}) {
  const diffs = repositories.map((repo) =>
    diffRepositoryDiagnostics({
      repository: repo.name,
      baselineVersion,
      candidateVersion,
      baselineDiagnostics: repo.baselineDiagnostics ?? [],
      candidateDiagnostics: repo.candidateDiagnostics ?? [],
      baselineRuleCatalog,
      ruleMetadata,
    }),
  );

  const presentNames = new Set(diffs.map((entry) => entry.repository));
  const missingCorpusRepositories = Object.keys(ECOSYSTEM_CORPUS_ROLES).filter(
    (name) => !presentNames.has(name),
  );

  const totals = {
    repositoriesEvaluated: diffs.length,
    baselineTotal: 0,
    candidateTotal: 0,
    addedTotal: 0,
    removedTotal: 0,
    netDelta: 0,
    byClassification: Object.fromEntries(DELTA_CLASSIFICATIONS.map((k) => [k, 0])),
  };
  for (const diff of diffs) {
    totals.baselineTotal += diff.summary.baselineCount;
    totals.candidateTotal += diff.summary.candidateCount;
    totals.addedTotal += diff.summary.added;
    totals.removedTotal += diff.summary.removed;
    totals.netDelta += diff.summary.netDelta;
    for (const [cls, count] of Object.entries(diff.summary.byClassification)) {
      totals.byClassification[cls] += count;
    }
  }

  return {
    schema: 1,
    baselineVersion,
    candidateVersion,
    corpusComplete: missingCorpusRepositories.length === 0,
    missingCorpusRepositories,
    readyForRelease: !requireFullCorpus || missingCorpusRepositories.length === 0,
    totals,
    repositories: diffs,
  };
}

export function formatEcosystemDifferentialSummary(report) {
  const lines = [
    `Ecosystem Policy Differential: ${report.baselineVersion} -> ${report.candidateVersion}`,
    `Evaluated ${report.totals.repositoriesEvaluated} repositories | baseline=${report.totals.baselineTotal} candidate=${report.totals.candidateTotal} net=${report.totals.netDelta >= 0 ? "+" : ""}${report.totals.netDelta}`,
  ];
  if (!report.corpusComplete) {
    lines.push(`Missing corpus repositories: ${report.missingCorpusRepositories.join(", ")}`);
  }
  for (const repo of report.repositories) {
    lines.push(
      `  - ${repo.repository} (${repo.role}): ${repo.summary.baselineCount} -> ${repo.summary.candidateCount} (+${repo.summary.added} / -${repo.summary.removed})`,
    );
  }
  return lines.join("\n");
}
