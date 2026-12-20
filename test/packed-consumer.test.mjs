// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import manifest from "../package.json" with { type: "json" };
import { verifyPackagedArtifactFiles } from "../scripts/package-verification.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

test("the offline npm artifact loads in an independent consumer and runs the source CLI", async t => {
  const scratch = mkdtempSync(join(tmpdir(), "readiness-package-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const run = (program, args, cwd = root) => {
    const result = spawnSync(program, args, {
      cwd, encoding: "utf8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, npm_config_cache: join(scratch, "cache"), npm_config_update_notifier: "false" },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };

  // Only the release tarball is available at install time. A missing runtime
  // import must not be satisfied by the repository's development dependencies.
  const flags = ["--offline", "--ignore-scripts", "--no-audit", "--no-fund"];
  const tarball = run("npm", ["pack", ...flags, "--pack-destination", scratch, "--silent"]).trim();
  assert.equal(tarball, "reallyme-release-readiness-" + manifest.version + ".tgz");
  const archive = join(scratch, tarball);
  const packagedFiles = run("tar", ["-tzf", archive]).trim().split("\n").map(name => {
    assert.ok(name.startsWith("package/"));
    return name.slice("package/".length);
  });
  const localCommand = "templates/maven-central-bundle.local.sh";
  const files = verifyPackagedArtifactFiles({
    packageName: manifest.name,
    packagedFiles,
    allowedExtraFiles: [localCommand],
    requiredFiles: ["package.json", localCommand, ...manifest.files.filter(path => !path.endsWith("/"))],
  });
  assert.equal(files.ok, true, JSON.stringify(files.diagnostics));
  run("npm", ["install", ...flags, archive], scratch);
  const installation = join(scratch, "node_modules", manifest.name);
  const api = await import(pathToFileURL(join(installation, "core.mjs")).href);
  assert.equal(api.RELEASE_READINESS_VERSION, manifest.version);
  const expected = ["createReleaseReadinessContext", "RELEASE_READINESS_VERSION", "scrubCommentsForAssertion"];
  assert.deepEqual(Object.keys(api).sort(), expected.sort());
  const cli = join(installation, manifest.bin["reallyme-release-readiness"]);
  const report = run(process.execPath, [cli, "--check-protobuf-sources", "--stage=ci", "--format=json"]);
  assert.match(report, /"errors": 0\b/u);
});
