// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import manifest from "../package.json" with { type: "json" };
import { copyFileSync, mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createReleaseReadinessContext } from "../core.mjs";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const coreUrl = new URL("../core.mjs", import.meta.url).href;
const fullSha = "0123456789abcdef0123456789abcdef01234567";

const createFixture = () => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "reallyme-release-readiness-")),
  );
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(join(root, "policy.txt"), "required\nrequired\nsafe\n");
  writeFileSync(
    join(root, ".github", "workflows", "checks.yaml"),
    `name: Checks
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - name: Install Node
        uses: actions/setup-node@${fullSha} # pinned
        with:
          node-version: "26"
      - run: echo unnamed-sibling
      - name: Run check
        run: |
          node scripts/check.mjs
`,
  );
  return root;
};

const createContext = (root) =>
  createReleaseReadinessContext({
    scriptUrl: pathToFileURL(join(root, "scripts", "check.mjs")).href,
    requireTrackedFiles: false,
  });

function copyFixtureCore(root) {
  const directory = join(root, "scripts", "release-readiness");
  mkdirSync(join(directory, "scripts"), { recursive: true });
  for (const path of manifest.files.filter(file => file.endsWith(".mjs"))) {
    copyFileSync(new URL(`../${path}`, import.meta.url), join(directory, path));
  }
}

const createTrackedFixture = () => {
  const root = createFixture();
  mkdirSync(join(root, "scripts", "release-readiness"), { recursive: true });
  mkdirSync(join(root, "generated"), { recursive: true });
  copyFixtureCore(root);
  writeFileSync(join(root, "generated", "output.txt"), "generated\n");
  const gitInit = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  return root;
};

const createProtocolShapeFixture = () => {
  const root = createFixture();
  for (const directory of [
    "conformance",
    "contracts",
    "crates/openid4vci",
    "crates/proto",
    "crates/proto-codec",
    "docs",
    "scripts/release-readiness",
  ]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  copyFixtureCore(root);
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\nmembers = []\n");
  writeFileSync(join(root, "conformance", "README.md"), "conformance\n");
  writeFileSync(join(root, "contracts", "api.md"), "contract\n");
  writeFileSync(join(root, "crates", "openid4vci", "Cargo.toml"), "[package]\nname = \"openid4vci\"\n");
  writeFileSync(join(root, "crates", "proto", "Cargo.toml"), "[package]\nname = \"proto\"\n");
  writeFileSync(join(root, "crates", "proto", "openid4vci.proto"), "syntax = \"proto3\";\n");
  writeFileSync(
    join(root, "crates", "proto-codec", "Cargo.toml"),
    "[package]\nname = \"proto-codec\"\n",
  );
  writeFileSync(join(root, "docs", "architecture.md"), "architecture\n");
  writeFileSync(join(root, "scripts", "check_release_readiness.mjs"), "export {};\n");
  const gitInit = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  return root;
};

const protocolShapePolicy = {
  archetype: "protocol-engine",
  requiredLanes: ["crates", "contracts", "conformance", "docs", "scripts", ".github"],
  optionalLanes: [],
  exceptions: [],
  crates: [
    { path: "crates/openid4vci", role: "domain" },
    { path: "crates/proto", role: "proto" },
    { path: "crates/proto-codec", role: "proto-codec" },
  ],
  subLanes: {},
  forbiddenPaths: [],
  requireReleaseReadiness: true,
};

const createApplicationShapeFixture = () => {
  const root = createFixture();
  for (const directory of [
    "conformance",
    "contracts",
    "crates/identity",
    "crates/proto/proto",
    "docs",
    "scripts/release-readiness",
  ]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  copyFixtureCore(root);
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\nmembers = []\n");
  writeFileSync(join(root, "conformance", "README.md"), "conformance\n");
  writeFileSync(join(root, "contracts", "public-api.md"), "contract\n");
  writeFileSync(join(root, "crates", "identity", "Cargo.toml"), '[package]\nname = "identity"\n');
  writeFileSync(join(root, "crates", "proto", "Cargo.toml"), '[package]\nname = "proto"\n');
  writeFileSync(
    join(root, "crates", "proto", "proto", "identity.proto"),
    'syntax = "proto3";\n',
  );
  writeFileSync(join(root, "docs", "architecture.md"), "architecture\n");
  writeFileSync(join(root, "scripts", "check_release_readiness.mjs"), "export {};\n");
  const gitInit = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  return root;
};

const applicationShapePolicy = {
  archetype: "application",
  requiredLanes: ["crates", "contracts", "conformance", "docs", "scripts", ".github"],
  optionalLanes: [],
  exceptions: [],
  crates: [
    { path: "crates/identity", role: "domain" },
    { path: "crates/proto", role: "proto" },
  ],
  subLanes: {},
  forbiddenPaths: [],
  requireReleaseReadiness: true,
};

const createTypeScriptApplicationShapeFixture = () => {
  const root = createFixture();
  for (const directory of [
    "app/contract/proto",
    "app/src",
    "app/tests",
    "conformance",
    "contracts",
    "docs",
    "scripts/release-readiness",
  ]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  copyFixtureCore(root);
  writeFileSync(
    join(root, "app", "contract", "proto", "application.proto"),
    'syntax = "proto3";\n',
  );
  writeFileSync(join(root, "app", "package.json"), '{"type":"module"}\n');
  writeFileSync(join(root, "app", "src", "main.ts"), "export {};\n");
  writeFileSync(join(root, "app", "tests", "main.test.ts"), "export {};\n");
  writeFileSync(join(root, "conformance", "README.md"), "conformance\n");
  writeFileSync(join(root, "contracts", "public-api.md"), "contract\n");
  writeFileSync(join(root, "docs", "architecture.md"), "architecture\n");
  writeFileSync(join(root, "scripts", "check_release_readiness.mjs"), "export {};\n");
  const gitInit = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  return root;
};

const typeScriptApplicationShapePolicy = {
  archetype: "application",
  requiredLanes: ["app", "contracts", "conformance", "docs", "scripts", ".github"],
  optionalLanes: [],
  exceptions: [],
  crates: [],
  subLanes: {},
  forbiddenPaths: [],
  requireReleaseReadiness: true,
};

const createApplicationCollectionShapeFixture = () => {
  const root = createFixture();
  for (const directory of [
    "apps/catalog/contract/proto",
    "apps/messaging",
    "conformance",
    "docs",
    "scripts/release-readiness",
  ]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  copyFixtureCore(root);
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\nmembers = []\n");
  writeFileSync(join(root, "apps", "catalog", "README.md"), "catalog application\n");
  writeFileSync(
    join(root, "apps", "catalog", "contract", "proto", "catalog.proto"),
    'syntax = "proto3";\n',
  );
  writeFileSync(join(root, "apps", "messaging", "README.md"), "messaging application\n");
  writeFileSync(join(root, "conformance", "README.md"), "conformance\n");
  writeFileSync(join(root, "docs", "architecture.md"), "architecture\n");
  writeFileSync(join(root, "scripts", "check_release_readiness.mjs"), "export {};\n");
  const gitInit = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  return root;
};

const applicationCollectionShapePolicy = {
  archetype: "application-collection",
  requiredLanes: ["apps", "conformance", "docs", "scripts", ".github"],
  optionalLanes: [],
  exceptions: [],
  crates: [],
  subLanes: { apps: ["catalog", "messaging"] },
  forbiddenPaths: [],
  requireReleaseReadiness: true,
};

const createProductWorkspaceShapeFixture = ({ includeFacade = true } = {}) => {
  const root = createFixture();
  for (const directory of [
    "apps/agent",
    "apps/controller",
    "apps/web",
    "conformance",
    "crates/client",
    "crates/domain",
    "crates/proto/proto",
    "crates/proto-codec",
    "deploy",
    "docs",
    "gen/typescript",
    "packages/ts-client",
    "scripts/release-readiness",
    ...(includeFacade ? ["crates/product"] : []),
  ]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  copyFixtureCore(root);
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\nmembers = []\n");
  for (const application of ["agent", "controller", "web"]) {
    writeFileSync(join(root, "apps", application, "README.md"), `${application}\n`);
  }
  for (const crate of ["client", "domain", "proto", "proto-codec"]) {
    writeFileSync(
      join(root, "crates", crate, "Cargo.toml"),
      `[package]\nname = "${crate}"\n`,
    );
  }
  if (includeFacade) {
    writeFileSync(
      join(root, "crates", "product", "Cargo.toml"),
      '[package]\nname = "product"\n',
    );
  }
  writeFileSync(
    join(root, "crates", "proto", "proto", "product.proto"),
    'syntax = "proto3";\n',
  );
  for (const directory of [
    "conformance",
    "deploy",
    "docs",
    "gen/typescript",
    "packages/ts-client",
  ]) {
    writeFileSync(join(root, directory, "README.md"), `${directory}\n`);
  }
  writeFileSync(join(root, "scripts", "check_release_readiness.mjs"), "export {};\n");
  const gitInit = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  return root;
};

const productWorkspaceShapePolicy = ({ includeFacade = true } = {}) => ({
  archetype: "product-workspace",
  requiredLanes: ["apps", "crates", "conformance", "docs", "scripts", ".github"],
  optionalLanes: ["deploy", "gen", "packages"],
  exceptions: [],
  crates: [
    { path: "crates/client", role: "transport" },
    { path: "crates/domain", role: "domain" },
    { path: "crates/proto", role: "proto" },
    { path: "crates/proto-codec", role: "proto-codec" },
    ...(includeFacade ? [{ path: "crates/product", role: "facade" }] : []),
  ],
  subLanes: {
    apps: ["agent", "controller", "web"],
    gen: ["typescript"],
    packages: ["ts-client"],
  },
  forbiddenPaths: [],
  requireReleaseReadiness: true,
});

const createDirectoryShapeFixture = ({ directories, files = [] }) => {
  const root = createFixture();
  for (const directory of directories) {
    mkdirSync(join(root, directory), { recursive: true });
    writeFileSync(join(root, directory, "README.md"), `${directory}\n`);
  }
  mkdirSync(join(root, "scripts", "release-readiness"), { recursive: true });
  copyFixtureCore(root);
  writeFileSync(join(root, "scripts", "check_release_readiness.mjs"), "export {};\n");
  for (const [path, contents] of files) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
  const gitInit = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  return root;
};

const taxonomyShapePolicy = {
  archetype: "taxonomy",
  requiredLanes: [
    "taxonomy",
    "schema",
    "views",
    "consumers",
    "conformance",
    "tests",
    "docs",
    "scripts",
    ".github",
  ],
  optionalLanes: [],
  exceptions: [],
  crates: [],
  subLanes: { views: ["identity", "ssi"] },
  forbiddenPaths: [],
  requireReleaseReadiness: true,
};

const conformanceSuiteShapePolicy = {
  archetype: "conformance-suite",
  requiredLanes: [
    "upstream",
    "plans",
    "adapters",
    "schemas",
    "tests",
    "results",
    "evidence",
    "docs",
    "scripts",
    ".github",
  ],
  optionalLanes: [],
  exceptions: [],
  crates: [],
  subLanes: {},
  forbiddenPaths: [],
  requireReleaseReadiness: true,
};

const documentationSiteShapePolicy = {
  archetype: "documentation-site",
  requiredLanes: ["content", "contracts", "tests", "scripts", ".github"],
  optionalLanes: [
    "assets",
    "components",
    "conformance",
    "examples",
    "localization",
    "snippets",
  ],
  exceptions: [],
  crates: [],
  subLanes: { content: ["guides", "reference"] },
  forbiddenPaths: [],
  requireReleaseReadiness: true,
};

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

const runFixtureScript = (root, body, env = process.env) =>
  spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { createReleaseReadinessContext } from ${JSON.stringify(coreUrl)};
const context = createReleaseReadinessContext({
  scriptUrl: ${JSON.stringify(pathToFileURL(join(root, "scripts", "check.mjs")).href)},
  requireTrackedFiles: false,
});
${body}`,
    ],
    { encoding: "utf8", env },
  );

const runTrackedFixtureScript = (root, body) => {
  const fixtureCoreUrl = pathToFileURL(
    join(root, "scripts", "release-readiness", "core.mjs"),
  ).href;
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { createReleaseReadinessContext } from ${JSON.stringify(fixtureCoreUrl)};
const context = createReleaseReadinessContext({
  scriptUrl: ${JSON.stringify(pathToFileURL(join(root, "scripts", "check.mjs")).href)},
  requireTrackedFiles: true,
});
${body}`,
    ],
    { cwd: root, encoding: "utf8" },
  );
};

const verificationPolicy = (roles) => [
  {
    roles,
    command: process.execPath,
    args: ["--version"],
    options: { capture: true },
  },
];

const typeScriptConfiguration = {
  compilerOptions: {
    strict: true,
    noImplicitAny: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    useUnknownInCatchVariables: true,
    noImplicitOverride: true,
    noFallthroughCasesInSwitch: true,
  },
};

const typeScriptStaticAnalysis = {
  files: [{ path: "tsconfig.json", required: ["strict"] }],
};

export {
  createFixture,
  createContext,
  fullSha,
  runFixtureScript,
  createTrackedFixture,
  coreUrl,
  runTrackedFixtureScript,
  createProtocolShapeFixture,
  protocolShapePolicy,
  createApplicationShapeFixture,
  applicationShapePolicy,
  createTypeScriptApplicationShapeFixture,
  typeScriptApplicationShapePolicy,
  createDirectoryShapeFixture,
  createApplicationCollectionShapeFixture,
  applicationCollectionShapePolicy,
  createProductWorkspaceShapeFixture,
  productWorkspaceShapePolicy,
  copyFixtureCore,
  taxonomyShapePolicy,
  conformanceSuiteShapePolicy,
  documentationSiteShapePolicy,
  createPlatformWorkspaceShapeFixture,
  platformWorkspaceShapePolicy,
  typeScriptConfiguration,
  typeScriptStaticAnalysis,
  verificationPolicy,
};
