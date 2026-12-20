// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { assertProtobufSources } from "./protobuf-source.mjs";
import { buildEcosystemDifferentialReport, formatEcosystemDifferentialSummary } from "./ecosystem-regression.mjs";
import { verifySelfCompliance } from "./self-compliance.mjs";

// Keep machine-readable reports separate from the consumer checker's
// subprocess and policy enforcement protocol.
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

function compareRepositories(args, repositoryContext, failure) {
  const [, baselinePath, candidatePath, formatFlag] = args;
  if (formatFlag !== undefined && formatFlag !== "--format=json") failure("unsupported ecosystem diff format");
  const baseline = repositoryContext.readJson(baselinePath);
  const candidate = repositoryContext.readJson(candidatePath);
  let report;
  try {
    const repoNames = [...new Set([...Object.keys(baseline.repositories), ...Object.keys(candidate.repositories)])].sort();
    report = buildEcosystemDifferentialReport({
      baselineVersion: baseline.version,
      candidateVersion: candidate.version,
      baselineRuleCatalog: baseline.ruleCatalog ?? null,
      repositories: repoNames.map(name => ({
        name, baselineDiagnostics: baseline.repositories[name], candidateDiagnostics: candidate.repositories[name],
      })),
    });
  } catch {
    failure("invalid ecosystem inventories or missing repository comparison");
  }
  if (formatFlag === "--format=json") process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else console.log(formatEcosystemDifferentialSummary(report));
  if (!report.readyForRelease) process.exitCode = 1;
}
