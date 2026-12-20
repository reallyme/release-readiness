// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import {
  createProtocolShapeFixture,
  createContext,
  protocolShapePolicy,
  createTrackedFixture,
  runTrackedFixtureScript,
  createApplicationShapeFixture,
  applicationShapePolicy,
  createTypeScriptApplicationShapeFixture,
  typeScriptApplicationShapePolicy,
  createDirectoryShapeFixture,
  runFixtureScript,
  createApplicationCollectionShapeFixture,
  applicationCollectionShapePolicy,
  createProductWorkspaceShapeFixture,
  productWorkspaceShapePolicy,
  createFixture,
  copyFixtureCore,
  taxonomyShapePolicy,
  conformanceSuiteShapePolicy,
  documentationSiteShapePolicy,
} from "./core-fixtures.mjs";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

test("repository shape policy accepts a declared protocol-engine layout", () => {
  const root = createProtocolShapeFixture();
  const context = createContext(root);

  context.assertRepositoryShapePolicy(protocolShapePolicy);
});

test("foundational libraries require a tracked consumer contract", () => {
  const root = createTrackedFixture();
  for (const path of ["crates/library", "contracts", "docs"]) {
    mkdirSync(join(root, path), { recursive: true });
  }
  writeFileSync(join(root, "Cargo.toml"), '[workspace]\nmembers = ["crates/library"]\n');
  writeFileSync(join(root, "crates/library/Cargo.toml"), '[package]\nname = "library"\n');
  writeFileSync(join(root, "docs/README.md"), "Architecture\n");
  writeFileSync(join(root, "scripts/check_release_readiness.mjs"), "export {};\n");
  writeFileSync(join(root, "contracts/README.md"), "# Library consumer contract\n");
  writeFileSync(join(root, "contracts/other.md"), "Related contract\n");
  rmSync(join(root, "generated"), { recursive: true });
  const stage = (paths) => {
    const result = spawnSync("git", ["add", "--", ...paths], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  stage(["Cargo.toml", "crates", "docs", "scripts", "generated", "contracts/other.md"]);
  const policy = {
    archetype: "foundational-library",
    requiredLanes: ["crates", "contracts", "docs", "scripts", ".github"],
    crates: [{ path: "crates/library", role: "domain" }],
  };
  const check = (configured = policy) => runTrackedFixtureScript(
    root, `context.assertRepositoryShapePolicy(${JSON.stringify(configured)});`,
  );

  const untracked = check();
  assert.equal(untracked.status, 1);
  assert.match(untracked.stderr, /contracts\/README\.md is not tracked by Git/u);

  stage(["contracts/README.md"]);
  const valid = check();
  assert.equal(valid.status, 0, valid.stderr);

  const optionalLane = check({
    ...policy,
    requiredLanes: policy.requiredLanes.filter((lane) => lane !== "contracts"),
    optionalLanes: ["contracts"],
  });
  assert.equal(optionalLane.status, 1);
  assert.match(optionalLane.stderr, /foundational-library requires lane contracts/u);

  writeFileSync(join(root, "contracts/README.md"), " \n");
  const empty = check();
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /must document the library's consumer contract/u);

  rmSync(join(root, "contracts/README.md"));
  symlinkSync("other.md", join(root, "contracts/README.md"));
  const symlink = check();
  assert.equal(symlink.status, 1);
  assert.match(symlink.stderr, /contracts\/README\.md must not be a symbolic link/u);
});

test("repository shape policy accepts a declared application layout", () => {
  const root = createApplicationShapeFixture();
  const context = createContext(root);

  context.assertRepositoryShapePolicy(applicationShapePolicy);
});

test("repository shape policy accepts a TypeScript application layout", () => {
  const root = createTypeScriptApplicationShapeFixture();
  const context = createContext(root);

  context.assertRepositoryShapePolicy(typeScriptApplicationShapePolicy);
});

test("application requires a Rust or app implementation lane", () => {
  const root = createDirectoryShapeFixture({
    directories: ["conformance", "contracts", "docs"],
  });
  const policy = {
    ...typeScriptApplicationShapePolicy,
    requiredLanes: ["contracts", "conformance", "docs", "scripts", ".github"],
  };
  const result = runFixtureScript(
    root,
    `context.assertRepositoryShapePolicy(${JSON.stringify(policy)});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires at least one implementation lane from app, crates/u);
});

test("repository shape policy accepts a declared application-collection layout", () => {
  const root = createApplicationCollectionShapeFixture();
  const context = createContext(root);

  context.assertRepositoryShapePolicy(applicationCollectionShapePolicy);
});

for (const languageLayout of ["rust", "typescript", "mixed"]) {
  test(`application-collection accepts a ${languageLayout} implementation selection`, () => {
    const root = createApplicationCollectionShapeFixture();
    const applications = ["catalog", "messaging"];
    for (const [index, application] of applications.entries()) {
      const usesRust =
        languageLayout === "rust" || (languageLayout === "mixed" && index === 0);
      if (usesRust) {
        mkdirSync(join(root, "apps", application, "src"), { recursive: true });
        writeFileSync(
          join(root, "apps", application, "Cargo.toml"),
          `[package]\nname = "${application}"\n`,
        );
        writeFileSync(join(root, "apps", application, "src", "lib.rs"), "pub struct App;\n");
      } else {
        mkdirSync(join(root, "apps", application, "src"), { recursive: true });
        writeFileSync(
          join(root, "apps", application, "package.json"),
          '{"type":"module"}\n',
        );
        writeFileSync(join(root, "apps", application, "src", "index.ts"), "export {};\n");
      }
    }
    const gitAdd = spawnSync("git", ["add", "apps"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const context = createContext(root);

    context.assertRepositoryShapePolicy(applicationCollectionShapePolicy);
  });
}

for (const archetype of ["application-collection", "product-workspace"]) {
  test(`${archetype} requires at least two declared applications`, () => {
    const root =
      archetype === "application-collection"
        ? createApplicationCollectionShapeFixture()
        : createProductWorkspaceShapeFixture();
    const policy =
      archetype === "application-collection"
        ? { ...applicationCollectionShapePolicy, subLanes: { apps: ["catalog"] } }
        : {
            ...productWorkspaceShapePolicy(),
            subLanes: {
              ...productWorkspaceShapePolicy().subLanes,
              apps: ["agent"],
            },
          };
    const result = runFixtureScript(
      root,
      `context.assertRepositoryShapePolicy(${JSON.stringify(policy)});`,
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires at least two application sublanes/u);
  });
}

test("repository shape policy accepts a product-workspace with a shared protocol and facade", () => {
  const root = createProductWorkspaceShapeFixture();
  const context = createContext(root);

  context.assertRepositoryShapePolicy(productWorkspaceShapePolicy());
});

test("product-workspace does not require a facade", () => {
  const root = createProductWorkspaceShapeFixture({ includeFacade: false });
  const context = createContext(root);

  context.assertRepositoryShapePolicy(
    productWorkspaceShapePolicy({ includeFacade: false }),
  );
});

test("repository shape policy permits at most one facade", () => {
  const root = createProductWorkspaceShapeFixture();
  mkdirSync(join(root, "crates", "alternate-facade"), { recursive: true });
  writeFileSync(
    join(root, "crates", "alternate-facade", "Cargo.toml"),
    '[package]\nname = "alternate-facade"\n',
  );
  const gitAdd = spawnSync("git", ["add", "crates/alternate-facade/Cargo.toml"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = productWorkspaceShapePolicy();
  policy.crates.push({ path: "crates/alternate-facade", role: "facade" });
  const result = runFixtureScript(
    root,
    `context.assertRepositoryShapePolicy(${JSON.stringify(policy)});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /permits at most one facade crate/u);
});

test("repository shape policy rejects a facade with nothing to aggregate", () => {
  const root = createFixture();
  for (const directory of ["crates/product", "contracts", "docs", "scripts/release-readiness"]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  copyFixtureCore(root);
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\nmembers = []\n");
  writeFileSync(
    join(root, "crates", "product", "Cargo.toml"),
    '[package]\nname = "product"\n',
  );
  writeFileSync(join(root, "docs", "README.md"), "docs\n");
  writeFileSync(join(root, "contracts", "README.md"), "# Library consumer contract\n");
  writeFileSync(join(root, "scripts", "check_release_readiness.mjs"), "export {};\n");
  const gitInit = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    archetype: "foundational-library",
    requiredLanes: ["crates", "contracts", "docs", "scripts", ".github"],
    optionalLanes: [],
    exceptions: [],
    crates: [{ path: "crates/product", role: "facade" }],
    subLanes: {},
    forbiddenPaths: [],
    requireReleaseReadiness: true,
  };
  const result = runFixtureScript(
    root,
    `context.assertRepositoryShapePolicy(${JSON.stringify(policy)});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /facade crate requires at least one internal package/u);
});

test("application-collection accepts shared and application-owned protobuf schemas", () => {
  const root = createApplicationCollectionShapeFixture();
  for (const directory of ["crates/proto/proto", "crates/proto-codec"]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  writeFileSync(
    join(root, "crates", "proto", "Cargo.toml"),
    '[package]\nname = "shared-proto"\n',
  );
  writeFileSync(
    join(root, "crates", "proto", "proto", "shared.proto"),
    'syntax = "proto3";\n',
  );
  writeFileSync(
    join(root, "crates", "proto-codec", "Cargo.toml"),
    '[package]\nname = "shared-proto-codec"\n',
  );
  const gitAdd = spawnSync("git", ["add", "crates/proto", "crates/proto-codec"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    ...applicationCollectionShapePolicy,
    optionalLanes: ["crates"],
    crates: [
      { path: "crates/proto", role: "proto" },
      { path: "crates/proto-codec", role: "proto-codec" },
    ],
  };
  const context = createContext(root);

  context.assertRepositoryShapePolicy(policy);
});

test("application-collection requires a declared crate for shared protobuf schemas", () => {
  const root = createApplicationCollectionShapeFixture();
  for (const directory of ["crates/domain", "crates/proto/proto"]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  writeFileSync(
    join(root, "crates", "domain", "Cargo.toml"),
    '[package]\nname = "shared-domain"\n',
  );
  writeFileSync(
    join(root, "crates", "proto", "proto", "shared.proto"),
    'syntax = "proto3";\n',
  );
  const gitAdd = spawnSync(
    "git",
    ["add", "crates/domain/Cargo.toml", "crates/proto/proto/shared.proto"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const result = runFixtureScript(
    root,
    `context.assertRepositoryShapePolicy(${JSON.stringify({
      ...applicationCollectionShapePolicy,
      optionalLanes: ["crates"],
      crates: [{ path: "crates/domain", role: "domain" }],
    })});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /without a declared canonical proto crate/u);
});

test("repository shape policy accepts a canonical taxonomy layout", () => {
  const root = createDirectoryShapeFixture({
    directories: [
      "conformance",
      "consumers",
      "docs",
      "schema",
      "taxonomy",
      "tests",
      "views/identity",
      "views/ssi",
    ],
  });
  const context = createContext(root);

  context.assertRepositoryShapePolicy(taxonomyShapePolicy);
});

test("repository shape policy accepts an auditable conformance-suite layout", () => {
  const root = createDirectoryShapeFixture({
    directories: [
      "adapters",
      "docs",
      "evidence",
      "plans",
      "results",
      "schemas",
      "tests",
      "upstream",
    ],
  });
  const context = createContext(root);

  context.assertRepositoryShapePolicy(conformanceSuiteShapePolicy);
});

test("repository shape policy accepts a documentation-site layout", () => {
  const root = createDirectoryShapeFixture({
    directories: [
      "assets",
      "components",
      "conformance",
      "content/guides",
      "content/reference",
      "contracts",
      "examples",
      "localization",
      "snippets",
      "tests",
    ],
  });
  const context = createContext(root);

  context.assertRepositoryShapePolicy(documentationSiteShapePolicy);
});

test("documentation-site requires every content section to be declared", () => {
  const root = createDirectoryShapeFixture({
    directories: [
      "assets",
      "components",
      "conformance",
      "content/guides",
      "content/reference",
      "content/undeclared",
      "contracts",
      "examples",
      "localization",
      "snippets",
      "tests",
    ],
  });
  const result = runFixtureScript(
    root,
    `context.assertRepositoryShapePolicy(${JSON.stringify(documentationSiteShapePolicy)});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /undeclared content sublane undeclared/u);
});

test("hosted-service requires every service to be declared", () => {
  const root = createDirectoryShapeFixture({
    directories: [
      "conformance",
      "deploy",
      "docs",
      "operations",
      "services/api",
      "services/worker",
    ],
  });
  const acceptedPolicy = {
    archetype: "hosted-service",
    requiredLanes: [
      "services",
      "deploy",
      "operations",
      "conformance",
      "docs",
      "scripts",
      ".github",
    ],
    optionalLanes: [],
    exceptions: [],
    crates: [],
    subLanes: { services: ["api", "worker"] },
    forbiddenPaths: [],
    requireReleaseReadiness: true,
  };
  const context = createContext(root);
  context.assertRepositoryShapePolicy(acceptedPolicy);

  const policy = {
    ...acceptedPolicy,
    subLanes: { services: ["api"] },
  };
  const result = runFixtureScript(
    root,
    `context.assertRepositoryShapePolicy(${JSON.stringify(policy)});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /undeclared services sublane worker/u);
});

test("application-collection rejects protobuf schemas outside shared or application ownership", () => {
  const root = createApplicationCollectionShapeFixture();
  const misplacedPath = "apps/catalog/contracts/proto/legacy.proto";
  mkdirSync(join(root, misplacedPath, ".."), { recursive: true });
  writeFileSync(join(root, misplacedPath), 'syntax = "proto3";\n');
  const gitAdd = spawnSync("git", ["add", misplacedPath], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const result = runFixtureScript(
    root,
    `context.assertRepositoryShapePolicy(${JSON.stringify(applicationCollectionShapePolicy)});`,
  );

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /requires shared protobuf schemas in crates\/proto and application-owned schemas in apps\/<app>\/contract\/proto/u,
  );
});
