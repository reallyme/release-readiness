// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import {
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
} from "./runner-fixtures.mjs";
import { mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { ECOSYSTEM_CORPUS_ROLES } from "../scripts/ecosystem-regression.mjs";

test("repository context rejects invalid settings before reading files", () => {
  const core = new URL("../core.mjs", import.meta.url).href;
  for (const value of [{ requireTrackedFiles: 0 }, { repoRoot: [] }, { failurePrefix: {} }]) {
    const script = `
      import { createReleaseReadinessContext } from ${JSON.stringify(core)};
      createReleaseReadinessContext({ scriptUrl: ${JSON.stringify(core)}, ...${JSON.stringify(value)} });
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /invalid repository settings/u);
  }
});

test("ecosystem reports require matching, well-formed repository inventories", t => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repositories = Object.fromEntries(Object.keys(ECOSYSTEM_CORPUS_ROLES).map(name => [name, []]));
  writeFileSync(join(root, "baseline.json"), JSON.stringify({ version: "0.9.24", repositories }));
  /** @param {unknown} candidate */
  const compare = candidate => {
    writeFileSync(join(root, "candidate.json"), JSON.stringify({ version: "0.10.0", repositories: candidate }));
    stageFiles(root, "baseline.json", "candidate.json");
    return runConsumer(root, runnerPath, {}, ["--ecosystem-diff", "baseline.json", "candidate.json", "--format=json"]);
  };
  const ok = compare(repositories);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /"readyForRelease": true/u);
  for (const invalid of [
    [], { ...repositories, crypto: null }, { ...repositories, jose: ["invalid"] },
    { ...repositories, codec: undefined, other: [] },
  ]) {
    const rejected = compare(invalid);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /invalid ecosystem inventory|invalid repository diagnostics|missing repository comparison/u);
    assert.equal(rejected.stdout, "");
  }
});

test("the runner accepts manual formal proofs without adding them to Required CI", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, claPath), claTemplate);
  writeFileSync(join(root, "harness.rs"), "#[kani::proof]\nfn verify() {}\n");
  writeFileSync(join(root, "scripts/check-formal.sh"), "cargo kani --locked\n");
  const workflow = join(root, ".github/workflows/formal-methods.yml");
  writeFileSync(workflow, manualFormalTemplate);
  stageFiles(root, ".");
  const generated = installStandardCi(root, { formal: { workflow: "formal-methods.yml", mode: "manual" } });
  assert.doesNotMatch(generated, /formal|Identify CI lanes/u);
  assert.match(generated, /needs: \[policy\]/u);
  const check = () => runConsumer(root, runnerPath, { RELEASE_READINESS_PUBLIC_REPO: "true" }, ["--check-workflows"]);
  assert.equal(check().status, 0);
  writeFileSync(workflow, manualFormalTemplate.replace("  workflow_dispatch:", "  push:\n  workflow_dispatch:"));
  const automatic = check();
  assert.equal(automatic.status, 1);
  assert.match(automatic.stderr, /only workflow_dispatch/u);
  writeFileSync(workflow, manualFormalTemplate);
  writeFileSync(join(root, ".github/release-readiness.json"), JSON.stringify({
    schema: 1, lanes: { policy: { workflow: "policy.yml" } },
  }));
  const undeclared = check();
  assert.equal(undeclared.status, 1);
  assert.match(undeclared.stderr, /must declare a formal lane/u);
});

test("shared privacy is mandatory in clean public, private and internal checkouts", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  unlinkSync(join(root, ".gitignore"));
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, claPath), claTemplate);
  stageFiles(root, ".gitignore", claPath);
  installStandardCi(root);

  const repository = "reallyme/example";
  const environments = [["local", {}]];
  for (const visibility of ["public", "private", "internal"]) {
    const eventPath = join(root, `event-${visibility}.json`);
    writeFileSync(eventPath, JSON.stringify({
      repository: { full_name: repository, visibility, private: visibility !== "public" },
    }));
    environments.push([visibility, {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_REPOSITORY: repository,
    }]);
  }
  for (const [context, env] of environments) {
    const clean = runConsumer(root, runnerPath, env);
    assert.equal(clean.status, 0, `${context}: ${clean.stderr}`);
  }

  mkdirSync(join(root, "nested/.local"), { recursive: true });
  writeFileSync(join(root, "nested/.local/private.txt"), "local fixture\n");
  const added = spawnSync("git", ["add", "-f", "nested/.local/private.txt"], { cwd: root, encoding: "utf8" });
  assert.equal(added.status, 0, added.stderr);
  for (const [context, env] of environments) {
    for (const args of [[], ["--check-workflows"], ["--render-ci"], ["--check-release", "npm", "preflight", "1.2.3", "v1.2.3", "a".repeat(40)]]) {
      const rejected = runConsumer(root, runnerPath, env, args);
      assert.equal(rejected.status, 1, `${context}: ${rejected.stdout}`);
      assert.match(rejected.stderr, /repository privacy policy failed: LOCAL_ONLY_PATH/u, context);
    }
  }
});

test("the runner blocks untracked work reports before consumer, workflow and release commands", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "task-report.md"), "# Task summary\n");
  for (const args of [[], ["--check-workflows"], ["--render-ci"], ["--render-preflight-summary"], ["--check-dependencies"],
    ["--check-release", "npm", "preflight", "1.2.3", "v1.2.3", "a".repeat(40)]]) {
    const rejected = runConsumer(root, runnerPath, {}, args);
    assert.equal(rejected.status, 1, rejected.stdout);
    assert.match(rejected.stderr, /TRANSIENT_DOCUMENTATION_ARTIFACT/u);
  }
});

test("strict new-document approval runs in the existing policy gate before consumer and release commands", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".github"), { recursive: true });
  writeFileSync(join(root, ".github/documentation-policy.json"), JSON.stringify({ schema: 1, documents: [], requireApproval: true }));
  stageFiles(root, ".");
  const committed = spawnSync("git", ["-c", "user.name=ReallyMe Test", "-c", "user.email=test@really.me", "commit", "--quiet", "-m", "Reviewed policy fixture"],
    { cwd: root, encoding: "utf8" });
  assert.equal(committed.status, 0, committed.stderr);
  writeFileSync(join(root, "README.md"), "# Public library\n");
  for (const args of [[], ["--check-workflows"], ["--render-ci"], ["--render-preflight-summary"], ["--check-dependencies"],
    ["--check-release", "npm", "preflight", "1.2.3", "v1.2.3", "a".repeat(40)]]) {
    const rejected = runConsumer(root, runnerPath, {}, args);
    assert.equal(rejected.status, 1, rejected.stdout);
    assert.match(rejected.stderr, /NEW_DOCUMENTATION_APPROVAL_REQUIRED/u);
  }
});

test("public ReallyMe Actions runs require the tracked canonical CLA workflow", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const eventPath = join(root, "event.json");
  const env = {
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: "reallyme/example",
    RELEASE_READINESS_PUBLIC_REPO: "false",
  };
  writeFileSync(eventPath, JSON.stringify({ repository: { full_name: env.GITHUB_REPOSITORY, private: false } }));
  const check = () => runConsumer(root, runnerPath, env);
  const missing = check();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /must track exactly one CLA workflow/u);

  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, claPath), claTemplate);
  const untracked = check();
  assert.equal(untracked.status, 1);
  assert.match(untracked.stderr, /must track exactly one CLA workflow/u);
  stageFiles(root, claPath);
  const noPlan = check();
  assert.equal(noPlan.status, 1);
  assert.match(noPlan.stderr, /must track \.github\/release-readiness\.json/u);
  installStandardCi(root);
  const accepted = check();
  assert.equal(accepted.status, 0, accepted.stderr);

  for (const modified of [
    claTemplate.replace("/main/CLA.md", "/main/CONTRIBUTING.md"),
    claTemplate.replace(/@\b[0-9a-f]{40}\b/u, "@v3.2.0"),
    claTemplate.replace("require-opener-as-author: 'true'", "require-opener-as-author: 'false'"),
    claTemplate + "      - uses: actions/checkout@v7\n",
  ]) {
    assert.notEqual(modified, claTemplate);
    writeFileSync(join(root, claPath), modified);
    const rejected = check();
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /must match templates\/cla.yaml/u);
  }
  writeFileSync(join(root, claPath), claTemplate);
  writeFileSync(join(root, ".github/workflows/cla.yml"), claTemplate);
  const untrackedAlternate = check();
  assert.equal(untrackedAlternate.status, 1);
  assert.match(untrackedAlternate.stderr, /cla\.yml must not exist/u);
  stageFiles(root, ".github/workflows/cla.yml");
  const duplicate = check();
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /must track exactly one CLA workflow/u);
});

test("local public checks accept the .yml filename and reject symbolic links", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { RELEASE_READINESS_PUBLIC_REPO: "true" };
  const workflow = ".github/workflows/cla.yml";
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, workflow), claTemplate.replaceAll("\n", "\r\n"));
  stageFiles(root, workflow);
  installStandardCi(root);
  const accepted = runConsumer(root, runnerPath, env);
  assert.equal(accepted.status, 0, accepted.stderr);
  unlinkSync(join(root, workflow));
  symlinkSync(join(root, "scripts/check_release_readiness.mjs"), join(root, workflow));
  const rejected = runConsumer(root, runnerPath, env);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /must not be a symbolic link/u);
});

test("workflow-only check catches CI drift before running a consumer checker", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { RELEASE_READINESS_PUBLIC_REPO: "true" };
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, claPath), claTemplate);
  stageFiles(root, claPath);
  const generated = installStandardCi(root);
  const check = () => runConsumer(root, runnerPath, env, ["--check-workflows"]);
  unlinkSync(join(root, "scripts/check_release_readiness.mjs"));
  const verified = check();
  assert.equal(verified.status, 0, verified.stderr);
  writeFileSync(join(root, ".github/workflows/ci.yml"), generated.replace("contents: read", "contents: write"));
  const drifted = check();
  assert.equal(drifted.status, 1);
  assert.match(drifted.stderr, /Regenerate it with --render-ci/u);
  writeFileSync(join(root, ".github/workflows/ci.yml"), generated);
  writeFileSync(join(root, ".github/workflows/ci.yaml"), generated);
  const duplicate = check();
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /ci\.yaml must not exist/u);
});

test("a scoped public fuzz lane resolves its tracked lockfile before building", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workflow = ".github/workflows/fuzz.yml";
  const command = "cargo metadata --manifest-path fuzz/Cargo.toml --locked --format-version 1 > /dev/null";
  const lockCheck = `      - name: Verify fuzz lockfile is current\n        run: ${command}\n`;
  const build = "      - name: Build fuzz targets\n        run: cargo +nightly-2026-09-15 fuzz build\n";
  const source = `${reusableHeader("verify")}jobs:\n  verify:\n    runs-on: ubuntu-24.04\n    steps:\n${lockCheck}${build}`;
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  mkdirSync(join(root, "fuzz"));
  writeFileSync(join(root, "fuzz/Cargo.toml"), "[workspace]\n");
  writeFileSync(join(root, "fuzz/Cargo.lock"), "version = 4\n");
  writeFileSync(join(root, workflow), source);
  stageFiles(root, "fuzz", workflow);
  installStandardCi(root, { fuzz: { workflow: "fuzz.yml", paths: ["fuzz/"] } });

  const render = () => runConsumer(root, runnerPath, {}, ["--render-ci"]);
  for (const [broken, diagnostic] of [
    [source.replace("--format-version 1", "--no-deps --format-version 1"), /must resolve the fuzz dependency graph/u],
    [source.replace(lockCheck, "") + lockCheck, /must verify the fuzz lockfile before building/u],
    [source.replace(`run: ${command}`, `if: \${{ inputs.extra }}\n        run: ${command}`), /must run without an if condition/u],
    [source.replace(`run: ${command}`, `continue-on-error: true\n        run: ${command}`), /must fail CI when verification fails/u],
    [source.replace(lockCheck, ""), /Verify fuzz lockfile is current/u],
  ]) {
    writeFileSync(join(root, workflow), broken);
    const result = render();
    assert.equal(result.status, 1);
    assert.match(result.stderr, diagnostic);
  }
  writeFileSync(join(root, workflow), source);
  const configPath = join(root, ".github/release-readiness.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.lanes.fuzz.paths = ["fuzz/Cargo.toml"];
  writeFileSync(configPath, JSON.stringify(config));
  const incompleteScope = render();
  assert.equal(incompleteScope.status, 1);
  assert.match(incompleteScope.stderr, /fuzz lane must cover changes to fuzz\/Cargo\.lock/u);
});

test("the preflight summary gives the configured publish command and form inputs for an exact main dispatch", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const render = (args) => runConsumer(root, runnerPath, {}, ["--render-preflight-summary", ...args]);
  const formOnly = render([]);
  assert.equal(formOnly.status, 0, formOnly.stderr);
  assert.doesNotMatch(formOnly.stdout, /gh workflow run/u);
  const extraArgument = render(["maven", "extra"]);
  assert.equal(extraArgument.status, 1);
  assert.match(extraArgument.stderr, /use --render-preflight-summary \[ECOSYSTEM\]/u);

  const preflight = "kotlin-android-package-preflight.yml";
  const publish = "kotlin-android-package-release.yml";
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, ".github/workflows", preflight), releaseWorkflow("maven", "preflight"));
  writeFileSync(join(root, ".github/workflows", publish), releaseWorkflow("maven", "publish"));
  writeFileSync(join(root, "build.gradle.kts"), 'version = "0.4.3"\n');
  writeFileSync(join(root, mavenBundlePath), mavenBundleFixture, { mode: 0o755 });
  stageFiles(root, ".");
  installStandardCi(root, {}, {
    tagPrefix: "v", maven: { preflight, publish, manifests: ["build.gradle.kts"], artifacts: ["maven"] },
  });
  const undeclared = render(["swift"]);
  assert.equal(undeclared.status, 1);
  assert.match(undeclared.stderr, /choose a release ecosystem declared/u);

  const rendered = render(["maven"]);
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(rendered.stdout, /RELEASE_VERSION: \$\{\{ inputs\.version \}\}/u);
  assert.match(rendered.stdout, /SOURCE_SHA: \$\{\{ inputs\.source_sha \}\}/u);

  const [header, body] = rendered.stdout.split("  run: |\n");
  assert.ok(body);
  const patterns = Object.fromEntries(
    [...header.matchAll(/^ {4}((?:VERSION|SHA)_PATTERN): '([^']+)'$/gmu)]
      .map(([, name, pattern]) => [name, pattern]),
  );
  const shell = body.replace(/^ {4}/gmu, "");
  const summary = join(root, ".git", "step-summary.md");
  const sha = "a".repeat(40);
  const execute = (overrides = {}) => spawnSync("bash", ["-e", "-o", "pipefail", "-c", shell], {
    encoding: "utf8",
    env: {
      ...process.env, ...patterns, RELEASE_VERSION: "0.4.3", SOURCE_SHA: sha,
      GITHUB_SHA: sha, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main",
      GITHUB_REPOSITORY: "reallyme/example", GITHUB_STEP_SUMMARY: summary, ...overrides,
    },
  });
  writeFileSync(summary, "Existing summary\n\n");
  const success = execute();
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.stderr, "");
  const fence = "```";
  const content = [
    "Existing summary", "", "## Release form inputs", "",
    "After this preflight succeeds, run this command to dispatch publish with both inputs set.", "",
    `${fence}sh`, `gh workflow run ${publish} --repo github.com/reallyme/example --ref main -f version=0.4.3 -f source_sha=${sha}`, fence, "",
    "Copy these values into the release form for this ecosystem once the preflight run succeeds.", "",
    "**Version**", `${fence}text`, "0.4.3", fence, "",
    "**Source SHA**", `${fence}text`, sha, fence, "",
  ].join("\n");
  assert.equal(readFileSync(summary, "utf8"), content);

  for (const overrides of [
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_REF: "refs/heads/topic" },
    { GITHUB_SHA: "b".repeat(40) },
    { SOURCE_SHA: "aaa", GITHUB_SHA: "aaa" },
    { RELEASE_VERSION: sha },
    { RELEASE_VERSION: "0.04.3" },
    { RELEASE_VERSION: "0.4.3\nadditional text" },
    { GITHUB_REPOSITORY: "reallyme/example --ref topic" },
    { GITHUB_STEP_SUMMARY: "" },
    { GITHUB_STEP_SUMMARY: root },
  ]) {
    const result = execute(overrides);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /::warning::/u);
    assert.equal(readFileSync(summary, "utf8"), content);
  }
});

test("the runner checks protobuf sources even when the consumer omits the policy", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "api.proto"), 'syntax = "proto3"; message Payment {}');
  mkdirSync(join(root, "sdk/adapters"), { recursive: true });
  writeFileSync(join(root, "scripts/check_ignored_files.mjs"), "console.error(JSON.stringify(path));");
  writeFileSync(join(root, "parity.test.mjs"), `assert.equal(actual, '{"amount":"1"}');`);
  const wrapper = join(root, "sdk/adapters/wrapper.mjs");
  writeFileSync(wrapper, "const invoke = (input) => runtime(input);");
  stageFiles(root, ".");
  const clean = runConsumer(root);
  assert.equal(clean.status, 0, clean.stderr);
  for (const [source, expected, args] of [
    ["export const send = () => {};", /handwritten public API/u, []],
    ["class Payment {}", /duplicate or handwritten contract type/u, ["--check-workflows"]],
    ["const parse = JSON.parse;", /handwritten JSON/u, ["--check-dependencies"]],
  ]) {
    writeFileSync(wrapper, source);
    const rejected = runConsumer(root, runnerPath, {}, args);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /sdk\/adapters\/wrapper\.mjs/u);
    assert.match(rejected.stderr, expected);
  }
});

test("the pinned runner gives protobuf policy the verified coverage of a reusable lane", (t) => {
  const root = createConsumer();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of [".github/workflows", "contracts", "schema"]) {
    mkdirSync(join(root, path), { recursive: true });
  }
  writeFileSync(join(root, claPath), claTemplate);
  writeFileSync(join(root, "contracts/README.md"), `
[Architecture](https://github.com/reallyme/.github/blob/e06ea96b209f3e2037f3414024508b78832d0986/ARCHITECTURE.md)
[Engineering Philosophy](https://github.com/reallyme/.github/blob/HEAD/ENGINEERING_PHILOSOPHY.md)
`);
  writeFileSync(join(root, "schema/request.proto"), 'syntax = "proto3";\nmessage Request {\n  uint32 id = 1;\n}\n');
  writeFileSync(join(root, ".github/workflows/proto.yml"), `${reusableHeader("schema")}jobs:
  schema:
    runs-on: ubuntu-24.04
    steps:
      - name: Check schema
        run: ./scripts/check-schema
`);
  writeFileSync(join(root, "scripts/check_release_readiness.mjs"), `
const { createReleaseReadinessContext } = await import(process.env.RELEASE_READINESS_CORE_URL);
const context = createReleaseReadinessContext({ scriptUrl: import.meta.url, requireTrackedFiles: true });
context.assertProtobufFirstPolicy({
  schemaPaths: ["schema/request.proto"],
  verification: {
    workflow: ".github/workflows/proto.yml",
    job: "schema",
    step: "Check schema",
    run: "./scripts/check-schema",
  },
});
`);
  stageFiles(root, ".");
  const check = () => runConsumer(root, runnerPath, { RELEASE_READINESS_PUBLIC_REPO: "true" });
  // The checker encodes the protobuf contract and scripts/ is covered by the shared plan.
  installStandardCi(root, { proto: { workflow: "proto.yml", paths: ["schema/", "contracts/"] } });
  const accepted = check();
  assert.equal(accepted.status, 0, accepted.stderr);
  installStandardCi(root, { proto: { workflow: "proto.yml", paths: ["schema/"] } });
  const rejected = check();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /standard CI lane does not cover changes to contracts\/README\.md/u);
});
