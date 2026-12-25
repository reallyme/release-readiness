// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createWorkflowJobs } from "./core-workflow-jobs.mjs";
import { createWorkflowScalars } from "./core-workflow-scalars.mjs";
import { PolicyError, POLICY_ERROR_CODES } from "./diagnostics.mjs";

function requiredCommandMatches(run, command, allowArguments) {
  if (run === command) return true;
  return allowArguments && run.startsWith(command) && /^(?: +[\w=./-]+)+$/u.test(run.slice(command.length));
}

// Evidence must identify a single executable command in an unconditional,
// blocking job. Never combine a step name and command from separate jobs.
export function hasRequiredRunStep(path, source, name, command, allowArguments = false) {
  if (typeof command !== "string" || !command.trim() || /[\r\n;&|`<>$]/u.test(command)) return false;
  return requiredSteps(path, source).filter(step =>
    (name === null || step.name === name) && requiredCommandMatches(step.run, command, allowArguments)).length === 1;
}

function requiredSteps(path, source, repositoryFiles) {
  const fail = () => { throw new PolicyError(POLICY_ERROR_CODES.INVALID_POLICY_CONFIG, "invalid workflow evidence"); };
  const scalars = createWorkflowScalars({ fail });
  const jobs = createWorkflowJobs({ ...scalars, readText: () => source, fail });
  const required = [];
  const { readWorkflowStepInputs } = createWorkflowSteps({ ...scalars, ...jobs, fail });
  try {
    const workflow = jobs.readPublicWorkflow(path);
    for (const [job, fields] of workflow.jobs) {
      if (fields.has("if") || fields.has("continue-on-error")) continue;
      const steps = fields.get("steps");
      if (steps?.value !== "") continue;
      const entries = jobs.extractWorkflowStepsFromLines(path, workflow.lines, steps.index + 1, steps.end, job, true);
      const checkouts = [];
      for (const step of entries) {
        if (repositoryFiles && /^actions\/checkout@/iu.test(step.uses ?? "")) {
          checkouts.push({ step, inputs: readWorkflowStepInputs(path, step, workflow.lines) });
        }
        if (step.uses || step.condition !== null || step.continueOnError !== null || !step.run) continue;
        const run = scalars.normalizeWorkflowRunCommand(step.run);
        const directory = step.workingDirectory;
        if (repositoryFiles && directory !== null && !ownCheckout(directory, checkouts, repositoryFiles)) continue;
        required.push({ name: step.name, directory, run });
      }
    }
  } catch (error) {
    if (error instanceof PolicyError) return [];
    throw error;
  }
  return required;
}

// A working directory only names this checkout when the job actually placed
// the candidate there. Sibling checkouts cannot supply any of its tracked files.
function shadowsCheckout(target, directory, files) {
  const root = directory.toLowerCase();
  const path = target.toLowerCase();
  if (path === root || root.startsWith(path + "/")) return true;
  if (!path.startsWith(root + "/")) return false;
  const prefix = path.slice(root.length + 1);
  for (const file of files) {
    const tracked = file.toLowerCase();
    if (tracked === prefix || tracked.startsWith(prefix + "/") || prefix.startsWith(tracked + "/")) return true;
  }
  return false;
}

function ownCheckout(directory, checkouts, files) {
  const literal = /^(?:[.a-zA-Z0-9_-]+\/)*[.a-zA-Z0-9_-]+$/u;
  let matched = false;
  for (const { step, inputs } of checkouts) {
    const target = inputs.get("path");
    if (!target || !literal.test(target) || target.split("/").some(p => p === "." || p === "..") ||
        !/^actions\/checkout@[a-f0-9]{40}$/u.test(step.uses)) return false;
    if (target !== directory) {
      if (shadowsCheckout(target, directory, files)) return false;
      continue;
    }
    if (matched || step.condition !== null || step.continueOnError !== null ||
        inputs.get("persist-credentials") !== "false" ||
        [...inputs.keys()].some(k => !["path", "persist-credentials", "fetch-depth"].includes(k))) return false;
    matched = true;
  }
  return matched;
}

// Only direct process invocations from the repository root identify a
// command. The source graph must separately establish exclusive use.
export function workflowCommands(trackedFiles, readText) {
  const commands = new Set();
  for (const path of trackedFiles) {
    if (!/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(path)) continue;
    const source = readText(path);
    if (/^\s*["']?defaults["']?\s*:/mu.test(source)) continue;
    for (const { run } of requiredSteps(path, source, trackedFiles)) {
      const match = /^(?:node +(?:\.\/)?([\w./-]+\.mjs)|python3 +(?:-B +)?(?:\.\/)?([\w./-]+\.py))(?: +(?:[\w=./-]+|"\$\{?\w+\}?"|'\$\{\{ +matrix\.[\w-]+ +\}\}'))*$/u.exec(run);
      if (match) commands.add(match[1] ?? match[2]);
    }
  }
  return commands;
}

export function createWorkflowSteps({
  extractWorkflowJobs,
  readText,
  extractWorkflowStepsFromLines,
  fail,
  countLeadingSpaces,
  normalizeWorkflowRunCommand,
  unquoteWorkflowScalar,
  assertRepositoryDirectory,
  requireTracked,
  assertWorkflowChangePathCovered,
  stripWorkflowInlineComment,
}) {
  const extractWorkflowSteps = (path, { includeUnnamed = false } = {}) => {
    const jobs = extractWorkflowJobs(path);
    if (jobs.length === 0) {
      const lines = readText(path).replace(/\r\n/gu, "\n").split("\n");
      return extractWorkflowStepsFromLines(path, lines, 0, lines.length, null, includeUnnamed);
    }
    return jobs.flatMap((job) => {
      const stepHeaders = [];
      for (let index = job.start + 1; index < job.end; index += 1) {
        if (/^ {4}steps:\s*$/u.test(job.lines[index])) {
          stepHeaders.push(index);
        }
      }
      if (stepHeaders.length === 0) {
        return [];
      }
      if (stepHeaders.length > 1) {
        fail(`${path} job ${job.name} defines steps more than once`);
      }
      let stepsEnd = job.end;
      for (let index = stepHeaders[0] + 1; index < job.end; index += 1) {
        const line = job.lines[index];
        if (
          line.trim().length !== 0 &&
          !line.trimStart().startsWith("#") &&
          countLeadingSpaces(line) <= 4
        ) {
          stepsEnd = index;
          break;
        }
      }
      return extractWorkflowStepsFromLines(
        path,
        job.lines,
        stepHeaders[0] + 1,
        stepsEnd,
        job.name,
        includeUnnamed,
      );
    });
  };

  const findWorkflowStep = (path, stepName, jobName = null) => {
    if (typeof stepName !== "string" || stepName.length === 0) {
      fail(`${path} workflow step policy requires a step name`);
    }
    if (jobName !== null && (typeof jobName !== "string" || jobName.length === 0)) {
      fail(`${path} workflow step ${stepName} job must be null or a non-empty string`);
    }
    const steps = extractWorkflowSteps(path).filter(
      (candidate) =>
        candidate.name === stepName && (jobName === null || candidate.job === jobName),
    );
    const location = jobName === null ? stepName : `${jobName}/${stepName}`;
    if (steps.length === 0) {
      fail(`${path} is missing workflow step ${location}`);
    }
    if (steps.length > 1) {
      fail(`${path} defines workflow step ${location} more than once`);
    }
    return steps[0];
  };

  const conditionIsStaticallyFalse = (condition) => {
    if (condition === null) {
      return false;
    }
    const normalized = condition
      .replace(/^\$\{\{\s*/u, "")
      .replace(/\s*\}\}$/u, "")
      .trim()
      .toLowerCase();
    return normalized === "false" || normalized === "0";
  };

  const assertWorkflowRunStep = (
    path,
    stepName,
    expectedRun,
    jobName = null,
    expectedWorkingDirectory = null,
  ) => {
    if (typeof expectedRun !== "string" || expectedRun.length === 0) {
      fail(`${path} step ${stepName} requires an expected run command`);
    }
    const step = findWorkflowStep(path, stepName, jobName);
    if (step.run === null) {
      fail(`${path} step ${stepName} does not define a run command`);
    }
    if (conditionIsStaticallyFalse(step.condition)) {
      fail(`${path} step ${stepName} is statically disabled`);
    }
    if (
      expectedWorkingDirectory !== null &&
      step.workingDirectory !== expectedWorkingDirectory
    ) {
      fail(`${path} step ${stepName} must run from ${expectedWorkingDirectory}`);
    }
    const actual = normalizeWorkflowRunCommand(step.run);
    const expected = normalizeWorkflowRunCommand(expectedRun);
    if (actual !== expected) {
      fail(`${path} step ${stepName} run command changed`);
    }
    return step;
  };

  const assertWorkflowUsesStep = (path, stepName, expectedUses, jobName = null) => {
    if (typeof expectedUses !== "string" || expectedUses.length === 0) {
      fail(`${path} step ${stepName} requires an expected action`);
    }
    const step = findWorkflowStep(path, stepName, jobName);
    const expected = unquoteWorkflowScalar(expectedUses);
    if (step.uses !== expected) {
      fail(`${path} step ${stepName} must use ${expected}`);
    }
    if (conditionIsStaticallyFalse(step.condition)) {
      fail(`${path} step ${stepName} is statically disabled`);
    }
  };

  // Keep action identity in policy while leaving the immutable revision in the
  // workflow, where dependency update tooling can propose a reviewed change.
  const assertWorkflowUsesStepPinnedTo = (path, stepName, action, jobName = null) => {
    if (
      typeof action !== "string" ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(action)
    ) {
      fail(`${path} step ${stepName} requires an action repository`);
    }
    const step = findWorkflowStep(path, stepName, jobName);
    const prefix = `${action}@`;
    if (
      typeof step.uses !== "string" ||
      !step.uses.startsWith(prefix) ||
      !/^[0-9a-f]{40}$/u.test(step.uses.slice(prefix.length))
    ) {
      fail(`${path} step ${stepName} must use ${action} pinned to a full commit SHA`);
    }
    if (conditionIsStaticallyFalse(step.condition)) {
      fail(`${path} step ${stepName} is statically disabled`);
    }
  };

  const parseWorkflowJobScalar = (path, job, key) => {
    const matches = [];
    const property = new RegExp(`^ {4}(?:${key}|"${key}"|'${key}'):\\s*(.*?)\\s*$`, "u");
    for (let index = job.start + 1; index < job.end; index += 1) {
      const match = property.exec(job.lines[index]);
      if (match !== null) {
        matches.push(unquoteWorkflowScalar(match[1]));
      }
    }
    if (matches.length > 1) {
      fail(`${path} job ${job.name} defines ${key} more than once`);
    }
    return matches[0] ?? null;
  };

  const assertRequiredVerificationStep = (policy, label, paths, verifyStep) => {
    const { workflow, job, step, run: command, workingDirectory } = policy ?? {};
    const required = verifyStep === undefined
      ? [workflow, job, step, command]
      : [workflow, job, step];
    if (!required.every(
      (value) => typeof value === "string" && value.trim().length !== 0,
    )) {
      fail(`${label} requires a workflow, job, step${verifyStep === undefined ? ", and run command" : ""}`);
    }
    if (workingDirectory !== undefined) {
      assertRepositoryDirectory(workingDirectory, `${label} working directory`);
    }
    requireTracked(workflow);
    for (const path of paths) {
      assertWorkflowChangePathCovered(workflow, path);
    }

    const jobs = extractWorkflowJobs(workflow).filter((candidate) => candidate.name === job);
    if (jobs.length !== 1) {
      fail(`${workflow} must define verification job ${job} exactly once`);
    }
    const verificationJob = jobs[0];
    // Resolve the effective directory at the step, job, and workflow levels.
    // Require explicit policy when CI uses a directory other than the root.
    const readDefaultDirectory = (lines, start, end, indent) => {
      const defaultsHeader = new RegExp(`^ {${indent}}(?:defaults|"defaults"|'defaults'):\\s*(.*?)\\s*$`, "u");
      const runHeader = /^\s*(?:run|"run"|'run'):\s*(.*?)\s*$/u;
      const directoryKey = /^\s*(?:working-directory|"working-directory"|'working-directory'):\s*(.*?)\s*$/u;
      let directory = null;
      for (let index = start; index < end; index += 1) {
        const defaults = defaultsHeader.exec(lines[index]);
        if (defaults === null) {
          continue;
        }
        if (unquoteWorkflowScalar(defaults[1]).length !== 0) {
          fail(`${workflow} verification requires block-form run defaults`);
        }
        let inRun = false;
        for (let cursor = index + 1; cursor < end; cursor += 1) {
          const line = lines[cursor];
          if (stripWorkflowInlineComment(line).trim().length === 0) {
            continue;
          }
          const depth = countLeadingSpaces(line);
          if (depth <= indent) {
            break;
          }
          if (depth === indent + 2) {
            const run = runHeader.exec(line);
            inRun = run !== null;
            if (inRun && unquoteWorkflowScalar(run[1]).length !== 0) {
              fail(`${workflow} verification requires block-form run defaults`);
            }
          } else if (inRun && depth === indent + 4) {
            const configured = directoryKey.exec(line);
            if (configured !== null) {
              if (directory !== null) {
                fail(`${workflow} defines more than one default working directory`);
              }
              directory = unquoteWorkflowScalar(configured[1]);
            }
          }
        }
      }
      return directory;
    };
    const { lines, start, end } = verificationJob;
    const workflowStep = verifyStep === undefined
      ? assertWorkflowRunStep(workflow, step, command, job)
      : findWorkflowStep(workflow, step, job);
    const effectiveDirectory = workflowStep.workingDirectory ??
      readDefaultDirectory(lines, start + 1, end, 4) ??
      readDefaultDirectory(lines, 0, lines.length, 0) ?? ".";
    if (effectiveDirectory !== (workingDirectory ?? ".")) {
      fail(`${workflow} ${job}/${step} working directory does not match the policy`);
    }
    // Each declared lane must expose failures to CI and run for the workflow's
    // configured change events. These gates are separate from optional test jobs.
    if (parseWorkflowJobScalar(workflow, verificationJob, "if") !== null || workflowStep.condition !== null) {
      fail(`${workflow} ${job}/${step} must run without an if condition`);
    }
    const jobTolerance = parseWorkflowJobScalar(workflow, verificationJob, "continue-on-error");
    if ([jobTolerance, workflowStep.continueOnError].some((value) => value !== null && value !== "false")) {
      fail(`${workflow} ${job}/${step} must fail CI when verification fails`);
    }
    if (verifyStep !== undefined) {
      verifyStep(workflowStep, lines);
    }
    return workflowStep;
  };

  const readWorkflowStepInputs = (location, step, lines) => {
    const inputs = new Map();
    const withKey = /^(?:with|"with"|'with'):\s*(.*)$/u;
    let inWith = false;
    let hasWith = false;
    for (const rawLine of lines.slice(step.index + 1, step.end)) {
      const line = stripWorkflowInlineComment(rawLine).trimEnd();
      if (line.trim().length === 0) {
        continue;
      }
      const depth = countLeadingSpaces(line);
      if (depth === step.indent + 2) {
        const mapping = withKey.exec(line.trimStart());
        inWith = mapping !== null;
        if (mapping !== null && (hasWith || mapping[1].length !== 0)) {
          fail(`${location} must use one block-form with mapping`);
        }
        hasWith ||= inWith;
        continue;
      }
      if (inWith) {
        const input = /^([a-zA-Z0-9_-]+):\s*(.+)$/u.exec(line.trimStart());
        if (depth !== step.indent + 4 || input === null || inputs.has(input[1])) {
          fail(`${location} has an unsupported or duplicate installer input`);
        }
        inputs.set(input[1], unquoteWorkflowScalar(input[2]));
      }
    }
    return inputs;
  };

  return {
    assertRequiredVerificationStep,
    extractWorkflowSteps,
    readWorkflowStepInputs,
    assertWorkflowRunStep,
    parseWorkflowJobScalar,
    conditionIsStaticallyFalse,
    assertWorkflowUsesStepPinnedTo,
    assertWorkflowUsesStep,
  };
}
