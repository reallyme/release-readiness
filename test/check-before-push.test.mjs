// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const sha = "a".repeat(40);
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "release-candidate-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const path of ["scripts", "conformance/upstream", ".github/workflows"]) {
    mkdirSync(join(root, path), { recursive: true });
  }
  const script = join(root, "scripts/check-before-push.mjs");
  copyFileSync(new URL("../scripts/check-before-push.mjs", import.meta.url), script);
  const write = (path, text) => writeFileSync(join(root, path), text);
  writeFileSync(join(root, "git"), `#!/bin/sh
case "$1" in
rev-parse) echo ${sha} ;;
status) if test -e dirty; then echo modified; fi ;;
*) exit 1 ;;
esac
`, { mode: 0o755 });
  write("scripts/run-consumer-check.mjs", 'if (process.argv[2] !== "--check-dependencies") process.exit(2); console.log("live");');
  const run = (...args) => spawnSync(process.execPath, [script, ...args], {
    cwd: root, encoding: "utf8", env: { PATH: root },
  });
  return { write, run };
}

test("manual checks review HEAD or the exact requested commit", (t) => {
  const { run } = fixture(t);
  for (const result of [run(), run(sha)]) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `live\nRelease candidate checks passed for ${sha}\n`);
  }
});

test("rejects malformed arguments and mismatched or modified checkouts", (t) => {
  const { run, write } = fixture(t);
  assert.match(run("invalid").stderr, /INVALID_ARGUMENTS/u);
  assert.match(run(sha, sha).stderr, /INVALID_ARGUMENTS/u);
  assert.match(run("c".repeat(40)).stderr, /CHECK_OUT_CLEAN_CANDIDATE/u);
  write("scripts/run-consumer-check.mjs", 'import { writeFileSync } from "node:fs"; writeFileSync("dirty", "");');
  assert.match(run().stderr, /CHECK_OUT_CLEAN_CANDIDATE/u);
  assert.equal(run().status, 1);
});

test("coverage and checkout failures stop before dependency inspection", (t) => {
  const { run, write } = fixture(t);
  write("conformance/upstream/tests.json", "{}");
  assert.match(run().stderr, /MISSING_CONFORMANCE_CHECK/u);
  write("scripts/check_conformance_coverage.mjs", "process.exit(1);");
  assert.match(run().stderr, /CONFORMANCE_COVERAGE_FAILED/u);
  write("scripts/check_conformance_coverage.mjs", "console.log('coverage');");
  write("scripts/check_upstream_checkout_pins.mjs", 'export const upstreamCheckoutPinFailures = (_, workflow) => workflow === "valid" ? [] : ["mismatch"];');
  write(".github/workflows/rust-ci.yml", "stale");
  const stale = run();
  assert.match(stale.stderr, /UPSTREAM_CHECKOUT_PIN_MISMATCH/u);
  assert.equal(stale.stdout, "coverage\n");
  write(".github/workflows/rust-ci.yml", "valid");
  assert.match(run().stdout, /^coverage\nlive\nRelease candidate checks passed/u);
  write("scripts/run-consumer-check.mjs", "process.exit(1);");
  assert.match(run().stderr, /DEPENDENCY_CHECK_FAILED/u);
});
