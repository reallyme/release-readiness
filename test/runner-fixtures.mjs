// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { fileURLToPath } from "node:url";
import { mkdtempDisposableSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { after } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { renderDependencyUpdates } from "../scripts/dependency-updates.mjs";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const runnerPath = fileURLToPath(new URL("../scripts/run-consumer-check.mjs", import.meta.url));
const corePath = fileURLToPath(new URL("../core.mjs", import.meta.url));
const publicRepoPolicyPath = fileURLToPath(new URL("../scripts/public-repo-policy.mjs", import.meta.url));
const publicCiPath = fileURLToPath(new URL("../scripts/public-ci.mjs", import.meta.url));
const publicReleasePath = fileURLToPath(new URL("../scripts/public-release.mjs", import.meta.url));
const claTemplate = readFileSync(new URL("../templates/cla.yaml", import.meta.url), "utf8");
const manualFormalTemplate = readFileSync(new URL("../templates/formal-verification-manual.yml", import.meta.url), "utf8");
const privacyPath = fileURLToPath(new URL("../scripts/repository-privacy.mjs", import.meta.url));
const privacyRules = ["AGENTS.md", ".claude/", ".codex/", ".local/", ".build/"].join("\n") + "\n";
const claPath = ".github/workflows/cla.yaml";
const mavenBundlePath = "scripts/maven-central-bundle.local.sh";
const mavenBundleFixture = "#!/usr/bin/env bash\nexit 0\n";

const installVersionRegistry = (root) => writeFileSync(join(root, "git"), `#!/bin/sh
if [ "$1" = ls-remote ]; then
  if [ "$FIXTURE_ACTION_FAIL" = true ]; then exit 2; fi
  case "$3" in
    https://github.com/actions/checkout.git) pin=3d3c42e5aac5ba805825da76410c181273ba90b1; version=7.0.1 ;;
    https://github.com/actions/upload-artifact.git) pin=cf430e030ddbb5b0abf93d22962f4752f3646cd9; version=7.0.2 ;;
    https://github.com/actions/download-artifact.git) pin=9000827ccba6bdab643e8b6fd33ac0654aef8333; version=8.0.2 ;;
    https://github.com/iainmcgin/cla-github-action.git) pin=0d27e5a16278d4adb6b0c4b92f08ad27b0a21dc8; version=3.2.0 ;;
    *) exit 2 ;;
  esac
  if [ "$FIXTURE_ACTION_STALE" = true ]; then pin=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb; fi
  printf '%s\\trefs/tags/v%s\\n' "$pin" "$version"
  exit 0
fi
exec /usr/bin/git "$@"
`, { mode: 0o755 });

const createConsumer = () => {
  const fixture = mkdtempDisposableSync(join(tmpdir(), "reallyme-release-runner-"));
  after(() => fixture.remove());
  const root = fixture.path;
  writeFileSync(join(root, ".gitignore"), privacyRules);
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, ".github"), { recursive: true });
  writeFileSync(join(root, ".github/dependabot.yml"), renderDependencyUpdates({ readJson: () => ({}) }, new Set()));
  writeFileSync(
    join(root, "scripts", "check_release_readiness.mjs"),
    "process.exit(0);\n",
  );
  const gitInit = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  return root;
};

const runConsumer = (root, selectedRunnerPath = runnerPath, env = {}, args = []) =>
  spawnSync(process.execPath, [selectedRunnerPath, ...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_ACTIONS: "",
      GITHUB_EVENT_NAME: "",
      GITHUB_EVENT_PATH: "",
      GITHUB_REF: "",
      GITHUB_SHA: "",
      GITHUB_REPOSITORY: "",
      RELEASE_READINESS_PUBLIC_REPO: "",
      ...env,
    },
  });

const stageFiles = (root, ...paths) => {
  const result = spawnSync("git", ["add", "--", ...paths], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const files = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  assert.equal(files.status, 0, files.stderr);
  const context = { readJson: (path) => JSON.parse(readFileSync(join(root, path), "utf8")) };
  writeFileSync(join(root, ".github/dependabot.yml"), renderDependencyUpdates(context, new Set(files.stdout.split("\0").filter(Boolean))));
  const automation = spawnSync("git", ["add", "--", ".github/dependabot.yml"], { cwd: root, encoding: "utf8" });
  assert.equal(automation.status, 0, automation.stderr);
};

const reusableHeader = (job) => `on:
  workflow_call:
    outputs:
      verified_sha:
        value: \${{ jobs.${job}.outputs.verified_sha }}
`;
const releaseWorkflow = (ecosystem, phase, tagOwner = false, artifact = ecosystem) => {
  const upload = phase === "preflight" ? `      - name: Verify publication privacy
        shell: bash
        env:
          PUBLICATION_PATH: \${{ runner.temp }}/release-readiness-ci.json
        run: node .release-readiness/scripts/repository-privacy.mjs --artifact "$PUBLICATION_PATH"
      - name: Record verified CI
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9
        with:
          name: release-readiness-ci-\${{ github.run_attempt }}-\${{ steps.candidate.outputs.ci_run_id }}
          path: \${{ runner.temp }}/release-readiness-ci.json
          if-no-files-found: error
` : "";
  const outputs = phase === "publish" ? `    outputs:
      preflight_run_id: \${{ steps.candidate.outputs.preflight_run_id }}
      package_artifact_ids: \${{ steps.candidate.outputs.package_artifact_ids }}
` : "";
  const work = phase === "preflight" ? `  prepare:
    needs: verify
    runs-on: ubuntu-24.04
    steps:
      - name: Prepare package
        run: echo prepare
      - name: Verify published dependency metadata
        shell: bash
        working-directory: .
        env:
          PUBLICATION_PATH: build/packages
        run: node .release-readiness/scripts/run-consumer-check.mjs --check-package-dependencies ${ecosystem} "$PUBLICATION_PATH"
      - name: Verify publication privacy
        shell: bash
        env:
          PUBLICATION_PATH: build/packages
        run: node .release-readiness/scripts/repository-privacy.mjs --artifact "$PUBLICATION_PATH"
      - name: Upload checked package
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9
        with:
          name: ${artifact}
          path: build/packages
          if-no-files-found: error
` : `  publish:
    needs: [verify]
    runs-on: ubuntu-24.04
    permissions:
      actions: read
      contents: ${tagOwner ? "write" : "read"}
    steps:
      - name: Download verified package
        uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333
        with:
          run-id: \${{ needs.verify.outputs.preflight_run_id }}
          artifact-ids: \${{ needs.verify.outputs.package_artifact_ids }}
          github-token: \${{ github.token }}
          digest-mismatch: error
      - name: Publish package
        run: echo publish
`;
  return `name: ${ecosystem} ${phase}
run-name: Preflight ${ecosystem} \${{ inputs.version }} \${{ inputs.source_sha }}
on: workflow_dispatch
permissions:
  actions: read
  contents: read
jobs:
  verify:
    runs-on: ubuntu-24.04
${outputs}    steps:
      - name: Verify release candidate
        id: candidate
        run: node .release-readiness/scripts/run-consumer-check.mjs --check-release ${ecosystem} ${phase} "$RELEASE_VERSION" "$RELEASE_TAG" "$SOURCE_SHA"
${upload}${work}`;
};
const installStandardCi = (root, additionalLanes = {}, release) => {
  writeFileSync(join(root, ".github/release-readiness.json"), JSON.stringify({
    schema: 1,
    lanes: { policy: { workflow: "policy.yml" }, ...additionalLanes },
    release,
  }));
  writeFileSync(join(root, ".github/workflows/policy.yml"), `${reusableHeader("verify")}jobs:
  verify:
    runs-on: ubuntu-24.04
    steps:
      - name: Checkout candidate
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
      - name: Checkout policy
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          repository: reallyme/release-readiness
          ref: ${"a".repeat(40)}
          persist-credentials: false
          path: .release-readiness
      - name: Run release readiness checks
        run: node .release-readiness/scripts/run-consumer-check.mjs
`);
  stageFiles(root, ".github/release-readiness.json", ".github/workflows/policy.yml");
  const render = runConsumer(root, runnerPath, {}, ["--render-ci"]);
  assert.equal(render.status, 0, render.stderr);
  writeFileSync(join(root, ".github/workflows/ci.yml"), render.stdout);
  stageFiles(root, ".github/workflows/ci.yml");
  return render.stdout;
};

export {
  createConsumer,
  claPath,
  claTemplate,
  manualFormalTemplate,
  stageFiles,
  installStandardCi,
  runConsumer,
  runnerPath,
  reusableHeader,
  releaseWorkflow,
  mavenBundlePath,
  mavenBundleFixture,
  installVersionRegistry,
  corePath,
  publicRepoPolicyPath,
  publicCiPath,
  publicReleasePath,
  privacyPath,
};
