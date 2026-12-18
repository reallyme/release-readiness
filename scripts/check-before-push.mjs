// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const runner = fileURLToPath(new URL("./run-consumer-check.mjs", import.meta.url));
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

class CandidateError extends Error {
  constructor(code) {
    super(code);
    this.name = "CandidateError";
  }
}

function git(...args) {
  const result = spawnSync("git", args, { encoding: "utf8", timeout: 30000 });
  if (result.status !== 0) throw new CandidateError("GIT_INSPECTION_FAILED");
  return result.stdout.trim();
}

function checkSnapshot(commit) {
  if (git("rev-parse", "--verify", "HEAD") !== commit ||
      git("status", "--porcelain=v1", "--untracked-files=normal") !== "") {
    throw new CandidateError("CHECK_OUT_CLEAN_CANDIDATE");
  }
}

function run(script, args, code) {
  const result = spawnSync(process.execPath, [script, ...args], {
    stdio: ["ignore", "inherit", "inherit"],
    timeout: 600000,
  });
  if (result.status !== 0) throw new CandidateError(code);
}

async function checkCandidate(commit) {
  checkSnapshot(commit);
  const coverage = "scripts/check_conformance_coverage.mjs";
  const inventory = "conformance/upstream/tests.json";
  const pins = "scripts/check_upstream_checkout_pins.mjs";
  if (existsSync(coverage) || existsSync(inventory)) {
    if (!existsSync(coverage)) throw new CandidateError("MISSING_CONFORMANCE_CHECK");
    run(coverage, [], "CONFORMANCE_COVERAGE_FAILED");
    if (existsSync(inventory)) {
      const { upstreamCheckoutPinFailures } = await import(pathToFileURL(resolve(pins)).href);
      let workflowPath = ".github/workflows/rust-ci.yml";
      if (!existsSync(workflowPath) && existsSync(".github/release-readiness.json")) {
        try {
          const config = JSON.parse(readFileSync(".github/release-readiness.json", "utf8"));
          const codeWorkflow = config?.lanes?.code?.workflow;
          if (typeof codeWorkflow === "string" && /^[a-z0-9][a-z0-9_-]*\.ya?ml$/u.test(codeWorkflow)) {
            workflowPath = `.github/workflows/${codeWorkflow}`;
          }
        } catch {
          // Fall through to default workflow path so missing/invalid config fails closed.
        }
      }
      const failures = upstreamCheckoutPinFailures(
        JSON.parse(readFileSync(inventory, "utf8")),
        readFileSync(workflowPath, "utf8"),
      );
      if (failures.length) throw new CandidateError("UPSTREAM_CHECKOUT_PIN_MISMATCH");
    }
  }
  // The live release check includes tooling pins outside package lockfiles.
  // Run it last so local evidence errors do not cost a registry scan.
  run(runner, ["--check-dependencies"], "DEPENDENCY_CHECK_FAILED");
  checkSnapshot(commit);
}

try {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && !objectId.test(args[0]))) {
    throw new CandidateError("INVALID_ARGUMENTS");
  }
  const candidate = args[0] ?? git("rev-parse", "--verify", "HEAD");
  await checkCandidate(candidate);
  console.log("Release candidate checks passed for", candidate);
} catch (error) {
  console.error("Release candidate check failed", error instanceof CandidateError ? error.message : "CHECK_FAILED");
  process.exitCode = 1;
}
