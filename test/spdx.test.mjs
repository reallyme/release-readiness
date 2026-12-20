// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import { createTrackedFixture, runTrackedFixtureScript } from "./core-fixtures.mjs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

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
