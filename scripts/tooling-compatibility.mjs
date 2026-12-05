// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, matchesGlob, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const TOOLING_COMPATIBILITY_CONFIG = ".github/tooling-compatibility.json";
const defaultRunner = ".release-readiness/scripts/tooling-compatibility.mjs";
const workflowPattern = /^[a-z0-9][a-z0-9_-]*\.ya?ml$/u;
const jobPattern = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const versionPattern = /^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/u;
const pathSegment = /^[A-Za-z0-9_.-]+$/u;
const compileTask = /^(?::(?:[A-Za-z0-9_.-]+:)*)?compile[A-Za-z0-9]+$/u;
const excludedTask = /^(?::(?:[A-Za-z0-9_.-]+:)*)?(?!compile|classes)[A-Za-z][A-Za-z0-9]+$/iu;
const maximumBytes = 16 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export class ToolingCompatibilityError extends Error {
  constructor(code, details = []) {
    super(code);
    this.name = "ToolingCompatibilityError";
    this.code = code;
    this.details = Object.freeze(details);
  }
}
const reject = (code, ...details) => { throw new ToolingCompatibilityError(code, details); };
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value, required, optional = []) => record(value) &&
  required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
const path = (value) => typeof value === "string" && value.length <= 512 &&
  value.split("/").every((part) => part !== "." && part !== ".." && pathSegment.test(part)) &&
  !value.startsWith("-");
const directoryPath = (value) => value === "." || path(value);
const strings = (value, validate, minimum = 1) => Array.isArray(value) &&
  value.length >= minimum && value.length <= 128 && new Set(value).size === value.length &&
  value.every((item) => typeof item === "string" && validate(item));
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const workflowPath = (file) => `.github/workflows/${file}`;

function readRegularFile(absolute, limit = maximumBytes) {
  try {
    const status = lstatSync(absolute);
    if (!status.isFile() || realpathSync(absolute) !== absolute || status.size === 0 || status.size > limit) {
      reject("INVALID_TOOLING_FILE", absolute);
    }
    const bytes = readFileSync(absolute);
    if (bytes.length !== status.size) reject("INVALID_TOOLING_FILE", absolute);
    return utf8.decode(bytes);
  } catch (error) {
    if (error instanceof ToolingCompatibilityError) throw error;
    reject("UNREADABLE_TOOLING_FILE", absolute);
  }
}

function readJson(absolute) {
  const content = readRegularFile(absolute);
  try {
    return JSON.parse(content);
  } catch {
    reject("INVALID_TOOLING_JSON", absolute);
  }
}

export function parseToolingCompatibility(config) {
  if (!keys(config, ["schema", "workflows"], ["runner", "pinChecker"]) || config.schema !== 1 ||
      !record(config.workflows) || Object.keys(config.workflows).length === 0 ||
      Object.keys(config.workflows).length > 32 || Object.hasOwn(config, "runner") !== Object.hasOwn(config, "pinChecker") ||
      (Object.hasOwn(config, "runner") && (!path(config.runner) || !config.runner.endsWith(".mjs") ||
        !path(config.pinChecker) || !config.pinChecker.endsWith(".mjs") || config.runner === config.pinChecker))) {
    reject("INVALID_TOOLING_POLICY");
  }
  const workflows = new Map();
  for (const [file, entry] of Object.entries(config.workflows)) {
    if (!workflowPattern.test(file) ||
        !keys(entry, ["job", "adapter", "query", "sourceRoots", "sourceExtensions", "projects"], ["fallback", "testSourceRoots"]) ||
        !matches(entry.job, jobPattern) || entry.adapter !== "codeql-gradle" ||
        !path(entry.query) || !entry.query.endsWith(".ql") ||
        !strings(entry.sourceRoots, path) || !strings(entry.sourceExtensions, (value) => ["java", "kt"].includes(value), 2) ||
        (Object.hasOwn(entry, "testSourceRoots") && !strings(entry.testSourceRoots,
          (value) => path(value) && /(?:^|\/)src\/(?:test|androidTest|testFixtures)$/u.test(value))) ||
        !Array.isArray(entry.projects) || entry.projects.length === 0 || entry.projects.length > 32) {
      reject("INVALID_TOOLING_WORKFLOW", file);
    }
    const directories = new Set();
    const lockOwners = new Set();
    for (const project of entry.projects) {
      if (!keys(project, ["directory", "tasks"], ["excludeTasks", "lockDirectories", "wrapper"]) ||
          !directoryPath(project.directory) ||
          directories.has(project.directory) ||
          !strings(project.tasks, (value) => value.length <= 512 && compileTask.test(value)) ||
          (Object.hasOwn(project, "excludeTasks") && !strings(project.excludeTasks,
            (value) => value.length <= 512 && excludedTask.test(value), 0)) ||
          (Object.hasOwn(project, "lockDirectories") && !strings(project.lockDirectories, directoryPath)) ||
          (Object.hasOwn(project, "wrapper") && (!path(project.wrapper) || posix.basename(project.wrapper) !== "gradlew"))) {
        reject("INVALID_EXTRACTION_PROJECT", file);
      }
      directories.add(project.directory);
      for (const directory of project.lockDirectories ?? ["."]) {
        const owner = posix.join(project.directory, directory);
        if (lockOwners.has(owner)) reject("DUPLICATE_GRADLE_LOCK_OWNER", owner);
        lockOwners.add(owner);
      }
    }
    if (Object.hasOwn(entry, "fallback")) {
      const fallback = entry.fallback;
      if (!keys(fallback, ["supportedFrom", "upstreamIssue", "initScript", "lockfile", "compiler", "productionCompiler", "audit"]) ||
          !matches(fallback.supportedFrom, versionPattern) || !matches(fallback.compiler, versionPattern) ||
          !matches(fallback.productionCompiler, versionPattern) || fallback.compiler === fallback.productionCompiler ||
          !matches(fallback.upstreamIssue, /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/[1-9][0-9]*$/u) ||
          !path(fallback.initScript) || !fallback.initScript.endsWith(".gradle") ||
          !matches(fallback.lockfile, /^[a-z][a-z0-9-]*-gradle\.lockfile$/u) ||
          !keys(fallback.audit, ["workflow", "job", "scanner", "checksumJob", "checksumScript"]) ||
          !matches(fallback.audit.workflow, workflowPattern) || fallback.audit.workflow === file ||
          !matches(fallback.audit.scanner, workflowPattern) || fallback.audit.scanner === file ||
          fallback.audit.scanner === fallback.audit.workflow ||
          !matches(fallback.audit.job, jobPattern) || !matches(fallback.audit.checksumJob, jobPattern) ||
          fallback.audit.job === fallback.audit.checksumJob || !path(fallback.audit.checksumScript) ||
          !fallback.audit.checksumScript.endsWith(".py")) {
        reject("INVALID_TOOLING_FALLBACK", file);
      }
    }
    workflows.set(file, entry);
  }
  return { runner: config.runner ?? defaultRunner, pinChecker: config.pinChecker, workflows };
}

function gitFiles(root) {
  const result = spawnSync("git", ["ls-files", "-z"], { cwd: root, maxBuffer: maximumBytes, timeout: 30_000 });
  if (result.error !== undefined || result.status !== 0) reject("TOOLING_GIT_FAILED");
  return new Set(utf8.decode(result.stdout).split("\0").filter(Boolean));
}

function configuredPolicy(root, trackedFiles, required) {
  if (!trackedFiles.has(TOOLING_COMPATIBILITY_CONFIG)) {
    if (required.length !== 0) reject("MISSING_TOOLING_POLICY", ...required);
    return null;
  }
  const policy = parseToolingCompatibility(readJson(resolve(root, TOOLING_COMPATIBILITY_CONFIG)));
  if (required.some((file) => !policy.workflows.has(file))) reject("MISSING_TOOLING_WORKFLOW", ...required);
  return policy;
}

function requireTracked(root, trackedFiles, file) {
  if (!trackedFiles.has(file)) reject("UNTRACKED_TOOLING_INPUT", file);
  return readRegularFile(resolve(root, file));
}

const compilerCoordinate = "org.jetbrains.kotlin:kotlin-compiler-embeddable:";
function hasCompiler(lock, version) {
  const entries = lock.split(/\r?\n/u).filter((line) => line.startsWith(compilerCoordinate) &&
    line.split("=")[1]?.split(",").includes("kotlinBuildToolsApiClasspath"));
  return entries.length === 1 && entries[0].startsWith(`${compilerCoordinate}${version}=`);
}

function sourceSet(entry, trackedFiles) {
  const extensions = new Set(entry.sourceExtensions);
  const hasRoot = (file, roots) => roots.some((root) => file.startsWith(`${root}/`));
  const sources = [];
  const unclassified = [];
  for (const file of trackedFiles) {
    if (!extensions.has(file.split(".").at(-1))) continue;
    if (hasRoot(file, entry.sourceRoots)) sources.push(file);
    else if (!hasRoot(file, entry.testSourceRoots ?? [])) unclassified.push(file);
  }
  if (unclassified.length > 0) reject("UNCLASSIFIED_ANALYZER_SOURCES", ...unclassified.sort());
  if (sources.length === 0) reject("EMPTY_PRODUCTION_SOURCE_SET");
  return sources.sort();
}

function gradleBuilds(entry) {
  return entry.projects.map(({ directory, tasks, excludeTasks = [], wrapper, lockDirectories = ["."] }) => ({
    directory, tasks, excludeTasks,
    wrapper: wrapper ?? posix.join(directory, "gradlew"),
    verificationMetadata: posix.join(directory, "gradle/verification-metadata.xml"),
    // Gradle verifies dependencies at the build root. Subprojects own their
    // lockfiles independently, even when they share one wrapper and metadata.
    locks: lockDirectories.map((owner) => ({
      production: posix.join(directory, owner, "gradle.lockfile"),
      ...(entry.fallback === undefined ? {} : { analysis: posix.join(directory, owner, entry.fallback.lockfile) }),
    })),
  }));
}

function validateInputs(root, trackedFiles, policy, file, entry) {
  requireTracked(root, trackedFiles, workflowPath(file));
  requireTracked(root, trackedFiles, entry.query);
  const productionSources = sourceSet(entry, trackedFiles);
  if (policy.pinChecker !== undefined) {
    requireTracked(root, trackedFiles, policy.runner);
    requireTracked(root, trackedFiles, policy.pinChecker);
  }
  const { fallback } = entry;
  if (fallback !== undefined) {
    requireTracked(root, trackedFiles, fallback.initScript);
    requireTracked(root, trackedFiles, fallback.audit.checksumScript);
  }
  const builds = gradleBuilds(entry);
  for (const { wrapper, verificationMetadata, locks } of builds) {
    requireTracked(root, trackedFiles, wrapper);
    requireTracked(root, trackedFiles, verificationMetadata);
    for (const lock of locks) {
      const production = requireTracked(root, trackedFiles, lock.production);
      if (fallback !== undefined) {
        const analysis = requireTracked(root, trackedFiles, lock.analysis);
        if (analysis === production || !hasCompiler(analysis, fallback.compiler) ||
            !hasCompiler(production, fallback.productionCompiler)) reject("INVALID_COMPILER_LOCKS", lock.analysis);
      }
    }
  }
  return { productionSources, builds };
}

export function selectToolingMode(fallback, installedVersion) {
  if (!matches(installedVersion, versionPattern)) reject("INVALID_UPSTREAM_TOOL_VERSION");
  if (fallback === undefined) return "production";
  const supported = fallback.supportedFrom.split(".").map(Number);
  const installed = installedVersion.split(".").map(Number);
  const firstDifference = installed.findIndex((part, index) => part !== supported[index]);
  return firstDifference >= 0 && installed[firstDifference] < supported[firstDifference] ? "fallback" : "expired";
}

export function assertSourceCoverage(expected, evidence) {
  if (!Array.isArray(expected) || expected.length === 0) reject("EMPTY_PRODUCTION_SOURCE_SET");
  const tuples = evidence?.["#select"]?.tuples;
  if (!Array.isArray(tuples) || tuples.length > 100_000 ||
      tuples.some((row) => !Array.isArray(row) || row.length !== 1 || typeof row[0] !== "string")) {
    reject("INVALID_SOURCE_COVERAGE");
  }
  const extracted = new Set(tuples.map(([file]) => file));
  const missing = expected.filter((file) => !extracted.has(file));
  if (missing.length !== 0) reject("INCOMPLETE_SOURCE_COVERAGE", ...missing);
}

function checkedWorkflow(context, trackedFiles, file, job) {
  const location = workflowPath(file);
  if (!trackedFiles.has(location)) reject("UNTRACKED_TOOLING_WORKFLOW", location);
  const workflow = context.readPublicWorkflow(location);
  const fields = workflow.jobs.get(job);
  if (fields === undefined || workflow.fields.has("defaults") || workflow.fields.has("env") ||
      ["defaults", "env", "if", "needs", "strategy"].some((key) => fields.has(key)) ||
      ![undefined, "false"].includes(workflow.value(fields.get("continue-on-error")))) {
    reject("OPTIONAL_TOOLING_JOB", location, job);
  }
  const steps = context.extractWorkflowSteps(location).filter((step) => step.job === job);
  return { workflow, location, fields, steps, job };
}

function checkTriggers(checked, requiredPaths) {
  const { workflow, location } = checked;
  const triggers = workflow.block(workflow.fields.get("on"), 2);
  for (const event of ["push", "pull_request"]) {
    const trigger = triggers.get(event);
    if (trigger === undefined) reject("MISSING_TOOLING_TRIGGER", location, event);
    const filters = workflow.block(trigger, 4);
    if ([...filters.keys()].some((key) => !["branches", "paths-ignore"].includes(key))) {
      reject("CONDITIONAL_TOOLING_TRIGGER", location, event);
    }
    if (filters.has("branches") && !workflow.sequence(filters.get("branches"), 4, "branches").includes("main")) {
      reject("MISSING_TOOLING_MAIN_TRIGGER", location, event);
    }
    if (filters.has("paths-ignore")) {
      const ignored = workflow.sequence(filters.get("paths-ignore"), 4, "paths-ignore");
      if (ignored.some((pattern) => pattern.startsWith("!") ||
          !["**/*.md", "docs/**"].includes(pattern) ||
          requiredPaths.some((input) => matchesGlob(input, pattern)))) {
        reject("TOOLING_PATH_CAN_BE_SKIPPED", location, event);
      }
    }
  }
}

function mandatoryStep(checked, name, { scannerMayFail = false } = {}) {
  const { workflow, location, steps } = checked;
  const found = steps.filter((step) => step.name === name);
  if (found.length !== 1 || found[0].condition !== null || found[0].workingDirectory !== null ||
      ![null, "false", ...(scannerMayFail ? ["true"] : [])].includes(found[0].continueOnError)) {
    reject("OPTIONAL_TOOLING_STEP", location, name);
  }
  const step = found[0];
  const fields = workflow.block({ value: "", index: step.index, end: step.end }, step.indent + 2);
  return { ...step, fields };
}

function literalLines(workflow, field, indent) {
  if (field === undefined || !["|", "|-"].includes(field.value)) reject("INVALID_TOOLING_BLOCK");
  const prefix = " ".repeat(indent);
  return workflow.lines.slice(field.index + 1, field.end)
    .filter((line) => line.trim() !== "" && (line.startsWith(prefix) || !line.trimStart().startsWith("#")))
    .map((line) => {
      if (!line.startsWith(prefix) || line[indent] === " ") reject("INVALID_TOOLING_BLOCK");
      return line.slice(indent).trimEnd();
    });
}
function assertInputs(checked, step, field, expected) {
  const mapped = checked.workflow.block(step.fields.get(field), step.indent + 4);
  if (mapped.size !== Object.keys(expected).length ||
      Object.entries(expected).some(([key, value]) => checked.workflow.value(mapped.get(key)) !== value)) {
    reject("INVALID_TOOLING_STEP_INPUTS", checked.location, step.name);
  }
}
function assertPinnedAction(checked, step, action) {
  const prefix = `${action}@`;
  if (step.run !== null || !step.uses?.startsWith(prefix) || !/^[a-f0-9]{40}$/u.test(step.uses.slice(prefix.length))) {
    reject("UNPINNED_TOOLING_ACTION", checked.location, step.name);
  }
}
function assertOrder(checked, steps) {
  if (steps.some((step, index) => index !== 0 && steps[index - 1].index >= step.index)) {
    reject("UNSAFE_TOOLING_STEP_ORDER", checked.location);
  }
}

function displayName(checked) {
  const name = checked.workflow.value(checked.fields.get("name")) ?? checked.job;
  if (!/^[A-Za-z0-9_.-][A-Za-z0-9_. -]{0,127}$/u.test(name)) {
    reject("INVALID_TOOLING_JOB_NAME", checked.location, checked.job);
  }
  return name;
}

function assertSourceCheckout(checked) {
  const checkout = mandatoryStep(checked, "Checkout");
  assertPinnedAction(checked, checkout, "actions/checkout");
  assertInputs(checked, checkout, "with", { "persist-credentials": "false" });
  return checkout;
}

function checkAudit(context, trackedFiles, fallback, analysisLocks, verificationMetadata) {
  const { audit } = fallback;
  const caller = checkedWorkflow(context, trackedFiles, audit.workflow, audit.job);
  checkTriggers(caller, [TOOLING_COMPATIBILITY_CONFIG, caller.location, workflowPath(audit.scanner),
    audit.checksumScript, ...analysisLocks, ...verificationMetadata]);
  const inputs = caller.workflow.block(caller.fields.get("with"), 6);
  if (caller.workflow.value(caller.fields.get("uses")) !== `./${workflowPath(audit.scanner)}` ||
      caller.workflow.value(inputs.get("fail-on-vuln")) !== "true" ||
      caller.workflow.value(inputs.get("gradle-tooling-inventory")) !== "true") {
    reject("OPTIONAL_TOOLING_ADVISORY_SCAN", caller.location);
  }
  const scanArguments = literalLines(caller.workflow, inputs.get("scan-args"), 8);
  if (scanArguments.some((argument) => !/^--lockfile=(?:gradle\.lockfile:)?\.\/[A-Za-z0-9_.\/-]+$/u.test(argument)) ||
      analysisLocks.some((lock) => !scanArguments.includes(`--lockfile=gradle.lockfile:./${lock}`))) {
    reject("UNAUDITED_ANALYSIS_LOCK", caller.location);
  }
  const checksum = checkedWorkflow(context, trackedFiles, audit.workflow, audit.checksumJob);
  const provenanceCheckout = assertSourceCheckout(checksum);
  const verify = mandatoryStep(checksum, "Verify checksum provenance");
  assertOrder(checksum, [provenanceCheckout, verify]);
  if (![`python3 ${audit.checksumScript}`, `python3 -B ${audit.checksumScript}`].includes(verify.run)) {
    reject("MISSING_LOCK_PROVENANCE_CHECK", checksum.location);
  }
  const scanner = checkedWorkflow(context, trackedFiles, audit.scanner, "osv-scan");
  const scanCheckout = assertSourceCheckout(scanner);
  const prepare = mandatoryStep(scanner, "Prepare scan outputs");
  const scan = mandatoryStep(scanner, "Scan lockfiles", { scannerMayFail: true });
  if (scanner.workflow.value(scan.fields.get("id")) !== "scan") reject("INVALID_TOOLING_SCANNER_ID", scanner.location);
  const completed = mandatoryStep(scanner, "Require completed scan results");
  const report = mandatoryStep(scanner, "Report vulnerabilities");
  assertInputs(scanner, completed, "env", {
    OSV_SCAN_ARGS: '${{ inputs.scan-args }}', OSV_SCAN_OUTCOME: '${{ steps.scan.outcome }}',
  });
  const commands = (step) => step.run?.trim().split("\n").filter((line) => !line.trimStart().startsWith("#")).join("\n");
  if (commands(prepare) !== "set -euo pipefail\nrm -f -- results.json results.sarif" ||
      commands(completed) !== `set -euo pipefail
test -s results.json
jq -e --arg args "$OSV_SCAN_ARGS" --arg outcome "$OSV_SCAN_OUTCOME" --arg workspace "$GITHUB_WORKSPACE" '
  "^--lockfile=(?:gradle\\\\.lockfile:)?\\\\./(?<path>[A-Za-z0-9_./-]+)$" as $argument
  | ($args | split("\\n") | map(select(length > 0))) as $lines
  | ($lines | map(capture($argument).path)) as $locks
  | ($locks | length > 0 and length == ($lines | length))
    and (.results | type == "array")
    and (.results as $results | all($locks[]; . as $lock |
      any($results[]; .source.type == "lockfile"
        and (.source.path == $lock or .source.path == ("./" + $lock)
          or .source.path == ($workspace + "/" + $lock) or .source.path == ("/github/workspace/" + $lock))
        and (.packages | type == "array" and length > 0))))
    and ($outcome == "success" or ($outcome == "failure" and
      any(.results[].packages[]; (.vulnerabilities // []) | length > 0)))
' results.json >/dev/null`) {
    reject("UNVERIFIED_TOOLING_SCAN_OUTPUT", scanner.location);
  }
  assertPinnedAction(scanner, scan, "google/osv-scanner-action/osv-scanner-action");
  assertPinnedAction(scanner, report, "google/osv-scanner-action/osv-reporter-action");
  const args = (step) => {
    const inputs = scanner.workflow.block(step.fields.get("with"), step.indent + 4);
    if (inputs.size !== 1) reject("UNSAFE_TOOLING_SCANNER_ARGUMENTS", scanner.location);
    return literalLines(scanner.workflow, inputs.get("scan-args"), step.indent + 6);
  };
  if (args(scan).join("\n") !== '--output=results.json\n--format=json\n--all-packages\n${{ inputs.scan-args }}' ||
      args(report).join("\n") !== '--output=results.sarif\n--new=results.json\n--gh-annotations=false\n--fail-on-vuln=${{ inputs.fail-on-vuln }}') {
    reject("UNSAFE_TOOLING_SCANNER_ARGUMENTS", scanner.location);
  }
  assertOrder(scanner, [scanCheckout, prepare, scan, completed, report]);
  return [
    { job: displayName(checksum), steps: [verify.name] },
    { job: `${displayName(caller)} / ${displayName(scanner)}`, steps: [completed.name, report.name] },
  ];
}

export function assertToolingCompatibility(root, context, trackedFiles, { requiredWorkflows = [] } = {}) {
  const policy = configuredPolicy(root, trackedFiles, requiredWorkflows);
  const checks = new Map();
  if (policy === null) return checks;
  for (const [file, entry] of policy.workflows) {
    const { productionSources, builds } = validateInputs(root, trackedFiles, policy, file, entry);
    const checked = checkedWorkflow(context, trackedFiles, file, entry.job);
    const verificationMetadata = builds.map((build) => build.verificationMetadata);
    const buildInputs = builds.flatMap(({ wrapper, locks }) => [
      wrapper, ...locks.flatMap(({ production, analysis }) => analysis === undefined ? [production] : [production, analysis]),
    ]);
    checkTriggers(checked, [TOOLING_COMPATIBILITY_CONFIG, checked.location, entry.query, policy.runner,
      ...(policy.pinChecker === undefined ? [] : [policy.pinChecker]),
      ...(entry.fallback === undefined ? [] : [entry.fallback.initScript]), ...verificationMetadata, ...buildInputs,
      ...productionSources]);
    const checkout = assertSourceCheckout(checked);
    const setup = [checkout];
    if (policy.pinChecker === undefined) {
      const runnerCheckout = mandatoryStep(checked, "Checkout release-readiness");
      assertPinnedAction(checked, runnerCheckout, "actions/checkout");
      const pinnedRef = checked.workflow.block(runnerCheckout.fields.get("with"), runnerCheckout.indent + 4);
      const ref = checked.workflow.value(pinnedRef.get("ref"));
      if (!matches(ref, /^[a-f0-9]{40}$/u)) reject("UNPINNED_TOOLING_RUNNER", file);
      assertInputs(checked, runnerCheckout, "with", {
        repository: "reallyme/release-readiness", ref, path: ".release-readiness", "persist-credentials": "false",
      });
      setup.push(runnerCheckout);
    }
    const wrapperValidation = mandatoryStep(checked, "Validate Gradle wrapper");
    assertPinnedAction(checked, wrapperValidation, "gradle/actions/wrapper-validation");
    if (wrapperValidation.fields.has("with")) {
      reject("INVALID_TOOLING_STEP_INPUTS", checked.location, wrapperValidation.name);
    }
    const init = mandatoryStep(checked, "Initialize CodeQL");
    const build = mandatoryStep(checked, "Build Java and Kotlin for analysis");
    const analyze = mandatoryStep(checked, "Analyze CodeQL");
    const coverage = mandatoryStep(checked, "Verify Java and Kotlin production source extraction");
    assertPinnedAction(checked, init, "github/codeql-action/init");
    assertPinnedAction(checked, analyze, "github/codeql-action/analyze");
    assertInputs(checked, init, "with", { languages: "java-kotlin", "build-mode": "manual", queries: "security-and-quality" });
    assertInputs(checked, analyze, "with", { category: "/language:java-kotlin" });
    assertInputs(checked, build, "env", { CODEQL_VERSION: '${{ steps.codeql.outputs.codeql-version }}' });
    assertInputs(checked, coverage, "env", {
      CODEQL: '${{ steps.codeql.outputs.codeql-path }}',
      CODEQL_DATABASES: '${{ steps.analyze.outputs.db-locations }}',
    });
    const pin = policy.pinChecker === undefined ? "" : `node ${policy.pinChecker} --check-pins && `;
    if (checked.workflow.value(init.fields.get("id")) !== "codeql" ||
        checked.workflow.value(analyze.fields.get("id")) !== "analyze" ||
        build.run !== `${pin}node ${policy.runner} build ${file}` ||
        coverage.run !== `node ${policy.runner} coverage ${file}`) {
      reject("MISSING_TOOLING_RUNTIME_ENFORCEMENT", file);
    }
    assertOrder(checked, [...setup, wrapperValidation, init, build, analyze, coverage]);
    const analysisEvidence = {
      job: displayName(checked),
      steps: [wrapperValidation.name, init.name, build.name, analyze.name, coverage.name],
    };
    checks.set(file, [...(checks.get(file) ?? []), analysisEvidence]);
    if (entry.fallback !== undefined) {
      const { fallback } = entry;
      const analysisLocks = builds.flatMap(({ locks }) => locks.map(({ analysis }) => analysis));
      const auditEvidence = checkAudit(context, trackedFiles, fallback, analysisLocks, verificationMetadata);
      const existing = checks.get(fallback.audit.workflow) ?? [];
      checks.set(fallback.audit.workflow, [...existing, ...auditEvidence]);
      for (const other of trackedFiles) {
        if (!/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(other) || other === checked.location) continue;
        if (context.readText(other).includes(fallback.initScript)) reject("FALLBACK_OUTSIDE_WORKFLOW", other);
      }
    }
  }
  return checks;
}

export function selectToolingRun(runs, repository, sha, workflow) {
  const newest = runs.filter((run) => run?.head_sha === sha && run.head_branch === "main" &&
    run.path === workflowPath(workflow) && typeof run.head_repository?.full_name === "string" &&
    run.head_repository.full_name.toLowerCase() === repository.toLowerCase() &&
    (run.event === "push" || run.event === "workflow_dispatch") &&
    Number.isSafeInteger(run.id) && run.id > 0 && Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0)
    .sort((left, right) => right.id - left.id || right.run_attempt - left.run_attempt)[0];
  return newest?.status === "completed" && newest.conclusion === "success" ? newest : null;
}

export function hasToolingJobEvidence(jobs, run, required) {
  const passed = (entry) => entry.status === "completed" && entry.conclusion === "success";
  return required.every(({ job: name, steps: requiredSteps }) => {
    const matches = jobs.filter((job) => job?.name === name);
    if (matches.length !== 1) return false;
    const [job] = matches;
    return job.run_id === run.id && job.head_sha === run.head_sha && passed(job) &&
      Array.isArray(job.steps) && requiredSteps.every((name) => {
        const steps = job.steps.filter((step) => step?.name === name);
        return steps.length === 1 && passed(steps[0]);
      });
  });
}

function run(root, program, args) {
  const result = spawnSync(program, args, { cwd: root, stdio: "inherit" });
  if (result.error !== undefined || result.status !== 0) reject("TOOLING_COMMAND_FAILED", program);
}

function build(root, fallback, builds) {
  const mode = selectToolingMode(fallback, process.env.CODEQL_VERSION);
  const common = ["--dependency-verification", "strict", "--no-daemon", "--no-build-cache",
    "--rerun-tasks", "-Pkotlin.daemon.jvmargs=-Xmx2g"];
  if (mode === "fallback") {
    const { compiler, initScript, lockfile } = fallback;
    common.push(
      `-Dreallyme.tooling.analysisCompiler=${compiler}`, `-Dreallyme.tooling.analysisLockfile=${lockfile}`,
      "--init-script", resolve(root, initScript),
    );
  } else if (mode === "expired") {
    console.log(`::notice::CodeQL supports the production compiler. Remove the expired fallback and its analysis locks. ${fallback.upstreamIssue}`);
  }
  for (const { directory, tasks, excludeTasks, wrapper } of builds) {
    run(root, `./${wrapper}`, ["-p", directory, ...common, ...tasks, ...excludeTasks.flatMap((task) => ["-x", task])]);
  }
}

function coverage(root, entry, expected) {
  let databases;
  try {
    databases = JSON.parse(process.env.CODEQL_DATABASES);
  } catch {
    reject("INVALID_CODEQL_DATABASE");
  }
  const database = databases?.["java-kotlin"] ?? databases?.java;
  const binary = process.env.CODEQL;
  if (typeof database !== "string" || !isAbsolute(database) || typeof binary !== "string" || !isAbsolute(binary)) {
    reject("INVALID_CODEQL_DATABASE");
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "source-extraction-"));
  try {
    const bqrs = join(directory, "sources.bqrs");
    const json = join(directory, "sources.json");
    run(root, binary, ["query", "run", "--database", database, "--search-path", join(dirname(binary), "qlpacks"),
      "--output", bqrs, entry.query]);
    run(root, binary, ["bqrs", "decode", "--format=json", "--output", json, bqrs]);
    assertSourceCoverage(expected, readJson(json));
    console.log(`Verified CodeQL extraction for ${expected.length} tracked production source files.`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function runToolingCompatibility(args, root = realpathSync(process.cwd())) {
  const [command, workflow] = args;
  if (args.length !== 2 || !["build", "coverage"].includes(command) || !matches(workflow, workflowPattern)) {
    reject("INVALID_TOOLING_COMPATIBILITY_INVOCATION");
  }
  const trackedFiles = gitFiles(root);
  const policy = configuredPolicy(root, trackedFiles, [workflow]);
  const entry = policy.workflows.get(workflow);
  if (process.env.GITHUB_ACTIONS === "true" &&
      (typeof process.env.GITHUB_REPOSITORY !== "string" ||
       !process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/${workflowPath(workflow)}@`) ||
       process.env.GITHUB_JOB !== entry.job)) reject("FALLBACK_OUTSIDE_WORKFLOW", workflow);
  const { productionSources, builds } = validateInputs(root, trackedFiles, policy, workflow, entry);
  if (command === "build") build(root, entry.fallback, builds);
  else coverage(root, entry, productionSources);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    runToolingCompatibility(process.argv.slice(2));
  } catch (error) {
    const known = error instanceof ToolingCompatibilityError;
    console.error(`tooling compatibility failed: ${known ? error.code : "TOOLING_CHECK_FAILED"}`);
    if (known) for (const detail of error.details) console.error(JSON.stringify(detail));
    process.exitCode = 1;
  }
}
