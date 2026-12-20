// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { record, shaPattern, positiveId } from "./release-config.mjs";
import { spawnSync } from "node:child_process";
import { hasToolingJobEvidence, selectToolingRun } from "./tooling-compatibility.mjs";

// GitHub names the temporary branch for a merge queue entry after the target
// branch, the PR number and the base commit the queue built on.
const mergeQueueBranch = /^gh-readonly-queue\/main\/pr-[1-9][0-9]*-[0-9a-f]{40}$/u;

const exactRun = (run, repository, sha, workflow) =>
  record(run) && run.path === workflow &&
    typeof run.head_repository?.full_name === "string" &&
    run.head_repository.full_name.toLowerCase() === repository.toLowerCase() &&
    run.head_sha === sha &&
    run.status === "completed" && run.conclusion === "success" &&
    Number.isSafeInteger(run.id) && run.id > 0 &&
    Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0;

const exactMainRun = (run, repository, sha, workflow) =>
  exactRun(run, repository, sha, workflow) && run.head_branch === "main";

// A merge queue fast-forwards main to the exact commit it tested, so a queue
// run is evidence for that SHA once the SHA is confirmed to be on main.
const qualifyingCiRun = (run, repository, sha, mergeQueue) => {
  if (!exactRun(run, repository, sha, ".github/workflows/ci.yml")) return false;
  if (run.event === "merge_group") {
    return mergeQueue && typeof run.head_branch === "string" && mergeQueueBranch.test(run.head_branch);
  }
  return ["push", "workflow_dispatch"].includes(run.event) && run.head_branch === "main";
};

// Bound the history searched for carried-forward lane results. A lane whose
// last successful run is older than this needs a fresh dispatch.
const MAX_CARRY_FORWARD_RUNS = 100;
const CARRY_FORWARD_BUDGET_MS = 45_000;
const REQUEST_TIMEOUT_MS = 30_000;

const passedRequiredCi = (jobs, run, sha) => {
  const gates = jobs.filter((job) => job?.name === "Required CI");
  return gates.length === 1 && gates[0].run_id === run.id && gates[0].head_sha === sha &&
    gates[0].status === "completed" && gates[0].conclusion === "success";
};

// GitHub reports the jobs of a reusable-workflow lane as `lane / job`, and a
// lane whose caller job was skipped as a single job under the lane's key. Any
// other shape is "unknown" and is never treated as evidence either way.
export function laneOutcome(jobs, lane) {
  const prefix = `${lane} / `;
  const laneJobs = jobs.filter((job) =>
    typeof job?.name === "string" && (job.name === lane || job.name.startsWith(prefix)));
  if (laneJobs.length === 1 && laneJobs[0].name === lane &&
      laneJobs[0].status === "completed" && laneJobs[0].conclusion === "skipped") {
    return "skipped";
  }
  if (laneJobs.length > 0 && laneJobs.every((job) => job.name !== lane && job.status === "completed") &&
      laneJobs.some((job) => job.conclusion === "success")) {
    return "ran";
  }
  return "unknown";
}

// Required CI proves that the lanes the change plan scheduled passed. A lane
// the plan skipped was only shown to be unaffected by that one change, which
// says nothing about the tree if an earlier commit left it failing or untested.
// A skipped lane therefore needs its own evidence: a successful run of that
// lane at an ancestor commit, with none of the lane's inputs changed since.
// The `lanes` rules are the scope job's, so "unchanged" means the same thing
// here as it does when CI decides to skip the lane.
export function findCarriedLaneEvidence(lanes, history, repository, sha, mergeQueue, {
  listJobs, isAncestor, changedPaths, timeRemaining = () => Infinity,
}) {
  const missing = new Map(lanes.map((lane) => [lane.name, lane]));
  const evidence = new Map();
  const seen = new Set();
  const candidates = history.filter((run) => {
    if (typeof run?.head_sha !== "string" || !shaPattern.test(run.head_sha) || run.head_sha === sha ||
        seen.has(run.id) || !qualifyingCiRun(run, repository, run.head_sha, mergeQueue)) {
      return false;
    }
    seen.add(run.id);
    return true;
  }).sort((a, b) => b.id - a.id).slice(0, MAX_CARRY_FORWARD_RUNS);
  for (const run of candidates) {
    if (missing.size === 0 || timeRemaining() === 0) break;
    const jobs = listJobs(run);
    // A history run needs an explicit lane result even when it was a manual
    // dispatch, because that commit's configuration may not have had the lane.
    if (jobs === null || !passedRequiredCi(jobs, run, run.head_sha)) continue;
    const ran = [...missing.values()].filter((lane) => laneOutcome(jobs, lane.name) === "ran");
    if (ran.length === 0) continue;
    const base = run.head_sha;
    if (!isAncestor(base)) continue;
    const changed = changedPaths(base);
    if (changed === null) continue;
    for (const lane of ran) {
      if (!lane.inputsChanged(changed)) {
        evidence.set(lane.name, { runId: run.id, runAttempt: run.run_attempt, sha: base });
        missing.delete(lane.name);
      }
    }
  }
  return missing.size === 0 ? evidence : null;
}

// Accept results attached to the standard workflow, repository, branch, SHA
// and run attempt. Unscoped lanes cannot be skipped without failing Required
// CI. A path-scoped lane must have run in the selected run or carry forward
// an earlier result. A manual dispatch has no comparison base and runs every
// lane, and this SHA's ci.yml is the checked standard render, so a dispatch
// at the release SHA qualifies by construction.
export function findPublicCiRun(runs, repository, sha, listJobs, {
  acceptsRun = () => true, mergeQueue = false, lanes = [], carryForward = () => null,
} = {}) {
  const candidates = runs.filter((run) => qualifyingCiRun(run, repository, sha, mergeQueue));
  candidates.sort((a, b) => b.id - a.id);
  for (const run of candidates) {
    const jobs = listJobs(run);
    if (!passedRequiredCi(jobs, run, sha) || !acceptsRun(run)) continue;
    let carried = new Map();
    if (run.event !== "workflow_dispatch") {
      const outcomes = lanes.filter((lane) => lane.scoped).map((lane) => [lane, laneOutcome(jobs, lane.name)]);
      if (outcomes.some(([, outcome]) => outcome === "unknown")) continue;
      const skipped = outcomes.filter(([, outcome]) => outcome === "skipped").map(([lane]) => lane);
      if (skipped.length > 0) {
        carried = carryForward(skipped);
        if (carried === null) continue;
      }
    }
    return { runId: run.id, runAttempt: run.run_attempt, carried };
  }
  return null;
}

function actionsData(context, endpoint, field, { firstPage = false, timeRemaining } = {}) {
  const { fail } = context;
  const timeout = Math.min(timeRemaining?.() ?? REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MS);
  if (timeout === 0) return null;
  const pagination = firstPage ? [] : ["--paginate", "--slurp"];
  const response = spawnSync("gh", ["api", "--hostname", "github.com", ...pagination, endpoint], {
    encoding: "utf8", maxBuffer: 16_777_216, timeout,
  });
  if (timeRemaining !== undefined && response.error?.code === "ETIMEDOUT") return null;
  if (response.error !== undefined || response.status !== 0) {
    fail("could not read release evidence from GitHub Actions");
  }
  let pages;
  try {
    const data = JSON.parse(response.stdout);
    pages = firstPage ? [data] : data;
  } catch {
    fail("GitHub Actions returned invalid release evidence");
  }
  if (!Array.isArray(pages) || pages.length === 0 ||
      pages.some((page) => !Array.isArray(page?.[field]))) {
    fail("GitHub Actions returned incomplete release evidence");
  }
  return pages.flatMap((page) => page[field]);
}

const listRuns = (context, repository, workflow, sha) => actionsData(
  context,
  `repos/${repository}/actions/workflows/${workflow}/runs?branch=main&head_sha=${sha}&status=success&per_page=100`,
  "workflow_runs",
);

export function assertPublicToolingRuns(context, repository, sha, workflows) {
  const root = `repos/${repository}/actions`;
  for (const [workflow, requiredJobs] of workflows) {
    // Include incomplete attempts. An earlier green run cannot cover a
    // failed, cancelled, or running check on the same candidate.
    const runs = actionsData(context,
      `${root}/workflows/${workflow}/runs?branch=main&head_sha=${sha}&per_page=100`, "workflow_runs");
    const run = selectToolingRun(runs, repository, sha, workflow);
    if (run === null) {
      context.fail(`the candidate needs a successful latest ${workflow} run on main`);
    }
    const jobs = actionsData(context, `${root}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, "jobs");
    if (!hasToolingJobEvidence(jobs, run, requiredJobs)) {
      context.fail(`the candidate needs successful required security jobs and steps in ${workflow}`);
    }
  }
}

const listMergeQueueRuns = (context, repository, sha) => actionsData(
  context,
  `repos/${repository}/actions/workflows/ci.yml/runs?event=merge_group&head_sha=${sha}&status=success&per_page=100`,
  "workflow_runs",
);

// `base...head` compares through the merge base. An `ahead` or `identical`
// status with nothing behind means main contains the selected commit.
export function containsCommit(comparison) {
  return record(comparison) && ["ahead", "identical"].includes(comparison.status) &&
    comparison.behind_by === 0;
}

// Whether `head` contains `base`. API and parse failures stop the release
// rather than being read as "not contained", which would hide outages.
function commitContains(context, repository, base, head, timeRemaining) {
  const timeout = Math.min(timeRemaining?.() ?? REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MS);
  if (timeout === 0) return null;
  const response = spawnSync("gh", [
    "api", "--hostname", "github.com", `repos/${repository}/compare/${base}...${head}?per_page=1`,
  ], { encoding: "utf8", maxBuffer: 16_777_216, timeout });
  if (timeRemaining !== undefined && response.error?.code === "ETIMEDOUT") return null;
  if (response.error !== undefined || response.status !== 0) {
    context.fail("could not compare release evidence commits on GitHub");
  }
  let comparison;
  try {
    comparison = JSON.parse(response.stdout);
  } catch {
    context.fail("GitHub returned an invalid commit comparison for release evidence");
  }
  return containsCommit(comparison);
}

export function assertOnMain(context, repository, sha) {
  if (!commitContains(context, repository, sha, "main")) {
    context.fail("the selected source SHA must be on main");
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

// Changed tracked paths between an ancestor and the checked-out release SHA,
// using the scope job's semantics: both trees, NUL-delimited names and no
// rename detection, so moves and deletions count on both sides. Returns null
// when the comparison cannot be made, which leaves the lane without evidence.
function changedPathsSince(base, sha, timeRemaining) {
  const runGit = (args, options) => {
    const timeout = timeRemaining();
    return timeout === 0 ? null : spawnSync("git", args, { ...options, timeout });
  };
  const present = runGit(["cat-file", "-e", `${base}^{commit}`], { stdio: "ignore" });
  if (present === null || present.error !== undefined) return null;
  if (present.status !== 0) {
    const fetched = runGit(["fetch", "--quiet", "--no-tags", "--depth=1", "origin", base], {
      stdio: "ignore",
    });
    if (fetched === null || fetched.error !== undefined || fetched.status !== 0) return null;
  }
  const diff = runGit(["diff", "--name-only", "--no-renames", "-z", base, sha, "--"], {
    maxBuffer: 67_108_864,
  });
  if (diff === null || diff.error !== undefined || diff.status !== 0) return null;
  try {
    return utf8.decode(diff.stdout).split("\0").filter((path) => path.length > 0);
  } catch {
    return null;
  }
}

export function findAndroidMavenArtifact(artifacts, run, sha) {
  const name = `android-maven-${sha}`;
  const matches = artifacts.filter((artifact) => artifact?.name === name);
  if (matches.length !== 1) return null;
  const [artifact] = matches;
  return isRetainedRunArtifact(artifact, run, sha) ? artifact.id : null;
}

const isRetainedRunArtifact = (artifact, run, sha) =>
  positiveId(artifact.id) && artifact.expired === false &&
    Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0 &&
    typeof artifact.digest === "string" && /^sha256:[0-9a-f]{64}$/u.test(artifact.digest) &&
    artifact.workflow_run?.id === run.id && artifact.workflow_run.head_sha === sha &&
    typeof run.head_branch === "string" &&
    artifact.workflow_run.head_branch === run.head_branch;

function cached(cache, key, load) {
  if (!cache.has(key)) cache.set(key, load());
  return cache.get(key);
}

export function assertPublicCiRun(context, repository, sha, {
  mergeQueue = false, requireAndroidPublication = false, lanes = [],
} = {}) {
  const root = `repos/${repository}/actions`;
  const runs = listRuns(context, repository, "ci.yml", sha);
  if (mergeQueue) {
    const known = new Set(runs.map((run) => run?.id));
    runs.push(...listMergeQueueRuns(context, repository, sha).filter((run) => !known.has(run?.id)));
  }
  let androidArtifactId = null;
  const acceptsRun = (run) => {
    if (!requireAndroidPublication) return true;
    const endpoint = `${root}/runs/${run.id}/artifacts?name=android-maven-${sha}&per_page=100`;
    androidArtifactId = findAndroidMavenArtifact(actionsData(context, endpoint, "artifacts"), run, sha);
    return androidArtifactId !== null;
  };
  const jobs = new Map();
  const ancestry = new Map();
  const changes = new Map();
  const listJobs = (run, timeRemaining) => cached(jobs, `${run.id}/${run.run_attempt}`, () =>
    actionsData(context, `${root}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, "jobs", { timeRemaining }));
  let history;
  let deadline;
  const timeRemaining = () => Math.max(0, Math.ceil(deadline - performance.now()));
  const carriedBySkippedSet = new Map();
  const carryForward = (skipped) => {
    const key = skipped.map(({ name }) => name).sort().join(",");
    return cached(carriedBySkippedSet, key, () => {
      deadline ??= performance.now() + CARRY_FORWARD_BUDGET_MS;
      const options = { firstPage: true, timeRemaining };
      history ??= [
        ...(actionsData(context, `${root}/workflows/ci.yml/runs?branch=main&status=success&per_page=100`, "workflow_runs", options) ?? []),
        ...(mergeQueue
          ? actionsData(context, `${root}/workflows/ci.yml/runs?event=merge_group&status=success&per_page=100`, "workflow_runs", options) ?? []
          : []),
      ];
      return findCarriedLaneEvidence(skipped, history, repository, sha, mergeQueue, {
        listJobs: (run) => listJobs(run, timeRemaining),
        isAncestor: (base) => cached(ancestry, base, () => commitContains(context, repository, base, sha, timeRemaining)),
        changedPaths: (base) => cached(changes, base, () => changedPathsSince(base, sha, timeRemaining)),
        timeRemaining,
      });
    });
  };
  const selected = findPublicCiRun(runs, repository, sha, listJobs, { acceptsRun, mergeQueue, lanes, carryForward });
  if (selected === null) {
    const remedy = "Dispatch CI on main at this SHA to run every lane.";
    if (requireAndroidPublication) {
      context.fail(`Maven preflight needs successful Required CI with a retained tested Android publication for this SHA. ${remedy}`);
    }
    context.fail(`the selected source SHA needs successful Required CI, and each path-scoped lane must have run for it or have an unchanged earlier result. ${remedy}`);
  }
  // Pushes and queue runs record the SHA they tested, not whether it is still
  // on main. A force push or a queue entry that never merged must not qualify.
  assertOnMain(context, repository, sha);
  return { ciRunId: selected.runId, ciRunAttempt: selected.runAttempt, androidArtifactId, carriedLanes: selected.carried };
}

export { exactMainRun, isRetainedRunArtifact, listRuns, actionsData };
