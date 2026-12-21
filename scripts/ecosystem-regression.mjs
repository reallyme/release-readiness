// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createDiagnostic, groupDiagnosticsByRootCause, PolicyError, POLICY_ERROR_CODES } from "./diagnostics.mjs";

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
  "unreviewed-removal",
  "new-rule",
  "stronger-existing-rule",
  "corrected-false-positive",
  "corrected-false-negative",
  "changed-evidence-requirement",
]);

/** @typedef {ReturnType<typeof createDiagnostic>} Finding
 * @typedef {Readonly<Record<string, unknown>>} RecordValue
 * @typedef {Readonly<{baselineVersion: string, candidateVersion: string,
 *   baselineRuleCatalog?: readonly string[] | null, ruleMetadata?: unknown}>} Comparison
 * @typedef {Readonly<{baselineDiagnostics: readonly RecordValue[],
 *   candidateDiagnostics: readonly RecordValue[]}>} Inventories
 */

/** @returns {never} */
function invalidComparison() {
  throw new PolicyError(POLICY_ERROR_CODES.INVALID_ARGUMENT, "invalid ecosystem comparison evidence");
}

/** @param {unknown} input @returns {input is RecordValue} */
function record(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return false;
  const prototype = Object.getPrototypeOf(input);
  return prototype === null || prototype === Object.prototype;
}

/** @param {unknown} name @returns {name is string} */
function validLabel(name) {
  return typeof name === "string" && name.length > 0 && name.trim() === name && !/[\u0000-\u001f\u007f]/u.test(name);
}

/** @param {unknown} metadata */
function reviewMetadata(metadata) {
  if (!record(metadata)) invalidComparison();
  /** @type {Map<string, Readonly<{added: string | undefined, removed: string}>>} */
  const reviews = new Map();
  for (const [rule, entry] of Object.entries(metadata)) {
    if (!record(entry)) invalidComparison();
    const added = Object.hasOwn(entry, "classification") ? entry.classification : undefined;
    const removed = Object.hasOwn(entry, "removedClassification") ? entry.removedClassification : undefined;
    if (added !== undefined && (typeof added !== "string" ||
        added === "unreviewed-removal" || !DELTA_CLASSIFICATIONS.includes(added))) invalidComparison();
    // A new rule or a stronger check cannot justify dropping a prior finding.
    if (removed !== undefined && removed !== "unreviewed-removal" &&
        removed !== "changed-evidence-requirement" && removed !== "corrected-false-positive") invalidComparison();
    reviews.set(rule, { added, removed: removed ?? "unreviewed-removal" });
  }
  return reviews;
}

/** @param {readonly RecordValue[]} entries */
function indexFindings(entries) {
  if (!Array.isArray(entries)) invalidComparison();
  /** @type {Map<string, number>} */
  const counts = new Map();
  /** @type {Map<string, Finding>} */
  const indexed = new Map();
  for (const raw of entries) {
    if (!record(raw) || !Object.hasOwn(raw, "rule")) invalidComparison();
    const item = createDiagnostic(raw);
    // Compare the complete normalized finding, including the evidence
    // classification and remediation. Repeated observations count separately.
    const key = JSON.stringify(item);
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    indexed.set(key + "#" + count, item);
  }
  return indexed;
}

/** @param {Finding} finding @param {ReadonlySet<string>} baselineRules
 * @param {ReturnType<typeof reviewMetadata>} reviews */
function classifyAddedFinding(finding, baselineRules, reviews) {
  const reviewed = reviews.get(finding.rule)?.added;
  if (reviewed) return reviewed;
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

/** @param {string} repository */
function repositoryRole(repository) {
  for (const [name, role] of Object.entries(ECOSYSTEM_CORPUS_ROLES)) {
    if (name === repository) return role;
  }
  return "consumer";
}

/** @param {Comparison & Inventories & Readonly<{repository: string}>} input */
export function diffRepositoryDiagnostics({
  repository,
  baselineVersion,
  candidateVersion,
  baselineDiagnostics,
  candidateDiagnostics,
  baselineRuleCatalog = null,
  ruleMetadata = {},
}) {
  if (!validLabel(repository) || !validLabel(baselineVersion) || !validLabel(candidateVersion)) invalidComparison();
  const reviews = reviewMetadata(ruleMetadata);
  const baselineByKey = indexFindings(baselineDiagnostics);
  const candidateByKey = indexFindings(candidateDiagnostics);
  if (baselineRuleCatalog !== null && (!Array.isArray(baselineRuleCatalog) ||
      !Array.from(baselineRuleCatalog).every(validLabel))) invalidComparison();
  const baselineRules = new Set(baselineRuleCatalog ?? Array.from(baselineByKey.values(), item => item.rule));

  const added = [];
  const removed = [];
  let unchanged = 0;

  for (const [key, item] of candidateByKey) {
    if (baselineByKey.has(key)) {
      unchanged++;
    } else {
      added.push({
        ...item,
        deltaClassification: classifyAddedFinding(item, baselineRules, reviews),
      });
    }
  }
  for (const [key, item] of baselineByKey) {
    if (!candidateByKey.has(key)) {
      removed.push({
        ...item,
        deltaClassification: reviews.get(item.rule)?.removed ?? "unreviewed-removal",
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
    role: repositoryRole(repository),
    baselineVersion,
    candidateVersion,
    summary: {
      baselineCount: baselineDiagnostics.length,
      candidateCount: candidateDiagnostics.length,
      unchanged,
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

/** @param {Comparison & Readonly<{repositories?: ReadonlyArray<Inventories & Readonly<{name: string}>>}>} input */
export function buildEcosystemDifferentialReport({
  baselineVersion,
  candidateVersion,
  repositories = [],
  baselineRuleCatalog = null,
  ruleMetadata = {},
}) {
  if (!validLabel(baselineVersion) || !validLabel(candidateVersion) || !Array.isArray(repositories)) invalidComparison();
  /** @type {Set<string>} */
  const names = new Set();
  for (const repo of repositories) {
    if (!record(repo) || !Object.hasOwn(repo, "name") || !validLabel(repo.name) || names.has(repo.name) ||
        !Object.hasOwn(repo, "baselineDiagnostics") || !Object.hasOwn(repo, "candidateDiagnostics")) invalidComparison();
    names.add(repo.name);
  }
  const diffs = repositories.map((repo) =>
    diffRepositoryDiagnostics({
      repository: repo.name,
      baselineVersion,
      candidateVersion,
      baselineDiagnostics: repo.baselineDiagnostics,
      candidateDiagnostics: repo.candidateDiagnostics,
      baselineRuleCatalog,
      ruleMetadata,
    }),
  );

  const missingCorpusRepositories = Object.keys(ECOSYSTEM_CORPUS_ROLES).filter(
    (name) => !names.has(name),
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
      totals.byClassification[cls] = (totals.byClassification[cls] ?? 0) + count;
    }
  }

  return {
    schema: 1,
    baselineVersion,
    candidateVersion,
    corpusComplete: missingCorpusRepositories.length === 0,
    missingCorpusRepositories,
    // Changing the evidence required for an existing rule explains a delta
    // without establishing that the previous finding was a false positive.
    readyForRelease: missingCorpusRepositories.length === 0 && totals.addedTotal === 0 &&
      diffs.every(diff => diff.removed.every(item => item.deltaClassification === "corrected-false-positive")),
    totals,
    repositories: diffs,
  };
}

/** @param {ReturnType<typeof buildEcosystemDifferentialReport>} report */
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
