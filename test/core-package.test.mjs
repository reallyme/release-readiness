// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { RELEASE_READINESS_VERSION } from "../core.mjs";
import { createTrackedFixture, runFixtureScript, runTrackedFixtureScript, createFixture, verificationPolicy } from "./core-fixtures.mjs";
import { delimiter, join } from "node:path";
import { caretIncludes } from "../scripts/core-versions.mjs";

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
    `export const RELEASE_READINESS_VERSION = "${RELEASE_READINESS_VERSION}";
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

test("SwiftPM must confirm helper membership before test-only throwing semantics apply", () => {
  const root = createTrackedFixture();
  const source = "Tests/PackageTests/Support.swift";
  mkdirSync(join(root, "Tests", "PackageTests"), { recursive: true });
  const policy = {
    roots: ["Tests"],
    configuration: { files: [{ path: "Package.swift", required: ["import PackageDescription"] }] },
    verification: verificationPolicy(["format", "lint", "build", "test"]),
  };
  const check = (kind, code, setup = "") => {
    writeFileSync(join(root, source), code);
    writeFileSync(join(root, "Package.swift"), `// swift-tools-version: 5.9
import PackageDescription
let package = Package(name: "Example", targets: [
  .${kind}(name: "PackageTests", path: "Tests/PackageTests")
])
`);
    const add = spawnSync("git", ["add", "Package.swift", source], { cwd: root, encoding: "utf8" });
    assert.equal(add.status, 0, add.stderr);
    return runTrackedFixtureScript(root, setup + `context.assertSwiftSourcePolicy(${JSON.stringify(policy)});`);
  };
  const helper = "func loadFixture() throws {}";
  assert.match(check("target", helper).stderr, /typed throws/u);
  assert.match(check("testTarget", helper, 'process.env.PATH = "";').stderr, /typed throws/u);
  assert.match(check("testTarget", "public " + helper).stderr, /typed throws/u);
  assert.match(check("testTarget", helper + "\nfunc crash() { fatalError() }").stderr, /unsafe or terminating/u);
  const result = check("testTarget", helper);
  if (spawnSync("swift", ["--version"]).status === 0) assert.equal(result.status, 0, result.stderr);
  else assert.match(result.stderr, /typed throws/u);
});
