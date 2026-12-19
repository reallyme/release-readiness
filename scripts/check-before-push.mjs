// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const runner = fileURLToPath(new URL("./run-consumer-check.mjs", import.meta.url));
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

class CandidateError extends Error {
  constructor(code) {
    super(code);
    this.name = "CandidateError";
    this.code = code;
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

export function selectCandidates(input, candidates) {
  if (input.length > 4096) throw new CandidateError("INVALID_HOLD_SELECTION");
  const selected = new Set();
  for (const token of input.split(",")) {
    const match = /^([1-9][0-9]{0,8})(?:-([1-9][0-9]{0,8}))?$/u.exec(token.trim());
    if (!match) throw new CandidateError("INVALID_HOLD_SELECTION");
    const first = Number(match[1]);
    const last = Number(match[2] ?? match[1]);
    if (last < first || last > candidates.length) throw new CandidateError("INVALID_HOLD_SELECTION");
    for (let index = first; index <= last; index += 1) {
      if (selected.has(index)) throw new CandidateError("INVALID_HOLD_SELECTION");
      selected.add(index);
    }
  }
  return [...selected].map((index) => candidates[index - 1]);
}

function policySnapshot(path, tracked) {
  const directory = lstatSync(".github", { throwIfNoEntry: false });
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!directory?.isDirectory() || (tracked ? !file?.isFile() : file !== undefined)) {
    throw new CandidateError("INVALID_HOLD_POLICY_PATH");
  }
  return tracked ? readFileSync(path, "utf8") : null;
}

export function savePolicy(original, policy, commit) {
  const path = ".github/dependency-maintenance.json";
  checkSnapshot(commit);
  if (policySnapshot(path, original !== null) !== original) throw new CandidateError("HOLD_POLICY_CHANGED");
  // Write on the same filesystem, then replace the entire file. Never
  // truncate a live policy or follow a link supplied by a checkout.
  const temporary = mkdtempSync(".github/.hold-review-");
  try {
    const staged = resolve(temporary, "policy.json");
    writeFileSync(staged, JSON.stringify(policy, null, 2) + "\n", { flag: "wx" });
    if (policySnapshot(path, original !== null) !== original) throw new CandidateError("HOLD_POLICY_CHANGED");
    renameSync(staged, path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export async function promptForHolds({
  policy, candidates, notices = [], renewals = [], trackedFiles, today, approve, ask, display,
}) {
  const key = ({ kind, path, name, current }) => JSON.stringify([kind, path, name, current]);
  const existing = new Map(policy.exceptions.map((entry) => [key(entry), entry]));
  const advisory = new Set(renewals.map(key));
  // Keep repository-controlled strings on a single line in the terminal.
  const quote = (value) => JSON.stringify(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu,
    (character) => `\\u{${character.codePointAt(0).toString(16)}}`);
  for (const notice of notices) display(`Dependency advisory notice: ${quote(notice)}`);
  if (!candidates.length) {
    display("No blocking version updates to review.");
    return null;
  }
  for (const [index, candidate] of candidates.entries()) {
    const prior = existing.get(key(candidate));
    display(`${index + 1}. ${quote(candidate)}`);
    if (advisory.has(key(candidate))) display("   Advisory only. This existing hold may also be removed.");
    if (prior) display(`   Existing hold through ${prior.expires} for ${quote(prior.latest)}. ${quote(prior.reason)}`);
  }
  display("Selected holds expire 30 UTC calendar days from today. Review each distinct reason separately.");
  const input = await ask("Select updates (e.g. 1,3-5), or press Enter to cancel: ");
  if (!input.trim()) return null;
  const selected = selectCandidates(input, candidates);
  const reason = (await ask("What breaks if these updates are applied? (12–1000 characters) ")).trim();
  if (!reason) return null;
  const next = approve(policy, selected, reason, trackedFiles, today);
  const approved = new Map(next.exceptions.map((entry) => [key(entry), entry]));
  for (const entry of selected) display(quote(approved.get(key(entry))));
  const confirmation = `APPROVE ${selected.length}`;
  return await ask(`Type ${confirmation} to save the displayed holds, or Enter to cancel: `) === confirmation ? next : null;
}

function requireTerminal() {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.CI || process.env.GITHUB_ACTIONS) {
    throw new CandidateError("INTERACTIVE_TERMINAL_REQUIRED");
  }
}

export async function reviewHolds(options) {
  requireTerminal();
  const { approveVersionHolds, collectHoldCandidates, DEPENDENCY_POLICY } = await import("./dependency-maintenance.mjs");
  const commit = git("rev-parse", "--verify", "HEAD");
  checkSnapshot(commit);
  const original = policySnapshot(DEPENDENCY_POLICY, options.trackedFiles.has(DEPENDENCY_POLICY));
  const inventory = await collectHoldCandidates(options);
  checkSnapshot(commit);
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const policy = await promptForHolds({
      ...inventory, trackedFiles: options.trackedFiles, today: new Date().toISOString().slice(0, 10),
      approve: approveVersionHolds, ask: (question) => terminal.question(question), display: (line) => console.log(line),
    });
    if (!policy) {
      console.log("No policy changes made.");
      return;
    }
    savePolicy(original, policy, commit);
    console.log("Review and commit .github/dependency-maintenance.json, then rerun check-before-push.mjs without flags.");
  } finally {
    terminal.close();
  }
}

export const reviewFailure = (error) => error instanceof CandidateError ? error.code : "HOLD_REVIEW_FAILED";

async function main(args) {
  if (args.length === 1 && args[0] === "--review-holds") {
    requireTerminal();
    const result = spawnSync(process.execPath, [runner, "--review-holds"], { stdio: "inherit" });
    if (result.status !== 0) throw new CandidateError("HOLD_REVIEW_FAILED");
    return;
  }
  if (args.length > 1 || (args.length === 1 && !objectId.test(args[0]))) {
    throw new CandidateError("INVALID_ARGUMENTS");
  }
  const candidate = args[0] ?? git("rev-parse", "--verify", "HEAD");
  await checkCandidate(candidate);
  console.log("Release candidate checks passed for", candidate);
}

// Older hook runtimes lack import.meta.main. They must still execute the
// candidate check and fail if they cannot load its dependencies.
if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error("Release candidate check failed", error instanceof CandidateError ? error.code : "CHECK_FAILED");
    process.exitCode = 1;
  }
}
