// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import {
  packageWorkflowName,
  standaloneReleaseName,
  onlyKeys,
  workflowFile,
  ecosystems,
  receiptPrefix,
  manifestFile,
  record,
  stableVersion,
  shaPattern,
  receiptName,
  positiveId,
  packageArtifactName,
  receiptFile,
} from "./release-config.mjs";
import { assertValidIsoExpiry } from "./core-versions.mjs";
import {
  assertGatedReleaseWorkflow,
  assertPublicationPrivacyWorkflow,
  publicationDependencyCommand,
  blockingStep,
  assertLinuxJniGlibcFloorWorkflow,
  assertPublishProvenanceWorkflow,
  assertPreflightReceiptStep,
  assertMavenBundleEntry,
} from "./release-workflows.mjs";
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { exactMainRun, isRetainedRunArtifact, listRuns, actionsData } from "./release-evidence.mjs";
import { isAbsolute, join } from "node:path";
export {
  checkGlibcFloor,
  assertLinuxJniGlibcFloorWorkflow,
  assertPublishProvenanceWorkflow,
  assertPublicationPrivacyWorkflow,
} from "./release-workflows.mjs";
export {
  laneOutcome,
  findCarriedLaneEvidence,
  findPublicCiRun,
  assertPublicToolingRuns,
  containsCommit,
  assertOnMain,
  findAndroidMavenArtifact,
  assertPublicCiRun,
} from "./release-evidence.mjs";

export function readPublicRelease(context, trackedFiles, config, ciWorkflows) {
  const workflowRoot = ".github/workflows/";
  const usedWorkflows = new Set([
    ".github/workflows/ci.yml", ".github/workflows/ci.yaml",
    ".github/workflows/cla.yml", ".github/workflows/cla.yaml",
    ...ciWorkflows,
  ]);
  const packageWorkflows = new Map();
  const otherWorkflows = new Set();
  for (const path of trackedFiles) {
    if (!path.startsWith(workflowRoot)) continue;
    const file = path.slice(workflowRoot.length);
    const match = packageWorkflowName.exec(file);
    if (match !== null) packageWorkflows.set(file, match);
    else if (standaloneReleaseName.test(file) && !usedWorkflows.has(path)) otherWorkflows.add(file);
  }
  if (Object.hasOwn(config, "otherReleases")) {
    if (!Array.isArray(config.otherReleases)) context.fail("otherReleases must list reviewed standalone release workflows");
    for (const entry of config.otherReleases) {
      if (!onlyKeys(entry, ["workflow", "reason", "expires"]) ||
          typeof entry.workflow !== "string" || !workflowFile.test(entry.workflow) ||
          typeof entry.reason !== "string" || entry.reason.trim().length === 0 ||
          usedWorkflows.has(`${workflowRoot}${entry.workflow}`) ||
          !trackedFiles.has(`${workflowRoot}${entry.workflow}`) || packageWorkflows.has(entry.workflow)) {
        context.fail("otherReleases entries must identify distinct tracked standalone release workflows and explain their release type");
      }
      if (entry.expires !== undefined) {
        assertValidIsoExpiry(context.fail, entry.expires, `otherReleases entry ${entry.workflow}`);
      }
      otherWorkflows.delete(entry.workflow);
      usedWorkflows.add(`${workflowRoot}${entry.workflow}`);
    }
  }
  if (!Object.hasOwn(config, "release")) {
    if (packageWorkflows.size > 0) {
      context.fail("public repositories with package workflows must declare their release ecosystems");
    }
    if (otherWorkflows.size > 0) context.fail(`declare standalone release workflows in otherReleases: ${[...otherWorkflows].join(", ")}`);
    return null;
  }
  const { release } = config;
  const { fail } = context;
  if (!onlyKeys(release, ["tagPrefix", ...ecosystems]) ||
      typeof release.tagPrefix !== "string" || !/^(?:v|[a-z0-9][a-z0-9-]*-v)?$/u.test(release.tagPrefix) ||
      !ecosystems.some((name) => Object.hasOwn(release, name))) {
    fail("public release configuration requires an explicit tagPrefix and at least one supported release ecosystem");
  }
  const tagOwner = Object.hasOwn(release, "swift") ? "swift" : Object.hasOwn(release, "crates") ? "crates" : "github";
  const channels = new Map();
  for (const name of ecosystems) {
    if (!Object.hasOwn(release, name)) {
      continue;
    }
    const channel = release[name];
    const requiredManifest = name === "npm" ? "package.json" : name === "maven" ? "build.gradle.kts" : null;
    const allowedKeys = ["preflight", "publish", "artifacts", "provenance"];
    if (name === tagOwner) allowedKeys.push("tagJob", "finalizeJob");
    if (requiredManifest !== null) allowedKeys.push("manifests");
    if (name === "maven") allowedKeys.push("maxGlibcVersion");
    if (!onlyKeys(channel, allowedKeys)) {
      fail(`public release configuration for ${name} has unsupported fields`);
    }
    if (Object.hasOwn(channel, "provenance") && typeof channel.provenance !== "boolean") {
      fail(`public release configuration for ${name} provenance must be a boolean`);
    }
    if (Object.hasOwn(channel, "maxGlibcVersion") &&
        (typeof channel.maxGlibcVersion !== "string" || !/^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*))?$/u.test(channel.maxGlibcVersion))) {
      fail(`public release configuration for ${name} maxGlibcVersion must be a numeric version such as 2.31`);
    }
    if (name === tagOwner && (typeof channel.tagJob !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]*$/u.test(channel.tagJob))) {
      fail(`public ${name} release must name the ${name} publish workflow's canonical tag job`);
    }
    if (Object.hasOwn(channel, "finalizeJob") &&
        (typeof channel.finalizeJob !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]*$/u.test(channel.finalizeJob) ||
          channel.finalizeJob === channel.tagJob)) {
      fail(`public ${name} release must name a distinct job to finalize the existing GitHub release`);
    }
    if (!Array.isArray(channel.artifacts) || channel.artifacts.length === 0 ||
        new Set(channel.artifacts).size !== channel.artifacts.length ||
        channel.artifacts.some((name) => typeof name !== "string" || name.startsWith(receiptPrefix) ||
          !/^[a-zA-Z0-9_.-](?:[a-zA-Z0-9_.-]|\{version\}|\{sha\}){0,179}$/u.test(name))) {
      fail(`public ${name} release must declare distinct preflight package artifact names`);
    }
    for (const purpose of ["preflight", "publish"]) {
      const file = channel[purpose];
      if (typeof file !== "string" || !workflowFile.test(file)) {
        fail(`public ${name} ${purpose} requires a dedicated tracked workflow`);
      }
      const path = `${workflowRoot}${file}`;
      if (usedWorkflows.has(path) || !trackedFiles.has(path)) {
        fail(`public ${name} ${purpose} requires a dedicated tracked workflow`);
      }
      if (purpose === "preflight") {
        const contents = context.readText(path);
        const title = publicPreflightTitle(name, "${{ inputs.version }}", "${{ inputs.source_sha }}");
        const declaredTitles = [...contents.matchAll(/^run-name:[ \t]*(.+?)[ \t]*\r?$/gmu)];
        if (declaredTitles.length !== 1 || declaredTitles[0][1] !== title) {
          fail(`${path} must use the standard package preflight run name`);
        }
      }
      const step = context.assertWorkflowRunStep(
        path,
        "Verify release candidate",
        `node .release-readiness/scripts/run-consumer-check.mjs --check-release ${name} ${purpose} "$RELEASE_VERSION" "$RELEASE_TAG" "$SOURCE_SHA"`,
      );
      if (step.condition !== null || (step.continueOnError !== null && step.continueOnError !== "false")) {
        fail(`${path} must always fail closed when the release candidate cannot be verified`);
      }
      assertGatedReleaseWorkflow(context, path, step, purpose, channel);
      assertPublicationPrivacyWorkflow(context, path, purpose === "preflight" ? { ecosystem: name, artifacts: channel.artifacts } : undefined);
      if (purpose === "publish" && name === "swift") {
        const swift = context.assertWorkflowRunStep(path, "Verify published Swift dependencies", publicationDependencyCommand("swift"), channel.tagJob);
        if (!blockingStep(swift) || swift.workingDirectory !== ".") {
          fail(`${path} must verify the final Swift manifest unconditionally from the repository root`);
        }
      }
      if (purpose === "preflight" && name === "maven" && channel.maxGlibcVersion !== undefined) {
        assertLinuxJniGlibcFloorWorkflow(context, path, channel.maxGlibcVersion);
      }
      if (purpose === "publish" && channel.provenance === true) {
        assertPublishProvenanceWorkflow(context, path, name);
      }
      const lastStep = purpose === "preflight" ? assertPreflightReceiptStep(context, path, step) : step;
      if (context.readText(path).split(/\r?\n/u).slice(step.index + 1, lastStep.end).some((line) =>
        new RegExp(`^ {${step.indent}}-\\s+(?!name:)`, "u").test(line))) {
        fail(`${path} must give each step in the release verification job a name`);
      }
      const workflowSteps = context.extractWorkflowSteps(path).filter(({ job }) => job === step.job);
      if (workflowSteps.at(-1)?.index !== lastStep.index) {
        fail(`${path} must finish the verification job before starting package or publish jobs`);
      }
      usedWorkflows.add(path);
      otherWorkflows.delete(file);
    }
    if (requiredManifest !== null) {
      if (!Array.isArray(channel.manifests) || channel.manifests.length === 0 ||
          new Set(channel.manifests).size !== channel.manifests.length ||
          channel.manifests.some((path) =>
            typeof path !== "string" || !manifestFile.test(path) ||
            path.split("/").at(-1) !== requiredManifest || !trackedFiles.has(path))) {
        fail(`public ${name} release must identify distinct tracked ${requiredManifest} files`);
      }
    }
    if (name === "maven") assertMavenBundleEntry(context, trackedFiles);
    channels.set(name, channel);
  }
  for (const [file, [, ecosystem, phase]] of packageWorkflows) {
    const maven = ["kotlin-android", "maven", "maven-central"].includes(ecosystem);
    const channel = channels.get(maven ? "maven" : ecosystem);
    if (channel?.[phase === "release" ? "publish" : phase] !== file) {
      fail(`every tracked package preflight and publish workflow must belong to its release ecosystem: ${file}`);
    }
  }
  if (otherWorkflows.size > 0) context.fail(`declare standalone release workflows in otherReleases: ${[...otherWorkflows].join(", ")}`);
  return { channels, tagOwner, tagPrefix: release.tagPrefix };
}

// Validate locked workspace metadata from `cargo metadata --no-deps`.
export function assertCargoReleaseVersions(context, metadata, version) {
  if (!Array.isArray(metadata?.packages) || !Array.isArray(metadata?.workspace_members) ||
      metadata.packages.some((pkg) => !record(pkg) || typeof pkg.id !== "string") ||
      new Set(metadata.packages.map((pkg) => pkg.id)).size !== metadata.packages.length ||
      metadata.workspace_members.length === 0 ||
      new Set(metadata.workspace_members).size !== metadata.workspace_members.length ||
      metadata.workspace_members.some((id) => typeof id !== "string")) {
    context.fail("Cargo metadata must identify the release workspace members");
  }
  const members = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  let published = 0;
  for (const id of metadata.workspace_members) {
    const pkg = members.get(id);
    if (typeof pkg?.name !== "string") context.fail("Cargo metadata omitted a release workspace member");
    // Cargo reports `publish = false` as an empty registry list and an
    // unrestricted package as null. Internal tooling and test-support crates
    // never ship, so their versions are not part of the release identity.
    if (Array.isArray(pkg.publish) && pkg.publish.length === 0) continue;
    if (pkg.publish !== null && pkg.publish !== undefined &&
        (!Array.isArray(pkg.publish) || pkg.publish.some((registry) => typeof registry !== "string"))) {
      context.fail(`Cargo metadata reported an invalid publish setting for ${pkg.name}`);
    }
    if (pkg.version !== version) {
      context.fail(`Cargo package ${pkg.name} must declare the repository release version ${version}`);
    }
    published += 1;
  }
  if (published === 0) {
    context.fail("public crates release requires at least one publishable workspace member");
  }
}

export function assertPublicReleaseVersion(context, trackedFiles, release, version, tag) {
  const { fail } = context;
  if (release === null) {
    fail("declare the public release ecosystems before verifying a release candidate");
  }
  if (typeof version !== "string" || !stableVersion.test(version)) {
    fail("enter a stable release version such as 0.4.3 in version and the full commit SHA in source_sha");
  }
  if (tag !== `${release.tagPrefix}${version}`) {
    fail("release version and canonical Git tag must identify the same stable version");
  }
  const check = (found, location) => {
    if (found !== version) fail(`${location} must declare the repository release version ${version}`);
  };
  if (release.channels.has("crates")) {
    if (!trackedFiles.has("Cargo.toml") || !trackedFiles.has("Cargo.lock")) {
      fail("public crates release requires a tracked Cargo.toml and Cargo.lock");
    }
    const command = ["metadata", "--format-version", "1", "--no-deps", "--locked", "--offline"];
    const result = spawnSync("cargo", command, { encoding: "utf8", maxBuffer: 16_777_216 });
    if (result.error !== undefined || result.status !== 0) {
      fail("could not read locked Cargo workspace package versions");
    }
    let metadata;
    try {
      metadata = JSON.parse(result.stdout);
    } catch {
      fail("Cargo metadata returned invalid JSON");
    }
    assertCargoReleaseVersions(context, metadata, version);
  }
  if (release.channels.has("swift")) {
    if (!trackedFiles.has("Package.swift")) fail("public Swift release requires a tracked Package.swift");
    const declarations = [...context.readText("Package.swift").matchAll(
      /^\s*(?:(?:private|internal|public|fileprivate)\s+)?(?:let|var)\s+packageVersion\s*(?::[^=\r\n]+)?=\s*([^\r\n]+)/gmu,
    )];
    // SwiftPM gets its published version from the Git tag. Repos with a
    // separate packageVersion constant must keep that literal aligned too.
    if (declarations.length > 0) {
      const literal = declarations.length === 1
        ? /^"([^"]+)"(?:[ \t]*\/\/.*)?[ \t]*$/u.exec(declarations[0][1])
        : null;
      check(literal?.[1], "Package.swift packageVersion");
    }
  }
  for (const path of release.channels.get("npm")?.manifests ?? []) {
    const manifest = context.readJson(path);
    if (!record(manifest) || typeof manifest.name !== "string" || manifest.name.length === 0 ||
        (manifest.private !== undefined && manifest.private !== false)) {
      fail(`${path} must describe a publishable npm package`);
    }
    check(manifest.version, path);
    const lockPath = path.replace(/package\.json$/u, "package-lock.json");
    if (trackedFiles.has(lockPath)) {
      const lock = context.readJson(lockPath);
      check(lock?.version, lockPath);
      check(lock?.packages?.[""]?.version, `${lockPath} root package`);
    }
  }
  for (const path of release.channels.get("maven")?.manifests ?? []) {
    const declarations = [...context.readText(path).matchAll(/^version[ \t]*=[ \t]*([^\r\n]+)/gmu)];
    const literal = declarations.length === 1
      ? /^"([^"]+)"(?:[ \t]*\/\/.*)?[ \t]*$/u.exec(declarations[0][1])
      : null;
    check(literal?.[1], path);
  }
}

export function assertPublicReleaseInvocation(context, repository, sha, ecosystem, phase, release, workflowRef) {
  const { fail } = context;
  if (typeof repository !== "string" || !/^reallyme\/[a-z0-9_.-]+$/iu.test(repository) ||
      typeof sha !== "string" || !shaPattern.test(sha)) {
    fail("select an exact source SHA from main in the current public ReallyMe repository");
  }
  const channel = release?.channels.get(ecosystem);
  const workflow = phase === "preflight" || phase === "publish" ? channel?.[phase] : null;
  if (workflow === null || workflow === undefined ||
      (workflowRef !== undefined && workflowRef !== `${repository}/.github/workflows/${workflow}@refs/heads/main`)) {
    fail("release verification must run from the configured ecosystem workflow on main");
  }
  const head = spawnSync("git", ["rev-parse", "--verify", "HEAD"], { encoding: "utf8" });
  const clean = spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" });
  if (head.error !== undefined || head.status !== 0 || head.stdout.trim() !== sha ||
      clean.error !== undefined || clean.status !== 0 || clean.stdout !== "") {
    fail("release verification requires the exact qualified source checked out with unchanged tracked inputs");
  }
}

export function assertPublicPreflightDispatch(context, version, sha) {
  if (process.env.GITHUB_ACTIONS !== "true") return;
  let event;
  try {
    event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    context.fail("could not read the dispatch inputs for the public package preflight");
  }
  if (process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" || process.env.GITHUB_SHA !== sha ||
      event?.inputs?.version !== version || event?.inputs?.source_sha !== sha) {
    context.fail("the package preflight dispatch version and source SHA must match the verified candidate");
  }
}

export function publicPreflightTitle(ecosystem, version, sha) {
  return `Preflight ${ecosystem} ${version} ${sha}`;
}

export function renderPreflightSummaryStep(publishWorkflow) {
  // Render a self-contained step so package jobs can report inputs without
  // checking out the runner again. The release config validates the workflow
  // filename, and the step validates the remaining shell arguments.
  const fence = "```";
  const dispatchCommand = publishWorkflow === undefined ? "" :
    `        'After this preflight succeeds, run this command to dispatch publish with both inputs set.' '' \\
        '${fence}sh' "gh workflow run ${publishWorkflow} --repo github.com/$GITHUB_REPOSITORY --ref main -f version=$RELEASE_VERSION -f source_sha=$SOURCE_SHA" '${fence}' '' \\
`;
  const repositoryCheck = publishWorkflow === undefined ? "" :
    ` ||\n          ! "$GITHUB_REPOSITORY" =~ ^[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+$`;
  return `- name: Show release form inputs
  shell: bash
  env:
    RELEASE_VERSION: \${{ inputs.version }}
    SOURCE_SHA: \${{ inputs.source_sha }}
    VERSION_PATTERN: '${stableVersion.source}'
    SHA_PATTERN: '${shaPattern.source}'
  run: |
    if [[ "$GITHUB_EVENT_NAME" != workflow_dispatch || "$GITHUB_REF" != refs/heads/main ||
          "$SOURCE_SHA" != "$GITHUB_SHA" || ! "$SOURCE_SHA" =~ $SHA_PATTERN ||
          ! "$RELEASE_VERSION" =~ $VERSION_PATTERN${repositoryCheck} ]]; then
      echo "::warning::Cannot show release inputs without a matching preflight dispatch on main." >&2
      exit 0
    fi
    if [[ -z "$GITHUB_STEP_SUMMARY" ]]; then
      echo "::warning::GitHub Actions did not provide a job summary file." >&2
      exit 0
    fi
    if ! printf '%s\\n' '## Release form inputs' '' \\
${dispatchCommand}        'Copy these values into the release form for this ecosystem once the preflight run succeeds.' '' \\
        '**Version**' '${fence}text' "$RELEASE_VERSION" '${fence}' '' \\
        '**Source SHA**' '${fence}text' "$SOURCE_SHA" '${fence}' >>"$GITHUB_STEP_SUMMARY"; then
      echo "::warning::Could not write release inputs to the GitHub Actions summary." >&2
    fi
`;
}

export function findPublicPreflightRun(runs, repository, workflow, ecosystem, version, sha) {
  return qualifyingPreflightRuns(runs, repository, workflow, ecosystem, version, sha)[0]?.id ?? null;
}

function qualifyingPreflightRuns(runs, repository, workflow, ecosystem, version, sha) {
  const title = publicPreflightTitle(ecosystem, version, sha);
  return runs.filter((run) =>
    exactMainRun(run, repository, sha, `.github/workflows/${workflow}`) &&
    run.event === "workflow_dispatch" && run.display_title === title)
    .sort((a, b) => b.id - a.id);
}

// Artifact metadata binds the CI run ID to this successful preflight. The
// file inside records the exact attempts and carried lanes for later audit.
// A partial preflight rerun can reuse a receipt from a successful earlier job.
export function findPreflightCiReceipt(artifacts, preflight, sha) {
  const receipts = artifacts.flatMap((artifact) => {
    const match = typeof artifact?.name === "string" ? receiptName.exec(artifact.name) : null;
    if (match === null) return [];
    const attempt = Number(match[1]);
    const ciRunId = Number(match[2]);
    return positiveId(attempt) && attempt <= preflight.run_attempt && positiveId(ciRunId)
      ? [{ attempt, ciRunId, artifact }]
      : [];
  }).sort((a, b) => b.attempt - a.attempt);
  const receipt = receipts[0];
  if (receipt === undefined || receipts[1]?.attempt === receipt.attempt ||
      !isRetainedRunArtifact(receipt.artifact, preflight, sha)) return null;
  return receipt.ciRunId;
}

export function assertPublicPreflightRun(context, repository, release, ecosystem, version, sha) {
  const channel = release.channels.get(ecosystem);
  if (channel === undefined) {
    context.fail("the selected release ecosystem does not have a configured preflight");
  }
  const workflow = channel.preflight;
  const runs = listRuns(context, repository, workflow, sha);
  const names = channel.artifacts.map((name) => packageArtifactName(name, version, sha));
  if (new Set(names).size !== names.length) context.fail("preflight package artifact names must resolve to distinct names");
  let foundCiReceipt = false;
  for (const run of qualifyingPreflightRuns(runs, repository, workflow, ecosystem, version, sha)) {
    const endpoint = `repos/${repository}/actions/runs/${run.id}/artifacts?per_page=100`;
    const artifacts = actionsData(context, endpoint, "artifacts");
    const ciRunId = findPreflightCiReceipt(artifacts, run, sha);
    if (ciRunId === null) continue;
    foundCiReceipt = true;
    const packageArtifactIds = findPackageArtifacts(artifacts, run, sha, names);
    if (packageArtifactIds !== null) return { preflightRunId: run.id, ciRunId, packageArtifactIds };
  }
  if (foundCiReceipt) {
    context.fail("publish requires every declared package artifact to be retained with a SHA-256 digest in the same successful preflight run");
  }
  context.fail("publish requires a successful ecosystem preflight with a retained CI receipt for the exact version and source SHA");
}

export function findPackageArtifacts(artifacts, run, sha, names) {
  const byName = Map.groupBy(artifacts, (artifact) => artifact?.name);
  const ids = [];
  for (const name of names) {
    const matches = byName.get(name);
    if (matches?.length !== 1 || !isRetainedRunArtifact(matches[0], run, sha)) return null;
    ids.push(matches[0].id);
  }
  return new Set(ids).size === ids.length ? ids : null;
}

export function writePublicPreflightReceipt(context, identity, ci) {
  if (process.env.GITHUB_ACTIONS !== "true") return;
  const directory = process.env.RUNNER_TEMP;
  if (typeof directory !== "string" || !isAbsolute(directory)) {
    context.fail("GitHub Actions did not provide a temporary directory for the CI receipt");
  }
  const receipt = {
    schema: 1, ...identity, ciRunId: ci.ciRunId, ciRunAttempt: ci.ciRunAttempt,
    androidArtifactId: ci.androidArtifactId, carriedLanes: Object.fromEntries(ci.carriedLanes),
  };
  try {
    writeFileSync(join(directory, receiptFile), `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  } catch {
    context.fail("could not write the verified CI receipt to the runner temporary directory");
  }
}

export function writePublicReleaseOutputs(context, {
  ciRunId, androidArtifactId, preflightRunId, packageArtifactIds, tagOwner,
}) {
  const output = process.env.GITHUB_OUTPUT;
  if (process.env.GITHUB_ACTIONS !== "true") return;
  if (typeof output !== "string" || output.length === 0) {
    context.fail("GitHub Actions did not provide an output file for release evidence");
  }
  try {
    const preflight = preflightRunId === null ? "" : `preflight_run_id=${preflightRunId}\n`;
    const android = androidArtifactId === null ? "" : `android_artifact_id=${androidArtifactId}\n`;
    const artifacts = packageArtifactIds === undefined ? "" : `package_artifact_ids=${packageArtifactIds.join(",")}\n`;
    appendFileSync(output, `ci_run_id=${ciRunId}\n${android}${preflight}${artifacts}tag_owner=${tagOwner}\n`);
  } catch {
    context.fail("could not write the verified release evidence to GitHub Actions outputs");
  }
}
