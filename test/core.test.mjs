// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { caretIncludes } from "../scripts/core-scrub.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { createReleaseReadinessContext, RELEASE_READINESS_VERSION } from "../core.mjs";
import { renderPublicCi } from "../scripts/public-ci.mjs";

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
  for (const path of [
    "core.mjs",
    "scripts/core-scrub.mjs",
    "scripts/core-repository-shape.mjs",
    "scripts/core-source-policies.mjs",
    "scripts/core-workflows.mjs",
    "scripts/core-protobuf.mjs",
    "scripts/core-v10-policies.mjs",
    "scripts/diagnostics.mjs",
    "scripts/provenance.mjs",
    "scripts/semantic-analysis.mjs",
    "scripts/contract-primitives.mjs",
    "scripts/architecture-capabilities.mjs",
    "scripts/architecture-graph.mjs",
    "scripts/capability-ownership.mjs",
    "scripts/source-complexity.mjs",
    "scripts/panic-safety.mjs",
    "scripts/resource-guarantees.mjs",
    "scripts/verification-evidence.mjs",
    "scripts/dependency-stages.mjs",
    "scripts/package-verification.mjs",
    "scripts/ecosystem-regression.mjs",
    "scripts/self-compliance.mjs",
    "scripts/cargo-dependencies.mjs",
    "scripts/dependency-versions.mjs",
    "scripts/protobuf-buffa.mjs",
    "scripts/protobuf-source.mjs",
    "scripts/protobuf-cose.mjs",
    "scripts/protobuf-cose-sdk.mjs",
    "scripts/protobuf-jose-rust.mjs",
    "scripts/protobuf-jose-sdk.mjs",
    "scripts/protobuf-rust.mjs",
    "scripts/protobuf-bindings.mjs",
    "scripts/protobuf-json.mjs",
    "scripts/protobuf-typescript.mjs",
  ]) {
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

test("workflow and text policies accept pinned, exact repository inputs", () => {
  const root = createFixture();
  const context = createContext(root);

  context.assertTextPolicy({
    files: [
      {
        path: "policy.txt",
        required: ["required"],
        forbidden: ["secret"],
        minimumOccurrences: [{ needle: "required", count: 2 }],
      },
    ],
  });
  context.assertWorkflowActionsPinned();
  context.assertNodeWorkflowJobsPinNode({ nodeVersion: "26" });
  context.assertWorkflowUsesStep(
    ".github/workflows/checks.yaml",
    "Install Node",
    `actions/setup-node@${fullSha}`,
  );
  context.assertWorkflowRunStep(
    ".github/workflows/checks.yaml",
    "Run check",
    "node scripts/check.mjs",
  );

  const steps = context.extractWorkflowSteps(".github/workflows/checks.yaml");
  assert.equal(steps.length, 2);
  assert.equal(steps[0].name, "Install Node");
  assert.equal(steps[0].run, null);
  assert.equal(steps[1].name, "Run check");
});

test("required text ignores comments while preserving quoted configuration values", () => {
  const root = createFixture();
  writeFileSync(
    join(root, "comment-policy.yaml"),
    '# required-active-marker\nvalue: "# quoted-marker"\n',
  );

  const commentOnly = runFixtureScript(
    root,
    'context.assertContains("comment-policy.yaml", "required-active-marker");',
  );
  assert.equal(commentOnly.status, 1);

  const quotedValue = runFixtureScript(
    root,
    'context.assertContains("comment-policy.yaml", "# quoted-marker");',
  );
  assert.equal(quotedValue.status, 0, quotedValue.stderr);
});

test("cargo metadata policy validates publish and dependency boundaries", () => {
  const root = createFixture();
  const context = createContext(root);
  const packages = context.assertCargoMetadataDocument(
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
              features: ["native"],
            },
          ],
        },
      ],
    },
    {
      packages: [
        {
          name: "reallyme-example",
          version: "1.2.3",
          publish: "public",
          dependencies: [
            {
              name: "reallyme-crypto",
              requirement: "^0.2.1",
              source: "registry",
              defaultFeatures: false,
              optional: false,
              features: ["native"],
            },
          ],
        },
      ],
    },
  );

  assert.equal(packages.get("reallyme-example").version, "1.2.3");
});

test("cargo metadata policy enforces latest stable ReallyMe registry dependencies", () => {
  const root = createFixture();
  const context = createContext(root);
  const metadata = {
    packages: [
      {
        name: "reallyme-example",
        version: "1.2.3",
        publish: null,
        dependencies: [
          {
            name: "reallyme-crypto",
            req: "^0.3.5",
            source: "registry+https://github.com/rust-lang/crates.io-index",
            uses_default_features: false,
            optional: false,
            features: [],
          },
          {
            name: "reallyme-codec",
            req: "^0.2.2",
            source: "registry+https://github.com/rust-lang/crates.io-index",
            uses_default_features: false,
            optional: false,
            features: [],
          },
        ],
      },
    ],
  };

  context.assertCargoMetadataDocument(metadata, {
    latestStableVersions: {
      "reallyme-crypto": "0.3.5",
      "reallyme-codec": "0.2.2",
    },
    reallyMeLatestStableDependencies: true,
  });

  metadata.packages[0].dependencies[0].req = "^0.3.4";
  const result = runFixtureScript(
    root,
    `context.assertCargoMetadataDocument(
  ${JSON.stringify(metadata)},
  {
    latestStableVersions: {
      "reallyme-crypto": "0.3.5",
      "reallyme-codec": "0.2.2",
    },
    reallyMeLatestStableDependencies: true,
  },
);`,
  );
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /reallyme-example dependency reallyme-crypto requirement is \^0\.3\.4, expected latest stable \^0\.3\.5/u,
  );
});

test("cargo metadata dependency policies can require latest stable directly", () => {
  const root = createFixture();
  const context = createContext(root);
  context.assertCargoMetadataDocument(
    {
      packages: [
        {
          name: "reallyme-example",
          version: "1.2.3",
          publish: null,
          dependencies: [
            {
              name: "reallyme-cose",
              req: "^0.2.2",
              source: "registry+https://github.com/rust-lang/crates.io-index",
              uses_default_features: false,
              optional: false,
              features: [],
            },
            {
              name: "reallyme-jose",
              req: "0.3.1",
              source: "registry+https://github.com/rust-lang/crates.io-index",
              uses_default_features: false,
              optional: false,
              features: [],
            },
          ],
        },
      ],
    },
    {
      latestStableVersions: {
        "reallyme-cose": "0.2.2",
        "reallyme-jose": "0.3.1",
      },
      packages: [
        {
          name: "reallyme-example",
          dependencies: [
            { name: "reallyme-cose", latestStable: true },
            { name: "reallyme-jose", latestStable: "exact" },
          ],
        },
      ],
    },
  );
});

test("repository reads fail closed on paths outside the repository", () => {
  const root = createFixture();
  const result = runFixtureScript(root, 'context.readText("../outside.txt");');

  assert.equal(result.status, 1);
  assert.match(result.stderr, /escapes the repository root/u);
});

test("repository reads reject absolute paths and symlink traversal", () => {
  const root = createFixture();
  const outsideRoot = realpathSync(
    mkdtempSync(join(tmpdir(), "reallyme-release-readiness-outside-")),
  );
  writeFileSync(join(outsideRoot, "secret.txt"), "outside\n");
  symlinkSync(outsideRoot, join(root, "escape"));

  const absoluteResult = runFixtureScript(
    root,
    `context.readText(${JSON.stringify(join(root, "policy.txt"))});`,
  );
  assert.equal(absoluteResult.status, 1);
  assert.match(absoluteResult.stderr, /repository-relative path/u);

  const symlinkResult = runFixtureScript(
    root,
    'context.readText("escape/secret.txt");',
  );
  assert.equal(symlinkResult.status, 1);
  assert.match(symlinkResult.stderr, /resolves outside the repository root/u);
});

test("tracked file listing fails closed for missing directories", () => {
  const root = createTrackedFixture();
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { createReleaseReadinessContext } from ${JSON.stringify(coreUrl)};
const context = createReleaseReadinessContext({
  scriptUrl: ${JSON.stringify(pathToFileURL(join(root, "scripts", "check.mjs")).href)},
  requireTrackedFiles: true,
});
context.listFiles("generated-missing");`,
    ],
    { cwd: root, encoding: "utf8" },
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /release readiness check failed:/u);
  assert.doesNotMatch(result.stderr, /has no tracked files/u);
});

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

const engineeringLinks = `
[Engineering Philosophy](https://github.com/reallyme/.github/blob/HEAD/ENGINEERING_PHILOSOPHY.md)
[Architecture Standards](https://github.com/reallyme/.github/blob/e06ea96b209f3e2037f3414024508b78832d0986/ARCHITECTURE.md)
`;

const createProtobufFirstFixture = () => {
  const root = createTrackedFixture();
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
    root, `context.assertProtobufFirstPolicy(${JSON.stringify(configured)});`,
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

test("SPDX policy rejects tracked source files without headers", () => {
  const root = createTrackedFixture();
  writeFileSync(join(root, "missing.rs"), "pub fn missing() {}\n");
  const gitAdd = spawnSync("git", ["add", "missing.rs"], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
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
context.assertSpdxHeaders({ excludedPrefixes: [".github"] });`,
    ],
    { cwd: root, encoding: "utf8" },
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing\.rs is missing the configured SPDX/u);
});

test("SPDX policy defaults to ReallyMe's dual-license header", () => {
  const root = createTrackedFixture();
  writeFileSync(
    join(root, "reallyme.rs"),
    `// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

pub fn create() {}
`,
  );
  writeFileSync(join(root, "README.md"), "# Header-free documentation\n");
  writeFileSync(join(root, "NOTICE.txt"), "Header-free plain text\n");
  const gitAdd = spawnSync("git", ["add", "reallyme.rs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const gitAddDocumentation = spawnSync("git", ["add", "README.md", "NOTICE.txt"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAddDocumentation.status, 0, gitAddDocumentation.stderr);
  const result = runTrackedFixtureScript(
    root,
    `context.assertSpdxHeaders({
  exclusions: [{ path: ".github", reason: "third-party" }],
  requireExclusionsMatched: true,
  requireExclusionReasons: true,
});`,
  );

  assert.equal(result.status, 0, result.stderr);
});

test("SPDX policy supports a different copyright owner and license", () => {
  const root = createTrackedFixture();
  writeFileSync(
    join(root, "example-organization.rs"),
    `// SPDX-FileCopyrightText: 2026 Example Organization
//
// SPDX-License-Identifier: AGPL-3.0-only

pub fn owned_by_example_organization() {}
`,
  );
  const gitAdd = spawnSync("git", ["add", "example-organization.rs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const result = runTrackedFixtureScript(
    root,
    `context.assertSpdxHeaders({
  exclusions: [
    { path: ".github", reason: "third-party" },
    { path: "scripts/release-readiness", reason: "vendored" },
  ],
  requireExclusionsMatched: true,
  requireExclusionReasons: true,
  copyright: "SPDX-FileCopyrightText: 2026 Example Organization",
  license: "SPDX-License-Identifier: AGPL-3.0-only",
});`,
  );

  assert.equal(result.status, 0, result.stderr);
});

test("SPDX policy accepts typed exclusions and rejects stale exclusions", () => {
  const root = createTrackedFixture();
  writeFileSync(join(root, "generated", "output.rs"), "pub fn generated() {}\n");
  const gitAdd = spawnSync("git", ["add", "generated/output.rs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = `{
  exclusions: [
    { path: ".github", reason: "third-party" },
    { path: "generated", reason: "generated" },
  ],
  requireExclusionsMatched: true,
  requireExclusionReasons: true,
}`;

  const accepted = runTrackedFixtureScript(
    root,
    `context.assertSpdxHeaders(${policy});`,
  );
  assert.equal(accepted.status, 0, accepted.stderr);

  const stale = runTrackedFixtureScript(
    root,
    `context.assertSpdxHeaders({
  ...${policy},
  exclusions: [
    { path: ".github", reason: "third-party" },
    { path: "generated", reason: "generated" },
    { path: "retired-generated", reason: "generated" },
  ],
});`,
  );
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /retired-generated does not match a governed tracked file/u);
});

test("SPDX policy can require typed reasons for every exclusion", () => {
  const root = createTrackedFixture();
  const result = runTrackedFixtureScript(
    root,
    `context.assertSpdxHeaders({
  excludedPrefixes: [".github"],
  requireExclusionReasons: true,
});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /\.github requires a typed reason/u);
});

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

test("Rust source policy enforces a shrinking-only source-size baseline", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "crates", "example", "src"), { recursive: true });
  mkdirSync(join(root, "scripts", "policy"), { recursive: true });
  const sourcePath = "crates/example/src/worker.rs";
  writeFileSync(join(root, sourcePath), "one\ntwo\nthree\nfour\nfive\nsix\nseven\n");
  writeFileSync(
    join(root, "scripts", "policy", "source-size-baseline.tsv"),
    `${sourcePath}\t7\n`,
  );
  const gitAdd = spawnSync(
    "git",
    ["add", sourcePath, "scripts/policy/source-size-baseline.tsv"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);
  const policy = {
    roots: ["crates"],
    baselinePath: "scripts/policy/source-size-baseline.tsv",
    productionTargetLines: 5,
    productionHardLines: 10,
    testTargetLines: 8,
    testHardLines: 12,
    moduleHardLines: 4,
  };

  context.assertRustSourcePolicy(policy);

  writeFileSync(
    join(root, sourcePath),
    "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n",
  );
  const result = runFixtureScript(
    root,
    `context.assertRustSourcePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /grew from its baseline 7 to 8 lines/u);
});

test("Rust source policy rejects wildcard imports", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "crates", "example", "src"), { recursive: true });
  writeFileSync(
    join(root, "crates", "example", "src", "worker.rs"),
    `use crate::internal::{
    Item,
    *,
};

pub fn work() {}
`,
  );
  const gitAdd = spawnSync("git", ["add", "crates/example/src/worker.rs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const result = runFixtureScript(
    root,
    `context.assertRustSourcePolicy({
  roots: ["crates"],
  productionTargetLines: 10,
  productionHardLines: 20,
  testTargetLines: 20,
  testHardLines: 30,
  moduleHardLines: 10,
});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /worker\.rs must not use a wildcard import/u);
});

test("Rust source policy governs tracked Rust outside crates by default", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "bindings", "ffi", "src"), { recursive: true });
  writeFileSync(
    join(root, "bindings", "ffi", "src", "create.rs"),
    "pub fn create() {}\n",
  );
  const gitAdd = spawnSync("git", ["add", "bindings/ffi/src/create.rs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);

  context.assertRustSourcePolicy();
});

test("Rust source policy caps production and example files at 500 lines by default", () => {
  for (const sourcePath of [
    "crates/example/src/implementation.rs",
    "crates/example/examples/issuer.rs",
  ]) {
    const root = createTrackedFixture();
    mkdirSync(join(root, sourcePath, ".."), { recursive: true });
    writeFileSync(join(root, sourcePath), `${"line\n".repeat(501)}`);
    const gitAdd = spawnSync("git", ["add", sourcePath], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const result = runFixtureScript(
      root,
      "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /501 lines, exceeding its hard limit 500/u);
  }
});

test("Rust source policy does not allow a consumer to raise hard ceilings", () => {
  const root = createTrackedFixture();
  const sourcePath = "crates/example/src/create.rs";
  mkdirSync(join(root, "crates", "example", "src"), { recursive: true });
  writeFileSync(join(root, sourcePath), "pub fn create() {}\n");
  const gitAdd = spawnSync("git", ["add", sourcePath], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);

  let result = runFixtureScript(
    root,
    `context.assertRustSourcePolicy({
  roots: ["crates"],
  productionHardLines: 501,
});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /production hard limit cannot exceed 500 lines/u);

  result = runFixtureScript(
    root,
    `context.assertRustSourcePolicy({
  roots: ["crates"],
  testHardLines: 801,
});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /separate-test hard limit cannot exceed 800 lines/u);
});

test("Rust source policy rejects uncovered source and untyped generated exclusions", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "crates", "example", "src"), { recursive: true });
  mkdirSync(join(root, "outside"), { recursive: true });
  writeFileSync(join(root, "crates", "example", "src", "create.rs"), "pub fn create() {}\n");
  writeFileSync(join(root, "outside", "create.rs"), "pub fn create() {}\n");
  const gitAdd = spawnSync("git", ["add", "crates", "outside"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);

  let result = runFixtureScript(
    root,
    'context.assertRustSourcePolicy({ roots: ["crates"] });',
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /source roots do not govern tracked source outside\/create.rs/u);

  result = runFixtureScript(
    root,
    `context.assertRustSourcePolicy({
  roots: ["crates"],
  generatedPrefixes: ["outside"],
});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must identify a gen or generated path/u);
});

test("Rust source policy allows 800 lines only in separate test files", () => {
  const root = createTrackedFixture();
  const sourcePath = "crates/example/tests/integration.rs";
  mkdirSync(join(root, sourcePath, ".."), { recursive: true });
  writeFileSync(join(root, sourcePath), "line\n".repeat(800));
  let gitAdd = spawnSync("git", ["add", sourcePath], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  let result = runFixtureScript(
    root,
    "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
  );
  assert.equal(result.status, 0, result.stderr);

  writeFileSync(join(root, sourcePath), "line\n".repeat(801));
  gitAdd = spawnSync("git", ["add", sourcePath], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  result = runFixtureScript(
    root,
    "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /801 lines, exceeding its hard limit 800/u);
});

test("Rust source policy requires test implementations to live in separate files", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "crates", "example", "src"), { recursive: true });
  writeFileSync(
    join(root, "crates", "example", "src", "implementation.rs"),
    `pub fn implementation() {}

#[cfg(test)]
mod tests {
    #[test]
    fn implementation_works() {}
}
`,
  );
  let gitAdd = spawnSync("git", ["add", "crates/example/src/implementation.rs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  let result = runFixtureScript(
    root,
    "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must keep test implementations in a separate test file/u);

  writeFileSync(
    join(root, "crates", "example", "src", "implementation.rs"),
    `const POLICY_EXAMPLE: &str = r#"#[test] use crate::internal::*; panic!(); Result<(), String>"#;

/*
#[cfg(test)]
mod commented_out_tests {
    use crate::internal::*;
    panic!("commented out");
}
*/

pub fn implementation() {}

#[cfg(test)]
mod tests;
`,
  );
  writeFileSync(
    join(root, "crates", "example", "src", "tests.rs"),
    `#[test]
fn implementation_works() {}
`,
  );
  gitAdd = spawnSync(
    "git",
    ["add", "crates/example/src/implementation.rs", "crates/example/src/tests.rs"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  result = runFixtureScript(
    root,
    "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
  );
  assert.equal(result.status, 0, result.stderr);

  writeFileSync(
    join(root, "crates", "example", "src", "implementation.rs"),
    `pub fn implementation() {}

#[cfg(test)]
#[path = "implementation_tests.rs"]
mod tests;
`,
  );
  writeFileSync(
    join(root, "crates", "example", "src", "implementation_tests.rs"),
    `#[test]
fn implementation_works_from_sibling_file() {}
`,
  );
  gitAdd = spawnSync(
    "git",
    [
      "add",
      "crates/example/src/implementation.rs",
      "crates/example/src/implementation_tests.rs",
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  result = runFixtureScript(
    root,
    "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
  );
  assert.equal(result.status, 0, result.stderr);
});

test("Rust source policy keeps lib.rs and mod.rs as thin facades", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "crates", "example", "src"), { recursive: true });
  writeFileSync(
    join(root, "crates", "example", "src", "lib.rs"),
    "pub fn create() {}\n",
  );
  let gitAdd = spawnSync("git", ["add", "crates/example/src/lib.rs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  let result = runFixtureScript(
    root,
    "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /lib\.rs must remain a declaration-and-re-export-only facade/u);

  writeFileSync(
    join(root, "crates", "example", "src", "lib.rs"),
    "pub mod create;\npub use create::create;\n",
  );
  writeFileSync(
    join(root, "crates", "example", "src", "create.rs"),
    "pub fn create() {}\n",
  );
  gitAdd = spawnSync(
    "git",
    ["add", "crates/example/src/lib.rs", "crates/example/src/create.rs"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  result = runFixtureScript(
    root,
    "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
  );
  assert.equal(result.status, 0, result.stderr);
});

test("Rust source policy rejects panic shortcuts and dynamic error surfaces", () => {
  for (const [source, expected] of [
    ["pub fn create() { panic!(\"failed\"); }\n", /forbidden production panic macro/u],
    [
      "pub fn create() -> Result<(), String> { Err(String::new()) }\n",
      /forbidden string Result error/u,
    ],
    [
      "pub enum CreateError { Invalid(String) }\n",
      /error definition CreateError contains a dynamic or string field/u,
    ],
  ]) {
    const root = createTrackedFixture();
    mkdirSync(join(root, "crates", "example", "src"), { recursive: true });
    writeFileSync(join(root, "crates", "example", "src", "create.rs"), source);
    const gitAdd = spawnSync("git", ["add", "crates/example/src/create.rs"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const result = runFixtureScript(
      root,
      "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
});

test("TypeScript source policy accepts strict, typed, separately tested code", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "tsconfig.json"),
    `${JSON.stringify(typeScriptConfiguration, null, 2)}\n`,
  );
  writeFileSync(
    join(root, "src", "create.ts"),
    `export type CreateErrorCode = "invalid-input";

export class CreateError extends Error {
  public readonly code: CreateErrorCode;

  public constructor(code: CreateErrorCode) {
    super(code);
    this.code = code;
  }
}

export const create = (input: unknown): Readonly<{ value: unknown }> => ({ value: input });
`,
  );
  writeFileSync(
    join(root, "src", "create.test.ts"),
    `test("create", () => {
  // @ts-expect-error -- malicious input must remain rejected by the type surface
  const invalid: never = "invalid";
  void invalid;
});
`,
  );
  const gitAdd = spawnSync("git", ["add", "tsconfig.json", "src"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);

  context.assertTypeScriptSourcePolicy({
    roots: ["src"],
    tsconfigPaths: ["tsconfig.json"],
    staticAnalysis: typeScriptStaticAnalysis,
    verification: verificationPolicy(["typecheck", "lint", "test"]),
  });
});

test("TypeScript source policy rejects unsafe and structurally weak production code", () => {
  const cases = [
    ["export const value: any = 1;\n", /forbidden TypeScript any/u],
    ['export * from "./internal.js";\n', /wildcard import or export/u],
    ["test(\"embedded\", () => undefined);\n", /separate test file/u],
    ["export const value = candidate!;\n", /unsafe TypeScript assertion/u],
    ["export const value = candidate as unknown;\n", /unsafe TypeScript assertion/u],
    ["export const create = () => { throw new Error(\"failed\"); };\n", /untyped TypeScript failure/u],
    ["// @ts-ignore\nexport const value = 1;\n", /forbidden TypeScript or ESLint suppression/u],
  ];
  for (const [source, expected] of cases) {
    const root = createTrackedFixture();
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(typeScriptConfiguration)}\n`);
    writeFileSync(join(root, "src", "create.ts"), source);
    const gitAdd = spawnSync("git", ["add", "tsconfig.json", "src/create.ts"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const result = runFixtureScript(
      root,
      `context.assertTypeScriptSourcePolicy(${JSON.stringify({
        roots: ["src"],
        tsconfigPaths: ["tsconfig.json"],
        staticAnalysis: typeScriptStaticAnalysis,
        verification: verificationPolicy(["typecheck", "lint", "test"]),
      })});`,
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
});

test("TypeScript source policy requires explicit strict compiler options and thin facades", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src"), { recursive: true });
  const incompleteConfiguration = structuredClone(typeScriptConfiguration);
  delete incompleteConfiguration.compilerOptions.noUncheckedIndexedAccess;
  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(incompleteConfiguration)}\n`);
  writeFileSync(join(root, "src", "index.ts"), "export const create = () => 1;\n");
  const gitAdd = spawnSync("git", ["add", "tsconfig.json", "src/index.ts"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    roots: ["src"],
    tsconfigPaths: ["tsconfig.json"],
    staticAnalysis: typeScriptStaticAnalysis,
    verification: verificationPolicy(["typecheck", "lint", "test"]),
  };
  let result = runFixtureScript(
    root,
    `context.assertTypeScriptSourcePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /noUncheckedIndexedAccess must be explicitly true/u);

  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(typeScriptConfiguration)}\n`);
  result = runFixtureScript(
    root,
    `context.assertTypeScriptSourcePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /index\.ts must remain an explicit import, export, and type-only facade/u);
});

test("Swift source policy accepts typed throws and separately located tests", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "Sources", "Identity"), { recursive: true });
  mkdirSync(join(root, "Tests", "IdentityTests"), { recursive: true });
  writeFileSync(
    join(root, "Package.swift"),
    'let strictConcurrency = "StrictConcurrency"\nlet warningsAsErrors = "warnings-as-errors"\n',
  );
  writeFileSync(
    join(root, "Sources", "Identity", "create.swift"),
    `enum CreateError: Error { case invalidInput }

func create() throws(CreateError) {}
`,
  );
  writeFileSync(
    join(root, "Tests", "IdentityTests", "CreateTests.swift"),
    "final class CreateTests: XCTestCase {}\n",
  );
  const gitAdd = spawnSync("git", ["add", "Package.swift", "Sources", "Tests"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);

  context.assertSwiftSourcePolicy({
    roots: ["Sources", "Tests"],
    configuration: {
      files: [{ path: "Package.swift", required: ["StrictConcurrency", "warnings-as-errors"] }],
    },
    verification: verificationPolicy(["format", "lint", "build", "test"]),
  });
});

test("Swift source policy rejects unsafe operations, untyped errors, and escape hatches", () => {
  const cases = [
    ["func create() { _ = try! operation() }\n", /unsafe or terminating Swift operation/u],
    ["func create(value: String?) { _ = value! }\n", /unsafe or terminating Swift operation/u],
    ["func create() throws {}\n", /typed throws or a typed Result/u],
    ["func create() { fatalError() }\n", /unsafe or terminating Swift operation/u],
    ["final class EmbeddedTests: XCTestCase {}\n", /separate test file/u],
    ["struct Value: @unchecked Sendable {}\n", /concurrency escape hatch/u],
    ["// swiftlint:disable all\nfunc create() {}\n", /SwiftLint suppression/u],
  ];
  for (const [source, expected] of cases) {
    const root = createTrackedFixture();
    mkdirSync(join(root, "Sources", "Identity"), { recursive: true });
    writeFileSync(join(root, "Package.swift"), 'let strictConcurrency = "StrictConcurrency"\n');
    writeFileSync(join(root, "Sources", "Identity", "create.swift"), source);
    const gitAdd = spawnSync("git", ["add", "Package.swift", "Sources"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const result = runFixtureScript(
      root,
      `context.assertSwiftSourcePolicy(${JSON.stringify({
        roots: ["Sources"],
        configuration: {
          files: [{ path: "Package.swift", required: ["StrictConcurrency"] }],
        },
        verification: verificationPolicy(["format", "lint", "build", "test"]),
      })});`,
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
});

test("Swift source policy accepts Boolean negation without weakening force unwrap checks", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "Sources", "Identity"), { recursive: true });
  writeFileSync(join(root, "Package.swift"), 'let strictConcurrency = "StrictConcurrency"\n');
  writeFileSync(
    join(root, "Sources", "Identity", "create.swift"),
    "func create(_ ready: Bool) -> Bool { if !ready { return false }; return true }\n",
  );
  const gitAdd = spawnSync("git", ["add", "Package.swift", "Sources"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);
  context.assertSwiftSourcePolicy({
    roots: ["Sources"],
    configuration: { files: [{ path: "Package.swift", required: ["StrictConcurrency"] }] },
    verification: verificationPolicy(["format", "lint", "build", "test"]),
  });
});

test("Swift source policy binds vendor and audited concurrency bridges to reviewed hashes", () => {
  const root = createTrackedFixture();
  const vendor = "apple/Vendor/WireGuardKit";
  const bridge = "apple/Sources/Tunnel/OwnCompletion.swift";
  mkdirSync(join(root, vendor), { recursive: true });
  mkdirSync(join(root, "apple", "Sources", "Tunnel"), { recursive: true });
  writeFileSync(join(root, "apple", "Package.swift"), "import PackageDescription\n");
  writeFileSync(join(root, "THIRD_PARTY_NOTICES.md"), "WireGuardKit is vendored.\n");
  writeFileSync(join(root, vendor, "Adapter.swift"), "func vendor() { fatalError() }\n");
  writeFileSync(join(root, bridge), "final class OwnCompletion: @unchecked Sendable {}\n");
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);
  const snapshot = [...context.snapshotDirectory(vendor)].sort(([left], [right]) => left.localeCompare(right));
  const policy = {
    roots: ["apple"],
    configuration: { files: [{ path: "apple/Package.swift", required: ["import PackageDescription"] }] },
    vendoredSources: [{
      path: vendor,
      digest: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
      noticePath: "THIRD_PARTY_NOTICES.md",
    }],
    auditedConcurrencyBridges: [{
      path: bridge,
      digest: createHash("sha256").update(readFileSync(join(root, bridge))).digest("hex"),
      tokens: ["@unchecked Sendable"],
      reason: "The completion owner serializes every access to its state under a lock.",
    }],
    verification: verificationPolicy(["format", "lint", "build", "test"]),
  };
  assert.equal(runTrackedFixtureScript(root, `context.assertSwiftSourcePolicy(${JSON.stringify(policy)});`).status, 0);
  writeFileSync(join(root, vendor, "Adapter.swift"), "func vendor() { fatalError(); print(1) }\n");
  const vendorFailure = runTrackedFixtureScript(root, `context.assertSwiftSourcePolicy(${JSON.stringify(policy)});`);
  assert.equal(vendorFailure.status, 1);
  assert.match(vendorFailure.stderr, /differs from its reviewed tree digest/u);
  writeFileSync(join(root, vendor, "Adapter.swift"), "func vendor() { fatalError() }\n");
  writeFileSync(join(root, bridge), "final class OwnCompletion: @unchecked Sendable { let value = 1 }\n");
  const bridgeFailure = runTrackedFixtureScript(root, `context.assertSwiftSourcePolicy(${JSON.stringify(policy)});`);
  assert.equal(bridgeFailure.status, 1);
  assert.match(bridgeFailure.stderr, /differs from its reviewed file digest/u);
});

test("Kotlin source policy accepts explicit API configuration and separate tests", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src", "main", "kotlin"), { recursive: true });
  mkdirSync(join(root, "src", "test", "kotlin"), { recursive: true });
  writeFileSync(
    join(root, "build.gradle.kts"),
    "explicitApi()\nallWarningsAsErrors = true\n",
  );
  writeFileSync(
    join(root, "src", "main", "kotlin", "Create.kt"),
    `sealed interface CreateOutcome
data object Created : CreateOutcome
fun create(): CreateOutcome = Created
`,
  );
  writeFileSync(
    join(root, "src", "test", "kotlin", "CreateTest.kt"),
    "@Test fun createSucceeds() {}\n",
  );
  const gitAdd = spawnSync("git", ["add", "build.gradle.kts", "src"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);

  context.assertKotlinSourcePolicy({
    roots: ["src"],
    configuration: {
      files: [
        {
          path: "build.gradle.kts",
          required: ["explicitApi()", "allWarningsAsErrors = true"],
        },
      ],
    },
    verification: verificationPolicy(["format", "static-analysis", "compile", "test"]),
  });
});

test("ReallyMe Kotlin house style requires the profile and applied ktlint pins", () => {
  const root = createTrackedFixture();
  const buildFile = "build.gradle.kts";
  const build = `plugins {
    id("org.jlleitschuh.gradle.ktlint") version "15.0.1"
}
ktlint {
    version.set("2.0.0")
}
explicitApi()
`;
  const profile = `root = true

[*.toml]
indent_size = 2

[*.{kt,kts}]
charset = utf-8
end_of_line = lf
indent_style = space
indent_size = 4
insert_final_newline = true
trim_trailing_whitespace = true
max_line_length = 120
ktlint_code_style = ktlint_official
ij_kotlin_allow_trailing_comma = true
ij_kotlin_allow_trailing_comma_on_call_site = true
ij_kotlin_packages_to_use_import_on_demand = unset
ij_kotlin_name_count_to_use_star_import = 9999
ij_kotlin_name_count_to_use_star_import_for_members = 9999
ktlint_standard_filename = disabled
ktlint_standard_function-naming = disabled
ktlint_standard_property-naming = disabled
ktlint_function_signature_rule_force_multiline_when_parameter_count_greater_or_equal_than = unset
ktlint_class_signature_rule_force_multiline_when_parameter_count_greater_or_equal_than = unset
ktlint_standard_when-entry-bracing = disabled
ktlint_standard_blank-line-between-when-conditions = disabled
`;
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "Create.kt"), "fun create(): Int = 1\n");
  writeFileSync(join(root, buildFile), build);
  writeFileSync(join(root, ".editorconfig"), profile);
  writeFileSync(join(root, "gradlew"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const add = (...paths) => {
    const result = spawnSync("git", ["add", ...paths], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  add(buildFile, ".editorconfig", "gradlew", "src");
  const policy = {
    houseStyle: { gradleBuildFiles: [buildFile] },
    configuration: { files: [{ path: buildFile, required: ["explicitApi()"] }] },
    verification: verificationPolicy(["format", "static-analysis", "compile", "test"]),
  };
  const runPolicy = (overrides = {}) => runTrackedFixtureScript(
    root,
    `context.assertKotlinSourcePolicy(${JSON.stringify({ ...policy, ...overrides })});`,
  );
  assert.equal(runPolicy().status, 0);

  for (const version of ["15.0.2", "15.0.10", "15.1.0", "15.12.34"]) {
    writeFileSync(join(root, buildFile), build.replace("15.0.1", version));
    const result = runPolicy();
    assert.equal(result.status, 0, result.stderr);
  }
  for (const version of [
    "14.99.99", "15.0.0", "16.0.0", "150.0.1", "^15.0.1", "15.+", "[15.0.1,16.0.0)",
    "15.1", "15.00.1", "15.0.01", "15.1.0-rc.1", "15.0.1+build", "15.9007199254740992.0",
  ]) {
    writeFileSync(join(root, buildFile), build.replace("15.0.1", version));
    const result = runPolicy();
    assert.equal(result.status, 1, version);
    assert.match(result.stderr, /exact plugin version satisfying \^15\.0\.1/u);
  }
  writeFileSync(join(root, buildFile), build);

  for (const changedProfile of [
    profile.replace("max_line_length = 120", "max_line_length = 140"),
    `${profile}\n[*]\nindent_size = 2\n`,
    profile.replace("indent_size = 2", "ktlint_standard_no-wildcard-imports = disabled"),
    profile.replace("root = true", "root = true\nroot = false"),
  ]) {
    writeFileSync(join(root, ".editorconfig"), changedProfile);
    const result = runPolicy();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /must end with the ReallyMe Kotlin style section/u);
  }
  writeFileSync(join(root, ".editorconfig"), profile);

  for (const [changedBuild, expected] of [
    [build.replace('"15.0.1"', '"15.0.1" apply false'), /must apply .* pins/u],
    [build.replace('"2.0.0"', '"1.8.0"'), /must apply .* pins/u],
    [build.replace('    version.set("2.0.0")', '    // version.set("2.0.0")'), /must apply .* pins/u],
    [build.replace('    version.set("2.0.0")', '    version.set("2.0.0")\n    ignoreFailures.set(true)'), /must not configure a ktlint bypass/u],
  ]) {
    writeFileSync(join(root, buildFile), changedBuild);
    const result = runPolicy();
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
  writeFileSync(join(root, buildFile), build);

  const directVerification = (command, args) => ({
    verification: [{ roles: ["format", "static-analysis", "compile", "test"], command, args }],
  });
  assert.equal(runPolicy(directVerification("./gradlew", ["--no-daemon", ":check"])).status, 0);
  const androidStyleVerification = {
    verification: [
      { roles: ["format"], command: "./gradlew", args: ["ktlintCheck"] },
      ...verificationPolicy(["static-analysis", "compile", "test"]),
    ],
  };
  assert.equal(runPolicy(androidStyleVerification).status, 0);
  for (const [command, args, expected] of [
    ["gradle", ["check"], /must invoke the repository's Gradle wrapper/u],
    ["./gradlew", ["test"], /must run check/u],
    ["./gradlew", ["-p", "check"], /must run check/u],
    ["./gradlew", ["check", "--dry-run"], /must execute its tasks/u],
    ["./gradlew", ["check", "--task-graph"], /must execute its tasks/u],
    ["./gradlew", ["-qm", "check"], /must execute its tasks/u],
    ["./gradlew", ["check", "-xktlintCheck"], /must execute its tasks/u],
    ["./gradlew", ["check", "--exclude-task=ktlintCheck"], /must execute its tasks/u],
    ["./gradlew", ["check", "--tests", "example.*"], /must run the complete test suite/u],
    ["./gradlew", [":sdk:ktlintFormat", "check"], /must leave Kotlin sources untouched/u],
  ]) {
    const result = runPolicy(directVerification(command, args));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expected);
  }

  const kotlinSource = join(root, "src", "Create.kt");
  const normalSource = readFileSync(kotlinSource, "utf8");
  writeFileSync(kotlinSource, '@file:kotlin.Suppress("ktlint")\n' + normalSource);
  const sourceSuppression = runPolicy();
  assert.equal(sourceSuppression.status, 1);
  assert.match(sourceSuppression.stderr, /forbidden Kotlin suppression/u);
  writeFileSync(kotlinSource, normalSource);

  const supportScript = join(root, "support.gradle.kts");
  writeFileSync(supportScript, '@file:Suppress("ktlint:standard:filename")\n');
  add("support.gradle.kts");
  const scriptSuppression = runPolicy();
  assert.equal(scriptSuppression.status, 1);
  assert.match(scriptSuppression.stderr, /forbidden ktlint suppression/u);
  writeFileSync(supportScript, '// @file:Suppress("ktlint:standard:filename")\n');
  assert.equal(runPolicy().status, 0);

  mkdirSync(join(root, "nested", "src"), { recursive: true });
  const nestedBuild = "nested/build.gradle.kts";
  writeFileSync(join(root, nestedBuild), build);
  writeFileSync(join(root, "nested", "src", "More.kt"), "fun more(): Int = 2\n");
  add("nested");
  const uncovered = runPolicy();
  assert.equal(uncovered.status, 1);
  assert.match(uncovered.stderr, /outside the declared Kotlin house-style Gradle projects/u);
  const allBuilds = { houseStyle: { gradleBuildFiles: [buildFile, nestedBuild] } };
  assert.equal(runPolicy(allBuilds).status, 0);

  writeFileSync(join(root, "src", ".editorconfig"), "[*.kt]\nindent_size = 2\n");
  add("src/.editorconfig");
  const result = runPolicy(allBuilds);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /can override ReallyMe Kotlin house style/u);
});

test("Kotlin source policy permits a typed exception subclass but rejects direct generic construction", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src", "main", "kotlin"), { recursive: true });
  writeFileSync(join(root, "build.gradle.kts"), "explicitApi()\n");
  const sourcePath = join(root, "src", "main", "kotlin", "DomainError.kt");
  writeFileSync(sourcePath, "enum class Reason { INVALID }\nclass DomainError(val reason: Reason) : RuntimeException()\n");
  const gitAdd = spawnSync("git", ["add", "build.gradle.kts", "src"], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    roots: ["src"],
    configuration: { files: [{ path: "build.gradle.kts", required: ["explicitApi()"] }] },
    verification: verificationPolicy(["format", "static-analysis", "compile", "test"]),
  };
  assert.equal(runTrackedFixtureScript(root, `context.assertKotlinSourcePolicy(${JSON.stringify(policy)});`).status, 0);
  writeFileSync(sourcePath, "fun fail(): Nothing = throw RuntimeException()\n");
  const rejected = runTrackedFixtureScript(root, `context.assertKotlinSourcePolicy(${JSON.stringify(policy)});`);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /forbidden generic Kotlin error/u);
});

test("Kotlin source policy rejects unsafe operations and weak boundaries", () => {
  const cases = [
    ["fun create(value: String?) = value!!\n", /unsafe or terminating Kotlin operation/u],
    ["fun create(): Nothing = error(\"failed\")\n", /unsafe or terminating Kotlin operation/u],
    ["fun create(value: Any) = value as String\n", /unsafe Kotlin cast/u],
    ["fun create(): Nothing = throw RuntimeException()\n", /generic Kotlin error/u],
    ["@Suppress(\"UNCHECKED_CAST\")\nfun create() {}\n", /Kotlin suppression/u],
    ["import example.internal.*\nfun create() {}\n", /wildcard Kotlin import/u],
    ["lateinit var value: String\n", /Kotlin lateinit state/u],
    ["@Test fun embeddedTest() {}\n", /separate test file/u],
  ];
  for (const [source, expected] of cases) {
    const root = createTrackedFixture();
    mkdirSync(join(root, "src", "main", "kotlin"), { recursive: true });
    writeFileSync(join(root, "build.gradle.kts"), "explicitApi()\n");
    writeFileSync(join(root, "src", "main", "kotlin", "Create.kt"), source);
    const gitAdd = spawnSync("git", ["add", "build.gradle.kts", "src"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const result = runFixtureScript(
      root,
      `context.assertKotlinSourcePolicy(${JSON.stringify({
        roots: ["src"],
        configuration: {
          files: [{ path: "build.gradle.kts", required: ["explicitApi()"] }],
        },
        verification: verificationPolicy(["format", "static-analysis", "compile", "test"]),
      })});`,
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
});

test("language verification policies require every native-tooling role", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(typeScriptConfiguration)}\n`);
  writeFileSync(join(root, "src", "create.ts"), "export type Created = Readonly<{}>;\n");
  const gitAdd = spawnSync("git", ["add", "tsconfig.json", "src/create.ts"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const result = runFixtureScript(
    root,
    `context.assertTypeScriptSourcePolicy(${JSON.stringify({
      roots: ["src"],
      tsconfigPaths: ["tsconfig.json"],
      staticAnalysis: typeScriptStaticAnalysis,
      verification: verificationPolicy(["typecheck", "lint"]),
    })});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing the test role/u);
});

test("cross-language source limits preserve the 500 and 800 line ceilings", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(typeScriptConfiguration)}\n`);
  writeFileSync(join(root, "src", "create.ts"), "type Value = number;\n".repeat(501));
  writeFileSync(join(root, "src", "create.test.ts"), "type Value = number;\n".repeat(800));
  const gitAdd = spawnSync("git", ["add", "tsconfig.json", "src"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    roots: ["src"],
    tsconfigPaths: ["tsconfig.json"],
    staticAnalysis: typeScriptStaticAnalysis,
    verification: verificationPolicy(["typecheck", "lint", "test"]),
  };
  let result = runFixtureScript(
    root,
    `context.assertTypeScriptSourcePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /create\.ts has 501 lines, exceeding its hard limit 500/u);

  writeFileSync(join(root, "src", "create.ts"), "export type Value = number;\n");
  writeFileSync(join(root, "src", "create.test.ts"), "type Value = number;\n".repeat(801));
  result = runFixtureScript(
    root,
    `context.assertTypeScriptSourcePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /create\.test\.ts has 801 lines, exceeding its hard limit 800/u);
});

test("cross-language source policies cannot raise the contract ceilings", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(typeScriptConfiguration)}\n`);
  writeFileSync(join(root, "src", "create.ts"), "export type Value = number;\n");
  const gitAdd = spawnSync("git", ["add", "tsconfig.json", "src"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    roots: ["src"],
    productionHardLines: 501,
    tsconfigPaths: ["tsconfig.json"],
    staticAnalysis: typeScriptStaticAnalysis,
    verification: verificationPolicy(["typecheck", "lint", "test"]),
  };

  const result = runFixtureScript(
    root,
    `context.assertTypeScriptSourcePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /production hard limit cannot exceed 500 lines/u);
});

test("cross-language baselines shrink and generated source stays explicitly excluded", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src", "generated"), { recursive: true });
  mkdirSync(join(root, "scripts", "policy"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(typeScriptConfiguration)}\n`);
  writeFileSync(join(root, "src", "legacy.ts"), "type Value = number;\n".repeat(6));
  writeFileSync(
    join(root, "src", "generated", "unsafe.ts"),
    "export const value: any = 1;\n".repeat(1_000),
  );
  writeFileSync(
    join(root, "scripts", "policy", "typescript-size-baseline.tsv"),
    "src/legacy.ts\t6\n",
  );
  const gitAdd = spawnSync("git", ["add", "tsconfig.json", "src", "scripts/policy"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    roots: ["src"],
    generatedPrefixes: ["src/generated"],
    baselinePath: "scripts/policy/typescript-size-baseline.tsv",
    productionTargetLines: 5,
    productionHardLines: 10,
    testTargetLines: 8,
    testHardLines: 12,
    facadeHardLines: 10,
    tsconfigPaths: ["tsconfig.json"],
    staticAnalysis: typeScriptStaticAnalysis,
    verification: verificationPolicy(["typecheck", "lint", "test"]),
  };
  const context = createContext(root);
  context.assertTypeScriptSourcePolicy(policy);

  writeFileSync(join(root, "src", "legacy.ts"), "type Value = number;\n".repeat(7));
  const result = runFixtureScript(
    root,
    `context.assertTypeScriptSourcePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /legacy\.ts grew from its baseline 6 to 7 lines/u);
});

test("Swift and Kotlin facade policies reject substantive configured entrypoints", () => {
  const cases = [
    {
      language: "Swift",
      configurationPath: "Package.swift",
      configurationText: 'let strictConcurrency = "StrictConcurrency"\n',
      sourcePath: "Sources/Identity/Exports.swift",
      source: "public func create() {}\n",
      body: (verification) => `context.assertSwiftSourcePolicy({
  roots: ["Sources"],
  facadeFiles: ["Sources/Identity/Exports.swift"],
  configuration: { files: [{ path: "Package.swift", required: ["StrictConcurrency"] }] },
  verification: ${JSON.stringify(verification)},
});`,
      expected: /declaration-and-re-export-only Swift facade/u,
      roles: ["format", "lint", "build", "test"],
    },
    {
      language: "Kotlin",
      configurationPath: "build.gradle.kts",
      configurationText: "explicitApi()\n",
      sourcePath: "src/main/kotlin/Identity.kt",
      source: "public fun create() = Unit\n",
      body: (verification) => `context.assertKotlinSourcePolicy({
  roots: ["src"],
  facadeFiles: ["src/main/kotlin/Identity.kt"],
  configuration: { files: [{ path: "build.gradle.kts", required: ["explicitApi()"] }] },
  verification: ${JSON.stringify(verification)},
});`,
      expected: /declaration-and-re-export-only Kotlin facade/u,
      roles: ["format", "static-analysis", "compile", "test"],
    },
  ];
  for (const entry of cases) {
    const root = createTrackedFixture();
    mkdirSync(join(root, entry.sourcePath, ".."), { recursive: true });
    writeFileSync(join(root, entry.configurationPath), entry.configurationText);
    writeFileSync(join(root, entry.sourcePath), entry.source);
    const gitAdd = spawnSync("git", ["add", entry.configurationPath, entry.sourcePath], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const result = runFixtureScript(
      root,
      entry.body(verificationPolicy(entry.roles)),
    );

    assert.equal(result.status, 1, entry.language);
    assert.match(result.stderr, entry.expected);
  }
});

test("language source policies ignore forbidden tokens inside string literals", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "typescript"), { recursive: true });
  mkdirSync(join(root, "swift"), { recursive: true });
  mkdirSync(join(root, "kotlin"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(typeScriptConfiguration)}\n`);
  writeFileSync(
    join(root, "typescript", "create.ts"),
    'export const marker = "// @ts-ignore any throw new Error";\n',
  );
  writeFileSync(join(root, "Package.swift"), 'let strictConcurrency = "StrictConcurrency"\n');
  writeFileSync(
    join(root, "swift", "create.swift"),
    'let marker = "// swiftlint:disable all try! fatalError()"\n',
  );
  writeFileSync(join(root, "build.gradle.kts"), "explicitApi()\n");
  writeFileSync(
    join(root, "kotlin", "Create.kt"),
    'val marker = "@Suppress !! error() RuntimeException()"\n',
  );
  const gitAdd = spawnSync(
    "git",
    ["add", "tsconfig.json", "Package.swift", "build.gradle.kts", "typescript", "swift", "kotlin"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);

  context.assertTypeScriptSourcePolicy({
    roots: ["typescript"],
    tsconfigPaths: ["tsconfig.json"],
    staticAnalysis: typeScriptStaticAnalysis,
    verification: verificationPolicy(["typecheck", "lint", "test"]),
  });
  context.assertSwiftSourcePolicy({
    roots: ["swift"],
    configuration: {
      files: [{ path: "Package.swift", required: ["StrictConcurrency"] }],
    },
    verification: verificationPolicy(["format", "lint", "build", "test"]),
  });
  context.assertKotlinSourcePolicy({
    roots: ["kotlin"],
    configuration: {
      files: [{ path: "build.gradle.kts", required: ["explicitApi()"] }],
    },
    verification: verificationPolicy(["format", "static-analysis", "compile", "test"]),
  });
});

test("protobuf contract accepts sparse stable identifiers and rejects reserved reuse", () => {
  const root = createFixture();
  const context = createContext(root);
  writeFileSync(
    join(root, "contract.proto"),
    `syntax = "proto3";
enum SignatureAlgorithm {
  SIGNATURE_ALGORITHM_UNSPECIFIED = 0;
  reserved 1 to 99;
  reserved "SIGNATURE_ALGORITHM_RETIRED";
  SIGNATURE_ALGORITHM_ED25519 = 100;
  SIGNATURE_ALGORITHM_ML_DSA_44 = 1000;
}
message Request {
  reserved 2;
  reserved "retired";
  bytes payload = 1;
  bytes context = 100;
}
`,
  );

  context.assertProtoContract("contract.proto");

  writeFileSync(
    join(root, "contract.proto"),
    `syntax = "proto3";
enum SignatureAlgorithm {
  SIGNATURE_ALGORITHM_UNSPECIFIED = 0;
  reserved 100;
  SIGNATURE_ALGORITHM_ED25519 = 100;
}
`,
  );
  const result = runFixtureScript(
    root,
    'context.assertProtoContract("contract.proto");',
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /reuses reserved number 100/u);
});

test("ReallyMe operation boundary contract requires generated response outcomes", () => {
  const root = createFixture();
  const context = createContext(root);
  writeFileSync(
    join(root, "contract.proto"),
    `syntax = "proto3";
message OperationRequest {
  oneof operation {
    SignRequest sign = 1;
  }
}
message OperationResult {
  oneof result {
    SignResult sign = 1;
  }
}
message OperationResponse {
  oneof outcome {
    OperationResult result = 1;
    CodecError error = 2;
  }
}
service OperationService {
  rpc Process(OperationRequest) returns (OperationResponse);
}
message CodecError {
  uint32 reason = 1;
}
message SignRequest {
  bytes payload = 1;
}
message SignResult {
  bytes signature = 1;
}
`,
  );
  writeFileSync(
    join(root, "README.md"),
    `This crate defines messages only; it intentionally declares no protobuf service.
JSON is a generated ProtoJSON request convenience. Results remain one fully discriminated operation response.
`,
  );
  writeFileSync(
    join(root, "buf.gen.yaml"),
    `version: v2
plugins:
  - local: protoc-gen-reallyme-buffa
    out: generated
    opt: [views=true,json=true]
  - local: protoc-gen-reallyme-buffa-packaging
    out: generated
`,
  );
  writeFileSync(
    join(root, "Cargo.toml"),
    '[features]\ngenerated = ["buffa/json", "zeroize"]\n',
  );
  writeFileSync(
    join(root, "wire.rs"),
    `use zeroize::Zeroizing;
type Output = Zeroizing<Vec<u8>>;
fn check(_: OperationRequest, _: OperationResponse) {
    let _ = DecodeOptions::new();
}
pub fn process_operation_response() {}
pub fn process_operation_response_json() {}
fn codec_error() {}
`,
  );
  writeFileSync(
    join(root, "swift.swift"),
    `private let operationResponseType = "OperationResponse"
private let zeroizingOutput = "ZEROIZING_OUTPUT"
public func processOperation(_ request: [UInt8]) {}
public func processOperationJson(_ requestJson: [UInt8]) {}
`,
  );

  context.assertReallyMeOperationBoundaryContract({
    protoPath: "contract.proto",
    operationRequest: "OperationRequest",
    operationResponse: "OperationResponse",
    operationResult: "OperationResult",
    protoReadme: "README.md",
    protoCargo: "Cargo.toml",
    wirePath: "wire.rs",
    codecPath: "wire.rs",
    binaryResponseNeedle: "codec_error",
    forbiddenCodecNeedles: ["CodecProtoResultEnvelope"],
    sdkAdapters: [
      {
        path: "swift.swift",
        processOperationNeedle: "public func processOperation(_ request: [UInt8])",
        processOperationJsonNeedle:
          "public func processOperationJson(_ requestJson: [UInt8])",
        requiredNeedles: ['private let zeroizingOutput = "ZEROIZING_OUTPUT"'],
      },
    ],
  });

  const serviceRejected = runFixtureScript(
    root,
    `context.assertReallyMeOperationBoundaryContract({
  protoPath: "contract.proto",
  operationRequest: "OperationRequest",
  operationResponse: "OperationResponse",
  operationResult: "OperationResult",
  protoReadme: "README.md",
  protoCargo: "Cargo.toml",
  wirePath: "wire.rs",
  allowServices: false,
});`,
  );
  assert.equal(serviceRejected.status, 1);
  assert.match(serviceRejected.stderr, /must define messages only and no protobuf service/u);

  writeFileSync(
    join(root, "contract.proto"),
    `syntax = "proto3";
message OperationRequest {
  oneof operation {
    SignRequest sign = 1;
  }
}
message OperationResult {
  oneof result {
    SignResult sign = 1;
  }
}
message OperationResponse {
  OperationResult result = 1;
}
message CodecError {
  uint32 reason = 1;
}
message SignRequest {
  bytes payload = 1;
}
message SignResult {
  bytes signature = 1;
}
`,
  );
  const result = runFixtureScript(
    root,
    `context.assertReallyMeOperationBoundaryContract({
  protoPath: "contract.proto",
  operationRequest: "OperationRequest",
  operationResponse: "OperationResponse",
  operationResult: "OperationResult",
  protoReadme: "README.md",
  protoCargo: "Cargo.toml",
  wirePath: "wire.rs",
});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /OperationResponse must contain a generated result\/error outcome oneof/u);
});

test("granular provider boundary requires correlated typed turns and retired-path removal", () => {
  const root = createFixture();
  const context = createContext(root);
  writeFileSync(
    join(root, "provider.proto"),
    `syntax = "proto3";
enum IdentityProtocolVersion {
  IDENTITY_PROTOCOL_VERSION_UNSPECIFIED = 0;
  IDENTITY_PROTOCOL_VERSION_V1 = 1;
}
enum IdentityProviderCapability {
  IDENTITY_PROVIDER_CAPABILITY_UNSPECIFIED = 0;
  IDENTITY_PROVIDER_CAPABILITY_RESOLVE = 1;
}
enum IdentityProviderErrorReason {
  IDENTITY_PROVIDER_ERROR_REASON_UNSPECIFIED = 0;
  IDENTITY_PROVIDER_ERROR_REASON_REJECTED = 1;
}
message IdentityProviderDescriptor {
  IdentityProtocolVersion protocol_version = 1;
  repeated IdentityProviderCapability capabilities = 2;
  uint32 max_response_bytes = 3;
}
message IdentityProviderRequest {
  uint64 executor_id = 1;
  uint64 sequence = 2;
  oneof operation {
    ResolveRequest resolve = 10;
  }
}
message IdentityProviderResult {
  oneof result {
    ResolveResult resolve = 10;
  }
}
message IdentityProviderError {
  IdentityProviderErrorReason reason = 1;
}
message IdentityProviderResponse {
  uint64 executor_id = 1;
  uint64 sequence = 2;
  oneof outcome {
    IdentityProviderResult result = 3;
    IdentityProviderError error = 4;
  }
}
message ResolveRequest { string did = 1; }
message ResolveResult { bytes document = 1; }
`,
  );
  writeFileSync(
    join(root, "codec.rs"),
    "decode_provider_response validate_result unknown_fields\n",
  );
  writeFileSync(
    join(root, "runtime.rs"),
    "ProviderTransport response.executor_id != executor_id response.sequence != sequence\n",
  );
  writeFileSync(
    join(root, "adapter.ts"),
    "IdentityProviderRequest IdentityProviderResponse 2_097_152\n",
  );

  const policy = {
    protoPath: "provider.proto",
    codecPath: "codec.rs",
    runtimePath: "runtime.rs",
    requiredCodecNeedles: ["decode_provider_response", "validate_result", "unknown_fields"],
    requiredRuntimeNeedles: [
      "ProviderTransport",
      "response.executor_id != executor_id",
      "response.sequence != sequence",
    ],
    operations: [
      {
        fieldName: "resolve",
        requestType: "ResolveRequest",
        resultType: "ResolveResult",
        number: 10,
      },
    ],
    adapters: [
      {
        path: "adapter.ts",
        requiredNeedles: [
          "IdentityProviderRequest",
          "IdentityProviderResponse",
          "2_097_152",
        ],
        forbiddenNeedles: ["WholeOperationProvider"],
      },
    ],
    retiredPaths: ["deprecated-provider"],
  };
  context.assertGranularProviderBoundary(policy);

  mkdirSync(join(root, "deprecated-provider"));
  writeFileSync(join(root, "deprecated-provider", "tracker.yaml"), "strict: false\n");
  const retiredResult = runFixtureScript(
    root,
    `context.assertPathsAbsent(["deprecated-provider"]);`,
  );
  assert.equal(retiredResult.status, 1);
  assert.match(retiredResult.stderr, /deprecated-provider must not exist/u);
  rmSync(join(root, "deprecated-provider"), { recursive: true });

  symlinkSync("missing-retired-target", join(root, "deprecated-provider"));
  const brokenSymlinkResult = runFixtureScript(
    root,
    `context.assertPathsAbsent(["deprecated-provider"]);`,
  );
  assert.equal(brokenSymlinkResult.status, 1);
  assert.match(brokenSymlinkResult.stderr, /deprecated-provider must not exist/u);
  rmSync(join(root, "deprecated-provider"));

  const validProviderProto = readFileSync(join(root, "provider.proto"), "utf8");
  writeFileSync(
    join(root, "provider.proto"),
    validProviderProto.replace(
      "    ResolveRequest resolve = 10;",
      "    ResolveRequest resolve = 10;\n    ResolveRequest wallet = 11;",
    ),
  );
  const contaminatedOperationResult = runFixtureScript(
    root,
    `context.assertGranularProviderBoundary(${JSON.stringify(policy)});`,
  );
  assert.equal(contaminatedOperationResult.status, 1);
  assert.match(
    contaminatedOperationResult.stderr,
    /IdentityProviderRequest must define correlated granular operations/u,
  );

  writeFileSync(
    join(root, "provider.proto"),
    validProviderProto.replace(
      "  uint32 max_response_bytes = 3;",
      "  uint32 max_response_bytes = 3;\n  string provider_endpoint = 4;",
    ),
  );
  const descriptorExpansionResult = runFixtureScript(
    root,
    `context.assertGranularProviderBoundary(${JSON.stringify(policy)});`,
  );
  assert.equal(descriptorExpansionResult.status, 1);
  assert.match(
    descriptorExpansionResult.stderr,
    /must define version, capabilities, and response bound/u,
  );

  writeFileSync(
    join(root, "provider.proto"),
    validProviderProto.replace(
      "  uint32 max_response_bytes = 3;",
      "  uint32 max_response_bytes = 3;\n  map<string, string> provider_metadata = 4;",
    ),
  );
  const descriptorMapExpansionResult = runFixtureScript(
    root,
    `context.assertGranularProviderBoundary(${JSON.stringify(policy)});`,
  );
  assert.equal(descriptorMapExpansionResult.status, 1);
  assert.match(
    descriptorMapExpansionResult.stderr,
    /must define version, capabilities, and response bound/u,
  );

  writeFileSync(
    join(root, "provider.proto"),
    validProviderProto.replace(
      "  IdentityProtocolVersion protocol_version = 1;",
      "  bytes protocol_version = 1;",
    ),
  );
  const descriptorTypeResult = runFixtureScript(
    root,
    `context.assertGranularProviderBoundary(${JSON.stringify(policy)});`,
  );
  assert.equal(descriptorTypeResult.status, 1);
  assert.match(
    descriptorTypeResult.stderr,
    /must define version, capabilities, and response bound/u,
  );

  writeFileSync(
    join(root, "provider.proto"),
    validProviderProto.replace(
      "    IdentityProviderError error = 4;",
      "    IdentityProviderError error = 4;\n    bytes untyped = 5;",
    ),
  );
  const outcomeExpansionResult = runFixtureScript(
    root,
    `context.assertGranularProviderBoundary(${JSON.stringify(policy)});`,
  );
  assert.equal(outcomeExpansionResult.status, 1);
  assert.match(
    outcomeExpansionResult.stderr,
    /IdentityProviderResponse must echo correlation/u,
  );

  const duplicateOperationPolicy = {
    ...policy,
    operations: [...policy.operations, { ...policy.operations[0] }],
  };
  const duplicateOperationResult = runFixtureScript(
    root,
    `context.assertGranularProviderBoundary(${JSON.stringify(duplicateOperationPolicy)});`,
  );
  assert.equal(duplicateOperationResult.status, 1);
  assert.match(duplicateOperationResult.stderr, /operation field resolve is duplicated/u);

  writeFileSync(
    join(root, "provider.proto"),
    validProviderProto.replace(
      "  uint64 sequence = 2;\n  oneof outcome",
      "  oneof outcome",
    ),
  );
  policy.retiredPaths = [];
  const correlationResult = runFixtureScript(
    root,
    `context.assertGranularProviderBoundary(${JSON.stringify(policy)});`,
  );
  assert.equal(correlationResult.status, 1);
  assert.match(
    correlationResult.stderr,
    /IdentityProviderResponse must echo correlation/u,
  );
});

// Keep the fixture focused on the declarations emitted by native Buffa that
// the policy consumes. The fixture does not need a Rust toolchain to run.
const nativeBuffaMessage = (name, protoName, fields) =>
  `// @generated by reallyme-buffa-codegen 0.1.4. DO NOT EDIT.
pub struct ${name} {
${fields.map((field) => `    pub ${field}: crate::guarded::SecretBytes,`).join("\n")}
}
impl ::core::fmt::Debug for ${name} {
    fn fmt(&self, f: &mut ::core::fmt::Formatter<'_>) -> ::core::fmt::Result {
        f.debug_struct("${name}")
${fields.map((field) => `            .field("${field}", &::core::format_args!("[REDACTED]"))`).join("\n")}
            .finish()
    }
}
impl ::buffa::sensitive::Zeroize for ${name} {
    fn zeroize(&mut self) {
${fields.map((field) => `        ::buffa::sensitive::Zeroize::zeroize(&mut self.${field});`).join("\n")}
    }
}
impl ::buffa::sensitive::ZeroizeOnDrop for ${name} {}
impl ::core::ops::Drop for ${name} {
    fn drop(&mut self) {
        ::buffa::sensitive::Zeroize::zeroize(self);
    }
}
impl ::buffa::MessageName for ${name} {
    const FULL_NAME: &'static str = "${protoName}";
}
impl<'de> ::serde::Deserialize<'de> for ${name} {
    fn deserialize<__D: ::serde::Deserializer<'de>>(d: __D) -> ::core::result::Result<Self, __D::Error> {
        Err(<__D::Error as ::serde::de::Error>::custom(::buffa::sensitive::JsonErrorReason::UnknownField))
    }
}
`;

test("native Buffa protects classified fields without a rewrite script", (t) => {
  const root = createFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = `version: v2
plugins:
  - local: protoc-gen-reallyme-buffa
    opt:
      - views=true
      - json=true
      - zeroize_in=example.v1.Request.
      - unknown_fields=false
      - deny_unknown_json_fields=true
      - borrowed_views_only_in=.example.v1.Request
      - bytes_type_custom_in=.example.v1.Request=crate::guarded::SecretBytes
      - string_type_custom_in=.example.v1.Request=crate::guarded::SecretString
      - json_policy_type=crate::guarded::SecretBytes
      - json_policy_type=crate::guarded::SecretString
  - local: protoc-gen-reallyme-buffa-packaging
`;
  const schema = `syntax = "proto3";
package example.v1;
  message Request { bytes value = 1; optional string label = 2 [json_name = 'label]alias'];
    repeated bytes chunks = 3;
    oneof detail { string text = 4; uint32 number = 5; }
  }
message Response { string label = 1; }
`;
  const rust = nativeBuffaMessage("RustRequest", "example.v1.Request", ["value", "label", "chunks", "detail"]);
  const policy = {
    protoSchema: "schema.proto",
    generatedRust: "native.rs",
    buffaVersion: "0.1.4",
    scalarFieldClassifications: [
      { message: "Request", field: "value", kind: "bytes", sensitivity: "sensitive" },
      { message: "Request", field: "label", kind: "string", sensitivity: "sensitive" },
      { message: "Request", field: "chunks", kind: "bytes", sensitivity: "sensitive" },
      { message: "Request", field: "text", kind: "string", sensitivity: "sensitive" },
      { message: "Response", field: "label", kind: "string", sensitivity: "public" },
    ],
  };
  const cases = [
    ["buf.gen.yaml", config, [
      [config.replace("zeroize_in=example.v1.Request.", "zeroize_in=.example.v1.RequestOther"), /must enable native zeroization/u],
      [config.replace("unknown_fields=false", "unknown_fields=true"), /must disable binary unknown-field storage/u],
      [config.replace("unknown_fields=false", "unknown_fields=false,unknown_fields_in=.example.v1"), /must disable binary unknown-field storage/u],
      [config.replace("deny_unknown_json_fields=true", "deny_unknown_json_fields=false"), /must reject unknown ProtoJSON fields/u],
      [config.replace("borrowed_views_only_in=.example.v1.Request", "borrowed_views_only_in=.example.v1.Response"), /must use borrowed-only Buffa views/u],
      [config.replace("views=true", "views=true,skip_debug=.example.v1"), /must keep native Debug redaction/u],
      [config.replace("bytes_type_custom_in=.example.v1.Request=", "bytes_type_custom_in=.example.v1.RequestOther="), /must configure a guarded bytes owner/u],
      [config.replace("json_policy_type=crate::guarded::SecretString", "json_policy_type=crate::guarded::SecretString, string_type_custom_in=.example.v1.Request.text=crate::AnotherString"), /json_policy_type.*Request\.text/u],
    ]],
    ["schema.proto", schema, [
      [schema.replace("string label = 1;", "string label = 1; bytes addition = 2;"), /unclassified protobuf scalar field Response\.addition:bytes/u],
      [schema.replace("bytes value = 1;", "bytes rawValue = 1;"), /unclassified protobuf scalar field Request\.rawValue:bytes/u],
      [schema.replace("optional string label", "optional bytes label"), /unclassified protobuf scalar field Request\.label:bytes/u],
      [schema.replace("bytes value = 1;", ""), /classification is stale for Request\.value:bytes/u],
      [schema.replace("bytes value = 1;", "bytes value = 1; message Inner { bytes value = 1; }"), /unclassified protobuf scalar field Request\.Inner\.value:bytes/u],
      [schema.replace("bytes value = 1;", "map<string, int32> value = 1;"), /unclassified protobuf scalar field Request\.value\.key:string/u],
    ]],
    ["native.rs", rust, [
      [rust.replace("0.1.4", "0.1.1"), /must identify the pinned native Buffa generator/u],
      [rust + "\nfn __reallyme_wipe() {}\n", /contains a legacy hardening shim/u],
      [rust.replace("::buffa::sensitive::Zeroize::zeroize(self);", ""), /missing native Buffa zeroization/u],
      [rust.replace('::core::format_args!("[REDACTED]")', "self.value"), /missing native Buffa Debug redaction/u],
      [rust.replace("pub value:", "pub __buffa_unknown_fields:"), /without binary unknown-field storage/u],
      [rust.replace("JsonErrorReason::UnknownField", "JsonErrorReason::Other"), /must reject unknown ProtoJSON fields/u],
    ]],
  ];
  const check = (configuration = policy) => runFixtureScript(
    root, `context.assertGeneratedProtoHardeningPolicy(${JSON.stringify(configuration)});`,
  );
  for (const [path, original] of cases) {
    writeFileSync(join(root, path), original);
  }
  createContext(root).assertGeneratedProtoHardeningPolicy(policy);
  for (const [path, original, mutations] of cases) {
    for (const [changed, diagnostic] of mutations) {
      assert.notEqual(changed, original);
      writeFileSync(join(root, path), changed);
      const rejected = check();
      assert.equal(rejected.status, 1, rejected.stderr);
      assert.match(rejected.stderr, diagnostic);
    }
    writeFileSync(join(root, path), original);
  }
  const duplicate = check({
    ...policy,
    scalarFieldClassifications: [...policy.scalarFieldClassifications, policy.scalarFieldClassifications[0]],
  });
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /classification is duplicated/u);
  const legacy = check({ ...policy, hardeningScript: "scripts/harden.mjs" });
  assert.equal(legacy.status, 1);
  assert.match(legacy.stderr, /remove legacy hardening script settings/u);
});

test("ReallyMe protobuf release policy defaults to the external runner", () => {
  const root = createFixture();
  const context = createContext(root);
  mkdirSync(join(root, "generated"), { recursive: true });
  mkdirSync(join(root, "crates/proto/src"), { recursive: true });
  const manifest = `[workspace]
members = ["crates/proto"]
resolver = "3"

[workspace.dependencies]
buffa = { package = "reallyme-buffa", version = "=0.1.4", features = ["json", "zeroize"] }
`;
  writeFileSync(join(root, "Cargo.toml"), manifest);
  const protoManifest = `[package]
name = "example-proto"
version = "0.1.0"
edition = "2024"

[dependencies]
buffa = { workspace = true }
`;
  const protoManifestPath = join(root, "crates/proto/Cargo.toml");
  writeFileSync(protoManifestPath, protoManifest);
  writeFileSync(join(root, "crates/proto/src/lib.rs"), "");
  const bufConfig = `version: v2
plugins:
  - local: 'protoc-gen-reallyme-buffa' # message generator
    out: generated
    opt:
      - views=true
      - json=true
      - unknown_fields=false
      - zeroize_in=.example.v1.SensitiveBytes
      - deny_unknown_json_fields_in=.example.v1.SensitiveBytes
      - bytes_type_custom_in=.example.v1.SensitiveBytes=crate::guarded::SecretBytes
      - json_policy_type=crate::guarded::SecretBytes
      - borrowed_views_only_in=.example.v1.SensitiveBytes
  - local: protoc-gen-reallyme-buffa-packaging
    out: generated
`;
  writeFileSync(join(root, "buf.gen.yaml"), bufConfig);
  writeFileSync(
    join(root, "schema.proto"),
    `syntax = "proto3";
package example.v1;
message SensitiveBytes {
  bytes value = 1;
}
`,
  );
  const generatedPath = join(root, "generated", "example.v1.schema.rs");
  const generatedRust = nativeBuffaMessage("SensitiveBytes", "example.v1.SensitiveBytes", ["value"]);
  writeFileSync(generatedPath, generatedRust);
  writeFileSync(
    join(root, ".github", "workflows", "protobuf-ci.yml"),
    `name: Protobuf
on:
  pull_request:
    paths:
      - scripts/check_release_readiness.mjs
env:
  BUF_VERSION: 1.72.0
  BUFFA_VERSION: 0.1.4
jobs:
  check:
    steps:
      - name: Install buf
        uses: bufbuild/buf-action@${fullSha}
      - name: Install pinned Buffa generators
        run: |
          cargo install reallyme-protoc-gen-buffa --version "=$BUFFA_VERSION" --locked
          cargo install reallyme-protoc-gen-buffa-packaging --version "=$BUFFA_VERSION" --locked
      - name: Lint protobuf schema
        run: buf lint
      - name: Regenerate protobuf artifacts
        run: buf generate
      - name: Check release readiness generated freshness
        run: node .release-readiness/scripts/run-consumer-check.mjs --generated-freshness
`,
  );

  const policy = {
    installBufAction: "bufbuild/buf-action",
    generatedFreshness: {
      generatedPaths: ["generated"],
      commands: [["node", ["--version"]]],
    },
    hardeningPolicy: {
      protoSchema: "schema.proto",
      generatedRust: "generated/example.v1.schema.rs",
      scalarFieldClassifications: [
        {
          message: "SensitiveBytes",
          field: "value",
          kind: "bytes",
          sensitivity: "sensitive",
        },
      ],
    },
  };
  context.assertReallyMeProtobufReleasePolicy(policy);

  const check = (configured = policy, env = process.env) => runFixtureScript(
    root, `context.assertReallyMeProtobufReleasePolicy(${JSON.stringify(configured)});`, env,
  );
  const configPath = join(root, "buf.gen.yaml");
  for (const [config, reason] of [
    [bufConfig.replace("'protoc-gen-reallyme-buffa'", "protoc-gen-buffa"), /must use the ReallyMe Buffa plugins/u],
    [bufConfig.replace("  - local: protoc-gen-reallyme-buffa-packaging", "  # - local: protoc-gen-reallyme-buffa-packaging"), /must declare local plugin protoc-gen-reallyme-buffa-packaging exactly once/u],
    [bufConfig.replace("      - json=true\n", "") + "    opt: [json=true]\n", /must set json=true exactly once/u],
    [bufConfig.replace("      - views=true", "      - views=true, views = false"), /must set views=true exactly once/u],
    [bufConfig + "  - local: [protoc-gen-buffa-packaging]\n    out: generated\n", /must use the ReallyMe Buffa plugins/u],
    [bufConfig + "  - remote: buf.build/example/buffa:v1.0.0\n    out: generated\n", /must use the ReallyMe Buffa plugins/u],
  ]) {
    writeFileSync(configPath, config);
    const rejected = check();
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, reason);
  }
  writeFileSync(configPath, bufConfig);

  const manifestPath = join(root, "Cargo.toml");
  for (const [dependency, reason] of [
    [manifest.replace('package = "reallyme-buffa", ', ""), /depends on upstream buffa/u],
    [manifest.replace('"=0.1.4"', '">=0.1.4"'), /expected =0\.1\.4 or a caret within \^0\.1\.4/u],
    [manifest.replace('version = "=0.1.4"', 'version = "=0.1.4", git = "https://example.com/buffa"'), /must resolve from a registry/u],
    [manifest.replace('["json", "zeroize"]', '["json"]'), /must enable the zeroize feature on buffa/u],
  ]) {
    writeFileSync(manifestPath, dependency);
    const rejected = check();
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, reason);
  }
  writeFileSync(manifestPath, manifest.replace(', features = ["json", "zeroize"]', ""));
  writeFileSync(protoManifestPath, `${protoManifest}\n[features]\ngenerated = ["buffa/json", "buffa/zeroize"]\n`);
  const forwardedFeatures = check();
  assert.equal(forwardedFeatures.status, 0, forwardedFeatures.stderr);
  writeFileSync(protoManifestPath, protoManifest);
  writeFileSync(manifestPath, manifest);

  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(manifestPath, manifest.replace("=0.1.4", "^0.1.4"));
  const metadata = spawnSync("cargo", ["metadata", "--format-version", "1", "--no-deps",
    "--locked", "--offline", "--manifest-path", protoManifestPath], { encoding: "utf8" });
  assert.equal(metadata.status, 0, metadata.stderr);
  const declared = JSON.parse(metadata.stdout);
  const [protoPackage] = declared.packages;
  const [dependency] = protoPackage.dependencies;
  const selected = {
    id: "fixture-buffa",
    name: "reallyme-buffa",
    version: "0.1.4",
    source: dependency.source,
  };
  const resolvedEdge = {
    name: "buffa",
    pkg: selected.id,
    dep_kinds: [{ kind: null, target: null }],
  };
  const lockedResolution = (packages, deps) => ({
    packages,
    resolve: { nodes: [{ id: protoPackage.id, deps }] },
  });
  const cargo = join(bin, "cargo");
  writeFileSync(cargo, `#!/usr/bin/env node
const fs = require("node:fs");
const flags = process.argv.slice(2);
if (flags.includes("--no-deps")) {
  process.stdout.write(fs.readFileSync(process.env.POLICY_DECLARED_METADATA));
} else if (flags.includes("--locked") && flags.includes("--offline") && flags.includes("--all-features")) {
  process.stdout.write(fs.readFileSync(process.env.POLICY_LOCKED_METADATA));
} else {
  process.exitCode = 1;
}
`, { mode: 0o755 });
  const declaredPath = join(root, "declared.json");
  const lockedPath = join(root, "locked.json");
  writeFileSync(declaredPath, JSON.stringify(declared));
  const resolutionEnv = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    POLICY_DECLARED_METADATA: declaredPath,
    POLICY_LOCKED_METADATA: lockedPath,
  };
  for (const [resolution, expected] of [
    [lockedResolution([selected], [resolvedEdge]), 0],
    [lockedResolution([selected, { ...selected, id: "newer", version: "0.1.5" }], [
      { ...resolvedEdge, pkg: "newer" },
    ]), 1],
    [lockedResolution([{ ...selected, source: null }], [resolvedEdge]), 1],
    [lockedResolution([{ ...selected, source: "registry+https://example.org/index" }], [resolvedEdge]), 1],
    [lockedResolution([selected], [{ ...resolvedEdge, dep_kinds: [{ kind: "dev", target: null }] }]), 1],
    [lockedResolution([selected], [{ ...resolvedEdge, pkg: "missing" }]), 1],
  ]) {
    writeFileSync(lockedPath, JSON.stringify(resolution));
    const result = check(policy, resolutionEnv);
    assert.equal(result.status, expected, result.stderr);
    if (expected !== 0) {
      assert.match(result.stderr, /must resolve buffa to locked registry reallyme-buffa 0\.1\.4/u);
    }
  }
  rmSync(cargo);
  writeFileSync(manifestPath, manifest);

  const generatorNames = ["protoc-gen-reallyme-buffa", "protoc-gen-reallyme-buffa-packaging"];
  const writeVersion = (generator, version) => writeFileSync(
    join(bin, generator), `#!/bin/sh\nprintf '%s\\n' '${generator} ${version}'\n`, { mode: 0o755 },
  );
  for (const generator of generatorNames) {
    writeVersion(generator, "0.1.4");
  }
  const freshnessPolicy = { ...policy, generatedFreshnessMode: true };
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` };
  const fresh = check(freshnessPolicy, env);
  assert.equal(fresh.status, 0, fresh.stderr);
  writeVersion(generatorNames[1], "0.1.0");
  const stale = check(freshnessPolicy, env);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /protoc-gen-reallyme-buffa-packaging must report version 0\.1\.4/u);

  const alternatePin = "abcdef0123456789abcdef0123456789abcdef01";
  const workflowPath = join(root, ".github", "workflows", "protobuf-ci.yml");
  const workflow = readFileSync(workflowPath, "utf8");
  writeFileSync(workflowPath, workflow.replace(fullSha, alternatePin));
  context.assertReallyMeProtobufReleasePolicy(policy);
  writeFileSync(workflowPath, workflow);

  const conflictingActionConstraint = runFixtureScript(
    root,
    `context.assertReallyMeProtobufReleasePolicy(${JSON.stringify({
      ...policy,
      installBufUses: `bufbuild/buf-action@${fullSha}`,
    })});`,
  );
  assert.equal(conflictingActionConstraint.status, 1);
  assert.match(conflictingActionConstraint.stderr, /select one install-buf action constraint/u);

  const newerToolchain = workflow
    .replace("BUF_VERSION: 1.72.0", 'BUF_VERSION: "1.73.0"')
    .replace("BUFFA_VERSION: 0.1.4", "BUFFA_VERSION: 0.1.5");
  writeFileSync(workflowPath, newerToolchain);
  const drift = check();
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /expected =0\.1\.5/u);
  writeFileSync(manifestPath, manifest.replace("=0.1.4", "=0.1.5"));
  const generatorDrift = check();
  assert.equal(generatorDrift.status, 1);
  assert.match(generatorDrift.stderr, /must identify the pinned native Buffa generator 0\.1\.5/u);
  writeFileSync(generatedPath, generatedRust.replace("0.1.4", "0.1.5"));
  context.assertReallyMeProtobufReleasePolicy(policy);
  const explicitVersion = runFixtureScript(
    root,
    `context.assertReallyMeProtobufReleasePolicy(${JSON.stringify({
      ...policy,
      bufVersion: "1.72.0",
    })});`,
  );
  assert.equal(explicitVersion.status, 1);
  assert.match(explicitVersion.stderr, /BUF_VERSION does not match the configured version/u);
  writeFileSync(manifestPath, manifest);
  writeFileSync(generatedPath, generatedRust);
  writeFileSync(workflowPath, workflow);

  const outsidePath = "outside.rs";
  writeFileSync(join(root, outsidePath), generatedRust);
  const outside = check({
    ...policy,
    hardeningPolicy: { ...policy.hardeningPolicy, generatedRust: outsidePath },
  });
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /generatedRust must be inside a declared regeneration directory/u);

  for (const install of [
    workflow.replace("install reallyme-protoc-gen-buffa ", "install protoc-gen-buffa "),
    workflow.replace('"=$BUFFA_VERSION"', '"$BUFFA_VERSION"'),
    workflow.replace('reallyme-protoc-gen-buffa-packaging --version "=$BUFFA_VERSION"', 'reallyme-protoc-gen-buffa-packaging --version "=0.1.0"'),
  ]) {
    writeFileSync(workflowPath, install);
    const rejected = check();
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /step Install pinned Buffa generators run command changed/u);
  }

  for (const invalidWorkflow of [
    workflow.replace("BUF_VERSION: 1.72.0", "BUF_VERSION: latest"),
    workflow.replace("BUF_VERSION: 1.72.0", "BUF_VERSION: 1.72.0\n  BUF_VERSION: 1.73.0"),
    workflow.replace("BUF_VERSION: 1.72.0", "# BUF_VERSION: 1.72.0"),
    workflow.replace("    steps:\n", '    env:\n      "BUF_VERSION": "9.9.9"\n    steps:\n'),
  ]) {
    writeFileSync(workflowPath, invalidWorkflow);
    const invalidVersion = runFixtureScript(
      root,
      `context.assertReallyMeProtobufReleasePolicy(${JSON.stringify(policy)});`,
    );
    assert.equal(invalidVersion.status, 1);
    assert.match(invalidVersion.stderr, /BUF_VERSION/u);
  }
  writeFileSync(
    workflowPath,
    workflow.replace("  BUF_VERSION: 1.72.0", "  <<: *tool_versions\n  BUF_VERSION: 1.72.0"),
  );
  const mergedVersion = runFixtureScript(
    root,
    `context.assertReallyMeProtobufReleasePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(mergedVersion.status, 1);
  assert.match(mergedVersion.stderr, /unsupported inline environment or merge/u);
  writeFileSync(
    workflowPath,
    workflow.replace(
      "    steps:\n",
      '    env: {BUF_VERSION: "9.9.9"}\n    steps:\n',
    ),
  );
  const inlineOverride = runFixtureScript(
    root,
    `context.assertReallyMeProtobufReleasePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(inlineOverride.status, 1);
  assert.match(inlineOverride.stderr, /unsupported inline environment or merge/u);
  writeFileSync(workflowPath, workflow);

  writeFileSync(
    workflowPath,
    workflow.replace(
      "      - scripts/check_release_readiness.mjs\n",
      "      - scripts/check_release_readiness.mjs\n      - legacy/release-core.mjs\n",
    ),
  );
  context.assertReallyMeProtobufReleasePolicy({
    ...policy,
    corePath: "legacy/release-core.mjs",
  });

  writeFileSync(
    workflowPath,
    workflow
      .replace(
        "      - scripts/check_release_readiness.mjs\n",
        "      - contracts/**/*.proto\n",
      )
      .replace(
        "env:\n",
        "env:\n  CHECKER_PATH: scripts/check_release_readiness.mjs\n",
      ),
  );
  const unrelatedReference = runFixtureScript(
    root,
    `context.assertReallyMeProtobufReleasePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(unrelatedReference.status, 1);
  assert.match(
    unrelatedReference.stderr,
    /does not cover changes to scripts\/check_release_readiness\.mjs/u,
  );

  writeFileSync(
    workflowPath,
    workflow.replace(
      "    paths:\n      - scripts/check_release_readiness.mjs\n",
      "",
    ),
  );
  const unfilteredChangeTrigger = runFixtureScript(
    root,
    `context.assertReallyMeProtobufReleasePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(unfilteredChangeTrigger.status, 0, unfilteredChangeTrigger.stderr);

  writeFileSync(
    workflowPath,
    workflow
      .replace(
        "    paths:\n      - scripts/check_release_readiness.mjs\n",
        "    paths-ignore:\n      - scripts/**\n",
      )
      .replace(
        "env:\n",
        "env:\n  CHECKER_PATH: scripts/check_release_readiness.mjs\n",
      ),
  );
  const ignoredChecker = runFixtureScript(
    root,
    `context.assertReallyMeProtobufReleasePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(ignoredChecker.status, 1);
  assert.match(
    ignoredChecker.stderr,
    /does not cover changes to scripts\/check_release_readiness\.mjs/u,
  );

  writeFileSync(
    workflowPath,
    workflow.replace(
      "      - scripts/check_release_readiness.mjs\n",
      "      - scripts/check_release_readiness.mjs\n      - '!scripts/**'\n",
    ),
  );
  const negatedChecker = runFixtureScript(
    root,
    `context.assertReallyMeProtobufReleasePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(negatedChecker.status, 1);
  assert.match(
    negatedChecker.stderr,
    /does not cover changes to scripts\/check_release_readiness\.mjs/u,
  );

  writeFileSync(
    workflowPath,
    workflow.replace(
      "      - scripts/check_release_readiness.mjs\n",
      "      - scripts/check_release_readiness.mjs\n    paths-ignore:\n      - scripts/**\n",
    ),
  );
  const conflictingFilters = runFixtureScript(
    root,
    `context.assertReallyMeProtobufReleasePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(conflictingFilters.status, 1);
  assert.match(conflictingFilters.stderr, /cannot combine paths and paths-ignore/u);

  writeFileSync(
    workflowPath,
    workflow.replace(
      "env:\n",
      "  pull_request:\n\nenv:\n",
    ),
  );
  const duplicateEvent = runFixtureScript(
    root,
    `context.assertReallyMeProtobufReleasePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(duplicateEvent.status, 1);
  assert.match(duplicateEvent.stderr, /on trigger defines pull_request more than once/u);
});

test("ReallyMe protobuf release policy rejects invalid checker paths", () => {
  const root = createFixture();
  const invalidChecker = runFixtureScript(
    root,
    'context.assertReallyMeProtobufReleasePolicy({ checkerPath: "" });',
  );
  assert.equal(invalidChecker.status, 1);
  assert.match(
    invalidChecker.stderr,
    /protobuf release checker path must be a non-empty string/u,
  );

  const invalidLegacyCore = runFixtureScript(
    root,
    "context.assertReallyMeProtobufReleasePolicy({ corePath: 7 });",
  );
  assert.equal(invalidLegacyCore.status, 1);
  assert.match(
    invalidLegacyCore.stderr,
    /legacy protobuf release core path must be null or a non-empty string/u,
  );

  const whitespaceChecker = runFixtureScript(
    root,
    'context.assertReallyMeProtobufReleasePolicy({ checkerPath: "   " });',
  );
  assert.equal(whitespaceChecker.status, 1);
  assert.match(
    whitespaceChecker.stderr,
    /workflow coverage path must be a canonical repository-relative path/u,
  );

  const escapingChecker = runFixtureScript(
    root,
    'context.assertReallyMeProtobufReleasePolicy({ checkerPath: "../checker.mjs" });',
  );
  assert.equal(escapingChecker.status, 1);
  assert.match(escapingChecker.stderr, /workflow coverage path escapes the repository root/u);
});

test("aggregate Rust protobuf policy rejects duplicate freshness configuration", () => {
  const root = createFixture();
  const result = runFixtureScript(
    root,
    `context.assertReallyMeRustProtoRepositoryPolicy({
  generatedFreshnessMode: false,
  vendoredCore: {},
  workflowActions: {},
  nodeWorkflows: {},
  cargoFuzz: {},
  cargoWorkspace: {},
  spdx: {},
  protobufBoundary: {},
  protobufRelease: { generatedFreshnessMode: false },
});`,
  );

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /generatedFreshnessMode must be configured once at the repository-policy level/u,
  );
});

test("local checker template is syntactically valid and fails closed by construction", () => {
  const templatePath = fileURLToPath(
    new URL("../templates/check_release_readiness.mjs", import.meta.url),
  );
  const syntax = spawnSync(process.execPath, ["--check", templatePath], {
    encoding: "utf8",
  });
  assert.equal(syntax.status, 0, syntax.stderr);

  const template = readFileSync(templatePath, "utf8");
  assert.match(template, /requireTrackedFiles: true/u);
  assert.match(template, /assertReallyMeRustProtoRepositoryPolicy/u);
  assert.match(template, /assertNoTemplateMarkers\(repositoryPolicy\)/u);
  assert.match(template, /validatePublishablePathDependencies: true/u);
  assert.ok(template.includes(`version: "${RELEASE_READINESS_VERSION}"`));
  assert.match(template, /versionFromWorkflowEnv: true/u);
  assert.match(template, /installBufAction: "bufbuild\/buf-action"/u);
  assert.match(template, /REPLACE_SECRET_BYTE_FIELD/u);
  assert.doesNotMatch(template, /requireTrackedFiles: false/u);
});

test("vendored core policy rejects assertions hidden in strings", () => {
  const root = createTrackedFixture();
  writeFileSync(
    join(root, "scripts", "release-readiness", "core.mjs"),
    `export const RELEASE_READINESS_VERSION = "0.10.0";
const assertReallyMeVendoredCorePolicy = () => {
  "assertGeneratedArtifactsFresh";
  "assertGeneratedProtoHardeningPolicy";
  "assertReallyMeProtobufReleasePolicy";
  "assertReallyMeVendoredCorePolicy";
  "assertReallyMeRustProtoRepositoryPolicy";
  "assertCargoMetadataPolicy";
  "assertCargoWorkspacePolicy";
  "assertRepositoryShapePolicy";
  "assertRustSourcePolicy";
  "assertTypeScriptSourcePolicy";
  "assertSwiftSourcePolicy";
  "assertKotlinSourcePolicy";
  "assertTextPolicy";
  "assertSpdxHeaders";
  "assertWorkflowActionsPinned";
  "assertWorkflowPolicy";
  "runCommands";
  "assertProtoContract";
  "assertReallyMeOperationBoundaryContract";
  "assertWorkflowRunStep";
  "assertWorkflowUsesStep";
  "scalarFieldClassifications";
};
export { assertReallyMeVendoredCorePolicy };
`,
  );

  const result = runFixtureScript(
    root,
    `context.assertReallyMeVendoredCorePolicy({
  scriptPath: "scripts/release-readiness/core.mjs",
  corePath: "scripts/release-readiness/core.mjs",
});`,
  );

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /scripts\/release-readiness\/core\.mjs must define assertGeneratedArtifactsFresh/u,
  );
});

test("vendored core policy rejects the retired numeric contract option", () => {
  const root = createTrackedFixture();
  const result = runTrackedFixtureScript(
    root,
    `context.assertReallyMeVendoredCorePolicy({ contractVersion: 12 });`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /numeric release-readiness contractVersion is not supported/u);
});

test("vendored core policy accepts the complete current core", () => {
  const root = createTrackedFixture();
  const result = runTrackedFixtureScript(
    root,
    `context.assertReallyMeVendoredCorePolicy({
  scriptPath: "scripts/release-readiness/core.mjs",
  corePath: "scripts/release-readiness/core.mjs",
});`,
  );

  assert.equal(result.status, 0, result.stderr);
});

test("cargo workspace policy validates publishable path dependency caret ranges", () => {
  const root = createFixture();
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(root, "crates", "alpha"), { recursive: true });
  mkdirSync(join(root, "crates", "beta"), { recursive: true });
  const manifest = '[package]\ninclude = ["/src/**/*.rs"]\n[lints]\nworkspace = true\n';
  writeFileSync(join(root, "crates", "alpha", "Cargo.toml"), manifest);
  writeFileSync(join(root, "crates", "beta", "Cargo.toml"), manifest);
  const cargoPath = join(binDir, "cargo");
  writeFileSync(
    cargoPath,
    `#!${process.execPath}
process.stdout.write(process.env.FAKE_CARGO_METADATA ?? "{}");
`,
  );
  chmodSync(cargoPath, 0o755);

  const makeMetadata = (req) =>
    JSON.stringify({
      workspace_members: ["alpha 0.6.0", "beta 0.6.0"],
      packages: [
        {
          id: "alpha 0.6.0",
          name: "alpha",
          version: "0.6.0",
          manifest_path: join(root, "crates", "alpha", "Cargo.toml"),
          publish: null,
          dependencies: [
            {
              name: "beta",
              req,
              source: null,
              path: join(root, "crates", "beta"),
            },
          ],
        },
        {
          id: "beta 0.6.0",
          name: "beta",
          version: "0.6.0",
          manifest_path: join(root, "crates", "beta", "Cargo.toml"),
          publish: null,
          dependencies: [],
        },
      ],
    });

  const baseEnv = {
    ...process.env,
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
  };
  const valid = runFixtureScript(root, `context.assertCargoWorkspacePolicy();`, {
    ...baseEnv,
    FAKE_CARGO_METADATA: makeMetadata("^0.6.0"),
  });
  assert.equal(valid.status, 0, valid.stderr);

  const mismatch = runFixtureScript(root, `context.assertCargoWorkspacePolicy();`, {
    ...baseEnv,
    FAKE_CARGO_METADATA: makeMetadata("^0.5.0"),
  });
  assert.equal(mismatch.status, 1);
  assert.match(
    mismatch.stderr,
    /alpha publishable path dependency beta \^0\.5\.0 does not match 0\.6\.0/u,
  );
});

test("caret requirements preserve the first nonzero version component", () => {
  for (const [requirement, version, expected] of [
    ["^0.0.0", "0.0.0", true],
    ["^0.0.0", "0.0.1", false],
    ["^0.0.2", "0.0.1", false],
    ["^0.0.2", "0.0.2", true],
    ["^0.0.2", "0.0.3", false],
    ["^0.0.2", "0.1.2", false],
    ["^0.6.0", "0.6.1", true],
    ["^0.6.0", "0.7.0", false],
    ["^15.0.1", "15.1.0", true],
    ["^15.0.1", "16.0.0", false],
  ]) {
    assert.equal(caretIncludes(requirement, version), expected, requirement + " with " + version);
  }
});
