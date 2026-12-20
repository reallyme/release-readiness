// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import manifest from "../package.json" with { type: "json" };
import {
  createConsumer,
  claPath,
  claTemplate,
  mavenBundlePath,
  mavenBundleFixture,
  reusableHeader,
  manualFormalTemplate,
  releaseWorkflow,
  stageFiles,
  installStandardCi,
  installVersionRegistry,
  runConsumer,
  runnerPath,
} from "./runner-fixtures.mjs";
import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

test("release command binds versions, workflow identity and GitHub preflight evidence to the checkout", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = "reallyme/example";
  const version = "1.2.3";
  const preflight = "npm-package-preflight.yml";
  const publish = "npm-package-release.yml";
  const mavenPreflight = "kotlin-android-package-preflight.yml";
  const mavenPublish = "kotlin-android-package-release.yml";
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, claPath), claTemplate);
  const dependencies = { "@reallyme/crypto": "^0.5.1" };
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "example", version, dependencies }));
  writeFileSync(join(root, "package-lock.json"), JSON.stringify({ name: "example", version, lockfileVersion: 3, packages: {
    "": { name: "example", version, dependencies },
    "node_modules/@reallyme/crypto": { version: "0.5.1", resolved: "https://registry.npmjs.org/@reallyme/crypto/-/crypto-0.5.1.tgz",
      integrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}` },
  } }));
  writeFileSync(join(root, "build.gradle.kts"), `version = "${version}"\n`);
  writeFileSync(join(root, mavenBundlePath), mavenBundleFixture, { mode: 0o755 });
  writeFileSync(join(root, ".github/workflows/android.yml"), `${reusableHeader("verify")}jobs:
  verify:
    runs-on: ubuntu-24.04
`);
  writeFileSync(join(root, ".github/workflows/formal-methods.yml"), manualFormalTemplate);
  writeFileSync(join(root, "scripts/check-formal.sh"), "cargo kani --locked\n");
  for (const [ecosystem, phase, workflow] of [
    ["npm", "preflight", preflight], ["npm", "publish", publish],
    ["maven", "preflight", mavenPreflight], ["maven", "publish", mavenPublish],
  ]) {
    writeFileSync(join(root, ".github/workflows", workflow), releaseWorkflow(ecosystem, phase, false, ecosystem === "npm" ? "npm-${{ inputs.version }}-${{ inputs.source_sha }}" : ecosystem));
  }
  stageFiles(root, ".");
  installStandardCi(root, {
    android: { workflow: "android.yml", paths: ["build.gradle.kts"] },
    formal: { workflow: "formal-methods.yml", mode: "manual", paths: ["scripts/check-formal.sh"] },
  }, {
    tagPrefix: "v", npm: { preflight, publish, manifests: ["package.json"], artifacts: ["npm-{version}-{sha}"] },
    maven: { preflight: mavenPreflight, publish: mavenPublish, manifests: ["build.gradle.kts"], artifacts: ["maven"] },
  });
  const commit = spawnSync("git", ["-c", "user.name=ReallyMe Test", "-c", "user.email=test@really.me",
    "commit", "--quiet", "-m", "Release candidate"], { cwd: root, encoding: "utf8" });
  assert.equal(commit.status, 0, commit.stderr);
  const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
  installVersionRegistry(root);
  writeFileSync(join(root, "npm"), `#!/bin/sh
test "$1" = audit || exit 2
printf '%s\\n' '{"auditReportVersion":2,"vulnerabilities":{},"metadata":{"vulnerabilities":{"info":0,"low":0,"moderate":0,"high":0,"critical":0,"total":0}}}'
`, { mode: 0o755 });
  const registry = join(root, ".git", "fixture-registry.mjs");
  writeFileSync(registry, `globalThis.fetch = async (url) => {
  if (url !== "https://registry.npmjs.org/%40reallyme%2Fcrypto") return new Response("", { status: 404 });
  const versions = { "0.5.1": { version: "0.5.1" }, "0.6.0": { version: "0.6.0" } };
  if (process.env.FIXTURE_NPM_STALE === "true") versions["0.5.2"] = { version: "0.5.2" };
  return Response.json({ name: "@reallyme/crypto", versions });
};`);
  const eventPath = join(root, "event.json");
  const outputs = join(root, "outputs");
  writeFileSync(eventPath, JSON.stringify({
    repository: { full_name: repository, private: false },
    inputs: { version, source_sha: sha },
  }));
  writeFileSync(join(root, "gh"), `#!/bin/sh
exec "$RR_TEST_NODE" --input-type=module -e '
const endpoint = process.argv.at(-1);
const repo = process.env.GITHUB_REPOSITORY;
const sha = process.env.GITHUB_SHA;
const run = { head_repository: { full_name: repo }, head_branch: "main", head_sha: sha,
  status: "completed", conclusion: "success", run_attempt: 1 };
let page;
const skipAndroid = process.env.FIXTURE_NO_ANDROID_ARTIFACT === "true";
if (endpoint === "repos/" + repo + "/actions/workflows/ci.yml/runs?branch=main&status=success&per_page=100") {
  if (process.env.FIXTURE_REJECT_HISTORY === "true") process.exit(2);
  // No earlier run on main, so a lane skipped for this SHA has nothing to carry forward.
  process.stdout.write(JSON.stringify({ workflow_runs: [{ ...run, path: ".github/workflows/ci.yml", id: 91, event: "push" }] }));
  process.exit(0);
} else if (endpoint.startsWith("repos/" + repo + "/actions/workflows/ci.yml/runs?")) {
  page = { workflow_runs: [{ ...run, path: ".github/workflows/ci.yml", id: 91, event: "push" }] };
} else if (endpoint.includes("/runs/91/attempts/1/jobs?")) {
  page = { jobs: [
    { ...run, name: "Required CI", run_id: 91 },
    { ...run, name: skipAndroid ? "android" : "android / verify", run_id: 91,
      conclusion: skipAndroid ? "skipped" : "success" },
  ] };
} else if (endpoint.includes("/runs/91/artifacts?name=android-maven-" + sha)) {
  page = { artifacts: skipAndroid ? [] : [{
    name: "android-maven-" + sha, id: 96, expired: false, size_in_bytes: 400,
    digest: "sha256:" + "a".repeat(64), workflow_run: { id: 91, head_sha: sha, head_branch: "main" },
  }] };
} else if (endpoint === "repos/" + repo + "/compare/" + sha + "...main?per_page=1") {
  const status = process.env.FIXTURE_COMPARE_STATUS ?? "ahead";
  process.stdout.write(JSON.stringify({ status, behind_by: status === "diverged" ? 1 : 0 }));
  process.exit(0);
} else if (endpoint.includes("/workflows/npm-package-preflight.yml/runs?")) {
  page = { workflow_runs: [{ ...run, path: ".github/workflows/npm-package-preflight.yml",
    id: 92, event: "workflow_dispatch", display_title: "Preflight npm 1.2.3 " + sha }] };
} else if (endpoint.includes("/runs/92/artifacts?")) {
  page = { artifacts: process.env.FIXTURE_NO_NPM_RECEIPT === "true" ? [] : [{
    name: "release-readiness-ci-1-91", id: 97, expired: false, size_in_bytes: 380,
    digest: "sha256:" + "a".repeat(64), workflow_run: { id: 92, head_sha: sha, head_branch: "main" } }] };
  if (process.env.FIXTURE_NO_NPM_PACKAGE !== "true") page.artifacts.push({
    name: "npm-1.2.3-" + sha, id: 99, expired: false, size_in_bytes: 400,
    digest: "sha256:" + "b".repeat(64), workflow_run: { id: 92, head_sha: sha, head_branch: "main" } });
} else if (endpoint.includes("/workflows/kotlin-android-package-preflight.yml/runs?")) {
  page = { workflow_runs: [{ ...run, path: ".github/workflows/kotlin-android-package-preflight.yml",
    id: 93, event: "workflow_dispatch", display_title: "Preflight maven 1.2.3 " + sha }] };
} else if (endpoint.includes("/runs/93/artifacts?")) {
  page = { artifacts: [{ name: "release-readiness-ci-1-91", id: 98, expired: false, size_in_bytes: 380,
    digest: "sha256:" + "a".repeat(64), workflow_run: { id: 93, head_sha: sha, head_branch: "main" } }, {
    name: "maven", id: 100, expired: false, size_in_bytes: 400,
    digest: "sha256:" + "c".repeat(64), workflow_run: { id: 93, head_sha: sha, head_branch: "main" } }] };
} else {
  process.exit(2);
}
process.stdout.write(JSON.stringify([page]));
' -- "$@"
`, { mode: 0o755 });
  const workflows = { npm: { preflight, publish }, maven: { preflight: mavenPreflight, publish: mavenPublish } };
  const check = (phase, overrides = {}, ecosystem = "npm", releaseVersion = version) => runConsumer(root, runnerPath, {
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_OUTPUT: outputs,
    GITHUB_REPOSITORY: repository,
    GITHUB_SHA: sha,
    RUNNER_TEMP: mkdtempSync(join(root, ".git", "receipt-")),
    GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/${workflows[ecosystem][phase]}@refs/heads/main`,
    PATH: `${root}${delimiter}${process.env.PATH}`,
    NODE_OPTIONS: `--import=${registry}`,
    RR_TEST_NODE: process.execPath,
    ...overrides,
  }, ["--check-release", ecosystem, phase, releaseVersion, `v${releaseVersion}`, sha]);
  const unqualified = check("preflight", { GITHUB_SHA: "b".repeat(40) });
  assert.equal(unqualified.status, 1);
  assert.match(unqualified.stderr, /dispatch version and source SHA/u);
  const shaInVersionField = check("publish", {}, "npm", sha);
  assert.equal(shaInVersionField.status, 1);
  assert.match(shaInVersionField.stderr, /release version such as 0\.4\.3 in version and the full commit SHA in source_sha/u);
  // No formal job or historical proof run exists. Manual proofs are outside
  // release qualification, while Android and publication evidence stay required.
  for (const phase of ["preflight", "publish"]) {
    const result = check(phase);
    assert.equal(result.status, 0, result.stderr);
    if (phase === "preflight") {
      assert.match(result.stdout, /Dependency upgrade available:.*"kind":"npm".*"current":"0\.5\.1".*"latest":"0\.6\.0"/u);
    }
  }
  const staleDependency = check("preflight", { FIXTURE_ACTION_STALE: "true" });
  assert.equal(staleDependency.status, 1);
  assert.match(staleDependency.stderr, /Dependency update required/u);
  const staleNpm = check("preflight", { FIXTURE_NPM_STALE: "true" });
  assert.equal(staleNpm.status, 1);
  assert.match(staleNpm.stderr, /Dependency update required:.*"kind":"npm".*"current":"0\.5\.1".*"latest":"0\.5\.2"/u);
  const noRegistry = check("preflight", { FIXTURE_ACTION_FAIL: "true" });
  assert.equal(noRegistry.status, 1);
  assert.match(noRegistry.stderr, /DEPENDENCY_COMMAND_FAILED/u);
  // Publishing reuses preflight instead of repeating online maintenance.
  assert.equal(check("publish", { FIXTURE_ACTION_FAIL: "true" }).status, 0);
  assert.equal(readFileSync(outputs, "utf8"), "ci_run_id=91\ntag_owner=github\n" +
    "ci_run_id=91\npreflight_run_id=92\npackage_artifact_ids=99\ntag_owner=github\n".repeat(2));
  const noArtifact = check("publish", { FIXTURE_NO_NPM_PACKAGE: "true" });
  assert.equal(noArtifact.status, 1);
  assert.match(noArtifact.stderr, /requires every declared package artifact/u);
  const maven = check("preflight", {}, "maven");
  assert.equal(maven.status, 0, maven.stderr);
  assert.match(readFileSync(outputs, "utf8"), /ci_run_id=91\nandroid_artifact_id=96\ntag_owner=github\n$/u);
  const skippedAndroid = { FIXTURE_NO_ANDROID_ARTIFACT: "true" };
  // A scoped run that skipped Android is not release evidence on its own.
  const scopedNpm = check("preflight", skippedAndroid);
  assert.equal(scopedNpm.status, 1);
  assert.match(scopedNpm.stderr, /path-scoped lane must have run for it or have an unchanged earlier result/u);
  const missing = check("preflight", { ...skippedAndroid, FIXTURE_REJECT_HISTORY: "true" }, "maven");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /successful Required CI with a retained tested Android publication for this SHA/u);
  const mavenRetry = check("publish", { FIXTURE_NO_NPM_RECEIPT: "true" }, "maven");
  assert.equal(mavenRetry.status, 0, mavenRetry.stderr);
  assert.match(readFileSync(outputs, "utf8"), /ci_run_id=91\npreflight_run_id=93\npackage_artifact_ids=100\ntag_owner=github\n$/u);
  const orphaned = check("publish", { FIXTURE_COMPARE_STATUS: "diverged" });
  assert.equal(orphaned.status, 1);
  assert.match(orphaned.stderr, /selected source SHA must be on main/u);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "example", version: "1.2.4" }));
  const dirty = check("publish");
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /unchanged tracked inputs/u);
});

test("a public Maven publisher needs a tracked executable bundle entry point even for JVM-only packages", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, claPath), claTemplate);
  writeFileSync(join(root, "build.gradle.kts"), 'version = "1.2.3"\n');
  writeFileSync(join(root, mavenBundlePath), mavenBundleFixture, { mode: 0o755 });
  const preflight = "maven-central-package-preflight.yml";
  const publish = "maven-central-package-release.yml";
  writeFileSync(join(root, ".github/workflows", preflight), releaseWorkflow("maven", "preflight"));
  writeFileSync(join(root, ".github/workflows", publish), releaseWorkflow("maven", "publish"));
  stageFiles(root, ".");
  const release = {
    tagPrefix: "v",
    maven: { preflight, publish, manifests: ["build.gradle.kts"], artifacts: ["maven"] },
  };
  installStandardCi(root, {}, release);
  const check = () => runConsumer(root, runnerPath, { RELEASE_READINESS_PUBLIC_REPO: "true" }, ["--check-workflows"]);
  const accept = () => {
    const result = check();
    assert.equal(result.status, 0, result.stderr);
  };
  const reject = (diagnostic = /Maven release requires a tracked, executable scripts\/maven-central-bundle\.local\.sh/u) => {
    const result = check();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, diagnostic);
  };
  const index = (...args) => {
    const result = spawnSync("git", [...args, "--", mavenBundlePath], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  accept();
  index("rm", "--cached");
  reject();
  stageFiles(root, mavenBundlePath);
  index("update-index", "--chmod=-x");
  reject();
  index("update-index", "--chmod=+x");
  writeFileSync(join(root, mavenBundlePath), "#!/usr/bin/env bash\n");
  reject();
  unlinkSync(join(root, mavenBundlePath));
  symlinkSync("check_release_readiness.mjs", join(root, mavenBundlePath));
  stageFiles(root, mavenBundlePath);
  reject(/must not be a symbolic link/u);
  unlinkSync(join(root, mavenBundlePath));
  writeFileSync(join(root, mavenBundlePath), mavenBundleFixture, { mode: 0o755 });
  stageFiles(root, mavenBundlePath);
  accept();

  writeFileSync(join(root, ".github/release-readiness.json"), JSON.stringify({
    schema: 1, lanes: { policy: { workflow: "policy.yml" } },
  }));
  reject(/package workflows must declare their release ecosystems/u);
});

test("public policy checks release dependencies, artifact promotion, tag ownership and the pinned policy lane", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, claPath), claTemplate);
  // Cargo's presence alone does not establish a crates.io release.
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\nmembers = []\n");
  stageFiles(root, ".");
  installStandardCi(root);
  const check = () => runConsumer(root, runnerPath, { RELEASE_READINESS_PUBLIC_REPO: "true" }, ["--check-workflows"]);
  const accept = () => {
    const result = check();
    assert.equal(result.status, 0, result.stderr);
  };
  const reject = (message) => {
    const result = check();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
  };
  const originalPolicy = readFileSync(join(root, ".github/workflows/policy.yml"), "utf8");
  accept();
  for (const [source, message] of [
    [originalPolicy.replace("node .release-readiness/scripts/run-consumer-check.mjs", "echo verified"), /run command changed/u],
    [originalPolicy.replace("a".repeat(40), "main"), /must pin reallyme\/release-readiness/u],
    [originalPolicy.replace("  verify:\n", "  verify:\n    if: false\n"), /required policy receipt job/u],
  ]) {
    writeFileSync(join(root, ".github/workflows/policy.yml"), source);
    reject(message);
  }
  writeFileSync(join(root, ".github/workflows/policy.yml"), originalPolicy);

  const appendJob = (source, body) => source + `  extra:
    runs-on: ubuntu-24.04
${body}    steps:
      - name: Extra work
        run: echo work
`;
  const preflight = "crates-package-preflight.yml";
  const publish = "crates-release.yml";
  const preflightPath = join(root, ".github/workflows", preflight);
  const publishPath = join(root, ".github/workflows", publish);
  const basePreflight = releaseWorkflow("crates", "preflight", false, "crates-${{ inputs.source_sha }}");
  const basePublish = releaseWorkflow("crates", "publish", true);
  writeFileSync(preflightPath, basePreflight);
  writeFileSync(publishPath, basePublish);
  stageFiles(root, ".");
  reject(/must declare their release ecosystems/u);
  const release = { tagPrefix: "v", crates: { preflight, publish, tagJob: "publish", artifacts: ["crates-{sha}"] } };
  const writePlan = () => writeFileSync(join(root, ".github/release-readiness.json"), JSON.stringify({
    schema: 1, lanes: { policy: { workflow: "policy.yml" } }, release,
    otherReleases: [{ workflow: "release-plz.yml", reason: "Upstream release workflow" }],
  }));
  installStandardCi(root, {}, release);
  accept();
  writeFileSync(join(root, ".github/workflows/release-plz.yml"), "on: workflow_dispatch\n");
  stageFiles(root, ".github/workflows/release-plz.yml");
  reject(/declare standalone release workflows in otherReleases: release-plz.yml/u);
  writePlan();
  accept();

  const nestedPreflight = basePreflight
    .replace("name: crates-${{ inputs.source_sha }}", "name: crates-${{ github.sha }}")
    .replaceAll("build/packages", "${{ runner.temp }}/crate-archives")
    .replace("working-directory: .", "working-directory: reallyme/example")
    .replace("      - name: Verify publication privacy\n        shell: bash\n        env:\n          PUBLICATION_PATH: ${{ runner.temp }}/crate-archives",
      "      - name: Verify publication privacy\n        shell: bash\n        working-directory: reallyme/example\n        env:\n          PUBLICATION_PATH: ${{ runner.temp }}/crate-archives");
  writeFileSync(preflightPath, nestedPreflight);
  accept();
  writeFileSync(preflightPath, nestedPreflight.replaceAll("${{ runner.temp }}/crate-archives", "build/packages"));
  reject(/publication privacy/u);

  writeFileSync(preflightPath, appendJob(basePreflight, "    needs:\n      - prepare\n"));
  writeFileSync(publishPath, appendJob(basePublish, "    needs: publish\n"));
  accept();
  writeFileSync(preflightPath, basePreflight);
  writeFileSync(publishPath, basePublish);
  for (const [path, source, message] of [
    [preflightPath, basePreflight.replace("run-name: Preflight", "run-name: Check"), /standard package preflight run name/u],
    [preflightPath, basePreflight.replace("--check-package-dependencies crates", "--check-package-dependencies npm"), /verify published dependency metadata for the exact crates upload/u],
    [preflightPath, basePreflight.replace("Verify published dependency metadata\n", "Verify published dependency metadata\n        if: false\n"), /verify published dependency metadata for the exact crates upload/u],
    [preflightPath, basePreflight.replace("PUBLICATION_PATH: build/packages", "PUBLICATION_PATH: build/other"), /verify published dependency metadata for the exact crates upload/u],
    [preflightPath, basePreflight.replace("name: crates-${{ inputs.source_sha }}", "name: wrong-package"), /verify published dependency metadata for every declared package artifact/u],
    [preflightPath, appendJob(basePreflight, ""), /must depend on successful release verification: extra/u],
    [preflightPath, basePreflight.replace("  verify:\n", "  verify:\n    if: github.ref == 'refs/heads/main'\n"), /unconditional, dedicated release verification job/u],
    [preflightPath, basePreflight.replace("        id: candidate\n", "        id: candidate\n        'if' : false\n"), /statically disabled/u],
    [publishPath, appendJob(basePublish, ""), /must depend on successful release verification: extra/u],
    [publishPath, appendJob(basePublish, "    needs: verify\n"), /must download the verified package or depend/u],
    [publishPath, basePublish.replace("    needs: [verify]\n", "    needs: [verify]\n    if: always()\n"), /preserve the default success condition/u],
    [publishPath, basePublish.replace("    needs: [verify]\n", "    needs: [verify]\n    continue-on-error: true\n"), /propagate failures/u],
    [publishPath, basePublish.replace("contents: write", "contents: read"), /only the canonical tag job and its declared finalizer may have contents: write/u],
    [publishPath, appendJob(basePublish, "    needs: publish\n    permissions:\n      contents: write\n"), /only the canonical tag job/u],
    [publishPath, basePublish.replace("digest-mismatch: error", "digest-mismatch: warn"), /must download the exact package artifacts/u],
    [publishPath, basePublish.replace("needs.verify.outputs.package_artifact_ids", "inputs.artifact_id"), /must download the exact package artifacts/u],
  ]) {
    writeFileSync(path, source);
    reject(message);
    writeFileSync(path, path === preflightPath ? basePreflight : basePublish);
  }
  release.crates.finalizeJob = "extra";
  writePlan();
  writeFileSync(publishPath, appendJob(basePublish, "    needs: publish\n    permissions:\n      contents: write\n"));
  accept();
  const parallelFinalizer = basePublish.replace("  publish:\n", "  extra:\n") +
    basePublish.slice(basePublish.indexOf("  publish:\n"));
  writeFileSync(publishPath, parallelFinalizer);
  reject(/finalizing a GitHub release must depend on the canonical tag job/u);
  writeFileSync(publishPath, basePublish);
  delete release.crates.finalizeJob;
  delete release.crates.artifacts;
  writePlan();
  reject(/must declare distinct preflight package artifact names/u);
});

test("private, internal and third-party repositories keep the existing runner behavior", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const eventPath = join(root, "event.json");
  for (const repository of [
    { full_name: "reallyme/private", private: true },
    { full_name: "reallyme/internal", private: false, visibility: "internal" },
    { full_name: "elsewhere/public", private: false },
  ]) {
    writeFileSync(eventPath, JSON.stringify({ repository }));
    const result = runConsumer(root, runnerPath, {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_REPOSITORY: repository.full_name,
      RELEASE_READINESS_PUBLIC_REPO: "true",
    });
    assert.equal(result.status, 0, result.stderr);
  }
});

test("the runner fails closed if GitHub Actions cannot identify repository visibility", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const eventPath = join(root, "event.json");
  const env = {
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: "reallyme/example",
  };
  for (const [payload, diagnostic] of [
    [null, /could not read the GitHub Actions event payload/u],
    ["{", /could not read the GitHub Actions event payload/u],
    ['{"repository":{"full_name":"reallyme/other","private":true}}', /must identify the current repository/u],
    ['{"repository":{"full_name":"reallyme/example","private":"false"}}', /must identify.*its visibility/u],
  ]) {
    if (payload !== null) {
      writeFileSync(eventPath, payload);
    }
    const rejected = runConsumer(root, runnerPath, env);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, diagnostic);
  }
});

test("runner accepts a consumer without a vendored core", () => {
  const root = createConsumer();
  const result = runConsumer(root);
  assert.equal(result.status, 0, result.stderr);
});

test("dependency maintenance is available locally without public workflow configuration", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const check = (args) => runConsumer(root, runnerPath, {}, args);
  for (const args of [["--check-dependencies"], ["--check-dependencies", "--validate"]]) {
    const result = check(args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Dependency maintenance passed: 0 Cargo workspace/u);
  }
  assert.equal(check(["--check-dependencies", "--skip-audit"]).status, 1);
  const rendered = check(["--render-dependency-updates"]);
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(rendered.stdout, /version: 2\nupdates: \[\]/u);
  assert.equal(check(["--check-dependency-updates"]).status, 0);
  writeFileSync(join(root, ".github/dependabot.yml"), "version: 2\nupdates: []\n");
  assert.equal(check(["--check-dependency-updates"]).status, 1);
});

test("runner supplies its immutable package core to the consumer", () => {
  const root = createConsumer();
  writeFileSync(
    join(root, "scripts", "check_release_readiness.mjs"),
    `const coreUrl = process.env.RELEASE_READINESS_CORE_URL;
if (typeof coreUrl !== "string") process.exit(2);
const { RELEASE_READINESS_VERSION } = await import(coreUrl);
if (RELEASE_READINESS_VERSION !== "0.10.0") process.exit(3);
`,
  );
  const result = runConsumer(root);
  assert.equal(result.status, 0, result.stderr);
});

test("runner rejects a symlinked consumer checker", () => {
  const root = createConsumer();
  const checkerPath = join(root, "scripts", "check_release_readiness.mjs");
  const targetPath = join(root, "scripts", "checker-target.mjs");
  writeFileSync(targetPath, "process.exit(0);\n");
  // Replacing the fixture file with a symlink models a checkout containing a
  // redirected gate; the runner must fail before executing the target.
  unlinkSync(checkerPath);
  symlinkSync(targetPath, checkerPath);
  const result = runConsumer(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /consumer checker must be a regular file/u);
});

test("runner requires the shared policy for every tracked source language", () => {
  const root = createConsumer();
  writeFileSync(join(root, "implementation.rs"), "pub fn create() {}\n");
  const gitAdd = spawnSync("git", ["add", "implementation.rs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);

  const result = runConsumer(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /did not enforce the shared rust source policy/u);
});

test("runner accepts a successfully enforced shared source policy", () => {
  const root = createConsumer();
  writeFileSync(join(root, "implementation.rs"), "pub fn create() {}\n");
  writeFileSync(
    join(root, "scripts", "check_release_readiness.mjs"),
    `const { createReleaseReadinessContext } = await import(
  process.env.RELEASE_READINESS_CORE_URL,
);
const context = createReleaseReadinessContext({
  scriptUrl: import.meta.url,
  requireTrackedFiles: true,
});
context.assertRustSourcePolicy();
`,
  );
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);

  const result = runConsumer(root);
  assert.equal(result.status, 0, result.stderr);
});

test("runner requires Rust release policy for a repository with a tracked root Cargo manifest", () => {
  const root = createConsumer();
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\nmembers = []\n");
  const gitAdd = spawnSync("git", ["add", "Cargo.toml"], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);

  const result = runConsumer(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /did not enforce the shared Rust release policy/u);
});

test("runner enforces caret policy before the consumer checker, including nested manifests", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = "fuzz/Cargo.toml";
  mkdirSync(join(root, "fuzz"));
  const source = '[dependencies]\ncrypto = { package = "reallyme-crypto", version = "0.5.2" }\n';
  writeFileSync(join(root, path), source);
  stageFiles(root, path);
  const rejected = runConsumer(root);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /requires a compatible caret: .*fuzz\/Cargo\.toml.*reallyme-crypto/u);
  const maintenance = runConsumer(root, runnerPath, {}, ["--check-dependencies"]);
  assert.equal(maintenance.status, 1);
  assert.match(maintenance.stderr, /requires a compatible caret/u);

  const configuration = ".github/dependency-maintenance.json";
  writeFileSync(join(root, configuration), JSON.stringify({
    schema: 1,
    exceptions: [],
    cargoCaretExceptions: [{ path, table: ["dependencies"], dependency: "crypto", package: "reallyme-crypto",
      requirement: "0.5.2", reason: "A temporary release baseline requires this declaration.", expires: "2099-12-31" }],
  }));
  stageFiles(root, configuration);
  const excepted = runConsumer(root);
  assert.equal(excepted.status, 0, excepted.stderr);
  assert.match(excepted.stdout, /ReallyMe Cargo caret exception:/u);
  writeFileSync(join(root, path), source.replace('"0.5.2"', '"0.5.3"'));
  const changed = runConsumer(root);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /requires a compatible caret/u);
});

test("runner-bound core remains external inside the consumer checkout", () => {
  const root = createConsumer();
  const packageRoot = join(root, ".release-readiness");
  const packageScripts = join(packageRoot, "scripts");
  mkdirSync(packageScripts, { recursive: true });
  const nestedRunnerPath = join(packageScripts, "run-consumer-check.mjs");
  for (const path of manifest.files.filter(file => file.endsWith(".mjs"))) {
    copyFileSync(new URL(`../${path}`, import.meta.url), join(packageRoot, path));
  }
  writeFileSync(
    join(root, "scripts", "check_release_readiness.mjs"),
    `const { createReleaseReadinessContext } = await import(
  process.env.RELEASE_READINESS_CORE_URL,
);
createReleaseReadinessContext({
  scriptUrl: import.meta.url,
  requireTrackedFiles: true,
});
`,
  );

  const result = runConsumer(root, nestedRunnerPath);
  assert.equal(result.status, 0, result.stderr);
});

test("release command carries a skipped lane forward only from an unchanged ancestor result", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = "reallyme/example";
  const version = "1.2.3";
  const preflight = "npm-package-preflight.yml";
  const publish = "npm-package-release.yml";
  for (const path of [".github/workflows", "packages/swift"]) {
    mkdirSync(join(root, path), { recursive: true });
  }
  writeFileSync(join(root, claPath), claTemplate);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "example", version }));
  writeFileSync(join(root, "packages/swift/Library.swift"), "public let value = 1\n");
  writeFileSync(join(root, "README.md"), "one\n");
  writeFileSync(join(root, ".github/workflows/swift.yml"), `${reusableHeader("build")}jobs:
  build:
    runs-on: ubuntu-24.04
`);
  for (const [phase, workflow] of [["preflight", preflight], ["publish", publish]]) {
    writeFileSync(join(root, ".github/workflows", workflow), releaseWorkflow("npm", phase, false, "npm-package"));
  }
  stageFiles(root, ".");
  installStandardCi(root, { swift: { workflow: "swift.yml", paths: ["packages/swift/"] } }, {
    tagPrefix: "v", npm: { preflight, publish, manifests: ["package.json"], artifacts: ["npm-package"] },
  });
  const git = (...args) => {
    const result = spawnSync("git", ["-c", "user.name=ReallyMe Test", "-c", "user.email=test@really.me", ...args], {
      cwd: root, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (message) => {
    git("add", "-A");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  // A: swift ran and passed. B: docs only, so swift is skipped. C: a swift change.
  const ancestor = commit("Swift verified");
  writeFileSync(join(root, "README.md"), "two\n");
  const docs = commit("Docs only");
  writeFileSync(join(root, "packages/swift/Library.swift"), "public let value = 2\n");
  const swiftChange = commit("Swift change");
  installVersionRegistry(root);
  const eventPath = join(root, "event.json");
  writeFileSync(join(root, ".git", "info", "exclude"), "gh\nevent.json\noutputs\n");
  writeFileSync(join(root, "gh"), `#!/bin/sh
exec "$RR_TEST_NODE" --input-type=module -e '
const endpoint = process.argv.at(-1);
const repo = process.env.GITHUB_REPOSITORY;
const sha = process.env.FIXTURE_SOURCE_SHA;
const ancestor = process.env.FIXTURE_ANCESTOR;
const runAt = (head_sha, id) => ({ head_repository: { full_name: repo }, head_branch: "main", head_sha,
  status: "completed", conclusion: "success", run_attempt: 1, path: ".github/workflows/ci.yml", id, event: "push" });
const job = (name, run, head_sha, conclusion = "success") => ({ name, run_id: run, head_sha, status: "completed", conclusion });
const out = (value) => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
const root = "repos/" + repo + "/actions/";
if (process.env.FIXTURE_PUBLISH_RETRY === "true" && endpoint.includes("/actions/workflows/ci.yml/")) process.exit(2);
if (endpoint === root + "workflows/ci.yml/runs?branch=main&head_sha=" + sha + "&status=success&per_page=100") {
  out([{ workflow_runs: [runAt(sha, 91)] }]);
} else if (endpoint === root + "workflows/ci.yml/runs?branch=main&status=success&per_page=100") {
  out({ workflow_runs: [runAt(sha, 91), runAt(ancestor, 80)] });
} else if (endpoint === root + "runs/91/attempts/1/jobs?per_page=100") {
  out([{ jobs: [job("policy / verify", 91, sha), job("swift", 91, sha, "skipped"), job("Required CI", 91, sha)] }]);
} else if (endpoint === root + "runs/80/attempts/1/jobs?per_page=100") {
  const swift = process.env.FIXTURE_ANCESTOR_SWIFT === "skipped" ? job("swift", 80, ancestor, "skipped") : job("swift / build", 80, ancestor);
  out([{ jobs: [job("policy / verify", 80, ancestor), swift, job("Required CI", 80, ancestor)] }]);
} else if (endpoint === "repos/" + repo + "/compare/" + ancestor + "..." + sha + "?per_page=1" ||
           endpoint === "repos/" + repo + "/compare/" + sha + "...main?per_page=1") {
  out({ status: "ahead", behind_by: 0 });
} else if (endpoint.includes("/workflows/npm-package-preflight.yml/runs?")) {
  out([{ workflow_runs: [{ ...runAt(sha, 92), path: ".github/workflows/npm-package-preflight.yml",
    event: "workflow_dispatch", display_title: "Preflight npm 1.2.3 " + sha }] }]);
} else if (endpoint === root + "runs/92/artifacts?per_page=100") {
  const artifacts = process.env.FIXTURE_NO_RECEIPT === "true" ? [] : [{
    id: 95, name: "release-readiness-ci-1-91", expired: false, size_in_bytes: 400,
    digest: "sha256:" + "a".repeat(64), workflow_run: { id: 92, head_sha: sha, head_branch: "main" },
  }, {
    id: 96, name: "npm-package", expired: false, size_in_bytes: 400,
    digest: "sha256:" + "b".repeat(64), workflow_run: { id: 92, head_sha: sha, head_branch: "main" },
  }];
  out([{ artifacts }]);
}
process.exit(2);
' -- "$@"
`, { mode: 0o755 });
  const check = (sha, overrides = {}, phase = "preflight") => {
    git("checkout", "--quiet", "--detach", sha);
    writeFileSync(eventPath, JSON.stringify({ repository: { full_name: repository, private: false }, inputs: { version, source_sha: sha } }));
    return runConsumer(root, runnerPath, {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_OUTPUT: join(root, "outputs"),
      GITHUB_REPOSITORY: repository,
      GITHUB_SHA: sha,
      GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/${phase === "preflight" ? preflight : publish}@refs/heads/main`,
      RUNNER_TEMP: mkdtempSync(join(root, ".git", "receipt-")),
      PATH: `${root}${delimiter}${process.env.PATH}`,
      RR_TEST_NODE: process.execPath,
      FIXTURE_ANCESTOR: ancestor,
      FIXTURE_SOURCE_SHA: sha,
      ...overrides,
    }, ["--check-release", "npm", phase, version, "v1.2.3", sha]);
  };
  const receiptDirectory = mkdtempSync(join(root, ".git", "preflight-"));
  const carried = check(docs, { RUNNER_TEMP: receiptDirectory });
  assert.equal(carried.status, 0, carried.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(receiptDirectory, "release-readiness-ci.json"), "utf8")), {
    schema: 1, repository, ecosystem: "npm", version, tag: "v1.2.3", sha: docs,
    ciRunId: 91, ciRunAttempt: 1, androidArtifactId: null,
    carriedLanes: { swift: { runId: 80, runAttempt: 1, sha: ancestor } },
  });
  const publishRetry = check(docs, { FIXTURE_PUBLISH_RETRY: "true", GITHUB_SHA: swiftChange }, "publish");
  assert.equal(publishRetry.status, 0, publishRetry.stderr);
  assert.match(readFileSync(join(root, "outputs"), "utf8"), /ci_run_id=91\npreflight_run_id=92\npackage_artifact_ids=96\ntag_owner=github\n$/u);
  const missingReceipt = check(docs, { FIXTURE_PUBLISH_RETRY: "true", FIXTURE_NO_RECEIPT: "true" }, "publish");
  assert.equal(missingReceipt.status, 1);
  assert.match(missingReceipt.stderr, /requires a successful ecosystem preflight with a retained CI receipt/u);
  const notRun = check(docs, { FIXTURE_ANCESTOR_SWIFT: "skipped" });
  assert.equal(notRun.status, 1);
  assert.match(notRun.stderr, /each path-scoped lane must have run for it or have an unchanged earlier result/u);
  const changed = check(swiftChange);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /Dispatch CI on main at this SHA to run every lane/u);
});
