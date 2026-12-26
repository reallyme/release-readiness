// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import {
  createFixture,
  createContext,
  fullSha,
  runFixtureScript,
  createTrackedFixture,
  coreUrl,
} from "./core-fixtures.mjs";
import assert from "node:assert/strict";
import { mkdtempDisposableSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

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

test("repository reads reject absolute paths and symlink traversal", (t) => {
  const root = createFixture();
  const outside = mkdtempDisposableSync(join(tmpdir(), "reallyme-release-readiness-outside-"));
  t.after(() => outside.remove());
  const outsideRoot = realpathSync(outside.path);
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
