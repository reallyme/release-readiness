// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { posix } from "node:path";

export function createWorkflowEvidence({
  parseWorkflowJobScalar,
  unquoteWorkflowScalar,
  fail,
  root,
  readText,
  assertWorkflowPermissionsPolicy,
  extractWorkflowJobs,
  extractWorkflowSteps,
  countLeadingSpaces,
  readWorkflowStepInputs,
  conditionIsStaticallyFalse,
  stripWorkflowInlineComment,
  resolveRepositoryPath,
  assertRepositoryDirectory,
  assertRegularFile,
}) {
  const parseWorkflowNeeds = (path, job) => {
    const scalar = parseWorkflowJobScalar(path, job, "needs");
    if (scalar === null) {
      return [];
    }
    if (scalar.startsWith("[") && scalar.endsWith("]")) {
      return scalar
        .slice(1, -1)
        .split(",")
        .map((value) => unquoteWorkflowScalar(value))
        .filter((value) => value.length !== 0);
    }
    if (!/^[A-Za-z0-9_-]+$/u.test(scalar)) {
      fail(`${path} job ${job.name} uses an unsupported needs declaration`);
    }
    return [scalar];
  };

  const trackedKaniHarnesses = () => {
    const args = [
      "grep", "-I", "-l", "-z", "-E", "-e",
      // Also match harnesses gated as `#[cfg_attr(kani, kani::proof)]`.
      "^[[:space:]]*#\\[[[:space:]]*(cfg_attr[[:space:]]*\\([^]]*,[[:space:]]*)?(::)?kani::proof(_for_contract)?([[:space:]]|\\(|\\)|\\]|,)",
      "--", "*.rs",
    ];
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16_777_216 });
    if (result.error !== undefined || (result.status !== 0 && result.status !== 1)) {
      fail("could not enumerate tracked Kani proof harnesses");
    }
    return result.stdout.split("\0").filter(Boolean);
  };

  const assertFormalVerificationWorkflow = (path, receiptName, { mode = "required" } = {}) => {
    if (!["required", "manual"].includes(mode)) {
      fail(`${path} formal mode must be required or manual`);
    }
    const manual = mode === "manual";
    if (manual) {
      const source = readText(path).replaceAll("\r\n", "\n");
      const normalized = source.replaceAll(/^[ \t]*#.*\n|^[ \t]*\n/gmu, "");
      const triggers = [...source.matchAll(/^(?:on|'on'|"on")\s*:/gmu)];
      // The dispatch ref defines github.sha. There is no second source input
      // whose checkout could disagree with the run's recorded candidate.
      if (receiptName !== undefined || triggers.length !== 1 ||
          !/^on:(?: workflow_dispatch\n|\n  workflow_dispatch:\n)(?=[^ \t]|$)/mu.test(normalized)) {
        fail(`${path} manual formal verification must use only workflow_dispatch without inputs or a reusable receipt`);
      }
    }
    assertWorkflowPermissionsPolicy({ path, workflow: { contents: "read" } });
    const jobs = extractWorkflowJobs(path);
    const lines = jobs[0]?.lines ?? [];
    const jobBlock = lines.findIndex((line) => /^jobs:\s*$/u.test(line));
    // Match the same job set GitHub will see. A quoted key or an inline
    // mapping must never disappear from the proof aggregate's needs.
    const firstAfterJobs = lines.findIndex((line, index) =>
      index > jobBlock && /^[^ #\t]/u.test(line));
    const topLevelJobs = lines.slice(jobBlock + 1, firstAfterJobs < 0 ? undefined : firstAfterJobs)
      .filter((line) => /^ {2}[^ #\t]/u.test(line));
    const jobNames = new Set(jobs.map((job) => job.name));
    const receipt = jobs.find((job) => job.name === receiptName);
    if ((!manual && receipt === undefined) || jobs.length === 0 || jobNames.size !== jobs.length ||
        topLevelJobs.length !== jobs.length ||
        topLevelJobs.some((line) => !/^  [A-Za-z0-9_-]+:[ \t]*$/u.test(line))) {
      fail(`${path} must use block-form job IDs${manual ? " for every proof job" : " and define a distinct job that reports verified_sha"}`);
    }
    if (!manual) {
      const receiptOutputs = receipt.lines.slice(receipt.start + 1, receipt.end);
      const outputBlocks = [...receiptOutputs.keys()].filter((index) =>
        /^ {4}(?:outputs|"outputs"|'outputs'):/u.test(receiptOutputs[index]));
      if (outputBlocks.length !== 1 || !/^ {4}outputs:[ \t]*$/u.test(receiptOutputs[outputBlocks[0]]) ||
          !/^ {6}verified_sha: \$\{\{ github\.sha \}\}[ \t]*$/u.test(receiptOutputs[outputBlocks[0] + 1] ?? "") ||
          receiptOutputs.filter((line) => /^ {6}(?:verified_sha|"verified_sha"|'verified_sha'):/u.test(line)).length !== 1) {
        fail(`${path} job ${receiptName} must report the candidate with outputs.verified_sha`);
      }
    }
    const stepsByJob = Map.groupBy(extractWorkflowSteps(path), (step) => step.job);
    const scripts = new Set();
    for (const job of jobs) {
      const location = `${path} job ${job.name}`;
      const readProperty = (key) => parseWorkflowJobScalar(path, job, key);
      if (manual && readProperty("outputs") !== null) {
        fail(`${location} manual formal verification must not report reusable verified_sha receipts or other job outputs`);
      }
      const minutes = readProperty("timeout-minutes");
      if (minutes === null || !/^[1-9][0-9]*$/u.test(minutes) || Number(minutes) > 360) {
        fail(`${location} must have an explicit timeout of 1 to 360 minutes`);
      }
      const tolerance = readProperty("continue-on-error");
      if (readProperty("if") !== null || (tolerance !== null && tolerance !== "false")) {
        fail(`${location} must run without a condition and propagate failures`);
      }
      if (readProperty("environment") !== null) {
        fail(`${location} must run without a deployment environment`);
      }
      if (readProperty("runs-on") === null || readProperty("uses") !== null) {
        fail(`${location} must run on a declared GitHub-hosted runner`);
      }
      const needs = parseWorkflowNeeds(path, job);
      if (job === receipt && jobs.length > 1) {
        if (new Set(needs).size !== jobs.length - 1 || needs.length !== jobs.length - 1 ||
            jobs.some((candidate) => candidate !== receipt && !needs.includes(candidate.name))) {
          fail(`${location} must depend on every formal verification job`);
        }
        if (readProperty("strategy") !== null) {
          fail(`${location} must report one result for all proof jobs`);
        }
        continue;
      }
      if (needs.length !== 0) {
        fail(`${location} must run independently of the other proof jobs`);
      }
      const steps = stepsByJob.get(job.name) ?? [];
      const verificationSteps = steps.filter((step) => step.name === "Verify proof obligations");
      if (verificationSteps.length !== 1) {
        fail(`${location} must define one Verify proof obligations step`);
      }
      const [step] = verificationSteps;
      if (step.run === null || step.uses !== null || step.condition !== null ||
          (step.continueOnError !== null && step.continueOnError !== "false")) {
        fail(`${location} must run Verify proof obligations unconditionally and propagate failures`);
      }
      const shell = job.lines.slice(step.index + 1, step.end).filter((line) =>
        countLeadingSpaces(line) === step.indent + 2 && /^\s*(?:shell|"shell"|'shell'):/u.test(line));
      if (shell.length !== 1 || shell[0].trim() !== "shell: bash") {
        fail(`${location} must use shell: bash for Verify proof obligations so piped failures propagate`);
      }
      if (step.workingDirectory !== ".") {
        fail(`${location} must run Verify proof obligations from the repository root`);
      }
      const commands = step.run.trim().split("\n");
      const scriptCommand = /^bash -e -o pipefail (scripts\/(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.sh)$/u;
      const unchanged = 'git diff --no-ext-diff --exit-code "$GITHUB_SHA" --';
      const verifySha = 'test "$(git rev-parse --verify HEAD)" = "$GITHUB_SHA"';
      const script = scriptCommand.exec(commands[2] ?? "")?.[1];
      if (commands.length !== 5 || commands[0] !== verifySha || commands[1] !== unchanged ||
          script === undefined || commands[3] !== verifySha || commands[4] !== unchanged) {
        fail(`${location} must verify the checked out SHA and tracked inputs before and after running the proof script`);
      }
      scripts.add(script);
      const prematureSteps = job.lines.slice(job.start + 1, step.index).filter((line) =>
        countLeadingSpaces(line) === step.indent && /^\s*-\s+/u.test(line));
      if (prematureSteps.length !== steps.filter((candidate) => candidate.index < step.index).length) {
        fail(`${location} must use named setup steps before Verify proof obligations`);
      }
      const checkout = steps.findLast((candidate) =>
        candidate.index < step.index && /^actions\/checkout@/u.test(candidate.uses ?? "") &&
        readWorkflowStepInputs(location, candidate, job.lines).get("path") === undefined);
      if (checkout === undefined || checkout.condition !== null ||
          (checkout.continueOnError !== null && checkout.continueOnError !== "false") ||
          !/^actions\/checkout@[0-9a-f]{40}$/u.test(checkout.uses ?? "")) {
        fail(`${location} must check out the candidate before running proofs`);
      }
      const inputs = readWorkflowStepInputs(location, checkout, job.lines);
      if (inputs.get("persist-credentials") !== "false" ||
          (inputs.has("ref") && inputs.get("ref") !== "${{ github.sha }}") ||
          (inputs.has("repository") && inputs.get("repository") !== "${{ github.repository }}")) {
        fail(`${location} must check out the candidate SHA without persisting credentials`);
      }
    }
    return scripts;
  };

  const assertWorkflowJobs = (path, expectedJobs) => {
    if (
      expectedJobs === null ||
      typeof expectedJobs !== "object" ||
      Array.isArray(expectedJobs)
    ) {
      fail(`${path} workflow job policy must be an object`);
    }
    const jobs = extractWorkflowJobs(path);
    const jobsByName = new Map(jobs.map((job) => [job.name, job]));
    for (const job of jobs) {
      const condition = parseWorkflowJobScalar(path, job, "if");
      if (conditionIsStaticallyFalse(condition)) {
        fail(`${path} job ${job.name} is statically disabled`);
      }
      for (const dependency of parseWorkflowNeeds(path, job)) {
        if (!jobsByName.has(dependency)) {
          fail(`${path} job ${job.name} needs unknown job ${dependency}`);
        }
      }
    }
    for (const [jobName, policy] of Object.entries(expectedJobs)) {
      const job = jobsByName.get(jobName);
      if (job === undefined) {
        fail(`${path} is missing required job ${jobName}`);
      }
      const expectedNeeds = policy?.needs ?? [];
      if (
        !Array.isArray(expectedNeeds) ||
        expectedNeeds.some((value) => typeof value !== "string")
      ) {
        fail(`${path} job ${jobName} expected needs must be an array of strings`);
      }
      const actualNeeds = parseWorkflowNeeds(path, job);
      if (
        actualNeeds.length !== expectedNeeds.length ||
        actualNeeds.some((value) => !expectedNeeds.includes(value))
      ) {
        fail(`${path} job ${jobName} dependency chain changed`);
      }
    }
  };

  const readWorkflowStepWithValues = (step, lines) => {
    const inputs = new Map();
    const withKey = /^(?:with|"with"|'with'):\s*$/u;
    let inWith = false;
    for (let index = step.index + 1; index < step.end; index += 1) {
      const rawLine = lines[index];
      const line = stripWorkflowInlineComment(rawLine).trimEnd();
      if (line.trim().length === 0) continue;
      const depth = countLeadingSpaces(line);
      if (depth === step.indent + 2) {
        inWith = withKey.test(line.trimStart());
        continue;
      }
      if (!inWith || depth !== step.indent + 4) continue;
      const match = /^([a-zA-Z0-9_-]+):\s*(.*)$/u.exec(line.trimStart());
      if (match === null) continue;
      const [, key, rawValue] = match;
      if (/^[|>][+-]?$/u.test(rawValue)) {
        const blockLines = [];
        let blockIndent = null;
        while (index + 1 < step.end) {
          const next = lines[index + 1];
          if (next.trim().length === 0) {
            blockLines.push("");
            index += 1;
            continue;
          }
          const nextIndent = countLeadingSpaces(next);
          if (nextIndent <= step.indent + 4) break;
          blockIndent ??= nextIndent;
          blockLines.push(next.slice(Math.min(blockIndent, next.length)));
          index += 1;
        }
        inputs.set(key, blockLines.join("\n"));
      } else {
        inputs.set(key, unquoteWorkflowScalar(rawValue));
      }
    }
    return inputs;
  };

  const gitignoreMatchesPath = (candidatePath) => {
    const normalized = candidatePath
      .replace(/\$\{\{[^}]*\}\}/gu, "placeholder")
      .replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*/gu, "placeholder")
      .replace(/^\.\//u, "")
      .replace(/\/+/gu, "/")
      .replace(/\/$/u, "");
    if (normalized.length === 0) return false;
    const segments = normalized.split("/");
    const scopes = [""];
    for (let index = 0; index < segments.length - 1; index += 1) {
      scopes.push(segments.slice(0, index + 1).join("/"));
    }
    const patternToRegex = (rawPattern) => {
      const anchored = rawPattern.startsWith("/") || rawPattern.includes("/");
      const body = rawPattern.replace(/^\//u, "");
      const escaped = body
        .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
        .replace(/\*\*\//gu, "(?:.*/)?")
        .replace(/\*\*/gu, ".*")
        .replace(/\*/gu, "[^/]*")
        .replace(/\?/gu, "[^/]");
      return new RegExp(anchored ? `^${escaped}(?:/.*)?$` : `(?:^|/)${escaped}(?:/.*)?$`, "u");
    };
    let ignored = false;
    for (const scope of scopes) {
      const ignoreFile = scope.length === 0 ? ".gitignore" : `${scope}/.gitignore`;
      const absolute = resolveRepositoryPath(ignoreFile, "gitignore");
      if (!existsSync(absolute)) continue;
      const rel = scope.length === 0 ? normalized : normalized.slice(scope.length + 1);
      for (const rawLine of readText(ignoreFile).split(/\r?\n/u)) {
        const trimmed = rawLine.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
        const negated = trimmed.startsWith("!");
        const pattern = (negated ? trimmed.slice(1) : trimmed).replace(/\/$/u, "");
        if (pattern.length === 0) continue;
        if (patternToRegex(pattern).test(rel)) {
          ignored = !negated;
        }
      }
    }
    return ignored;
  };

  const assertWorkflowPrivacyWiring = (policy = {}) => {
    const workflows = policy.workflows ?? null;
    const workflowFiles = workflows === null
      ? readdirSync(assertRepositoryDirectory(policy.workflowDirectory ?? ".github/workflows", "workflow directory"))
          .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
          .sort()
          .map((name) => posix.join(policy.workflowDirectory ?? ".github/workflows", name))
      : workflows;
    for (const workflow of workflowFiles) {
      const lines = readText(workflow).replace(/\r\n/gu, "\n").split("\n");
      const steps = extractWorkflowSteps(workflow);
      const seenIdsByJob = new Map();
      for (const step of steps) {
        const jobIds = seenIdsByJob.get(step.job) ?? new Set();
        seenIdsByJob.set(step.job, jobIds);
        // Verify steps.<id>.outcome references resolve to a preceding step in the same job.
        if (typeof step.condition === "string") {
          for (const match of step.condition.matchAll(/\bsteps\.([A-Za-z_][A-Za-z0-9_-]*)\.outcome\b/gu)) {
            if (!jobIds.has(match[1])) {
              fail(`${workflow} step ${step.name} references unknown preceding step id ${match[1]} in its condition`);
            }
          }
        }
        const idLine = lines.slice(step.index, step.end)
          .find((line) => countLeadingSpaces(line) === step.indent + 2 && /^\s*id:\s*([A-Za-z_][A-Za-z0-9_-]*)\s*(?:#.*)?$/u.test(line));
        if (idLine !== undefined) {
          const idMatch = /^\s*id:\s*([A-Za-z_][A-Za-z0-9_-]*)/u.exec(idLine);
          if (idMatch !== null) jobIds.add(idMatch[1]);
        }

        // F-07: check-artifact-privacy rejects gitignored paths unless a reviewed
        // release-payload capability is explicitly configured. Wiring it onto a
        // gitignored crash-artifact path without release-payload deterministically
        // fails on crash and silently discards all crash artifacts.
        if (step.uses === "./.github/actions/check-artifact-privacy") {
          const inputs = readWorkflowStepWithValues(step, lines);
          const rawPath = inputs.get("path") ?? "";
          const releasePayload = (inputs.get("release-payload") ?? "").trim();
          const patterns = rawPath.split(/\r?\n/u).map((entry) => entry.trim()).filter((entry) => entry.length > 0 && !entry.startsWith("!"));
          if (patterns.length === 0) {
            fail(`${workflow} step ${step.name} invokes check-artifact-privacy without a path input`);
          }
          if (releasePayload.length === 0) {
            for (const pattern of patterns) {
              if (gitignoreMatchesPath(pattern)) {
                fail(`${workflow} step ${step.name} runs check-artifact-privacy on gitignored path ${pattern} without a release-payload capability`);
              }
            }
          }
        }

        // F-01: check_release_privacy.py rejects gitignored paths (such as build/npm/...)
        // unless an explicit --release-payload capability is passed, causing publish-time
        // workflows to fail deterministically.
        if (typeof step.run === "string") {
          for (const rawCommand of step.run.split(/\r?\n/u)) {
            const command = rawCommand.trim();
            if (command.length === 0 || command.startsWith("#")) continue;
            const scriptMatch = /\b(?:python3?|node)\s+(scripts\/check_(?:repository|release|artifact)_privacy\.(?:py|mjs))\b(.*)$/u.exec(command);
            if (scriptMatch === null) continue;
            const [, scriptPath, rest] = scriptMatch;
            assertRegularFile(scriptPath, `workflow privacy script in ${workflow}`);
            if (scriptPath === "scripts/check_release_privacy.py") {
              const args = [...rest.matchAll(/"([^"]+)"|'([^']+)'|(\S+)/gu)].map((m) => m[1] ?? m[2] ?? m[3]);
              const hasReleasePayload = args.some((arg) => arg === "--release-payload" || arg.startsWith("--release-payload="));
              const targets = args.filter((arg, index) =>
                !arg.startsWith("-") &&
                args[index - 1] !== "--release-payload" &&
                args[index - 1] !== "--root");
              if (!hasReleasePayload) {
                for (const target of targets) {
                  if (gitignoreMatchesPath(target)) {
                    fail(`${workflow} step ${step.name} runs check_release_privacy.py on gitignored path ${target} without --release-payload`);
                  }
                }
              }
            }
          }
        }
      }
    }
  };

  return {
    assertWorkflowJobs,
    assertWorkflowPrivacyWiring,
    trackedKaniHarnesses,
    assertFormalVerificationWorkflow,
  };
}
