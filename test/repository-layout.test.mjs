// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import {
  createContext,
  runFixtureScript,
  createProtocolShapeFixture,
  protocolShapePolicy,
  createFixture,
  copyFixtureCore,
} from "./core-fixtures.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const createPlatformWorkspaceShapeFixture = () => {
  const root = createFixture();
  for (const directory of [
    "apps/example/contract/proto",
    "conformance",
    "crates/platform",
    "docs",
    "kits/app",
    "scripts/release-readiness",
    "servers/example",
    "workers/example",
  ]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  copyFixtureCore(root);
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\nmembers = []\n");
  writeFileSync(join(root, "apps", "example", "README.md"), "example app\n");
  writeFileSync(
    join(root, "apps", "example", "Cargo.toml"),
    '[package]\nname = "example-app"\n',
  );
  writeFileSync(
    join(root, "apps", "example", "contract", "proto", "example.proto"),
    "syntax = \"proto3\";\n",
  );
  writeFileSync(join(root, "conformance", "README.md"), "conformance\n");
  writeFileSync(
    join(root, "crates", "platform", "Cargo.toml"),
    "[package]\nname = \"platform\"\n",
  );
  writeFileSync(join(root, "docs", "architecture.md"), "architecture\n");
  writeFileSync(join(root, "kits", "app", "README.md"), "app kit\n");
  writeFileSync(join(root, "scripts", "check_release_readiness.mjs"), "export {};\n");
  writeFileSync(join(root, "servers", "example", "README.md"), "example server\n");
  writeFileSync(join(root, "workers", "example", "README.md"), "example worker\n");
  const gitInit = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  return root;
};

const platformWorkspaceShapePolicy = {
  archetype: "platform-workspace",
  requiredLanes: [
    "crates",
    "kits",
    "apps",
    "servers",
    "workers",
    "conformance",
    "docs",
    "scripts",
    ".github",
  ],
  optionalLanes: [],
  exceptions: [],
  crates: [{ path: "crates/platform", role: "facade" }],
  subLanes: {
    apps: ["example"],
    kits: ["app"],
    servers: ["example"],
    workers: ["example"],
  },
  forbiddenPaths: [],
  requireReleaseReadiness: true,
};

test("repository shape policy accepts a declared platform-workspace layout", () => {
  const root = createPlatformWorkspaceShapeFixture();
  const context = createContext(root);

  context.assertRepositoryShapePolicy(platformWorkspaceShapePolicy);
});

test("platform-workspace keeps protobuf schemas inside app-owned contracts", () => {
  const root = createPlatformWorkspaceShapeFixture();
  const misplacedPath = "apps/example/proto/example.proto";
  mkdirSync(join(root, misplacedPath, ".."), { recursive: true });
  writeFileSync(join(root, misplacedPath), "syntax = \"proto3\";\n");
  const gitAdd = spawnSync("git", ["add", misplacedPath], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const result = runFixtureScript(
    root,
    `context.assertRepositoryShapePolicy(${JSON.stringify(platformWorkspaceShapePolicy)});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires protobuf schemas in apps\/<app>\/contract\/proto/u);
});

test("repository shape policy rejects forbidden and undeclared root lanes", () => {
  for (const [path, expected] of [
    ["proto/schema.proto", /forbids root lane proto/u],
    ["tests/protocol.test.mjs", /forbids root lane tests/u],
    ["misc/notes.md", /undeclared root lane misc/u],
  ]) {
    const root = createProtocolShapeFixture();
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), "tracked\n");
    const gitAdd = spawnSync("git", ["add", path], { cwd: root, encoding: "utf8" });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const result = runFixtureScript(
      root,
      `context.assertRepositoryShapePolicy(${JSON.stringify(protocolShapePolicy)});`,
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
});

test("repository shape policy requires proto-codec to accompany canonical proto", () => {
  const root = createProtocolShapeFixture();
  const gitRemove = spawnSync("git", ["rm", "-r", "-f", "crates/proto"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitRemove.status, 0, gitRemove.stderr);
  const policy = {
    ...protocolShapePolicy,
    crates: [
      { path: "crates/openid4vci", role: "domain" },
      { path: "crates/proto-codec", role: "proto-codec" },
    ],
  };
  const result = runFixtureScript(
    root,
    `context.assertRepositoryShapePolicy(${JSON.stringify(policy)});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /proto-codec requires a canonical proto crate/u);
});

test("repository shape policy rejects compatibility proto packages regardless of role", () => {
  const root = createProtocolShapeFixture();
  const compatibilityPath = "crates/proto-credential";
  mkdirSync(join(root, compatibilityPath), { recursive: true });
  writeFileSync(
    join(root, compatibilityPath, "Cargo.toml"),
    '[package]\nname = "proto-credential"\n',
  );
  const gitAdd = spawnSync("git", ["add", compatibilityPath], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    ...protocolShapePolicy,
    crates: [
      ...protocolShapePolicy.crates,
      { path: compatibilityPath, role: "support" },
    ],
  };
  const result = runFixtureScript(
    root,
    `context.assertRepositoryShapePolicy(${JSON.stringify(policy)});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /forbids compatibility proto package crates\/proto-credential/u);
});

test("repository shape policy rejects schemas and nested crates outside the canonical boundary", () => {
  const cases = [
    {
      path: "crates/openid4vci/schema.proto",
      content: "syntax = \"proto3\";\n",
      expected: /every protobuf schema inside crates\/proto/u,
    },
    {
      path: "crates/proto/nested/Cargo.toml",
      content: "[package]\nname = \"nested\"\n",
      expected: /Cargo crate crates\/proto\/nested is undeclared/u,
    },
  ];
  for (const entry of cases) {
    const root = createProtocolShapeFixture();
    mkdirSync(join(root, entry.path, ".."), { recursive: true });
    writeFileSync(join(root, entry.path), entry.content);
    const gitAdd = spawnSync("git", ["add", entry.path], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const result = runFixtureScript(
      root,
      `context.assertRepositoryShapePolicy(${JSON.stringify(protocolShapePolicy)});`,
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, entry.expected);
  }
});

test("repository shape policy validates declared sublanes", () => {
  const root = createProtocolShapeFixture();
  mkdirSync(join(root, "bindings", "ffi"), { recursive: true });
  mkdirSync(join(root, "bindings", "internal"), { recursive: true });
  writeFileSync(join(root, "bindings", "ffi", "README.md"), "ffi\n");
  writeFileSync(join(root, "bindings", "internal", "README.md"), "internal\n");
  const gitAdd = spawnSync("git", ["add", "bindings"], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    ...protocolShapePolicy,
    optionalLanes: ["bindings"],
    subLanes: { bindings: ["ffi"] },
  };
  const result = runFixtureScript(
    root,
    `context.assertRepositoryShapePolicy(${JSON.stringify(policy)});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /undeclared bindings sublane internal/u);
});

test("repository shape policy accepts a fully declared developer-platform layout", () => {
  const root = createFixture();
  const subLanes = {
    bindings: ["ffi", "jni", "wasm"],
    gen: ["swift", "kotlin", "java", "typescript"],
    packages: ["swift", "kotlin", "kotlin-android", "ts"],
  };
  for (const [parent, children] of Object.entries(subLanes)) {
    for (const child of children) {
      mkdirSync(join(root, parent, child), { recursive: true });
      writeFileSync(join(root, parent, child, "README.md"), `${parent}/${child}\n`);
    }
  }
  for (const lane of ["examples", "contracts", "conformance", "docs"]) {
    mkdirSync(join(root, lane), { recursive: true });
    writeFileSync(join(root, lane, "README.md"), `${lane}\n`);
  }
  mkdirSync(join(root, "scripts", "release-readiness"), { recursive: true });
  copyFixtureCore(root);
  writeFileSync(join(root, "scripts", "check_release_readiness.mjs"), "export {};\n");
  const gitInit = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);

  context.assertRepositoryShapePolicy({
    archetype: "developer-platform",
    requiredLanes: [
      "bindings",
      "gen",
      "packages",
      "examples",
      "contracts",
      "conformance",
      "docs",
      "scripts",
      ".github",
    ],
    optionalLanes: [],
    exceptions: [],
    crates: [],
    subLanes,
    forbiddenPaths: [],
    requireReleaseReadiness: true,
  });
});

test("repository shape policy accepts a runtime-composition layout", () => {
  const root = createFixture();
  for (const directory of [
    "configs",
    "contracts",
    "conformance",
    "crates/server",
    "deploy",
    "docs",
    "scripts/release-readiness",
  ]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  copyFixtureCore(root);
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\nmembers = []\n");
  writeFileSync(join(root, "configs", "server.jsonc"), "{}\n");
  writeFileSync(join(root, "contracts", "composition.md"), "contract\n");
  writeFileSync(join(root, "conformance", "README.md"), "conformance\n");
  writeFileSync(join(root, "crates", "server", "Cargo.toml"), "[package]\nname = \"server\"\n");
  writeFileSync(join(root, "deploy", "README.md"), "deployment\n");
  writeFileSync(join(root, "docs", "architecture.md"), "architecture\n");
  writeFileSync(join(root, "scripts", "check_release_readiness.mjs"), "export {};\n");
  const gitInit = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);

  context.assertRepositoryShapePolicy({
    archetype: "runtime-composition",
    requiredLanes: [
      "crates",
      "configs",
      "deploy",
      "contracts",
      "conformance",
      "docs",
      "scripts",
      ".github",
    ],
    optionalLanes: [],
    exceptions: [],
    crates: [{ path: "crates/server", role: "runtime" }],
    subLanes: {},
    forbiddenPaths: [],
    requireReleaseReadiness: true,
  });
});

test("repository shape policy accepts an organization-neutral infrastructure layout", () => {
  const root = createFixture();
  for (const directory of [
    "configuration/ansible",
    "deployments/containers",
    "docs",
    "networking/load-balancers",
    "observability/metrics",
    "operations/catalogs",
    "provisioning/tofu",
    "scripts/release-readiness",
    "topology",
    "tools",
  ]) {
    mkdirSync(join(root, directory), { recursive: true });
    writeFileSync(join(root, directory, "README.md"), `${directory}\n`);
  }
  copyFixtureCore(root);
  writeFileSync(join(root, "scripts", "check_release_readiness.mjs"), "export {};\n");
  const gitInit = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);

  context.assertRepositoryShapePolicy({
    archetype: "infrastructure",
    requiredLanes: ["deployments", "operations", "docs", "scripts", ".github"],
    optionalLanes: [
      "configuration",
      "networking",
      "observability",
      "provisioning",
      "topology",
      "tools",
    ],
    exceptions: [],
    crates: [],
    subLanes: {},
    forbiddenPaths: [],
    requireReleaseReadiness: true,
  });
});

test("repository shape policy accepts matched typed exceptions and rejects stale ones", () => {
  const root = createProtocolShapeFixture();
  mkdirSync(join(root, "vendor"), { recursive: true });
  writeFileSync(join(root, "vendor", "NOTICE"), "third-party\n");
  const gitAdd = spawnSync("git", ["add", "vendor/NOTICE"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    ...protocolShapePolicy,
    exceptions: [{ path: "vendor", reason: "vendored" }],
  };
  const context = createContext(root);
  context.assertRepositoryShapePolicy(policy);

  const stale = {
    ...policy,
    exceptions: [
      { path: "vendor", reason: "vendored" },
      { path: ".devcontainer", reason: "build-tool" },
    ],
  };
  const result = runFixtureScript(
    root,
    `context.assertRepositoryShapePolicy(${JSON.stringify(stale)});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exception \.devcontainer does not match a tracked root lane/u);
});

test("repository shape policy keeps reusable vectors out of conformance fixtures", () => {
  const root = createProtocolShapeFixture();
  mkdirSync(join(root, "conformance", "vectors"), { recursive: true });
  writeFileSync(join(root, "conformance", "vectors", "credential.json"), "{}\n");
  const gitAdd = spawnSync("git", ["add", "conformance/vectors/credential.json"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const result = runFixtureScript(
    root,
    `context.assertRepositoryShapePolicy(${JSON.stringify(protocolShapePolicy)});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /reusable vectors at root vectors/u);
});

test("repository shape policy allows only tooling to omit release readiness", () => {
  const root = createProtocolShapeFixture();
  const policy = {
    ...protocolShapePolicy,
    requireReleaseReadiness: false,
  };
  const result = runFixtureScript(
    root,
    `context.assertRepositoryShapePolicy(${JSON.stringify(policy)});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /disabling release readiness only for tooling/u);
});
