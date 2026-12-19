// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  return { root, write, run };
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

test("manual hold review requires a terminal and cannot stand in for a candidate check", () => {
  const result = spawnSync(process.execPath, ["scripts/check-before-push.mjs", "--review-holds"], {
    cwd: new URL("../", import.meta.url), encoding: "utf8", env: { ...process.env, CI: "true" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /INTERACTIVE_TERMINAL_REQUIRED/u);
  assert.doesNotMatch(result.stdout, /Release candidate checks passed/u);
});

test("interactive approval is limited to listed rows and requires a matching confirmation", async () => {
  const { promptForHolds, selectCandidates } = await import("../scripts/check-before-push.mjs");
  const { approveVersionHolds } = await import("../scripts/dependency-maintenance.mjs");
  const candidates = ["one", "two", "three", "four"].map((name) =>
    ({ kind: "crate", path: "Cargo.lock", name, current: "1.0.0", latest: "1.1.0" }));
  for (const input of ["0", "-1", "*", "1,1", "1-3,2", "2-1", "1-5", "1,", "1.5", "1-999999999", "9".repeat(5000)]) {
    assert.throws(() => selectCandidates(input, candidates), /INVALID_HOLD_SELECTION/u);
  }
  const policy = { schema: 1, exceptions: [] };
  const reason = "The compiler rejects the new metadata format.";
  const output = [];
  const prompt = (...answers) => promptForHolds({
    policy, candidates, trackedFiles: new Set(["Cargo.lock"]), today: "2026-12-19", approve: approveVersionHolds,
    ask: async () => answers.shift(), display: (line) => output.push(line),
  });
  for (const answers of [[""], ["1", ""], ["1", reason, ""], ["1", reason, "yes"], ["1", reason, "APPROVE 2"]]) {
    assert.equal(await prompt(...answers), null);
  }
  const next = await prompt("1, 3-4", reason, "APPROVE 3");
  assert.deepEqual(next.exceptions, [candidates[0], candidates[2], candidates[3]].map((candidate) =>
    ({ ...candidate, reason, expires: "2027-01-18" })));
  assert.deepEqual(output.slice(-3).map((line) => JSON.parse(line)), next.exceptions);
  assert.deepEqual(policy.exceptions, []);
});

test("saving a reviewed policy requires the original clean tree and a regular policy file", (t) => {
  const { root, write } = fixture(t);
  const path = ".github/dependency-maintenance.json";
  const script = new URL("../scripts/check-before-push.mjs", import.meta.url);
  const save = (original, commit = sha) => spawnSync(process.execPath, ["--input-type=module", "--eval",
    `import { savePolicy } from ${JSON.stringify(script.href)};
     savePolicy(${JSON.stringify(original)}, {schema: 1, exceptions: []}, ${JSON.stringify(commit)});`],
  { cwd: root, encoding: "utf8", env: { PATH: root } });
  const read = () => readFileSync(join(root, path), "utf8");
  const created = save(null);
  assert.equal(created.status, 0, created.stderr);
  assert.deepEqual(JSON.parse(read()), { schema: 1, exceptions: [] });
  const original = read();
  write(path, "concurrent edit");
  assert.match(save(original).stderr, /HOLD_POLICY_CHANGED/u);
  assert.equal(read(), "concurrent edit");
  assert.match(save("concurrent edit", "b".repeat(40)).stderr, /CHECK_OUT_CLEAN_CANDIDATE/u);
  assert.equal(save("concurrent edit").status, 0);
  assert.equal(read(), original);
  write("dirty", "");
  assert.match(save(original).stderr, /CHECK_OUT_CLEAN_CANDIDATE/u);
  assert.equal(read(), original);

  const linked = fixture(t);
  linked.write("unrelated", "preserve");
  symlinkSync("../unrelated", join(linked.root, path));
  const rejected = spawnSync(process.execPath, ["--input-type=module", "--eval",
    `import { savePolicy } from ${JSON.stringify(script.href)};
     savePolicy("preserve", {schema: 1, exceptions: []}, "${sha}");`],
  { cwd: linked.root, encoding: "utf8", env: { PATH: linked.root } });
  assert.match(rejected.stderr, /INVALID_HOLD_POLICY_PATH/u);
  assert.equal(readFileSync(join(linked.root, "unrelated"), "utf8"), "preserve");
});
