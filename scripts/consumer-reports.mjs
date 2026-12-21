// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { assertProtobufSources } from "./protobuf-source.mjs";
import { buildEcosystemDifferentialReport, formatEcosystemDifferentialSummary } from "./ecosystem-regression.mjs";
import { verifySelfCompliance } from "./self-compliance.mjs";

// Keep machine-readable reports separate from the consumer checker's
// subprocess and policy enforcement protocol.
/** @typedef {Readonly<{readJson: (path: string) => unknown,
 *   diagnosticCollector: ReturnType<typeof import("./diagnostics.mjs").createDiagnosticCollector>}>} Context
 * @typedef {(message: string) => never} Failure
 * @typedef {Readonly<Record<string, unknown>>} Entry
 * @param {readonly string[]} args @param {Context} repositoryContext
 * @param {import("./protobuf-package-surface.mjs").Sources &
 *   Omit<Parameters<typeof assertProtobufSources>[0], "collector" | "fail" | "readText">} sourceInputs
 * @param {Failure} failure */
export function runConsumerReport(args, repositoryContext, sourceInputs, failure) {
  if (args[0] === "--ecosystem-diff") return compareRepositories(args, repositoryContext, failure);
  const options = args.slice(1).filter(arg => arg.startsWith("--"));
  const paths = args.slice(1).filter(arg => !arg.startsWith("--"));
  const self = args[0] === "--check-self-compliance";
  if (paths.length > (self ? 1 : 0) || options.length > 1 ||
      options.some(arg => !/^--format=(?:json|sarif|human)$/u.test(arg))) {
    failure("expected an optional report format of json, sarif or human");
  }
  const collector = repositoryContext.diagnosticCollector;
  const inputs = { ...sourceInputs, collector };
  if (self) {
    const result = verifySelfCompliance({
      ...inputs,
      baselinePath: paths[0] ?? null,
      complexity: { maxFunctionComplexity: 20, maxNestingDepth: 5, maxImports: 20 },
    });
    if (!result.ok) process.exitCode = 1;
  } else {
    assertProtobufSources({ ...inputs, fail: () => { process.exitCode = 1; } });
  }
  if (options[0] === "--format=json") process.stdout.write(`${JSON.stringify(collector.toJsonReport(), null, 2)}\n`);
  else if (options[0] === "--format=sarif") process.stdout.write(`${JSON.stringify(collector.toSarifReport(), null, 2)}\n`);
  else console.log(collector.formatHuman());
}

/** @param {unknown} value @returns {value is Entry} */
function record(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

/** @param {unknown} input @param {Failure} failure */
function inventory(input, failure) {
  if (!record(input) || !Object.hasOwn(input, "version") || typeof input.version !== "string" ||
      !Object.hasOwn(input, "repositories") || !record(input.repositories)) {
    failure("invalid ecosystem inventory");
  }
  const ruleCatalog = Object.hasOwn(input, "ruleCatalog") ? input.ruleCatalog : null;
  if (ruleCatalog !== null && (!Array.isArray(ruleCatalog) || !ruleCatalog.every(id => typeof id === "string"))) {
    failure("invalid ecosystem rule catalog");
  }
  /** @type {Map<string, readonly Entry[]>} */
  const repositories = new Map();
  for (const [name, diagnostics] of Object.entries(input.repositories)) {
    if (!Array.isArray(diagnostics) || !diagnostics.every(record)) failure("invalid repository diagnostics");
    repositories.set(name, diagnostics);
  }
  return { version: input.version, ruleCatalog, repositories };
}

/** @param {readonly string[]} args @param {Context} repositoryContext @param {Failure} failure */
function compareRepositories(args, repositoryContext, failure) {
  const [, baselinePath, candidatePath, formatFlag] = args;
  if (formatFlag !== undefined && formatFlag !== "--format=json") failure("unsupported ecosystem diff format");
  if (!baselinePath || !candidatePath || args.length > 4) failure("expected two ecosystem inventory paths");
  const baseline = inventory(repositoryContext.readJson(baselinePath), failure);
  const candidate = inventory(repositoryContext.readJson(candidatePath), failure);
  if (baseline.repositories.size !== candidate.repositories.size) failure("missing repository comparison");
  const repositories = [...baseline.repositories.keys()].sort().map(name => {
    const before = baseline.repositories.get(name);
    const after = candidate.repositories.get(name);
    if (!before || !after) failure("missing repository comparison");
    return { name, baselineDiagnostics: before, candidateDiagnostics: after };
  });
  let report;
  try {
    report = buildEcosystemDifferentialReport({
      baselineVersion: baseline.version,
      candidateVersion: candidate.version,
      baselineRuleCatalog: baseline.ruleCatalog ?? null,
      repositories,
    });
  } catch {
    failure("invalid ecosystem inventories or missing repository comparison");
  }
  if (formatFlag === "--format=json") process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else console.log(formatEcosystemDifferentialSummary(report));
  if (!report.readyForRelease) process.exitCode = 1;
}
