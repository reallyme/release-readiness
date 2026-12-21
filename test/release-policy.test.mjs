// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import {
  createTrackedFixture,
  coreUrl,
  runTrackedFixtureScript,
  fullSha,
  createFixture,
  createContext,
  runFixtureScript,
} from "./core-fixtures.mjs";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";

const engineeringLinks = `
[Engineering Philosophy](https://github.com/reallyme/.github/blob/HEAD/ENGINEERING_PHILOSOPHY.md)
[Architecture Standards](https://github.com/reallyme/.github/blob/e06ea96b209f3e2037f3414024508b78832d0986/ARCHITECTURE.md)
`;

const createProtobufFirstFixture = () => {
  // Use the package from outside the consumer, as in the shared workflow.
  const root = createFixture();
  const init = spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const policy = {
    schemaPaths: ["app/contract/proto/operation.proto"],
    verification: {
      workflow: ".github/workflows/proto.yml",
      job: "schema",
      step: "Check protobuf contract",
      run: "./scripts/check-schema.sh",
    },
  };
  const sdkConformance = {
    sharedFixtures: ["conformance/operations.json"],
    lanes: [
      { sdk: "swift", workflow: ".github/workflows/sdk.yml", job: "swift", step: "Verify wire", run: "./scripts/check-swift-wire.sh" },
      { sdk: "typescript-wasm", workflow: ".github/workflows/sdk.yml", job: "wasm", step: "Verify wire", run: "npm run check:wire", workingDirectory: "sdk/ts" },
      { sdk: "kotlin-jni", workflow: ".github/workflows/sdk.yml", job: "jni", step: "Verify wire", run: "./gradlew checkWire" },
    ],
  };
  const sdkWorkflow = `on: [push, pull_request]
jobs:
  swift:
    runs-on: macos-latest
    steps:
      - name: Verify wire
        run: ./scripts/check-swift-wire.sh
  wasm:
    runs-on: ubuntu-latest
    steps:
      - name: Verify wire
        working-directory: sdk/ts
        run: npm run check:wire
  jni:
    runs-on: ubuntu-latest
    steps:
      - name: Verify wire
        run: ./gradlew checkWire
`;
  const protoWorkflow = `on:
  pull_request:
    paths:
      - contracts/README.md
      - scripts/check_release_readiness.mjs
      - app/contract/proto/operation.proto
jobs:
  schema:
    runs-on: ubuntu-latest
    steps:
      - name: Check protobuf contract
        run: ./scripts/check-schema.sh
`;
  for (const directory of ["app/contract/proto", "conformance", "contracts", "sdk/ts"]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  const schema = 'syntax = "proto3";\nmessage Request {\n  uint32 sequence = 1;\n}\n';
  writeFileSync(join(root, policy.schemaPaths[0]), schema);
  writeFileSync(join(root, "contracts/README.md"), engineeringLinks);
  writeFileSync(join(root, "scripts/check_release_readiness.mjs"), "export {};\n");
  writeFileSync(join(root, sdkConformance.sharedFixtures[0]), "[]\n");
  writeFileSync(join(root, "sdk/ts/package.json"), "{}\n");
  writeFileSync(join(root, policy.verification.workflow), protoWorkflow);
  writeFileSync(join(root, sdkConformance.lanes[0].workflow), sdkWorkflow);
  const result = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const check = (configured) => runTrackedFixtureScript(
    root, `context.assertProtobufFirstPolicy(${JSON.stringify(configured)});`, coreUrl,
  );
  return { root, policy, sdkConformance, check, schema, protoWorkflow, sdkWorkflow };
};

test("the standalone protobuf policy checks tracked bindings outside declared SDK lanes", () => {
  const { root, policy, check } = createProtobufFirstFixture();
  const adapter = "sdk/ts/wrapper.ts";
  writeFileSync(join(root, adapter), "interface Request { sequence: number }");
  const staged = spawnSync("git", ["add", adapter], { cwd: root, encoding: "utf8" });
  assert.equal(staged.status, 0, staged.stderr);
  const rejected = check(policy);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /duplicate or handwritten contract type/u);
  const observed = runTrackedFixtureScript(root, `
    process.on("exit", () => {
      const report = context.diagnosticCollector.toJsonReport();
      process.stdout.write(JSON.stringify(report.diagnostics.map(item => [item.rule, item.file])));
    });
    context.assertProtobufFirstPolicy(${JSON.stringify(policy)});
  `, coreUrl);
  assert.equal(observed.status, 1, observed.stderr);
  assert.equal(observed.stdout, JSON.stringify([["CONTRACT-001", adapter]]));
  writeFileSync(join(root, adapter), "const bind = (request: Request) => runtime(request);");
  const passed = check(policy);
  assert.equal(passed.status, 0, passed.stderr);
});

test("protobuf-first verification works independently of repository archetype or SDKs", () => {
  const { root, policy, check, schema, protoWorkflow } = createProtobufFirstFixture();
  const passed = check(policy);
  assert.equal(passed.status, 0, passed.stderr);

  for (const [path, content, diagnostic] of [
    ["contracts/README.md", `<!--${engineeringLinks}-->`, /does not contain.*ENGINEERING_PHILOSOPHY/u],
    ["contracts/README.md", engineeringLinks.replace("/e06ea96b209f3e2037f3414024508b78832d0986/", "/main/"), /does not contain.*ARCHITECTURE/u],
    ["contracts/README.md", engineeringLinks.replace("/HEAD/", "/main/"), /does not contain.*ENGINEERING_PHILOSOPHY/u],
    [policy.schemaPaths[0], schema.replace("sequence = 1;", "sequence = 1;\n  uint32 duplicate = 1;"), /reuses field number 1/u],
    [policy.verification.workflow, protoWorkflow.replace("      - app/contract/proto/operation.proto\n", ""), /does not cover changes to app\/contract/u],
    [policy.verification.workflow, protoWorkflow.replace(/on:[\s\S]+?(?=jobs:)/u, "on:\n  push:\n    'tags': ['v*']\n"), /does not cover changes/u],
    [policy.verification.workflow, protoWorkflow.replace("run: ./scripts/check-schema.sh", "run: ./scripts/other.sh"), /run command changed/u],
  ]) {
    const absolute = join(root, path);
    const original = readFileSync(absolute, "utf8");
    writeFileSync(absolute, content);
    const failed = check(policy);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, diagnostic);
    writeFileSync(absolute, original);
  }

  const wrongSchema = check({ ...policy, schemaPaths: ["contracts/README.md"] });
  assert.equal(wrongSchema.status, 1);
  assert.match(wrongSchema.stderr, /must be a protobuf schema/u);
  writeFileSync(join(root, "architecture.md"), engineeringLinks);
  const untracked = check({ ...policy, contractPath: "architecture.md" });
  assert.equal(untracked.status, 1);
  assert.match(untracked.stderr, /architecture\.md is not tracked/u);
});

const createRustReleaseFixture = () => {
  const root = createTrackedFixture();
  const policy = {
    release: { workflow: ".github/workflows/rust.yml", job: "release", step: "Test release" },
    artifacts: [{ workflow: ".github/workflows/rust.yml", job: "publish", step: "Publish first crate", run: "cargo +1.100.1 publish --locked --package public-first" }],
    msrv: [
      { package: "public-first", workflow: ".github/workflows/rust.yml", job: "msrv", step: "Test first crate" },
      { package: "public-second", workflow: ".github/workflows/rust.yml", job: "msrv", step: "Test second crate" },
    ],
    dependencyReview: { workflow: ".github/workflows/rust.yml", job: "audit", step: "Check locked dependencies" },
  };
  const toolchain = '[toolchain]\nchannel = "1.100.1" # exact stable\n';
  const manifest = `[workspace]
members = ["first", "second", "private"]
resolver = "3"

[workspace.package]
rust-version = "1.96"
`;
  const workflow = `on: [push, pull_request]
jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - name: Test release
        run: cargo +1.100.1 test --locked --workspace --all-features
  publish:
    if: startsWith(github.ref, 'refs/tags/v')
    runs-on: ubuntu-latest
    steps:
      - name: Publish first crate
        run: cargo +1.100.1 publish --locked --package public-first
  msrv:
    runs-on: ubuntu-latest
    steps:
      - name: Test first crate
        run: cargo +1.96.0 test --locked --package public-first --all-features
      - name: Test second crate
        run: cargo +1.99.1 test --locked --package public-second --all-features
  audit:
    runs-on: ubuntu-latest
    steps:
      - name: Install cargo-deny
        run: cargo +1.100.1 install cargo-deny --version '=0.21.0' --locked
      - name: Check locked dependencies
        run: cargo +1.100.1 deny --locked --workspace --all-features --config deny.toml check advisories licenses sources
`;
  for (const [directory, name, settings] of [
    ["first", "public-first", "rust-version.workspace = true"],
    ["second", "public-second", 'rust-version = "1.99.1"\npublish = ["crates-io"]'],
    ["private", "private-fixture", "publish = false"],
  ]) {
    mkdirSync(join(root, directory, "src"), { recursive: true });
    writeFileSync(join(root, directory, "src/lib.rs"), "");
    writeFileSync(join(root, directory, "Cargo.toml"), `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${settings}\n`);
  }
  writeFileSync(join(root, "Cargo.toml"), manifest);
  writeFileSync(join(root, "rust-toolchain.toml"), toolchain);
  writeFileSync(join(root, "deny.toml"), '[licenses]\nallow = ["MIT"]\n');
  writeFileSync(join(root, "scripts/check_release_readiness.mjs"), "export {};\n");
  writeFileSync(join(root, policy.release.workflow), workflow);
  const lock = spawnSync("cargo", ["generate-lockfile", "--offline"], { cwd: root, encoding: "utf8" });
  assert.equal(lock.status, 0, lock.stderr);
  const stage = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(stage.status, 0, stage.stderr);
  const check = (configured = policy) => runTrackedFixtureScript(
    root, `context.assertRustReleasePolicy(${JSON.stringify(configured)});`,
  );
  return { root, policy, check, toolchain, workflow };
};

test("Rust release policy verifies every publishable crate at its exact declared MSRV", (t) => {
  const { root, policy, check, toolchain, workflow } = createRustReleaseFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const passed = check();
  assert.equal(passed.status, 0, passed.stderr);

  const lockPath = join(root, "Cargo.lock");
  const lock = readFileSync(lockPath, "utf8");
  writeFileSync(lockPath, `${lock}\n[[package]]\nname = "buffa-types"\nversion = "0.9.2"\n`);
  const upstreamLock = check();
  assert.equal(upstreamLock.status, 1);
  assert.match(upstreamLock.stderr, /Cargo\.lock resolves upstream buffa-types/u);
  writeFileSync(lockPath, lock);

  const privateManifest = join(root, "private/Cargo.toml");
  const manifest = readFileSync(privateManifest, "utf8");
  writeFileSync(privateManifest, `${manifest}\n[build-dependencies]\nrenamed = { package = "buffa-build", version = "0.9.2" }\n`);
  const upstreamBuild = check();
  assert.equal(upstreamBuild.status, 1);
  assert.match(upstreamBuild.stderr, /private-fixture depends on upstream buffa-build/u);
  writeFileSync(privateManifest, manifest);

  for (const [configured, diagnostic] of [
    [{ ...policy, msrv: policy.msrv.slice(0, 1) }, /public-second is missing a CI test.*1\.99\.1/u],
    [{ ...policy, msrv: [...policy.msrv, policy.msrv[0]] }, /distinct publishable workspace crates/u],
    [{ ...policy, msrv: [...policy.msrv, { ...policy.msrv[0], package: "private-fixture" }] }, /distinct publishable workspace crates/u],
    [{ ...policy, artifacts: [{ ...policy.artifacts[0], run: "cargo +stable publish --locked" }] }, /artifact steps must use cargo \+1\.100\.1/u],
  ]) {
    const failed = check(configured);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, diagnostic);
  }

  for (const [path, content, diagnostic] of [
    ["rust-toolchain.toml", toolchain.replace("1.100.1", "stable"), /must select Rust 1\.100\.1/u],
    ["rust-toolchain.toml", toolchain.replace("1.100.1", "1.100"), /must select Rust 1\.100\.1/u],
    [policy.release.workflow, workflow.replace("cargo +1.100.1 test", "cargo +stable test"), /Test release run command changed/u],
    [policy.release.workflow, workflow.replace("cargo +1.100.1 publish", "cargo +stable publish"), /Publish first crate run command changed/u],
    [policy.release.workflow, workflow.replace("cargo +1.99.1 test", "cargo +1.99.0 test"), /Test second crate run command changed/u],
    [policy.release.workflow, workflow.replace("cargo +1.96.0 test", "cargo +1.96.0 check"), /Test first crate run command changed/u],
    ["second/Cargo.toml", '[package]\nname = "public-second"\nversion = "0.1.0"\n', /public-second must declare rust-version/u],
  ]) {
    const absolute = join(root, path);
    const original = readFileSync(absolute, "utf8");
    writeFileSync(absolute, content);
    const failed = check();
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, diagnostic);
    writeFileSync(absolute, original);
  }
});

test("the release patch does not raise a crate's Rust 1.100 MSRV", (t) => {
  const { root, check, workflow, policy } = createRustReleaseFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = join(root, "second/Cargo.toml");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace('rust-version = "1.99.1"', 'rust-version = "1.100"'));
  writeFileSync(join(root, policy.release.workflow), workflow.replace("cargo +1.99.1 test", "cargo +1.100.0 test"));
  const result = check();
  assert.equal(result.status, 0, result.stderr);
  writeFileSync(join(root, policy.release.workflow), workflow.replace("cargo +1.99.1 test", "cargo +1.100.1 test"));
  const invalid = check();
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Test second crate run command changed/u);
});

test("Rust dependency review requires the locked graph and a blocking advisory check", (t) => {
  const { root, policy, check, workflow } = createRustReleaseFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, policy.dependencyReview.workflow);
  const pinnedInstall = "      - name: Install cargo-deny\n        run: cargo +1.100.1 install cargo-deny --version '=0.21.0' --locked\n";
  for (const [configured, diagnostic] of [
    [workflow.replace("deny --locked", "deny"), /Check locked dependencies run command changed/u],
    [workflow.replace("advisories licenses sources", "licenses sources"), /Check locked dependencies run command changed/u],
    [workflow.replace("'=0.21.0'", "'0.21.0'"), /Install cargo-deny run command changed/u],
    [workflow.replace(pinnedInstall, "") + pinnedInstall, /must install Cargo Deny before dependency review/u],
    [workflow.replace("  audit:\n", "  audit:\n    continue-on-error: true\n"), /must fail CI when verification fails/u],
  ]) {
    writeFileSync(path, configured);
    const failed = check();
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, diagnostic);
  }
  writeFileSync(path, workflow.replace("advisories licenses sources", "advisories bans licenses sources"));
  assert.equal(check().status, 0);
  writeFileSync(path, workflow);
  const lockPath = join(root, "Cargo.lock");
  const original = readFileSync(lockPath, "utf8");
  const passed = check();
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(readFileSync(lockPath, "utf8"), original);
  rmSync(lockPath);
  const missing = check();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Cargo\.lock is missing from the worktree/u);
});

test("Rust dependency review prevents restored tool collisions and supports a pinned prebuilt installer", (t) => {
  const { root, policy, check, workflow } = createRustReleaseFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, policy.dependencyReview.workflow);
  const installCommand = "        run: cargo +1.100.1 install cargo-deny --version '=0.21.0' --locked";
  const cachedWorkflow = workflow.replace(
    "      - name: Install cargo-deny",
    `      - name: Cache Cargo
        uses: Swatinem/rust-cache@${fullSha}
      - name: Install cargo-deny`,
  );
  const prebuilt = cachedWorkflow.replace(installCommand, `        uses: taiki-e/install-action@${fullSha}
        with:
          tool: cargo-deny@0.21.0
          fallback: none`);
  const dependencyCacheOnly = cachedWorkflow.replace(
    `uses: Swatinem/rust-cache@${fullSha}\n`,
    `uses: Swatinem/rust-cache@${fullSha}
        with:
          key: rust-dependencies
          cache-bin: false
      - name: Install nextest
        uses: taiki-e/install-action@${fullSha}
        with:
          tool: cargo-nextest@0.9.151
`,
  );

  for (const configured of [
    cachedWorkflow.replace(installCommand, `${installCommand} --force`),
    prebuilt,
    prebuilt.replace("cargo-deny@0.21.0", "cargo-deny@0.22.0"),
    cachedWorkflow.replace(installCommand, `${installCommand.replace("=0.21.0", "=0.22.0")} --force`),
    dependencyCacheOnly,
  ]) {
    writeFileSync(path, configured);
    const result = check();
    assert.equal(result.status, 0, result.stderr);
  }

  for (const [configured, diagnostic] of [
    [cachedWorkflow, /can collide with restored tools/u],
    [dependencyCacheOnly.replace("          key: rust-dependencies\n", ""), /can collide with restored tools/u],
    [dependencyCacheOnly.replace("tool: cargo-nextest@0.9.151", "tool: cargo-deny@0.21.0"), /can collide with restored tools/u],
    [cachedWorkflow.replace("Swatinem/rust-cache@", "actions/cache/restore@"), /can collide with restored tools/u],
    [cachedWorkflow.replace("Swatinem/rust-cache@", "taiki-e/install-action@"), /can collide with restored tools/u],
    [cachedWorkflow.replace(installCommand, `${installCommand} --force || true`), /run command changed/u],
    [prebuilt.replace(fullSha + "\n        with:", "v2\n        with:"), /pinned to a full commit SHA/u],
    [prebuilt.replace("cargo-deny@0.21.0", "cargo-deny@0.20"), /must install an exact stable cargo-deny version/u],
    [prebuilt.replace("fallback: none", "fallback: cargo-install"), /fallback: none/u],
    [prebuilt.replace("fallback: none", "fallback: none\n          checksum: false"), /with checksums/u],
    [prebuilt.replace("fallback: none", "fallback: none\n          tool: cargo-deny@0.21.0"), /duplicate installer input/u],
    [prebuilt.replace("      - name: Install cargo-deny\n", `      - name: Install cargo-deny\n${installCommand}\n`), /one installation method/u],
    [prebuilt.replace("      - name: Install cargo-deny\n", "      - name: Install cargo-deny\n        if: false\n"), /must run without an if condition/u],
  ]) {
    writeFileSync(path, configured);
    const result = check();
    assert.equal(result.status, 1);
    assert.match(result.stderr, diagnostic);
  }
});

test("protobuf-first SDK verification requires tracked shared fixtures and every declared lane", () => {
  const { root, policy, sdkConformance, check, sdkWorkflow } = createProtobufFirstFixture();
  const configured = { ...policy, sdkConformance };
  const passed = check(configured);
  assert.equal(passed.status, 0, passed.stderr);

  const workflowPath = join(root, sdkConformance.lanes[0].workflow);
  const jobDirectory = sdkWorkflow
    .replace("  wasm:\n", "  wasm:\n    defaults:\n      run:\n        working-directory: sdk/ts\n")
    .replace("        working-directory: sdk/ts\n        run: npm", "        run: npm");
  writeFileSync(workflowPath, jobDirectory);
  const inheritedDirectory = check(configured);
  assert.equal(inheritedDirectory.status, 0, inheritedDirectory.stderr);

  for (const [conformance, diagnostic] of [
    [null, /sdkConformance must be an object/u],
    [{ ...sdkConformance, lanes: [] }, /at least one SDK lane/u],
    [{ ...sdkConformance, lanes: [sdkConformance.lanes[0], sdkConformance.lanes[0]] }, /distinct lowercase SDK identifiers/u],
    [{ ...sdkConformance, lanes: [sdkConformance.lanes[0], { ...sdkConformance.lanes[0], sdk: "other" }] }, /distinct workflow steps/u],
    [{ ...sdkConformance, sharedFixtures: ["conformance/local.json"] }, /local\.json is not tracked/u],
  ]) {
    const failed = check({ ...policy, sdkConformance: conformance });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, diagnostic);
  }

  for (const [workflow, diagnostic] of [
    [sdkWorkflow.replace("    steps:\n      - name: Verify wire\n        run: ./scripts/check-swift-wire.sh", "    steps:\n      - name: Other step\n        run: ./scripts/check-swift-wire.sh"), /missing workflow step swift\/Verify wire/u],
    [sdkWorkflow.replace("      - name: Verify wire\n        run: ./scripts/check-swift-wire.sh", "      - name: Print template\n        run: |\n          - name: Verify wire\n            run: ./scripts/check-swift-wire.sh"), /missing workflow step swift\/Verify wire/u],
    [sdkWorkflow.replace("        run: ./gradlew checkWire", '        "if": github.event_name == \'push\'\n        run: ./gradlew checkWire'), /must run without an if condition/u],
    [sdkWorkflow.replace("  jni:\n", "  jni:\n    if: github.event_name == 'push'\n"), /must run without an if condition/u],
    [sdkWorkflow.replace("  jni:\n", "  jni:\n    'continue-on-error': true\n"), /must fail CI when verification fails/u],
    [sdkWorkflow.replace("        run: ./gradlew checkWire", "        continue-on-error: true\n        run: ./gradlew checkWire"), /must fail CI when verification fails/u],
    [sdkWorkflow.replace("working-directory: sdk/ts", "working-directory: sdk"), /working directory does not match the policy/u],
    [`defaults:\n  run:\n    working-directory: sdk\n${sdkWorkflow}`, /working directory does not match the policy/u],
    [sdkWorkflow.replace("on: [push, pull_request]", "on: workflow_dispatch"), /does not run for source changes/u],
  ]) {
    writeFileSync(workflowPath, workflow);
    const failed = check(configured);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, diagnostic);
  }
});

test("exact workflow checks can disambiguate repeated step names by job", () => {
  const root = createFixture();
  writeFileSync(
    join(root, ".github", "workflows", "repeated.yml"),
    `name: Repeated
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@${fullSha}
  release:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@${fullSha}
`,
  );
  const context = createContext(root);

  context.assertWorkflowPolicy({
    path: ".github/workflows/repeated.yml",
    usesSteps: [
      { job: "build", name: "Checkout", action: "actions/checkout" },
      { job: "release", name: "Checkout", uses: `actions/checkout@${fullSha}` },
    ],
  });

  const workflowPath = join(root, ".github", "workflows", "repeated.yml");
  const updated = readFileSync(workflowPath, "utf8").replace(
    `actions/checkout@${fullSha}`,
    "actions/checkout@abcdef0123456789abcdef0123456789abcdef01",
  );
  writeFileSync(workflowPath, updated);
  context.assertWorkflowPolicy({
    path: ".github/workflows/repeated.yml",
    usesSteps: [
      { job: "build", name: "Checkout", action: "actions/checkout" },
      { job: "release", name: "Checkout", uses: `actions/checkout@${fullSha}` },
    ],
  });

  const conflicting = runFixtureScript(
    root,
    `context.assertWorkflowPolicy(${JSON.stringify({
      path: ".github/workflows/repeated.yml",
      usesSteps: [
        {
          job: "build",
          name: "Checkout",
          action: "actions/checkout",
          uses: `actions/checkout@${fullSha}`,
        },
      ],
    })});`,
  );
  assert.equal(conflicting.status, 1);
  assert.match(conflicting.stderr, /must select one action constraint/u);
});

test("generated freshness rejects mutations outside declared generated paths", () => {
  const root = createTrackedFixture();
  const fixtureCoreUrl = pathToFileURL(
    join(root, "scripts", "release-readiness", "core.mjs"),
  ).href;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { createReleaseReadinessContext } from ${JSON.stringify(fixtureCoreUrl)};
const context = createReleaseReadinessContext({
  scriptUrl: ${JSON.stringify(pathToFileURL(join(root, "scripts", "check.mjs")).href)},
  requireTrackedFiles: true,
});
context.assertGeneratedArtifactsFresh({
  generatedPaths: ["generated"],
  commands: [
    [
      process.execPath,
      ["--input-type=module", "--eval", "import { appendFileSync } from 'node:fs'; appendFileSync('policy.txt', 'changed\\\\n');"],
    ],
  ],
});`,
    ],
    { cwd: root, encoding: "utf8" },
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /modified policy\.txt outside the declared generated paths/u);
});

test("generated freshness rejects repository-root and overlapping paths", () => {
  const root = createFixture();
  const rootResult = runFixtureScript(
    root,
    `context.assertGeneratedArtifactsFresh({
  generatedPaths: ["."],
  commands: [["node", ["--version"]]],
});`,
  );
  assert.equal(rootResult.status, 1);
  assert.match(rootResult.stderr, /must not include the repository root/u);

  mkdirSync(join(root, "generated", "rust"), { recursive: true });
  const overlapResult = runFixtureScript(
    root,
    `context.assertGeneratedArtifactsFresh({
  generatedPaths: ["generated", "generated/rust"],
  commands: [["node", ["--version"]]],
});`,
  );
  assert.equal(overlapResult.status, 1);
  assert.match(overlapResult.stderr, /must not overlap/u);
});

test("cargo metadata policy rejects ambiguous dependency matches", () => {
  const root = createFixture();
  const result = runFixtureScript(
    root,
    `context.assertCargoMetadataDocument(
  {
    packages: [
      {
        name: "reallyme-example",
        version: "1.2.3",
        publish: null,
        dependencies: [
          {
            name: "reallyme-crypto",
            req: "^0.2.1",
            source: "registry+https://github.com/rust-lang/crates.io-index",
            uses_default_features: false,
            optional: false,
            features: [],
            kind: null,
            target: null,
            rename: null,
          },
          {
            name: "reallyme-crypto",
            req: "^0.2.1",
            source: "registry+https://github.com/rust-lang/crates.io-index",
            uses_default_features: false,
            optional: false,
            features: [],
            kind: "dev",
            target: null,
            rename: null,
          },
        ],
      },
    ],
  },
  {
    packages: [
      {
        name: "reallyme-example",
        dependencies: [{ name: "reallyme-crypto" }],
      },
    ],
  },
);`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /dependency reallyme-crypto is ambiguous/u);
});
