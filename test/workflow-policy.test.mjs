// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import { createFixture, runFixtureScript, createContext, fullSha } from "./core-fixtures.mjs";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { renderPublicCi } from "../scripts/public-ci.mjs";

test("workflow action policy rejects floating action references", () => {
  const root = createFixture();
  writeFileSync(
    join(root, ".github", "workflows", "floating.yml"),
    `name: Floating
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
`,
  );
  const result = runFixtureScript(root, "context.assertWorkflowActionsPinned();");

  assert.equal(result.status, 1);
  assert.match(result.stderr, /not pinned to a full commit SHA/u);
});

test("action repository checks accept updated commit pins and reject substitutions", () => {
  const root = createFixture();
  const workflow = ".github/workflows/checks.yaml";
  const context = createContext(root);
  const secondSha = "abcdef0123456789abcdef0123456789abcdef01";

  context.assertWorkflowUsesStepPinnedTo(workflow, "Install Node", "actions/setup-node");
  writeFileSync(
    join(root, workflow),
    `name: Checks\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Install Node\n        uses: actions/setup-node@${secondSha} # v9.0.0\n`,
  );
  context.assertWorkflowUsesStepPinnedTo(workflow, "Install Node", "actions/setup-node");

  for (const [uses, expected] of [
    [`actions/checkout@${fullSha}`, /must use actions\/setup-node pinned to a full commit SHA/u],
    ["actions/setup-node@v9", /must use actions\/setup-node pinned to a full commit SHA/u],
    ["actions/setup-node@abc", /must use actions\/setup-node pinned to a full commit SHA/u],
  ]) {
    writeFileSync(
      join(root, workflow),
      `name: Checks\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Install Node\n        uses: ${uses}\n`,
    );
    const result = runFixtureScript(
      root,
      `context.assertWorkflowUsesStepPinnedTo(${JSON.stringify(workflow)}, "Install Node", "actions/setup-node");`,
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }

  writeFileSync(
    join(root, workflow),
    `name: Checks\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Install Node\n        if: false\n        uses: actions/setup-node@${secondSha}\n`,
  );
  const disabled = runFixtureScript(
    root,
    `context.assertWorkflowUsesStepPinnedTo(${JSON.stringify(workflow)}, "Install Node", "actions/setup-node");`,
  );
  assert.equal(disabled.status, 1);
  assert.match(disabled.stderr, /statically disabled/u);
});

test("cargo-fuzz workflow policy requires locked exact-version installs", () => {
  const root = createFixture();
  const context = createContext(root);
  writeFileSync(
    join(root, ".github", "workflows", "fuzz.yml"),
    `name: Fuzz
env:
  CARGO_FUZZ_VERSION: "0.13.2"
jobs:
  immediate:
    steps:
      - name: Install cargo-fuzz
        run: cargo install cargo-fuzz --version 0.13.2 --locked
  scheduled:
    steps:
      - name: Install cargo-fuzz
        run: cargo install cargo-fuzz --version "$CARGO_FUZZ_VERSION" --locked
`,
  );
  context.assertCargoFuzzWorkflowPolicy({
    version: "0.13.2",
    requiredInstallSteps: [
      { job: "immediate", name: "Install cargo-fuzz" },
      { job: "scheduled", name: "Install cargo-fuzz" },
    ],
  });

  writeFileSync(
    join(root, ".github", "workflows", "fuzz.yml"),
    `name: Fuzz
jobs:
  immediate:
    steps:
      - name: Install cargo-fuzz
        run: cargo install cargo-fuzz --version 0.13.2
      - name: Install cargo-fuzz again
        run: cargo install cargo-fuzz --version 0.13.2 --locked
`,
  );
  const result = runFixtureScript(
    root,
    'context.assertCargoFuzzWorkflowPolicy({ version: "0.13.2" });',
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must use --locked/u);
});

test("cargo-fuzz policy reads one exact workflow version without a checker literal", () => {
  const root = createFixture();
  const path = join(root, ".github", "workflows", "fuzz.yml");
  const workflow = (version, commandVersion = '"$CARGO_FUZZ_VERSION"') =>
    `name: Fuzz\nenv:\n  CARGO_FUZZ_VERSION: "${version}"\njobs:\n  immediate:\n    steps:\n      - name: Install cargo-fuzz\n        run: cargo install cargo-fuzz --version ${commandVersion} --locked\n  scheduled:\n    steps:\n      - name: Install cargo-fuzz\n        run: cargo install cargo-fuzz --version "$CARGO_FUZZ_VERSION" --locked\n`;
  const policy = { versionFromWorkflowEnv: true };
  const context = createContext(root);

  writeFileSync(path, workflow("0.13.2"));
  context.assertCargoFuzzWorkflowPolicy(policy);
  writeFileSync(path, workflow("0.14.0"));
  context.assertCargoFuzzWorkflowPolicy(policy);

  for (const [source, failure] of [
    [workflow("latest"), /CARGO_FUZZ_VERSION must be an exact semantic version/u],
    [
      workflow("0.14.0").replace("jobs:\n", "  CARGO_FUZZ_VERSION: 0.15.0\njobs:\n"),
      /declare CARGO_FUZZ_VERSION exactly once/u,
    ],
    [workflow("0.14.0", "0.14.0"), /must use CARGO_FUZZ_VERSION/u],
    [
      workflow("0.14.0", '0.14.0 --locked # --version "$CARGO_FUZZ_VERSION"'),
      /must use CARGO_FUZZ_VERSION/u,
    ],
  ]) {
    writeFileSync(path, source);
    const result = runFixtureScript(
      root,
      `context.assertCargoFuzzWorkflowPolicy(${JSON.stringify(policy)});`,
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, failure);
  }

  writeFileSync(path, workflow("0.14.0"));
  const ambiguous = runFixtureScript(
    root,
    'context.assertCargoFuzzWorkflowPolicy({ versionFromWorkflowEnv: true, version: "0.14.0" });',
  );
  assert.equal(ambiguous.status, 1);
  assert.match(ambiguous.stderr, /exactly one exact version or Git revision/u);
});

test("cargo-fuzz workflow policy ignores comments and requires configured lanes", () => {
  const root = createFixture();
  writeFileSync(
    join(root, ".github", "workflows", "fuzz.yml"),
    `name: Fuzz
jobs:
  immediate:
    steps:
      - name: Install cargo-fuzz
        run: cargo install cargo-fuzz --version 0.13.2 --locked
      - name: Explain scheduled fuzz
        run: echo "scheduled lane installs cargo install cargo-fuzz --version 0.13.2 --locked elsewhere"
# cargo install cargo-fuzz --version 0.13.2 --locked
`,
  );
  const result = runFixtureScript(
    root,
    `context.assertCargoFuzzWorkflowPolicy({
  version: "0.13.2",
  requiredInstallSteps: [
    { job: "immediate", name: "Install cargo-fuzz" },
    { job: "scheduled", name: "Install cargo-fuzz" },
  ],
});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /must install cargo-fuzz at least 2 times/u);
});

test("cargo-fuzz workflow policy accepts only the configured immutable Git source", () => {
  const root = createFixture();
  const revision = "9".repeat(40);
  writeFileSync(
    join(root, ".github", "workflows", "fuzz.yml"),
    `name: Fuzz
jobs:
  immediate:
    steps:
      - name: Install cargo-fuzz
        run: cargo install --git https://github.com/rust-fuzz/cargo-fuzz.git --rev ${revision} --locked cargo-fuzz
  scheduled:
    steps:
      - name: Install cargo-fuzz
        run: cargo install --git https://github.com/rust-fuzz/cargo-fuzz.git --rev ${revision} --locked cargo-fuzz
`,
  );
  const context = createContext(root);
  context.assertCargoFuzzWorkflowPolicy({
    gitSource: {
      url: "https://github.com/rust-fuzz/cargo-fuzz.git",
      revision,
    },
  });

  const result = runFixtureScript(
    root,
    `context.assertCargoFuzzWorkflowPolicy({
  gitSource: {
    url: "https://github.com/rust-fuzz/cargo-fuzz.git",
    revision: "${"8".repeat(40)}",
  },
});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /configured exact Git revision/u);
});

test("cargo-fuzz workflow policy rejects ambiguous or prefix-matched sources", () => {
  const root = createFixture();
  writeFileSync(
    join(root, ".github", "workflows", "fuzz.yml"),
    `name: Fuzz
jobs:
  immediate:
    steps:
      - name: Install cargo-fuzz
        run: cargo install cargo-fuzz --version 0.13.20 --locked
  scheduled:
    steps:
      - name: Install cargo-fuzz
        run: cargo install cargo-fuzz --version 0.13.20 --locked
`,
  );
  const prefixResult = runFixtureScript(
    root,
    'context.assertCargoFuzzWorkflowPolicy({ version: "0.13.2" });',
  );
  assert.equal(prefixResult.status, 1);
  assert.match(prefixResult.stderr, /must pin version 0\.13\.2/u);

  writeFileSync(
    join(root, ".github", "workflows", "fuzz.yml"),
    `name: Fuzz
jobs:
  immediate:
    steps:
      - name: Install cargo-fuzz
        run: cargo install cargo-fuzz --version 0.13.2 --locked
  scheduled:
    steps:
      - name: Install cargo-fuzz
        run: cargo install cargo-fuzz --version 0.13.2 --locked
`,
  );
  const ambiguousResult = runFixtureScript(
    root,
    `context.assertCargoFuzzWorkflowPolicy({
  version: "0.13.2",
  gitSource: { url: "not-a-github-url", revision: "not-a-sha" },
});`,
  );
  assert.equal(ambiguousResult.status, 1);
  assert.match(ambiguousResult.stderr, /exactly one exact version or Git revision/u);
});

test("cargo-fuzz workflow policy inspects unnamed and multiline installs", () => {
  const root = createFixture();
  writeFileSync(
    join(root, ".github", "workflows", "fuzz.yml"),
    `name: Fuzz
on: push
jobs:
  immediate:
    runs-on: ubuntu-latest
    steps:
      - name: Install cargo-fuzz
        run: cargo install cargo-fuzz --version 0.13.2 --locked
      - run: cargo install cargo-fuzz --version 0.13.2
  scheduled:
    runs-on: ubuntu-latest
    steps:
      - name: Install cargo-fuzz
        run: |
          cargo install \\
            --version 0.13.2 \\
            --locked \\
            cargo-fuzz
`,
  );
  const result = runFixtureScript(
    root,
    `context.assertCargoFuzzWorkflowPolicy({
  workflow: ".github/workflows/fuzz.yml",
  version: "0.13.2",
  minimumInstallations: 2,
  requiredInstallSteps: [
    { job: "immediate", name: "Install cargo-fuzz" },
    { job: "scheduled", name: "Install cargo-fuzz" },
  ],
});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /cargo-fuzz installation must be in a named workflow step/u);
});

test("workflow permissions policy validates exact scopes by structural location", () => {
  const root = createFixture();
  const workflow = join(root, ".github", "workflows", "release.yml");
  writeFileSync(
    workflow,
    `name: Release
permissions:
  contents: read
jobs:
  verify:
    permissions:
      actions: read
      contents: read
    steps:
      - name: Note
        run: echo "permissions: contents write"
  publish:
    permissions:
      actions: read
      contents: write
    steps:
      - name: Publish
        run: true
`,
  );
  const context = createContext(root);
  const policy = {
    path: ".github/workflows/release.yml",
    workflow: { contents: "read" },
    jobs: {
      verify: { actions: "read", contents: "read" },
      publish: { actions: "read", contents: "write" },
    },
  };
  context.assertWorkflowPermissionsPolicy(policy);

  writeFileSync(
    workflow,
    readFileSync(workflow, "utf8").replace("      contents: write", "      packages: write"),
  );
  const result = runFixtureScript(
    root,
    `context.assertWorkflowPermissionsPolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /permissions changed/u);
});

test("workflow permissions policy rejects job-level inline permissions syntax", () => {
  const root = createFixture();
  for (const inlinePermissions of ["write-all", "{contents: write}"]) {
    writeFileSync(
      join(root, ".github", "workflows", "release.yml"),
      `name: Release
permissions:
  contents: read
jobs:
  publish:
    permissions: ${inlinePermissions}
    steps:
      - name: Publish
        run: true
`,
    );
    const result = runFixtureScript(
      root,
      `context.assertWorkflowPermissionsPolicy({
  path: ".github/workflows/release.yml",
  workflow: { contents: "read" },
  jobs: {},
});`,
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /permissions must be a flat explicit mapping/u);
  }
});

test("Node workflow policy detects corepack-based Node tooling", () => {
  const root = createFixture();
  writeFileSync(
    join(root, ".github", "workflows", "corepack.yml"),
    `name: Corepack
on: push
jobs:
  package:
    runs-on: ubuntu-latest
    steps:
      - name: Use pnpm through corepack
        run: corepack pnpm install --frozen-lockfile
`,
  );
  const result = runFixtureScript(root, "context.assertNodeWorkflowJobsPinNode();");

  assert.equal(result.status, 1);
  assert.match(result.stderr, /uses Node tooling without actions\/setup-node/u);
});

test("Node workflow policy ignores generated scope inputs and detects unnamed run steps", (t) => {
  const root = createFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workflowPath = join(root, ".github", "workflows", "ci.yml");
  const scope = renderPublicCi(new Map([
    ["policy", { path: ".github/workflows/checks.yaml", paths: [] }],
    ["fuzz", { path: ".github/workflows/fuzz.yml", paths: ["fuzz/"] }],
  ]));
  writeFileSync(workflowPath, scope);
  const check = () => runFixtureScript(root, "context.assertNodeWorkflowJobsPinNode();");
  const accepted = check();
  assert.equal(accepted.status, 0, accepted.stderr);

  const invokesNode = scope.replace("\n\n  policy:", "\n      - run: node scripts/check.mjs\n\n  policy:");
  assert.notEqual(invokesNode, scope);
  writeFileSync(workflowPath, invokesNode);
  const rejected = check();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /job scope uses Node tooling without actions\/setup-node/u);

  writeFileSync(workflowPath, `name: Inline
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps: [{ run: node scripts/check.mjs }]
`);
  const inline = check();
  assert.equal(inline.status, 1);
  assert.match(inline.stderr, /job test must use explicit block workflow steps/u);
});

test("Node workflow policy reads the pinned version from the setup-node step", (t) => {
  const root = createFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workflowPath = join(root, ".github", "workflows", "checks.yaml");
  const source = readFileSync(workflowPath, "utf8");
  const withCache = source.replace('          node-version: "26"', `          node-version: "26"
          cache-dependency-path: |
            packages/ts/package-lock.json
            packages/web/package-lock.json`);
  writeFileSync(workflowPath, withCache);
  const check = () => runFixtureScript(root, "context.assertNodeWorkflowJobsPinNode();");
  const accepted = check();
  assert.equal(accepted.status, 0, accepted.stderr);

  const pinnedElsewhere = withCache.replace('          node-version: "26"', '          node-version: "lts/*"')
    .replace("      - run: echo unnamed-sibling", `      - uses: fixture/setup-other@${fullSha}
        with:
          node-version: "26"`);
  writeFileSync(workflowPath, pinnedElsewhere);
  const rejected = check();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /must pin a numeric Node version of at least 26/u);
});

test("Node workflow policy detects inherited Node shells for run steps", (t) => {
  const root = createFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workflowPath = join(root, ".github", "workflows", "shell.yml");
  const workflow = `name: Node shell
on: push
defaults:
  run:
    shell: node {0}
jobs:
  scope:
    runs-on: ubuntu-latest
    steps:
      - run: console.log('done')
`;
  const check = () => runFixtureScript(root, "context.assertNodeWorkflowJobsPinNode();");
  writeFileSync(workflowPath, workflow);
  const rejected = check();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /job scope uses Node tooling without actions\/setup-node/u);

  writeFileSync(workflowPath, workflow.replace("    steps:", `    defaults:
      run:
        shell: bash
    steps:`).replace("console.log('done')", "echo done"));
  const accepted = check();
  assert.equal(accepted.status, 0, accepted.stderr);
});

test("Node workflow policy requires numeric Node versions of at least 26", () => {
  const root = createFixture();
  const workflow = join(root, ".github", "workflows", "checks.yaml");
  const original = readFileSync(workflow, "utf8");
  const context = createContext(root);
  context.assertNodeWorkflowJobsPinNode();
  context.assertNodeWorkflowJobsPinNode({ nodeVersion: "26" });

  const unsupportedPolicyVersion = runFixtureScript(
    root,
    'context.assertNodeWorkflowJobsPinNode({ nodeVersion: "24" });',
  );
  assert.equal(unsupportedPolicyVersion.status, 1);
  assert.match(unsupportedPolicyVersion.stderr, /version policy must be numeric and at least 26/u);

  writeFileSync(workflow, original.replace('node-version: "26"', 'node-version: "lts/*"'));
  const floatingVersion = runFixtureScript(root, "context.assertNodeWorkflowJobsPinNode();");
  assert.equal(floatingVersion.status, 1);
  assert.match(floatingVersion.stderr, /must pin a numeric Node version of at least 26/u);

  writeFileSync(workflow, original.replace('node-version: "26"', 'node-version: "24"'));
  const oldVersion = runFixtureScript(root, "context.assertNodeWorkflowJobsPinNode();");
  assert.equal(oldVersion.status, 1);
  assert.match(oldVersion.stderr, /must pin a numeric Node version of at least 26/u);

  writeFileSync(workflow, original.replace('node-version: "26"', 'node-version: "28"'));
  context.assertNodeWorkflowJobsPinNode();
  context.assertNodeWorkflowJobsPinNode({ nodeVersion: "28" });
});

test("workflow action policy requires Docker digests and contained local paths", () => {
  const root = createFixture();
  writeFileSync(
    join(root, ".github", "workflows", "docker.yml"),
    `name: Docker
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: docker://alpine:3.22
`,
  );
  const dockerResult = runFixtureScript(
    root,
    "context.assertWorkflowActionsPinned({ allowDockerActions: true });",
  );
  assert.equal(dockerResult.status, 1);
  assert.match(dockerResult.stderr, /not pinned to a sha256 digest/u);

  writeFileSync(
    join(root, ".github", "workflows", "docker.yml"),
    `name: Local
on: push
jobs:
  test:
    uses: ./../../outside.yml
`,
  );
  const localResult = runFixtureScript(
    root,
    "context.assertWorkflowActionsPinned();",
  );
  assert.equal(localResult.status, 1);
  assert.match(localResult.stderr, /local workflow action escapes the repository root/u);
});

test("exact workflow checks reject folded run scalars", () => {
  const root = createFixture();
  writeFileSync(
    join(root, ".github", "workflows", "folded.yml"),
    `name: Folded
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - name: Folded command
        run: >
          node scripts/check.mjs
`,
  );
  const result = runFixtureScript(
    root,
    'context.assertWorkflowRunStep(".github/workflows/folded.yml", "Folded command", "node scripts/check.mjs");',
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /unsupported folded run scalar/u);
});

test("exact workflow checks reject duplicate named steps", () => {
  const root = createFixture();
  writeFileSync(
    join(root, ".github", "workflows", "duplicate.yml"),
    `name: Duplicate
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - name: Run check
        run: node scripts/check.mjs
      - name: Run check
        run: node scripts/other.mjs
`,
  );
  const result = runFixtureScript(
    root,
    'context.assertWorkflowRunStep(".github/workflows/duplicate.yml", "Run check", "node scripts/check.mjs");',
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /defines workflow step Run check more than once/u);
});
