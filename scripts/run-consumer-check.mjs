#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createReleaseReadinessContext, RELEASE_READINESS_VERSION } from "../core.mjs";
import { assertProtobufSources, coseInventory, projectionInventory } from "./protobuf-source.mjs";
import { readPublicCiConfig, renderPublicCi } from "./public-ci.mjs";
import {
  assertOnMain, assertPublicCiRun, assertPublicPreflightDispatch, assertPublicPreflightRun, assertPublicToolingRuns,
  assertPublicReleaseInvocation, assertPublicReleaseVersion, checkGlibcFloor, renderPreflightSummaryStep,
  writePublicPreflightReceipt, writePublicReleaseOutputs,
} from "./public-release.mjs";
import { assertPublicRepoPolicy } from "./public-repo-policy.mjs";
import { assertToolingCompatibility, ToolingCompatibilityError } from "./tooling-compatibility.mjs";
import { assertRepositoryPrivacy, RepositoryPrivacyError } from "./repository-privacy.mjs";
import { checkDependencyMaintenance, checkReallyMeCargoCarets, dependencyCommand, DependencyMaintenanceError } from "./dependency-maintenance.mjs";
import { checkDependencySources, checkPackageDependencies } from "./dependency-compatibility.mjs";
import { assertDependencyUpdates, renderDependencyUpdates } from "./dependency-updates.mjs";
import { assertDocumentationPolicy, DocumentationPolicyError } from "./documentation-policy.mjs";
import { resolveEnforcementStage, stageAllowsLiveRegistryLookup } from "./dependency-stages.mjs";
import { buildEcosystemDifferentialReport, formatEcosystemDifferentialSummary } from "./ecosystem-regression.mjs";
import { createDiagnosticCollector, verifySelfCompliance } from "./self-compliance.mjs";

const MAX_CHECKER_BYTES = 524_288;
const MAX_SHARED_CORE_BYTES = 262_144;
const MAX_TRACKED_FILES_BYTES = 16_777_216;
const rawArguments = process.argv.slice(2);
const args = rawArguments.filter(arg => !arg.startsWith("--stage="));
const commandArguments = new Map([
  ["--check-workflows", [0]],
  ["--check-dependencies", [0, 1]],
  ["--review-holds", [0]],
  ["--check-dependency-updates", [0]],
  ["--check-package-dependencies", [2]],
  ["--check-jni-glibc", [2]],
  ["--render-dependency-updates", [0]],
  ["--render-ci", [0]],
  ["--render-preflight-summary", [0, 1]],
  ["--check-release", [5]],
  ["--check-protobuf-sources", [0, 1]],
  ["--check-self-compliance", [0, 1, 2]],
  ["--ecosystem-diff", [2, 3]],
]);
const workflowCommand = args.find((arg) => commandArguments.has(arg));

const failure = (message) => {
  console.error(`release readiness runner failed: ${message}`);
  process.exit(1);
};

let repositoryRoot;
let checkerPath;
let upstreamCorePath;
try {
  repositoryRoot = realpathSync(process.cwd());
  checkerPath = resolve(repositoryRoot, "scripts/check_release_readiness.mjs");
  upstreamCorePath = fileURLToPath(new URL("../core.mjs", import.meta.url));

  if (workflowCommand === undefined) {
    const description = "consumer checker";
    const path = checkerPath;
    const repositoryRelativePath = relative(repositoryRoot, path);
    if (
      repositoryRelativePath === ".." ||
      repositoryRelativePath.startsWith(`..${sep}`) ||
      isAbsolute(repositoryRelativePath)
    ) {
      failure(`${description} path escapes the repository root`);
    }
    const status = lstatSync(path);
    if (status.isSymbolicLink() || !status.isFile()) {
      failure(`${description} must be a regular file`);
    }
    if (status.size === 0 || status.size > MAX_CHECKER_BYTES) {
      failure(`${description} size is outside the accepted boundary`);
    }
  }

  const upstreamStatus = lstatSync(upstreamCorePath);
  if (upstreamStatus.isSymbolicLink() || !upstreamStatus.isFile()) {
    failure("pinned package core must be a regular file");
  }
  if (upstreamStatus.size === 0 || upstreamStatus.size > MAX_SHARED_CORE_BYTES) {
    failure("pinned package core size is outside the accepted boundary");
  }
  upstreamCorePath = realpathSync(upstreamCorePath);
} catch {
  failure("consumer repository or shared core is missing or inaccessible");
}

const trackedFilesResult = spawnSync("git", ["ls-files", "-z"], {
  cwd: repositoryRoot,
  encoding: "utf8",
  maxBuffer: MAX_TRACKED_FILES_BYTES,
});
if (trackedFilesResult.error !== undefined || trackedFilesResult.status !== 0) {
  failure("could not enumerate Git-tracked source files");
}
const trackedFiles = new Set(trackedFilesResult.stdout.split("\0").filter(Boolean));
try {
  assertRepositoryPrivacy({ root: repositoryRoot });
} catch (error) {
  failure(`repository privacy policy failed: ${error instanceof RepositoryPrivacyError ? error.code : "CHECK_FAILED"}`);
}
try {
  assertDocumentationPolicy({ root: repositoryRoot });
} catch (error) {
  if (error instanceof DocumentationPolicyError) {
    for (const path of error.paths) console.error(JSON.stringify(path));
  }
  failure(`documentation policy failed: ${error instanceof DocumentationPolicyError ? error.code : "CHECK_FAILED"}`);
}
const repositoryContext = createReleaseReadinessContext({
  scriptUrl: pathToFileURL(checkerPath).href,
  failurePrefix: "release readiness runner failed",
});
let toolingWorkflows;
try {
  toolingWorkflows = assertToolingCompatibility(repositoryRoot, repositoryContext, trackedFiles);
} catch (error) {
  if (error instanceof ToolingCompatibilityError) {
    for (const detail of error.details) console.error(JSON.stringify(detail));
    failure(`tooling compatibility failed: ${error.code}`);
  }
  throw error;
}
const selfCheck = relative(repositoryRoot, upstreamCorePath) === "core.mjs" &&
  (process.env.GITHUB_ACTIONS !== "true" ||
    process.env.GITHUB_REPOSITORY?.toLowerCase() === "reallyme/release-readiness");
if (workflowCommand !== undefined &&
    (args[0] !== workflowCommand || !commandArguments.get(workflowCommand).includes(args.length - 1))) {
  if (workflowCommand === "--check-release") failure("use --check-release ECOSYSTEM PHASE VERSION TAG SOURCE_SHA");
  if (workflowCommand === "--render-preflight-summary") failure("use --render-preflight-summary [ECOSYSTEM]");
  if (workflowCommand === "--ecosystem-diff") failure("use --ecosystem-diff BASELINE_JSON CANDIDATE_JSON [--format=json]");
  failure(`${workflowCommand} must be used on its own`);
}
const stages = rawArguments.filter(arg => arg.startsWith("--stage="));
if (stages.length > 1 || args.includes("--stage")) failure("use --stage=STAGE once");
try {
  const stage = resolveEnforcementStage(stages[0]?.slice("--stage=".length));
  if (stage !== null) process.env.RELEASE_READINESS_STAGE = stage;
  if (!stageAllowsLiveRegistryLookup(stage)) {
    if (["--check-dependencies", "--review-holds"].includes(workflowCommand) ||
        (workflowCommand === "--check-release" && args[2] === "preflight")) {
      failure("[DEPS-001] live freshness and advisory checks require a separate online stage");
    }
    process.env.CARGO_NET_OFFLINE = "true";
  }
} catch {
  failure("[DEPS-001] invalid or conflicting enforcement stage");
}
if ([undefined, "--review-holds", "--check-dependencies", "--check-release", "--check-workflows", "--check-package-dependencies"].includes(workflowCommand)) {
  // Check the tracked tree before executing consumer code. A checker that
  // omits its optional protobuf configuration must not disable this gate.
  assertProtobufSources({ trackedFiles, readText: repositoryContext.readText, fail: failure });
  enforceCargoCarets();
  enforceDependencyRanges(() => checkDependencySources(repositoryContext, trackedFiles, dependencyCommand(repositoryRoot)));
}
if (["--check-dependency-updates", "--render-dependency-updates"].includes(workflowCommand)) {
  try {
    if (workflowCommand === "--render-dependency-updates") process.stdout.write(renderDependencyUpdates(repositoryContext, trackedFiles));
    else assertDependencyUpdates(repositoryContext, trackedFiles);
  } catch (error) {
    failure(`dependency automation failed: ${error instanceof DependencyMaintenanceError ? error.code : "CHECK_FAILED"}`);
  }
} else if (workflowCommand === "--review-holds") {
  const { reviewHolds, reviewFailure } = await import("./check-before-push.mjs");
  try {
    await reviewHolds({ context: repositoryContext, trackedFiles, root: repositoryRoot });
  } catch (error) {
    failure(error instanceof DependencyMaintenanceError ? error.code : reviewFailure(error));
  }
} else if (workflowCommand === "--check-dependencies") {
  if (args.length === 2 && args[1] !== "--validate") failure("use --check-dependencies [--validate]");
  await reviewDependencies(args[1] === "--validate");
} else if (workflowCommand === "--check-package-dependencies") {
  const [, ecosystem, input] = args;
  if (!["crates", "npm", "swift", "maven"].includes(ecosystem) || input.length === 0) {
    failure("use --check-package-dependencies ECOSYSTEM PATH");
  }
  const result = enforceDependencyRanges(() => checkPackageDependencies({
    context: repositoryContext, trackedFiles, root: repositoryRoot, run: dependencyCommand(repositoryRoot), ecosystem, input,
  }));
  if (result.native) console.log("This package contains compiled code. Rebuild and test it after changes to embedded dependencies.");
  console.log(`Published ${ecosystem} dependency metadata passed.`);
} else if (workflowCommand === "--check-jni-glibc") {
  const [, input, maxGlibcVersion] = args;
  if (!input || !/^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*))?$/u.test(maxGlibcVersion ?? "")) {
    failure("use --check-jni-glibc PATH MAX_GLIBC_VERSION");
  }
  verifyLinuxJniGlibc(resolve(repositoryRoot, input), maxGlibcVersion);
} else if (workflowCommand === "--render-preflight-summary") {
  const [, ecosystem] = args;
  let publishWorkflow;
  if (ecosystem !== undefined) {
    const { release } = readPublicCiConfig(repositoryContext, trackedFiles, { selfCheck });
    publishWorkflow = release?.channels.get(ecosystem)?.publish;
    if (publishWorkflow === undefined) failure("choose a release ecosystem declared in .github/release-readiness.json");
  }
  process.stdout.write(renderPreflightSummaryStep(publishWorkflow));
} else if (["--check-self-compliance", "--check-protobuf-sources"].includes(workflowCommand)) {
  const options = args.slice(1).filter(arg => arg.startsWith("--"));
  const paths = args.slice(1).filter(arg => !arg.startsWith("--"));
  const self = workflowCommand === "--check-self-compliance";
  if (paths.length > (self ? 1 : 0) || options.length > 1 ||
      options.some(arg => !/^--format=(?:json|sarif|human)$/u.test(arg))) {
    failure("expected an optional report format of json, sarif or human");
  }
  const collector = createDiagnosticCollector({ version: RELEASE_READINESS_VERSION });
  const inputs = { trackedFiles, readText: repositoryContext.readText, collector };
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
} else if (workflowCommand === "--ecosystem-diff") {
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
} else if (workflowCommand === "--render-ci") {
  // Let stdout flush when a caller pipes the rendered file.
  const { lanes, mergeQueue } = readPublicCiConfig(repositoryContext, trackedFiles, { selfCheck });
  process.stdout.write(renderPublicCi(lanes, { mergeQueue }));
} else if (workflowCommand !== undefined) {
  const policy = assertPublicRepoPolicy(repositoryContext, trackedFiles, process.env, { selfCheck });
  if (policy === null) {
    failure("set RELEASE_READINESS_PUBLIC_REPO=true to check the public workflow policy locally");
  }
  if (workflowCommand === "--check-release") {
    const [, ecosystem, phase, version, tag, sha] = args;
    const repository = process.env.GITHUB_REPOSITORY;
    const workflowRef = process.env.GITHUB_ACTIONS === "true" ? process.env.GITHUB_WORKFLOW_REF ?? "" : undefined;
    assertPublicReleaseInvocation(repositoryContext, repository, sha, ecosystem, phase, policy.release, workflowRef);
    assertPublicReleaseVersion(repositoryContext, trackedFiles, policy.release, version, tag);
    assertPublicToolingRuns(repositoryContext, repository, sha, toolingWorkflows);
    const { tagOwner } = policy.release;
    if (phase === "preflight") {
      assertPublicPreflightDispatch(repositoryContext, version, sha);
      const ci = assertPublicCiRun(repositoryContext, repository, sha, {
        mergeQueue: policy.mergeQueue, lanes: policy.ciLanes,
        requireAndroidPublication: ecosystem === "maven" && policy.hasAndroidLane,
      });
      await reviewDependencies(false, ecosystem);
      writePublicPreflightReceipt(repositoryContext, { repository, ecosystem, version, tag, sha }, ci);
      writePublicReleaseOutputs(repositoryContext, { ...ci, preflightRunId: null, tagOwner });
      console.log(`Verified repository version ${version} and Required CI run ${ci.ciRunId} for ${sha}. Canonical tag owner: ${tagOwner}.`);
      for (const [lane, evidence] of ci.carriedLanes) {
        console.log(`Lane ${lane} was skipped for ${sha}. It has unchanged inputs since CI run ${evidence.runId} passed it at ${evidence.sha}.`);
      }
    } else {
      assertOnMain(repositoryContext, repository, sha);
      const verified = assertPublicPreflightRun(repositoryContext, repository, policy.release, ecosystem, version, sha);
      writePublicReleaseOutputs(repositoryContext, { ...verified, androidArtifactId: null, tagOwner });
      console.log(`Verified package preflight run ${verified.preflightRunId} and its CI run ${verified.ciRunId} for ${version} at ${sha}.`);
    }
  }
} else {
  const policy = assertPublicRepoPolicy(repositoryContext, trackedFiles, process.env, { selfCheck });
  runConsumerChecker(policy?.coverage);
}

function verifyLinuxJniGlibc(targetPath, maxGlibcVersion) {
  const scratch = mkdtempSync(join(tmpdir(), "reallyme-glibc-check-"));
  const sharedLibraries = [];
  const collect = (entryPath) => {
    const stat = lstatSync(entryPath);
    if (stat.isDirectory()) {
      for (const child of readdirSync(entryPath)) collect(join(entryPath, child));
      return;
    }
    if (!stat.isFile()) return;
    if (entryPath.endsWith(".so")) {
      sharedLibraries.push(entryPath);
    } else if (/\.(?:jar|aar|zip)$/iu.test(entryPath)) {
      const dest = mkdtempSync(join(scratch, "archive-"));
      const extracted = spawnSync("python3", ["-c", "import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])", entryPath, dest], {
        encoding: "utf8",
      });
      if (extracted.status !== 0) failure(`could not inspect archive ${entryPath} for Linux JNI glibc symbols`);
      collect(dest);
    }
  };
  try {
    collect(targetPath);
    if (sharedLibraries.length === 0) {
      failure("no Linux JNI .so libraries found to verify glibc floor");
    }
    for (const library of sharedLibraries) {
      let inspection = spawnSync("readelf", ["-V", library], { encoding: "utf8", maxBuffer: 16_777_216 });
      if (inspection.error?.code === "ENOENT") {
        inspection = spawnSync("objdump", ["-T", library], { encoding: "utf8", maxBuffer: 16_777_216 });
      }
      if (inspection.error !== undefined || inspection.status !== 0) {
        failure(`could not inspect ELF symbols for ${library} with readelf or objdump`);
      }
      const result = checkGlibcFloor(inspection.stdout, maxGlibcVersion);
      if (!result.ok) {
        failure(`${library} requires GLIBC_${result.violations.join(", GLIBC_")} above allowed floor GLIBC_${maxGlibcVersion}`);
      }
    }
    console.log(`Verified ${sharedLibraries.length} Linux JNI library/libraries within GLIBC_${maxGlibcVersion}.`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function enforceCargoCarets() {
  let result;
  try {
    result = checkReallyMeCargoCarets(repositoryContext, trackedFiles, dependencyCommand(repositoryRoot));
  } catch (error) {
    const detail = error instanceof DependencyMaintenanceError
      ? `${error.code}${error.operation === undefined ? "" : ` (${error.operation})`}` : "CHECK_FAILED";
    failure(`Cargo caret policy failed: ${detail}`);
  }
  for (const { reason, ...exception } of result.accepted) {
    console.log(`ReallyMe Cargo caret exception: ${JSON.stringify(exception)}`);
  }
  for (const declaration of result.violations) {
    console.error(`Cargo dependency requires a compatible caret: ${JSON.stringify(declaration)}`);
  }
  if (result.violations.length !== 0) {
    failure("use explicit caret requirements or declare a scoped cargoCaretExceptions entry in .github/dependency-maintenance.json");
  }
}

function enforceDependencyRanges(check) {
  let result;
  try {
    result = check();
  } catch (error) {
    const detail = error instanceof DependencyMaintenanceError
      ? `${error.code}${error.operation === undefined ? "" : ` (${error.operation})`}` : "CHECK_FAILED";
    failure(`dependency ranges failed: ${detail}`);
  }
  for (const { reason, ...exception } of result.accepted) console.log(`Dependency range exception: ${JSON.stringify(exception)}`);
  for (const entry of result.violations) console.error(`Dependency range requires review: ${JSON.stringify(entry)}`);
  if (result.violations.length !== 0) failure("use compatible dependency ranges or declare scoped rangeExceptions in .github/dependency-maintenance.json");
  return result;
}

async function reviewDependencies(validate, releaseEcosystem) {
  let result;
  try {
    result = await checkDependencyMaintenance({ context: repositoryContext, trackedFiles, root: repositoryRoot, validate, releaseEcosystem });
  } catch (error) {
    const detail = error instanceof DependencyMaintenanceError
      ? `${error.code}${error.operation === undefined ? "" : ` (${error.operation})`}` : "CHECK_FAILED";
    failure(`dependency maintenance failed: ${detail}`);
  }
  for (const entry of result.held) console.log(`Dependency hold: ${JSON.stringify(entry)}`);
  for (const entry of result.notices) console.warn(`Dependency advisory notice: ${JSON.stringify(entry)}`);
  for (const entry of result.observations) {
    const label = entry.classification === "pre-1.0-minor-upgrade" || entry.classification === "major-upgrade"
      ? "Dependency upgrade available" : "Dependency constraint";
    console.log(`${label}: ${JSON.stringify(entry)}`);
  }
  for (const entry of result.updates) console.error(`Dependency update required: ${JSON.stringify(entry)}`);
  if (result.updates.length !== 0) failure("update dependencies or declare scoped holds in .github/dependency-maintenance.json before preflight (check-before-push.mjs --review-holds)");
  console.log(`Dependency maintenance passed: ${result.workspaces.length} Cargo workspace(s), ${result.npmAudits} npm, ${result.gradleAudits} Gradle, ${result.swiftAudits} Swift and ${result.scannerAudits} additional OSV audits, ${result.checked} distinct registry/tool/action checks.`);
}

function runConsumerChecker(standardCiPaths) {
  // A digest supplied by the candidate cannot establish generator origin.
  // Check fresh outputs before the consumer has a chance to repair drift.
  if (args.includes("--generated-freshness") && trackedFiles.has(projectionInventory)) {
    repositoryContext.requireTracked("scripts/generate-contract-values.mjs");
    repositoryContext.run(process.execPath, ["scripts/generate-contract-values.mjs", "--check"]);
  }
  if (args.includes("--generated-freshness") && trackedFiles.has(coseInventory)) {
    repositoryContext.requireTracked("scripts/generate_cose_contract.mjs");
    repositoryContext.run(process.execPath, ["scripts/generate_cose_contract.mjs", "--check"]);
  }
  const requiredSourcePolicies = new Set();
  if (trackedFiles.has("gen/provenance.json")) requiredSourcePolicies.add("provenance");
  for (const path of trackedFiles) {
    if (path.endsWith(".rs")) {
      requiredSourcePolicies.add("rust");
    } else if (/\.(?:cts|mts|tsx?|ts)$/u.test(path)) {
      requiredSourcePolicies.add("typescript");
    } else if (path.endsWith(".swift") && !/(?:^|\/)Package\.swift$/u.test(path)) {
      requiredSourcePolicies.add("swift");
    } else if (path.endsWith(".kt")) {
      requiredSourcePolicies.add("kotlin");
    }
  }

  const result = spawnSync(process.execPath, [checkerPath, ...args], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      RELEASE_READINESS_CORE_URL: pathToFileURL(upstreamCorePath).href,
      RELEASE_READINESS_ENFORCED_VERSION: RELEASE_READINESS_VERSION,
      RELEASE_READINESS_SOURCE_POLICY_FD: "3",
      RELEASE_READINESS_STANDARD_CI_PATHS: JSON.stringify(Object.fromEntries(standardCiPaths ?? [])),
    },
    stdio: ["inherit", "inherit", "inherit", "pipe"],
  });
  if (result.error !== undefined) {
    failure("consumer checker could not be started");
  }
  if (!Number.isInteger(result.status)) {
    failure("consumer checker ended without a deterministic exit status");
  }
  if (result.status === 0) {
    const reportedSourcePolicies = new Set(
      (result.output[3]?.toString("utf8") ?? "")
        .split("\n")
        .filter((language) => language.length !== 0),
    );
    for (const language of requiredSourcePolicies) {
      if (!reportedSourcePolicies.has(language)) {
        failure(`consumer checker did not enforce the shared ${language} source policy`);
      }
    }
    if (trackedFiles.has("Cargo.toml") && !reportedSourcePolicies.has("rust-release")) {
      failure("consumer checker did not enforce the shared Rust release policy");
    }
  }
  process.exitCode = result.status;
}
