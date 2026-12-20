// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { PolicyError, POLICY_ERROR_CODES } from "./diagnostics.mjs";
import { manifestFile, mavenBundleEntry, receiptPrefix, receiptFile } from "./release-config.mjs";

const publicationDependencyCommand = (ecosystem) =>
  `node .release-readiness/scripts/run-consumer-check.mjs --check-package-dependencies ${ecosystem} ${ecosystem === "swift" ? "Package.swift" : '"$PUBLICATION_PATH"'}`;
const blockingStep = (step) => step?.condition === null && step.uses === null &&
  (step.continueOnError === null || step.continueOnError === "false");
const artifactTemplate = (name) => name?.replaceAll(/\$\{\{\s*inputs\.version\s*\}\}/gu, "{version}")
  // The source verifier already requires github.sha to match inputs.source_sha.
  .replaceAll(/\$\{\{\s*(?:github\.sha|inputs\.source_sha|needs\.[a-zA-Z0-9_-]+\.outputs\.release_sha)\s*\}\}/gu, "{sha}");

const publicationDirectory = (directory, publication) => directory === "." ||
  (typeof directory === "string" && manifestFile.test(directory) &&
    // Upload resolves relative paths from the workspace. Both checks must see
    // the same absolute paths if they run from a nested repository checkout.
    publication.split("\n").every((line) => /^\$\{\{ (?:runner\.temp|github\.workspace) \}\}\/[^\r\n]+$/u.test(line)));

const glibcVersionPattern = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*))?$/u;

function compareGlibcVersion(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function checkGlibcFloor(symbolOutput, maxGlibcVersion) {
  if (typeof maxGlibcVersion !== "string" || !glibcVersionPattern.test(maxGlibcVersion)) {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_ARGUMENT, "maxGlibcVersion must be a numeric glibc version such as 2.31");
  }
  if (typeof symbolOutput !== "string") {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_ARGUMENT, "symbolOutput must be a string");
  }
  const found = new Set();
  for (const match of symbolOutput.matchAll(/\bGLIBC_((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*))?)\b/gu)) {
    found.add(match[1]);
  }
  const sorted = [...found].sort(compareGlibcVersion);
  const violations = sorted.filter((version) => compareGlibcVersion(version, maxGlibcVersion) > 0);
  return {
    ok: violations.length === 0,
    maxFound: sorted.at(-1) ?? null,
    violations,
  };
}

export function assertLinuxJniGlibcFloorWorkflow(context, path, maxGlibcVersion) {
  const steps = context.extractWorkflowSteps(path);
  const runnerPattern = new RegExp(
    `node\\s+\\.release-readiness/scripts/run-consumer-check\\.mjs\\s+--check-jni-glibc\\s+\\S+\\s+${maxGlibcVersion.replaceAll(".", "\\.")}(?:\\s|$)`,
    "u",
  );
  const hasCheck = steps.some((step) =>
    blockingStep(step) &&
    typeof step.run === "string" &&
    (runnerPattern.test(step.run) ||
      (/\b(?:readelf|objdump)\b/u.test(step.run) && step.run.includes("GLIBC_") && step.run.includes(maxGlibcVersion))),
  );
  if (!hasCheck) {
    context.fail(`${path} must unconditionally verify Linux JNI GLIBC symbols do not exceed GLIBC_${maxGlibcVersion}`);
  }
}

export function assertPublishProvenanceWorkflow(context, path, ecosystem) {
  const steps = context.extractWorkflowSteps(path);
  const attestSteps = steps.filter((step) =>
    /^actions\/attest-build-provenance@/u.test(step.uses ?? "") &&
    step.condition === null &&
    (step.continueOnError === null || step.continueOnError === "false"),
  );
  for (const step of attestSteps) {
    context.assertWorkflowUsesStepPinnedTo(path, step.name, "actions/attest-build-provenance", step.job);
  }
  const npmProvenanceSteps = ecosystem === "npm"
    ? steps.filter((step) =>
        blockingStep(step) &&
        typeof step.run === "string" &&
        /(?:^|[\n;&|])\s*npm\s+publish\b[^\n]*--provenance\b/u.test(step.run),
      )
    : [];
  if (attestSteps.length === 0 && npmProvenanceSteps.length === 0) {
    context.fail(`${path} with provenance enabled must attest build provenance unconditionally`);
  }
}

export function assertPublicationPrivacyWorkflow(context, path, channel) {
  const steps = context.extractWorkflowSteps(path);
  const workflow = context.readPublicWorkflow(path);
  const command = 'node .release-readiness/scripts/repository-privacy.mjs --artifact "$PUBLICATION_PATH"';
  const properties = (step) => workflow.block({ value: "", index: step.index, end: step.end }, step.indent + 2);
  const input = (step, mapping, key) => {
    const field = workflow.block(properties(step).get(mapping), step.indent + 4).get(key);
    if (field === undefined) return undefined;
    if (!["|", "|-"].includes(field.value)) return workflow.value(field);
    const indent = " ".repeat(step.indent + 6);
    const lines = workflow.lines.slice(field.index + 1, field.end);
    if (lines.some((line) => line.trim().length > 0 && !line.startsWith(indent))) {
      context.fail(`${path} publication paths must use literal lines with canonical indentation`);
    }
    return lines.map((line) => line.slice(indent.length)).join("\n").trimEnd();
  };
  const expected = new Set(channel?.artifacts ?? []);
  const checked = new Set();
  for (const upload of steps.filter((step) => /^actions\/upload-artifact@/u.test(step.uses ?? ""))) {
    const publication = input(upload, "with", "path");
    const jobSteps = steps.filter((step) => step.job === upload.job);
    const check = jobSteps[jobSteps.indexOf(upload) - 1];
    if (typeof publication !== "string" || publication.length === 0 ||
        upload.condition !== null || (upload.continueOnError !== null && upload.continueOnError !== "false") ||
        check?.name !== "Verify publication privacy" ||
        ![command, `${command} --strip-components 1`].includes(check.run?.trim()) ||
        check.condition !== null || check.uses !== null ||
        (check.continueOnError !== null && check.continueOnError !== "false") ||
        (check.workingDirectory !== null && !publicationDirectory(check.workingDirectory, publication))) {
      context.fail(`${path} every artifact upload must immediately follow an unconditional Verify publication privacy step for its exact path`);
    }
    if (input(check, "env", "PUBLICATION_PATH") !== publication) {
      context.fail(`${path} Verify publication privacy must bind PUBLICATION_PATH to the following upload's exact path`);
    }
    if (workflow.value(properties(check).get("shell")) !== "bash") {
      context.fail(`${path} Verify publication privacy must use shell: bash and one explicit env block`);
    }
    const name = artifactTemplate(input(upload, "with", "name"));
    if (expected.has(name)) {
      const dependencies = jobSteps[jobSteps.indexOf(upload) - 2];
      if (checked.has(name) || input(upload, "with", "if-no-files-found") !== "error" ||
          !blockingStep(dependencies) || dependencies.run?.trim() !== publicationDependencyCommand(channel.ecosystem) ||
          !publicationDirectory(dependencies.workingDirectory, publication) ||
          dependencies.workingDirectory !== (check.workingDirectory ?? ".") ||
          workflow.value(properties(dependencies).get("shell")) !== "bash" ||
          (channel.ecosystem !== "swift" && input(dependencies, "env", "PUBLICATION_PATH") !== publication)) {
        context.fail(`${path} must verify published dependency metadata for the exact ${channel.ecosystem} upload before its privacy check`);
      }
      checked.add(name);
    }
    context.assertWorkflowUsesStepPinnedTo(path, upload.name, "actions/upload-artifact", upload.job);
  }
  if (checked.size !== expected.size) context.fail(`${path} must verify published dependency metadata for every declared package artifact`);
}

function assertMavenBundleEntry(context, trackedFiles) {
  const requirement = `public Maven release requires a tracked, executable ${mavenBundleEntry}`;
  if (!trackedFiles.has(mavenBundleEntry)) context.fail(requirement);
  const source = context.readText(mavenBundleEntry);
  const index = context.run("git", ["ls-files", "--stage", "-z", "--", mavenBundleEntry], { capture: true });
  // The Git mode governs fresh checkouts, including checks run with filemode disabled.
  const entry = /^100755 [a-f0-9]{40}(?:[a-f0-9]{24})? 0\t([^\0]+)\0$/u.exec(index.stdout)?.[1];
  if (entry !== mavenBundleEntry ||
      !/^#![^\r\n]+\r?\n/u.test(source) || source.slice(source.indexOf("\n") + 1).trim().length === 0) {
    context.fail(requirement);
  }
}

function assertGatedReleaseWorkflow(context, path, step, purpose, channel) {
  const workflow = context.readPublicWorkflow(path);
  const { jobs, block, sequence, value } = workflow;
  const tagJob = purpose === "publish" ? channel.tagJob : undefined;
  const finalizeJob = purpose === "publish" ? channel.finalizeJob : undefined;
  const gitHubReleaseJobs = new Set([tagJob, finalizeJob].filter((name) => name !== undefined));
  const candidate = jobs.get(step.job);
  if (candidate === undefined || jobs.size < 2 || gitHubReleaseJobs.has(step.job) ||
      [...gitHubReleaseJobs].some((name) => !jobs.has(name)) ||
      ["if", "needs", "strategy", "environment", "uses"].some((key) => candidate.has(key))) {
    context.fail(`${path} must use an unconditional, dedicated release verification job before package or tag jobs`);
  }
  const permissions = (field, indent) => {
    if (field?.value === "{}") {
      value(field);
      return new Map();
    }
    if (field === undefined) return new Map();
    return new Map([...block(field, indent)].map(([scope, grant]) => {
      const access = value(grant);
      if (!["none", "read", "write"].includes(access)) context.fail(`${path} must use explicit workflow permissions`);
      return [scope, access];
    }));
  };
  const baseline = permissions(workflow.fields.get("permissions"), 2);
  if (baseline.get("contents") !== "read" || [...baseline.values()].includes("write")) {
    context.fail(`${path} must declare read-only workflow permissions with contents: read`);
  }
  const waiting = new Map();
  const canReadArtifacts = new Set();
  for (const [name, job] of jobs) {
    const granted = job.has("permissions") ? permissions(job.get("permissions"), 6) : baseline;
    if (granted.get("actions") === "read") canReadArtifacts.add(name);
    if (gitHubReleaseJobs.has(name) !== (granted.get("contents") === "write")) {
      context.fail(`${path} only the canonical tag job and its declared finalizer may have contents: write, and those jobs must declare it`);
    }
    if (name === step.job && (granted.get("actions") !== "read" || granted.get("contents") !== "read" ||
        [...granted.values()].includes("write"))) {
      context.fail(`${path} release verification must have read-only contents and actions permissions`);
    }
    const condition = value(job.get("if"));
    const tolerance = value(job.get("continue-on-error"));
    if ((condition !== undefined && (condition.length === 0 || /\b(?:always|cancelled|failure|success)\s*\(/iu.test(condition))) ||
        (tolerance !== undefined && tolerance !== "false")) {
      context.fail(`${path} job ${name} must preserve the default success condition and propagate failures`);
    }
    if (name === step.job) continue;
    const field = job.get("needs");
    const scalar = field?.value ? value(field) : "";
    const needs = field === undefined ? [] : /^[A-Za-z_][A-Za-z0-9_-]*$/u.test(scalar)
      ? [scalar] : sequence(field, 4, `job ${name} needs`);
    if (needs.some((dependency) => !jobs.has(dependency)) || new Set(needs).size !== needs.length) {
      context.fail(`${path} job ${name} has an invalid needs dependency`);
    }
    waiting.set(name, needs);
  }
  const downloads = purpose === "publish"
    ? assertPublishArtifactDownload(context, path, workflow, step, waiting, canReadArtifacts)
    : null;
  // Every branch must pass through the verifier. An unrelated root could
  // package or publish independently even if the workflow later fails.
  const gated = new Set([step.job]);
  const followsTag = new Set(tagJob === undefined ? [] : [tagJob]);
  while (waiting.size > 0) {
    const previous = waiting.size;
    for (const [name, needs] of waiting) {
      if (needs.length === 0 || !needs.every((dependency) => gated.has(dependency))) continue;
      if (downloads !== null && !downloads.has(name) && needs.every((dependency) => dependency === step.job)) {
        context.fail(`${path} job ${name} must download the verified package or depend on a job that does`);
      }
      if (needs.some((dependency) => followsTag.has(dependency))) followsTag.add(name);
      gated.add(name);
      waiting.delete(name);
    }
    if (waiting.size === previous) {
      context.fail(`${path} jobs must depend on successful release verification: ${[...waiting.keys()].join(", ")}`);
    }
  }
  if (finalizeJob !== undefined && !followsTag.has(finalizeJob)) {
    context.fail(`${path} finalizing a GitHub release must depend on the canonical tag job`);
  }
}

function assertPublishArtifactDownload(context, path, workflow, candidate, dependencies, canReadArtifacts) {
  const { jobs, block, value, lines } = workflow;
  const outputs = block(jobs.get(candidate.job).get("outputs"), 6);
  const candidateId = `${" ".repeat(candidate.indent + 2)}id: candidate`;
  const runId = "preflight_run_id";
  const artifactIds = "package_artifact_ids";
  if (!lines.slice(candidate.index + 1, candidate.end).includes(candidateId) ||
      [runId, artifactIds].some((key) => value(outputs.get(key)) !== `\${{ steps.candidate.outputs.${key} }}`)) {
    context.fail(`${path} must expose the verified preflight run and package artifact IDs from the candidate step`);
  }
  const name = "Download verified package";
  const steps = context.extractWorkflowSteps(path).filter((step) => step.name === name);
  if (steps.length === 0) context.fail(`${path} must download the verified preflight package artifacts`);
  for (const step of steps) {
    if (!dependencies.get(step.job)?.includes(candidate.job) || step.condition !== null ||
        !canReadArtifacts.has(step.job) || (step.continueOnError !== null && step.continueOnError !== "false")) {
      context.fail(`${path} must download verified artifacts unconditionally in a job that needs the verifier`);
    }
    context.assertWorkflowUsesStepPinnedTo(path, name, "actions/download-artifact", step.job);
    const inputs = context.readWorkflowStepInputs(path, step, lines);
    if (inputs.get("run-id") !== `\${{ needs.${candidate.job}.outputs.${runId} }}` ||
        inputs.get("artifact-ids") !== `\${{ needs.${candidate.job}.outputs.${artifactIds} }}` ||
        inputs.get("github-token") !== "${{ github.token }}" ||
        inputs.get("digest-mismatch") !== "error" ||
        ["name", "pattern", "repository", "skip-decompress"].some((key) => inputs.has(key))) {
      context.fail(`${path} must download the exact package artifacts from the verified run and fail on a digest mismatch`);
    }
  }
  return new Set(steps.map(({ job }) => job));
}

function assertPreflightReceiptStep(context, path, candidate) {
  const name = "Record verified CI";
  context.assertWorkflowUsesStepPinnedTo(path, name, "actions/upload-artifact", candidate.job);
  const receipt = context.extractWorkflowSteps(path).find((step) => step.job === candidate.job && step.name === name);
  if (candidate.job === null || receipt === undefined) context.fail(`${path} must record verified CI in the candidate job`);
  const source = context.readText(path).split(/\r?\n/u);
  const property = (step, line) => `${" ".repeat(step.indent + 2)}${line}`;
  const input = (line) => property(receipt, `  ${line}`);
  const candidateLines = source.slice(candidate.index + 1, candidate.end);
  const receiptLines = source.slice(receipt.index + 1, receipt.end);
  if (!candidateLines.includes(property(candidate, "id: candidate")) || receipt.index <= candidate.index ||
      receipt.condition !== null || (receipt.continueOnError !== null && receipt.continueOnError !== "false") ||
      !receiptLines.includes(property(receipt, "with:")) ||
      !receiptLines.includes(input(`name: ${receiptPrefix}\${{ github.run_attempt }}-\${{ steps.candidate.outputs.ci_run_id }}`)) ||
      !receiptLines.includes(input(`path: \${{ runner.temp }}/${receiptFile}`)) ||
      !receiptLines.includes(input("if-no-files-found: error"))) {
    context.fail(`${path} must upload the verified CI receipt after the candidate step in the same job`);
  }
  return receipt;
}

export {
  assertGatedReleaseWorkflow,
  publicationDependencyCommand,
  blockingStep,
  assertPreflightReceiptStep,
  assertMavenBundleEntry,
};
