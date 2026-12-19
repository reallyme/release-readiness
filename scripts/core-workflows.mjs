// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { posix, relative } from "node:path";
import {
  escapeRegExpLiteral,
  scrubHashCommentsPreservingStrings,
} from "./core-scrub.mjs";

const RUST_RELEASE_TOOLCHAIN = "1.100.1";
const CARGO_DENY_INSTALL_ACTION = "taiki-e/install-action";

export function createWorkflowPolicies({
  root,
  fail,
  coreModuleUrl,
  releaseReadinessVersion,
  reportPolicy,
  requireTracked,
  resolveRepositoryPath,
  assertRegularFile,
  assertRepositoryDirectory,
  assertPathsAbsent,
  readText,
  listFiles,
  loadTrackedFiles,
  assertContains,
  assertNotContains,
  readCargoMetadata,
  assertNoUpstreamBuffaDependencies,
  isUpstreamBuffaPackage,
}) {
  const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

  const assertNodeWorkflowJobsPinNode = (workflowOptions = {}) => {
    const workflowDirectoryPath = workflowOptions.workflowDirectory ?? ".github/workflows";
    const workflowDirectory = assertRepositoryDirectory(
      workflowDirectoryPath,
      "workflow directory",
    );
    const nodeVersion = workflowOptions.nodeVersion ?? null;
    const minimumNodeMajor = 26;
    const isSupportedNodeVersion = (value) => {
      if (typeof value !== "string") {
        return false;
      }
      const match = /^(\d+)(?:\.\d+\.\d+)?$/u.exec(value);
      if (match === null) {
        return false;
      }
      const major = Number(match[1]);
      return Number.isSafeInteger(major) && major >= minimumNodeMajor;
    };
    if (
      nodeVersion !== null &&
      !isSupportedNodeVersion(nodeVersion)
    ) {
      fail(`Node workflow version policy must be numeric and at least ${minimumNodeMajor}`);
    }
    const nodeToolCommands = workflowOptions.nodeToolCommands ?? [
      "node",
      "npm",
      "npx",
      "pnpm",
      "yarn",
      "corepack",
      "bun",
    ];
    if (
      !Array.isArray(nodeToolCommands) ||
      nodeToolCommands.some(
        (command) => typeof command !== "string" || !/^[A-Za-z0-9_-]+$/u.test(command),
      )
    ) {
      fail("Node workflow tool policy must be an array of command names");
    }
    const nodeToolPattern = new RegExp(
      `\\b(?:${nodeToolCommands.map(escapeRegExp).join("|")})\\b`,
      "u",
    );
    for (const workflowFile of readdirSync(workflowDirectory).filter((name) => /\.ya?ml$/u.test(name))) {
      const workflowPath = `${workflowDirectoryPath}/${workflowFile}`;
      const workflow = readPublicWorkflow(workflowPath);
      const defaultShell = (fields, indent) => {
        const defaults = fields.get("defaults");
        if (defaults === undefined) return undefined;
        const run = workflow.block(defaults, indent).get("run");
        return run === undefined ? undefined : workflow.value(workflow.block(run, indent + 2).get("shell"));
      };
      const workflowShell = defaultShell(workflow.fields, 2);
      for (const [job, fields] of workflow.jobs) {
        const definition = fields.get("steps");
        if (definition === undefined || definition.value === "[]") {
          continue;
        }
        const location = `${workflowPath} job ${job}`;
        const steps = extractWorkflowStepsFromLines(
          workflowPath, workflow.lines, definition.index + 1, definition.end, job, true,
        );
        // Compare the parsed steps with the sequence so unknown forms cannot
        // silently omit a command from the toolchain check.
        const headers = [];
        for (let index = definition.index + 1; index < definition.end; index += 1) {
          const line = workflow.lines[index];
          if (/^ {0,6}[^ #\t]/u.test(line)) headers.push(index);
        }
        if (definition.value !== "" || headers.length !== steps.length ||
            steps.some((step, index) => step.index !== headers[index])) {
          fail(`${location} must use explicit block workflow steps`);
        }
        let runsNode = false;
        const installedVersions = [];
        const jobShell = defaultShell(fields, 6) ?? workflowShell;
        for (const step of steps) {
          const stepFields = workflow.block({ value: "", index: step.index, end: step.end }, step.indent + 2);
          if (["run", "uses"].some((field) => stepFields.has(field) && step[field] === null)) {
            fail(`${location} must use explicit run and uses fields`);
          }
          if (nodeToolCommands.length > 0 && step.run !== null) {
            const commands = step.run.replace(/^[ \t]*#.*$/gmu, "");
            const shell = workflow.value(stepFields.get("shell")) ?? jobShell ?? "";
            runsNode ||= nodeToolPattern.test(commands) || nodeToolPattern.test(shell);
          }
          if (/^actions\/setup-node@[^\s#]+$/u.test(step.uses ?? "")) {
            const setup = stepFields.get("with");
            const inputs = setup === undefined ? undefined : workflow.block(setup, step.indent + 4);
            installedVersions.push(workflow.value(inputs?.get("node-version")));
          }
        }
        if (!runsNode && installedVersions.length === 0) {
          continue;
        }
        if (installedVersions.length === 0) {
          fail(`${location} uses Node tooling without actions/setup-node`);
        }
        const pinnedNodeVersion = installedVersions.some((actualVersion) =>
          nodeVersion === null ? isSupportedNodeVersion(actualVersion) : actualVersion === nodeVersion,
        );
        if (!pinnedNodeVersion) {
          const requirement =
            nodeVersion === null ? `a numeric Node version of at least ${minimumNodeMajor}` : `Node ${nodeVersion}`;
          fail(`${location} must pin ${requirement}`);
        }
      }
    }
  };

  const normalizeWorkflowRunCommand = (command) =>
    command
      .replace(/\r\n/gu, "\n")
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      .trim();

  const stripWorkflowInlineComment = (value) => {
    let quote = null;
    for (let index = 0; index < value.length; index += 1) {
      const character = value[index];
      if (quote !== null) {
        if (character === quote && value[index - 1] !== "\\") {
          quote = null;
        }
        continue;
      }
      if (character === '"' || character === "'") {
        quote = character;
        continue;
      }
      if (character === "#" && (index === 0 || /\s/u.test(value[index - 1]))) {
        return value.slice(0, index);
      }
    }
    return value;
  };

  const unquoteWorkflowScalar = (value) => {
    const trimmed = stripWorkflowInlineComment(value).trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  };

  const parseWorkflowInlineSequence = (path, label, value) => {
    const trimmed = stripWorkflowInlineComment(value).trim();
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
      fail(`${path} ${label} must use a block sequence or a simple inline sequence`);
    }
    const contents = trimmed.slice(1, -1).trim();
    if (contents.length === 0) {
      fail(`${path} ${label} sequence must not be empty`);
    }
    const entries = contents.split(",").map((entry) => unquoteWorkflowScalar(entry));
    if (entries.some((entry) => entry.length === 0 || entry.includes(","))) {
      fail(`${path} ${label} contains an unsupported inline sequence entry`);
    }
    return entries;
  };

  const parseWorkflowBlockSequence = (path, lines, headerIndex, headerIndent, label) => {
    const entries = [];
    for (let index = headerIndex + 1; index < lines.length; index += 1) {
      const line = lines[index];
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) {
        continue;
      }
      const indent = countLeadingSpaces(line);
      if (indent <= headerIndent) {
        break;
      }
      const entryMatch = /^\s*-\s+(.+?)\s*$/u.exec(line);
      if (indent !== headerIndent + 2 || entryMatch === null) {
        fail(`${path} ${label} must be a flat sequence`);
      }
      const entry = unquoteWorkflowScalar(entryMatch[1]);
      if (entry.length === 0) {
        fail(`${path} ${label} contains an empty entry`);
      }
      entries.push(entry);
    }
    if (entries.length === 0) {
      fail(`${path} ${label} sequence must not be empty`);
    }
    return entries;
  };

  const normalizeWorkflowCoveragePath = (path, value) => {
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      value.trim() !== value ||
      value.includes("\\")
    ) {
      fail(`${path} workflow coverage path must be a canonical repository-relative path`);
    }
    const absolute = resolveRepositoryPath(value, "workflow coverage path");
    const normalized = relative(root, absolute).replaceAll("\\", "/");
    if (normalized === "." || normalized !== value) {
      fail(`${path} workflow coverage path must be a canonical repository-relative path`);
    }
    return normalized;
  };

  const assertWorkflowChangePathCovered = (path, requiredPath) => {
    const normalizedPath = normalizeWorkflowCoveragePath(path, requiredPath);
    const lines = readText(path).replace(/\r\n/gu, "\n").split("\n");
    const onHeaders = lines
      .map((line, index) => ({
        index,
        match: /^(?:on|"on"|'on'):\s*(.*?)\s*$/u.exec(line),
      }))
      .filter((entry) => entry.match !== null);
    if (onHeaders.length !== 1) {
      fail(`${path} must define exactly one top-level on trigger`);
    }

    const changeEvents = new Set(["pull_request", "pull_request_target", "push"]);
    const onHeader = onHeaders[0];
    const inlineTrigger = stripWorkflowInlineComment(onHeader.match[1]).trim();
    if (process.env.RELEASE_READINESS_CORE_URL === coreModuleUrl &&
        process.env.RELEASE_READINESS_ENFORCED_VERSION === releaseReadinessVersion) {
      // The pinned runner supplies this map only after checking the managed
      // caller against the tracked lane plan. Apply its actual change scope
      // to the same inputs required for directly triggered workflows.
      let lanes;
      try {
        lanes = JSON.parse(process.env.RELEASE_READINESS_STANDARD_CI_PATHS ?? "{}");
      } catch {
        fail("could not read the pinned runner's standard CI coverage");
      }
      const rules = lanes?.[path];
      if (Array.isArray(rules)) {
        if (rules.length === 0 || rules.some(
          (rule) => typeof rule === "string" && (rule.endsWith("/")
            ? normalizedPath.startsWith(rule)
            : normalizedPath === rule),
        )) {
          return;
        }
        fail(`${path} standard CI lane does not cover changes to ${normalizedPath}`);
      }
    }
    if (inlineTrigger.length !== 0) {
      const events = inlineTrigger.startsWith("[")
        ? parseWorkflowInlineSequence(path, "on trigger", inlineTrigger)
        : [unquoteWorkflowScalar(inlineTrigger)];
      if (events.some((event) => changeEvents.has(event))) {
        return;
      }
      fail(`${path} does not run for source changes`);
    }

    let onEnd = lines.length;
    for (let index = onHeader.index + 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (
        line.trim().length !== 0 &&
        !line.trimStart().startsWith("#") &&
        countLeadingSpaces(line) === 0
      ) {
        onEnd = index;
        break;
      }
    }

    const eventHeaders = [];
    for (let index = onHeader.index + 1; index < onEnd; index += 1) {
      const match = /^ {2}([A-Za-z0-9_-]+):\s*(.*?)\s*$/u.exec(lines[index]);
      if (match !== null) {
        eventHeaders.push({ index, name: match[1], value: match[2] });
      }
    }
    if (eventHeaders.length === 0) {
      fail(`${path} on trigger mapping must not be empty`);
    }
    const eventNames = new Set();
    for (const event of eventHeaders) {
      if (eventNames.has(event.name)) {
        fail(`${path} on trigger defines ${event.name} more than once`);
      }
      eventNames.add(event.name);
    }

    for (const [eventIndex, event] of eventHeaders.entries()) {
      if (!changeEvents.has(event.name)) {
        continue;
      }
      const eventValue = stripWorkflowInlineComment(event.value).trim();
      if (eventValue === "{}") {
        return;
      }
      if (eventValue.length !== 0) {
        fail(`${path} ${event.name} trigger must be a mapping or an empty mapping`);
      }

      const eventEnd = eventHeaders[eventIndex + 1]?.index ?? onEnd;
      const filterHeaders = [];
      for (let index = event.index + 1; index < eventEnd; index += 1) {
        const match = /^ {4}(?:([a-z-]+)|"([a-z-]+)"|'([a-z-]+)'):\s*(.*?)\s*$/u.exec(lines[index]);
        if (match !== null) {
          filterHeaders.push({ index, name: match[1] ?? match[2] ?? match[3], value: match[4] });
        }
      }
      // A push filtered only by tag never runs for a branch change, even if
      // the event has no path filter. Branch and tag filters may coexist.
      if (event.name === "push" &&
          filterHeaders.some(({ name }) => name === "tags" || name === "tags-ignore") &&
          !filterHeaders.some(({ name }) => name === "branches" || name === "branches-ignore")) {
        continue;
      }
      const pathFilters = filterHeaders.filter((filter) => filter.name === "paths");
      const ignoreFilters = filterHeaders.filter((filter) => filter.name === "paths-ignore");
      if (pathFilters.length > 1 || ignoreFilters.length > 1) {
        fail(`${path} ${event.name} trigger defines a path filter more than once`);
      }
      if (pathFilters.length !== 0 && ignoreFilters.length !== 0) {
        fail(`${path} ${event.name} trigger cannot combine paths and paths-ignore`);
      }
      if (pathFilters.length === 0 && ignoreFilters.length === 0) {
        return;
      }
      if (pathFilters.length === 0) {
        // Proving that an ignore glob cannot suppress the checker requires the
        // complete GitHub pattern grammar. Fail closed instead of approximating
        // that security boundary with a subtly different matcher.
        continue;
      }

      const filter = pathFilters[0];
      const inlinePaths = stripWorkflowInlineComment(filter.value).trim();
      const entries =
        inlinePaths.length === 0
          ? parseWorkflowBlockSequence(path, lines, filter.index, 4, `${event.name} paths`)
          : parseWorkflowInlineSequence(path, `${event.name} paths`, inlinePaths);
      if (
        entries.every((entry) => !entry.startsWith("!")) &&
        entries.includes(normalizedPath)
      ) {
        return;
      }
    }

    fail(`${path} does not cover changes to ${normalizedPath}`);
  };

  const countLeadingSpaces = (line) => {
    const match = /^ */u.exec(line);
    return match?.[0].length ?? 0;
  };

  const extractWorkflowStepsFromLines = (path, lines, start, end, jobName = null, includeUnnamed = false) => {
    const steps = [];
    const firstItem = jobName === null ? undefined : lines.slice(start, end).find(
      (line) => stripWorkflowInlineComment(line).trim().length !== 0,
    );
    const listIndent = firstItem === undefined ? null : countLeadingSpaces(firstItem);
    for (let index = start; index < end; index += 1) {
      const itemMatch = /^(\s*)-\s+([A-Za-z][A-Za-z0-9-]*):\s*(.*?)\s*$/u.exec(lines[index]);
      if (itemMatch === null || (!includeUnnamed && itemMatch[2] !== "name")) {
        continue;
      }

      const stepIndent = itemMatch[1].length;
      if (listIndent !== null && stepIndent !== listIndent) {
        continue;
      }
      const name = itemMatch[2] === "name" ? unquoteWorkflowScalar(itemMatch[3]) : null;
      let stepEnd = end;
      for (let cursor = index + 1; cursor < end; cursor += 1) {
        const candidate = lines[cursor];
        if (countLeadingSpaces(candidate) === stepIndent && /^\s*-\s+/u.test(candidate)) {
          stepEnd = cursor;
          break;
        }
      }

      let run = null;
      let uses = null;
      let condition = null;
      let continueOnError = null;
      let workingDirectory = null;
      for (let cursor = index; cursor < stepEnd; cursor += 1) {
        const line = cursor === index ? lines[cursor].replace(/^(\s*)- /u, "$1  ") : lines[cursor];
        if (countLeadingSpaces(line) !== stepIndent + 2) {
          continue;
        }
        const runMatch = /^(\s*)run:\s*(.*)\s*$/u.exec(line);
        if (runMatch !== null) {
          if (run !== null) {
            fail(`${path} step ${name} defines run more than once`);
          }
          const runIndent = runMatch[1].length;
          const marker = runMatch[2].trim();
          if (marker === ">") {
            fail(`${path} step ${name} uses an unsupported folded run scalar`);
          }
          if (/^[>|][-+]?$/u.test(marker)) {
            const blockLines = [];
            for (let blockCursor = cursor + 1; blockCursor < stepEnd; blockCursor += 1) {
              const blockLine = lines[blockCursor];
              if (blockLine.trim().length !== 0 && countLeadingSpaces(blockLine) <= runIndent) {
                break;
              }
              blockLines.push(blockLine);
            }
            const nonBlankIndents = blockLines
              .filter((line) => line.trim().length !== 0)
              .map((line) => countLeadingSpaces(line));
            const blockIndent =
              nonBlankIndents.length === 0 ? runIndent + 2 : Math.min(...nonBlankIndents);
            const normalizedBlockLines = blockLines.map((line) =>
              line.slice(Math.min(blockIndent, line.length)).trimEnd(),
            );
            run = marker.startsWith(">")
              ? normalizedBlockLines
                  .map((line) => line.trim())
                  .filter((line) => line.length !== 0)
                  .join(" ")
              : normalizedBlockLines.join("\n");
          } else {
            run = unquoteWorkflowScalar(marker);
          }
        }

        const usesMatch = /^\s*uses:\s*(.+?)\s*$/u.exec(line);
        if (usesMatch !== null) {
          if (uses !== null) {
            fail(`${path} step ${name} defines uses more than once`);
          }
          uses = unquoteWorkflowScalar(usesMatch[1]);
        }

        const conditionMatch = /^\s*(?:if|"if"|'if')[ \t]*:\s*(.*?)\s*$/u.exec(line);
        if (conditionMatch !== null) {
          if (condition !== null) {
            fail(`${path} step ${name} defines if more than once`);
          }
          condition = unquoteWorkflowScalar(conditionMatch[1]);
        }

        const continueOnErrorMatch = /^\s*(?:continue-on-error|"continue-on-error"|'continue-on-error')[ \t]*:\s*(.*)$/u.exec(line);
        if (continueOnErrorMatch !== null) {
          if (continueOnError !== null) {
            fail(`${path} step ${name} defines continue-on-error more than once`);
          }
          continueOnError = unquoteWorkflowScalar(continueOnErrorMatch[1]);
        }

        const workingDirectoryMatch = /^\s*(?:working-directory|"working-directory"|'working-directory'):\s*(.*?)\s*$/u.exec(
          line,
        );
        if (workingDirectoryMatch !== null) {
          if (workingDirectory !== null) {
            fail(`${path} step ${name} defines working-directory more than once`);
          }
          workingDirectory = unquoteWorkflowScalar(workingDirectoryMatch[1]);
        }
      }

      steps.push({
        condition, continueOnError, job: jobName, name, run, uses, workingDirectory,
        index, end: stepEnd, indent: stepIndent,
      });
    }
    return steps;
  };

  const extractWorkflowJobs = (path) => {
    const lines = readText(path).replace(/\r\n/gu, "\n").split("\n");
    const jobsLine = lines.findIndex((line) => /^jobs:\s*$/u.test(line));
    if (jobsLine === -1) {
      return [];
    }
    const headers = [];
    for (let index = jobsLine + 1; index < lines.length; index += 1) {
      const match = /^  ([A-Za-z0-9_-]+):\s*$/u.exec(lines[index]);
      if (match !== null) {
        headers.push({ name: match[1], index });
      }
    }
    return headers.map((header, index) => ({
      name: header.name,
      start: header.index,
      end: headers[index + 1]?.index ?? lines.length,
      lines,
    }));
  };

  // Read the structural YAML used by the public workflow gates. Keep the
  // mapping syntax explicit so aliases, merge keys and flow mappings cannot
  // introduce jobs or override properties outside the checks.
  const readWorkflowMapping = (path, lines, start, end, indent) => {
    const fields = new Map();
    const key = /^(?:([A-Za-z0-9_-]+)|'([A-Za-z0-9_-]+)'|"([A-Za-z0-9_-]+)")[ \t]*:(?:[ \t]+(.*)|$)/u;
    let last;
    for (let index = start; index < end; index += 1) {
      const line = stripWorkflowInlineComment(lines[index]).trimEnd();
      if (line.trim().length === 0 || countLeadingSpaces(line) > indent) continue;
      const match = countLeadingSpaces(line) === indent ? key.exec(line.slice(indent)) : null;
      if (match === null) fail(`${path} must use explicit block workflow mappings`);
      const name = match[1] ?? match[2] ?? match[3];
      if (fields.has(name)) fail(`${path} defines ${name} more than once in a workflow mapping`);
      if (last !== undefined) last.end = index;
      last = { value: match[4]?.trim() ?? "", index, end };
      fields.set(name, last);
    }
    return fields;
  };

  const readPublicWorkflow = (path, source = readText(path)) => {
    const lines = source.split(/\r?\n/u);
    const fields = readWorkflowMapping(path, lines, 0, lines.length, 0);
    const jobsBlock = fields.get("jobs");
    if (jobsBlock?.value !== "" || lines[jobsBlock.index].trimEnd() !== "jobs:") {
      fail(`${path} must use an explicit jobs block`);
    }
    const definitions = readWorkflowMapping(path, lines, jobsBlock.index + 1, jobsBlock.end, 2);
    if (definitions.size === 0) fail(`${path} must define at least one workflow job`);
    const jobs = new Map();
    for (const [name, field] of definitions) {
      // The step reader also requires canonical, unquoted job IDs.
      if (field.value !== "" || !/^[A-Za-z_][A-Za-z0-9_-]*$/u.test(name) ||
          lines[field.index].trimEnd() !== `  ${name}:`) {
        fail(`${path} must use explicit block-form workflow job IDs`);
      }
      jobs.set(name, readWorkflowMapping(path, lines, field.index + 1, field.end, 4));
    }
    const block = (field, indent) => {
      if (field?.value !== "") fail(`${path} must use an explicit block for this workflow mapping`);
      return readWorkflowMapping(path, lines, field.index + 1, field.end, indent);
    };
    const value = (field) => {
      if (field === undefined) return undefined;
      if (lines.slice(field.index + 1, field.end).some((line) => !/^\s*(?:#|$)/u.test(line))) {
        fail(`${path} must use a single-line workflow scalar here`);
      }
      return unquoteWorkflowScalar(field.value);
    };
    const sequence = (field, indent, label) => {
      if (field.value !== "") {
        value(field);
        return parseWorkflowInlineSequence(path, label, field.value);
      }
      return parseWorkflowBlockSequence(path, lines.slice(0, field.end), field.index, indent, label);
    };
    return { lines, fields, jobs, block, sequence, value, scalar: unquoteWorkflowScalar };
  };

  const parseWorkflowPermissionBlock = (path, lines, headerIndex, headerIndent, label) => {
    const permissions = new Map();
    for (let index = headerIndex + 1; index < lines.length; index += 1) {
      const line = lines[index];
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) {
        continue;
      }
      const indent = countLeadingSpaces(line);
      if (indent <= headerIndent) {
        break;
      }
      const match = /^\s*([A-Za-z0-9_-]+):\s*(read|write|none)\s*(?:#.*)?$/u.exec(line);
      if (indent !== headerIndent + 2 || match === null) {
        fail(`${path} ${label} permissions must be a flat explicit mapping`);
      }
      if (permissions.has(match[1])) {
        fail(`${path} ${label} permission ${match[1]} is defined more than once`);
      }
      permissions.set(match[1], match[2]);
    }
    if (permissions.size === 0) {
      fail(`${path} ${label} permissions mapping must not be empty`);
    }
    return permissions;
  };

  const validateExpectedPermissions = (path, label, value) => {
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Object.entries(value).some(
        ([scope, access]) =>
          !/^[A-Za-z0-9_-]+$/u.test(scope) ||
          !["read", "write", "none"].includes(access),
      )
    ) {
      fail(`${path} ${label} expected permissions must be an explicit mapping`);
    }
    return new Map(Object.entries(value));
  };

  const assertPermissionMapsEqual = (path, label, actual, expected) => {
    if (
      actual.size !== expected.size ||
      [...expected].some(([scope, access]) => actual.get(scope) !== access)
    ) {
      fail(`${path} ${label} permissions changed`);
    }
  };

  const assertWorkflowPermissionsPolicy = (policy) => {
    const { path, workflow, jobs = {} } = policy ?? {};
    if (typeof path !== "string" || path.length === 0) {
      fail("workflow permissions policy requires a path");
    }
    const expectedWorkflow = validateExpectedPermissions(path, "workflow", workflow);
    if (jobs === null || typeof jobs !== "object" || Array.isArray(jobs)) {
      fail(`${path} expected job permissions must be an explicit mapping`);
    }

    const lines = readText(path).replace(/\r\n/gu, "\n").split("\n");
    const workflowHeaders = lines
      .map((line, index) => ({ index, matches: /^permissions:\s*$/u.test(line) }))
      .filter((entry) => entry.matches);
    if (workflowHeaders.length !== 1) {
      fail(`${path} must define exactly one top-level permissions mapping`);
    }
    const actualWorkflow = parseWorkflowPermissionBlock(
      path,
      lines,
      workflowHeaders[0].index,
      0,
      "workflow",
    );
    assertPermissionMapsEqual(path, "workflow", actualWorkflow, expectedWorkflow);

    const actualJobs = new Map();
    for (const job of extractWorkflowJobs(path)) {
      const headers = [];
      for (let index = job.start + 1; index < job.end; index += 1) {
        if (/^ {4}permissions:\s+\S/u.test(lines[index])) {
          fail(`${path} job ${job.name} permissions must be a flat explicit mapping`);
        }
        if (/^ {4}permissions:\s*$/u.test(lines[index])) {
          headers.push(index);
        }
      }
      if (headers.length > 1) {
        fail(`${path} job ${job.name} defines permissions more than once`);
      }
      if (headers.length === 1) {
        actualJobs.set(
          job.name,
          parseWorkflowPermissionBlock(path, lines, headers[0], 4, `job ${job.name}`),
        );
      }
    }

    const expectedJobs = new Map();
    for (const [jobName, permissions] of Object.entries(jobs)) {
      if (!/^[A-Za-z0-9_-]+$/u.test(jobName)) {
        fail(`${path} expected job permission name is invalid`);
      }
      expectedJobs.set(
        jobName,
        validateExpectedPermissions(path, `job ${jobName}`, permissions),
      );
    }
    if (
      actualJobs.size !== expectedJobs.size ||
      [...actualJobs.keys()].some((jobName) => !expectedJobs.has(jobName))
    ) {
      fail(`${path} jobs with explicit permissions changed`);
    }
    for (const [jobName, expected] of expectedJobs) {
      const actual = actualJobs.get(jobName);
      if (actual === undefined) {
        fail(`${path} job ${jobName} is missing explicit permissions`);
      }
      assertPermissionMapsEqual(path, `job ${jobName}`, actual, expected);
    }
  };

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

  const assertPublicPolicyWorkflow = (path, job, selfCheck) => {
    const verify = assertRequiredVerificationStep({
      workflow: path, job, step: "Run release readiness checks",
      run: selfCheck ? "npm run check" : "node .release-readiness/scripts/run-consumer-check.mjs",
    }, "public CI policy", []);
    const steps = extractWorkflowSteps(path).filter((step) => step.job === job);
    const lines = readPublicWorkflow(path).lines;
    const checkoutInputs = (directory) => {
      const checkout = steps.findLast((step) =>
        step.index < verify.index && /^actions\/checkout@/u.test(step.uses ?? "") &&
        (readWorkflowStepInputs(path, step, lines).get("path") ?? ".") === directory);
      if (checkout === undefined || checkout.condition !== null ||
          (checkout.continueOnError !== null && checkout.continueOnError !== "false") ||
          !/^actions\/checkout@[0-9a-f]{40}$/u.test(checkout.uses)) {
        fail(`${path} must check out ${directory} with pinned actions/checkout before running policy`);
      }
      return readWorkflowStepInputs(path, checkout, lines);
    };
    const source = checkoutInputs(".");
    if (source.get("persist-credentials") !== "false" ||
        (source.has("ref") && source.get("ref") !== "${{ github.sha }}") ||
        (source.has("repository") && source.get("repository") !== "${{ github.repository }}")) {
      fail(`${path} must check out the policy candidate SHA without persisting credentials`);
    }
    if (selfCheck) return;
    const inputs = checkoutInputs(".release-readiness");
    if (inputs.get("repository") !== "reallyme/release-readiness" ||
        !/^[0-9a-f]{40}$/u.test(inputs.get("ref") ?? "") ||
        inputs.get("persist-credentials") !== "false") {
      fail(`${path} must pin reallyme/release-readiness to a full commit SHA without persisting credentials`);
    }
  };

  const assertFuzzLockfileWorkflow = (workflow, job) => {
    const command = "cargo metadata --manifest-path fuzz/Cargo.toml --locked --format-version 1";
    const check = assertRequiredVerificationStep({
      workflow, job, step: "Verify fuzz lockfile is current",
    }, "fuzz lockfile verification", [], (step) => {
      const run = normalizeWorkflowRunCommand(step.run ?? "");
      if (run !== command && run !== `${command} > /dev/null`) {
        fail(`${workflow} must resolve the fuzz dependency graph with ${command}`);
      }
    });
    // cargo-fuzz can rewrite the lockfile, so checking later can hide staleness.
    const fuzz = /^\s*cargo(?:[ \t]+\S+)?[ \t]+fuzz[ \t]+(?:build|run)(?:\s|$)/mu;
    if (extractWorkflowSteps(workflow).some((step) =>
      step.job === job && step.index < check.index && fuzz.test(step.run ?? ""))) {
      fail(`${workflow} must verify the fuzz lockfile before building or running fuzz targets`);
    }
  };

  const assertCargoDenyInstallStep = (workflow, job, name, step, lines) => {
    const location = `${workflow} ${job}/${name}`;
    if (step.run !== null && step.uses !== null) {
      fail(`${location} must define one installation method`);
    }
    if (step.run !== null) {
      const command = normalizeWorkflowRunCommand(step.run);
      const exactInstall = new RegExp(`^cargo \\+${escapeRegExpLiteral(RUST_RELEASE_TOOLCHAIN)} install cargo-deny --version '=(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)' --locked(?: --force)?$`, "u");
      if (!exactInstall.test(command)) {
        fail(`${location} run command changed; pin an exact stable cargo-deny version and use --locked`);
      }
      if (command.endsWith(" --force")) {
        return;
      }

      for (const candidate of extractWorkflowSteps(workflow)) {
        if (candidate.job !== job || candidate.index >= step.index || candidate.uses === null) {
          continue;
        }
        // A restored crate cache can contain binaries without Cargo's install
        // metadata. A dedicated key separates dependency-only cache entries.
        if (/^swatinem\/rust-cache@/iu.test(candidate.uses)) {
          const inputs = readWorkflowStepInputs(location, candidate, lines);
          if (inputs.get("cache-bin") === "false" && /^[A-Za-z0-9_-]+$/u.test(inputs.get("key") ?? "")) {
            continue;
          }
        } else if (/^taiki-e\/install-action@/iu.test(candidate.uses)) {
          const inputs = readWorkflowStepInputs(location, candidate, lines);
          const tools = inputs.get("tool")?.split(/[\s,]+/u).filter(Boolean);
          if (tools?.length > 0 && tools.every((tool) =>
            /^[a-zA-Z0-9_-]+@\d+\.\d+\.\d+$/u.test(tool) && !tool.startsWith("cargo-deny@"),
          )) {
            continue;
          }
        } else if (!/^actions\/cache[@/]/iu.test(candidate.uses)) {
          continue;
        }
        fail(`${location} can collide with restored tools; use the pinned prebuilt installer, add --force, or separate binaries from the dependency cache`);
      }
      return;
    }

    const prefix = `${CARGO_DENY_INSTALL_ACTION}@`;
    if (!step.uses?.startsWith(prefix) || !/^[0-9a-f]{40}$/u.test(step.uses.slice(prefix.length))) {
      fail(`${location} must use ${CARGO_DENY_INSTALL_ACTION} pinned to a full commit SHA`);
    }
    const inputs = readWorkflowStepInputs(location, step, lines);
    if ([...inputs.keys()].some((key) => !["tool", "fallback", "checksum"].includes(key)) ||
        !/^cargo-deny@(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/u.test(inputs.get("tool") ?? "") ||
        inputs.get("fallback") !== "none" || (inputs.get("checksum") ?? "true") !== "true") {
      fail(`${location} must install an exact stable cargo-deny version with checksums and fallback: none`);
    }
  };


  const assertRustReleasePolicy = (policy, defaultCheckerPath = "scripts/check_release_readiness.mjs") => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("Rust release policy must be an object");
    }
    const {
      checkerPath = defaultCheckerPath,
      release,
      artifacts = [],
      msrv = [],
      dependencyReview,
    } = policy;
    const requireInput = (path) => {
      requireTracked(path);
      assertRegularFile(path);
    };
    const normalizeRustVersion = (version) => {
      if (typeof version !== "string" || !/^1\.(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?$/u.test(version)) {
        return null;
      }
      return version.split(".").length === 2 ? `${version}.0` : version;
    };
    const manifestPath = "Cargo.toml";
    const lockPath = "Cargo.lock";
    const toolchainPath = "rust-toolchain.toml";
    const commonInputs = [checkerPath, manifestPath, lockPath, toolchainPath];
    for (const path of commonInputs) {
      requireInput(path);
    }
    assertPathsAbsent(["rust-toolchain"]);
    const toolchainLines = scrubHashCommentsPreservingStrings(readText(toolchainPath))
      .split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    const toolchainStart = toolchainLines.indexOf("[toolchain]");
    const toolchainEnd = toolchainLines.findIndex((line, index) =>
      index > toolchainStart && line.startsWith("["),
    );
    const settings = toolchainStart < 0 ? [] : toolchainLines.slice(
      toolchainStart + 1, toolchainEnd < 0 ? undefined : toolchainEnd,
    );
    const channels = settings.filter((line) => /^(?:channel|"channel"|'channel')\s*=/u.test(line));
    const expectedChannel = new RegExp(`^channel\\s*=\\s*(["'])${escapeRegExpLiteral(RUST_RELEASE_TOOLCHAIN)}\\1$`, "u");
    if (channels.length !== 1 || !expectedChannel.test(channels[0]) ||
        settings.some((line) => /^(?:path|"path"|'path')\s*=/u.test(line))) {
      fail(`${toolchainPath} must select Rust ${RUST_RELEASE_TOOLCHAIN} in [toolchain]`);
    }

    const metadata = readCargoMetadata([
      `+${RUST_RELEASE_TOOLCHAIN}`, "metadata", "--format-version", "1", "--no-deps", "--locked", "--offline",
    ]);
    if (!Array.isArray(metadata?.packages) || !Array.isArray(metadata?.workspace_members)) {
      fail("Rust release policy requires Cargo workspace metadata");
    }
    const members = new Set(metadata.workspace_members);
    const workspacePackages = metadata.packages.filter((cargoPackage) => members.has(cargoPackage?.id));
    assertNoUpstreamBuffaDependencies(workspacePackages);
    for (const entry of readText(lockPath).split(/^\[\[package\]\]\s*$/mu).slice(1)) {
      const dependency = /^name\s*=\s*"([A-Za-z0-9_-]+)"\s*$/mu.exec(entry)?.[1];
      if (dependency !== undefined && isUpstreamBuffaPackage(dependency)) {
        fail(`${lockPath} resolves upstream ${dependency}; use its ReallyMe Buffa counterpart`);
      }
    }
    const packageVersions = new Map();
    const workspaceManifests = new Set();
    for (const cargoPackage of workspacePackages) {
      if (typeof cargoPackage.manifest_path !== "string" ||
          typeof cargoPackage.name !== "string" || !/^[A-Za-z0-9_-]+$/u.test(cargoPackage.name) ||
          (cargoPackage.publish !== null && !Array.isArray(cargoPackage.publish))) {
        fail("Rust release policy received malformed Cargo package metadata");
      }
      const path = relative(root, cargoPackage.manifest_path).replaceAll("\\", "/");
      requireInput(path);
      workspaceManifests.add(path);
      if (cargoPackage.publish?.length === 0) {
        continue;
      }
      const version = normalizeRustVersion(cargoPackage.rust_version);
      if (version === null) {
        fail(`publishable crate ${cargoPackage.name} must declare rust-version`);
      }
      packageVersions.set(cargoPackage.name, version);
    }
    // Cargo metadata with --no-deps can read an outdated lockfile. Full
    // resolution in the required CI commands enforces --locked on that graph.
    if (members.size === 0 || workspaceManifests.size !== members.size) {
      fail("Rust release policy requires metadata for every workspace member");
    }
    const workspaceInputs = [...new Set([...commonInputs, ...workspaceManifests])];
    const assertCargoTest = (lane, label, version, target, inputs) => {
      const args = [`+${version}`, "test", "--locked", ...target, "--all-features"];
      assertRequiredVerificationStep({ ...lane, run: ["cargo", ...args].join(" ") }, label, inputs);
    };
    assertCargoTest(
      release, "Rust release verification", RUST_RELEASE_TOOLCHAIN, ["--workspace"], workspaceInputs,
    );
    if (!Array.isArray(artifacts)) {
      fail("Rust release policy artifacts must be an array of release build steps");
    }
    for (const lane of artifacts) {
      const { workflow, job, step, run: command, workingDirectory } = lane ?? {};
      const tokens = typeof command === "string" ? command.split(" ") : [];
      if (typeof command !== "string" ||
          !/^[A-Za-z0-9 _./=,+@:-]+$/u.test(command) ||
          tokens[0] !== "cargo" || tokens[1] !== `+${RUST_RELEASE_TOOLCHAIN}` ||
          !["build", "package", "publish"].includes(tokens[2]) ||
          tokens.includes("--") || tokens.includes("--no-verify") || !tokens.includes("--locked")) {
        fail(`Rust artifact steps must use cargo +${RUST_RELEASE_TOOLCHAIN} build, package, or publish with --locked`);
      }
      if (typeof workflow !== "string" || typeof job !== "string" || typeof step !== "string") {
        fail("Rust artifact steps require a workflow, job, and step");
      }
      requireInput(workflow);
      if (workingDirectory !== undefined) {
        assertRepositoryDirectory(workingDirectory, "Rust artifact working directory");
      }
      assertWorkflowRunStep(workflow, step, command, job, workingDirectory ?? null);
    }
    if (!Array.isArray(msrv)) {
      fail("Rust release policy msrv must be an array of crate verification steps");
    }
    const verifiedCrates = new Set();
    for (const lane of msrv) {
      const name = lane?.package;
      if (!packageVersions.has(name) || verifiedCrates.has(name)) {
        fail("Rust MSRV steps must name distinct publishable workspace crates");
      }
      assertCargoTest(lane, `MSRV verification for ${name}`, packageVersions.get(name), ["--package", name], workspaceInputs);
      verifiedCrates.add(name);
    }
    for (const name of packageVersions.keys()) {
      if (!verifiedCrates.has(name)) {
        fail(`publishable crate ${name} is missing a CI test at its declared MSRV ${packageVersions.get(name)}`);
      }
    }

    const { workflow, job, installStep = "Install cargo-deny" } = dependencyReview ?? {};
    const denyConfig = "deny.toml";
    requireInput(denyConfig);
    const denyPrefix = `cargo +${RUST_RELEASE_TOOLCHAIN} deny --locked --workspace --all-features --config ${denyConfig} check `;
    const requiredDenyChecks = ["advisories", "licenses", "sources"];
    const allowedDenyChecks = new Set([...requiredDenyChecks, "bans"]);
    const audit = assertRequiredVerificationStep({
      ...dependencyReview,
    }, "Rust dependency review", [...workspaceInputs, denyConfig], (step) => {
      const command = typeof step.run === "string" ? normalizeWorkflowRunCommand(step.run) : "";
      if (!command.startsWith(denyPrefix)) {
        fail(`${workflow} step ${step.name} run command changed`);
      }
      const categories = command.slice(denyPrefix.length).split(" ").filter(Boolean);
      if (
        categories.length < requiredDenyChecks.length ||
        new Set(categories).size !== categories.length ||
        categories.some((category) => !allowedDenyChecks.has(category)) ||
        requiredDenyChecks.some((category) => !categories.includes(category))
      ) {
        fail(`${workflow} step ${step.name} run command changed`);
      }
    });
    const install = assertRequiredVerificationStep({
      workflow,
      job,
      step: installStep,
    }, "Cargo Deny installation", [], (step, lines) =>
      assertCargoDenyInstallStep(workflow, job, installStep, step, lines),
    );
    if (install.index >= audit.index) {
      fail(`${workflow} ${job} must install Cargo Deny before dependency review`);
    }
    reportPolicy("rust-release");
  };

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

  const assertWorkflowPolicy = (policy) => {
    const {
      path,
      required = [],
      forbidden = [],
      runSteps = [],
      usesSteps = [],
      jobs = {},
    } = policy ?? {};
    if (typeof path !== "string" || path.length === 0) {
      fail("workflow policy requires a path");
    }
    for (const [policyName, values] of [
      ["required", required],
      ["forbidden", forbidden],
    ]) {
      if (
        !Array.isArray(values) ||
        values.some((value) => typeof value !== "string")
      ) {
        fail(`${path} workflow ${policyName} policy must be an array of strings`);
      }
    }
    if (!Array.isArray(runSteps) || !Array.isArray(usesSteps)) {
      fail(`${path} workflow step policies must be arrays`);
    }
    assertWorkflowJobs(path, jobs);
    for (const needle of required) {
      assertContains(path, needle);
    }
    for (const needle of forbidden) {
      assertNotContains(path, needle);
    }
    for (const step of runSteps) {
      assertWorkflowRunStep(
        path,
        step?.name,
        step?.run,
        step?.job ?? null,
        step?.workingDirectory ?? null,
      );
    }
    for (const step of usesSteps) {
      if (step?.action !== undefined && step?.uses !== undefined) {
        fail(`${path} step ${step?.name} must select one action constraint`);
      }
      if (step?.action !== undefined) {
        assertWorkflowUsesStepPinnedTo(path, step?.name, step.action, step?.job ?? null);
      } else {
        assertWorkflowUsesStep(path, step?.name, step?.uses, step?.job ?? null);
      }
    }
    assertWorkflowPrivacyWiring({ workflows: [path] });
  };

  const assertWorkflowActionsPinned = (workflowOptions = {}) => {
    const workflowDirectoryPath = workflowOptions.workflowDirectory ?? ".github/workflows";
    const workflowDirectory = assertRepositoryDirectory(
      workflowDirectoryPath,
      "workflow directory",
    );
    const allowedNonShaUsesPolicy = workflowOptions.allowedNonShaUses ?? [];
    if (
      !Array.isArray(allowedNonShaUsesPolicy) ||
      allowedNonShaUsesPolicy.some((uses) => typeof uses !== "string")
    ) {
      fail("allowed non-SHA workflow actions must be an array of strings");
    }
    const allowedNonShaUses = new Set(allowedNonShaUsesPolicy);
    const allowLocalActions = workflowOptions.allowLocalActions ?? true;
    const allowDockerActions = workflowOptions.allowDockerActions ?? false;
    if (typeof allowLocalActions !== "boolean" || typeof allowDockerActions !== "boolean") {
      fail("workflow action allow policies must be booleans");
    }
    const fullCommitUse =
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$/u;

    for (const workflowFile of readdirSync(workflowDirectory).filter((name) => /\.ya?ml$/u.test(name))) {
      const workflowPath = `${workflowDirectoryPath}/${workflowFile}`;
      const lines = readText(workflowPath).replace(/\r\n/gu, "\n").split("\n");
      for (const [index, line] of lines.entries()) {
        const match = /^\s*(?:-\s+)?uses:\s*(.+?)\s*$/u.exec(line);
        if (match === null) {
          continue;
        }
        const uses = unquoteWorkflowScalar(match[1]);
        if (
          allowedNonShaUses.has(uses)
        ) {
          continue;
        }
        if (uses.startsWith("./")) {
          if (!allowLocalActions) {
            fail(`${workflowPath}:${index + 1} local action ${uses} is not allowed`);
          }
          resolveRepositoryPath(uses.slice(2), "local workflow action");
          continue;
        }
        if (uses.startsWith("docker://")) {
          if (!allowDockerActions) {
            fail(`${workflowPath}:${index + 1} Docker action ${uses} is not allowed`);
          }
          if (!/^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/u.test(uses)) {
            fail(
              `${workflowPath}:${index + 1} Docker action ${uses} is not pinned to a sha256 digest`,
            );
          }
          continue;
        }
        if (!fullCommitUse.test(uses)) {
          fail(`${workflowPath}:${index + 1} action ${uses} is not pinned to a full commit SHA`);
        }
      }
    }
  };

  const extractWorkflowRunCommands = (path) => {
    const lines = readText(path).replace(/\r\n/gu, "\n").split("\n");
    const commands = [];
    for (let index = 0; index < lines.length; index += 1) {
      const runMatch = /^(\s*)(?:-\s+)?run:\s*(.*)\s*$/u.exec(lines[index]);
      if (runMatch === null) {
        continue;
      }
      const runIndent = runMatch[1].length;
      const marker = runMatch[2].trim();
      if (marker === ">") {
        fail(`${path} uses an unsupported folded run scalar`);
      }
      if (marker === "|") {
        const blockLines = [];
        for (let blockCursor = index + 1; blockCursor < lines.length; blockCursor += 1) {
          const blockLine = lines[blockCursor];
          if (blockLine.trim().length !== 0 && countLeadingSpaces(blockLine) <= runIndent) {
            break;
          }
          blockLines.push(blockLine);
        }
        const nonBlankIndents = blockLines
          .filter((line) => line.trim().length !== 0)
          .map((line) => countLeadingSpaces(line));
        const blockIndent =
          nonBlankIndents.length === 0 ? runIndent + 2 : Math.min(...nonBlankIndents);
        commands.push(
          blockLines.map((line) => line.slice(Math.min(blockIndent, line.length))).join("\n"),
        );
      } else {
        commands.push(unquoteWorkflowScalar(marker));
      }
    }
    return commands;
  };

  const assertCargoFuzzWorkflowPolicy = (policy) => {
    const {
      workflow = ".github/workflows/fuzz.yml",
      version,
      versionFromWorkflowEnv = false,
      gitSource,
      minimumInstallations = 2,
      requiredInstallSteps = [],
    } = policy ?? {};
    if (typeof workflow !== "string" || workflow.length === 0) {
      fail("cargo-fuzz workflow policy requires a workflow path");
    }
    if (typeof versionFromWorkflowEnv !== "boolean") {
      fail("cargo-fuzz workflow environment-version policy must be a boolean");
    }
    const configuredSources = [
      Object.prototype.hasOwnProperty.call(policy ?? {}, "version"),
      versionFromWorkflowEnv,
      Object.prototype.hasOwnProperty.call(policy ?? {}, "gitSource"),
    ].filter(Boolean).length;
    if (configuredSources !== 1) {
      fail("cargo-fuzz workflow policy requires exactly one exact version or Git revision, or a workflow environment version");
    }
    const hasVersion = Object.prototype.hasOwnProperty.call(policy ?? {}, "version");
    if (hasVersion && (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version))) {
      fail("cargo-fuzz workflow policy requires an exact semantic version");
    }
    const hasGitSource = Object.prototype.hasOwnProperty.call(policy ?? {}, "gitSource");
    if (
      hasGitSource &&
      (gitSource === null ||
        typeof gitSource !== "object" ||
        Array.isArray(gitSource) ||
        typeof gitSource.url !== "string" ||
        !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/u.test(gitSource.url) ||
        typeof gitSource.revision !== "string" ||
        !/^[0-9a-f]{40}$/u.test(gitSource.revision))
    ) {
      fail("cargo-fuzz workflow policy requires an exact GitHub repository URL and revision");
    }
    const resolvedVersion = versionFromWorkflowEnv
      ? assertWorkflowToolVersion(workflow, "CARGO_FUZZ_VERSION", null)
      : version;
    if (!Number.isSafeInteger(minimumInstallations) || minimumInstallations < 1) {
      fail("cargo-fuzz workflow policy requires a positive installation count");
    }
    if (
      !Array.isArray(requiredInstallSteps) ||
      requiredInstallSteps.some(
        (step) =>
          step === null ||
          typeof step !== "object" ||
          Array.isArray(step) ||
          typeof step.name !== "string" ||
          step.name.length === 0 ||
          (step.job !== undefined &&
            (typeof step.job !== "string" || step.job.length === 0)),
      )
    ) {
      fail("cargo-fuzz required install steps must be named workflow steps");
    }

    const text = readText(workflow).replace(/\r\n/gu, "\n");
    const workflowRuns = extractWorkflowSteps(workflow)
      .filter((step) => step.run !== null)
      .map((step) => ({ ...step, command: normalizeWorkflowRunCommand(step.run) }));
    const allInstallCommands = extractWorkflowRunCommands(workflow).filter(
      (command) =>
        /^cargo\s+install(?:\s|$)/mu.test(normalizeWorkflowRunCommand(command)) &&
        /(?:^|\s)cargo-fuzz(?:\s|$)/u.test(normalizeWorkflowRunCommand(command)),
    );
    const installSteps = workflowRuns.filter((step) =>
      /^cargo\s+install(?:\s|$)/mu.test(step.command) &&
      /(?:^|\s)cargo-fuzz(?:\s|$)/u.test(step.command),
    );
    if (installSteps.length !== allInstallCommands.length) {
      fail(`${workflow} cargo-fuzz installation must be in a named workflow step`);
    }
    if (installSteps.length < minimumInstallations) {
      fail(
        `${workflow} must install cargo-fuzz at least ${minimumInstallations} times`,
      );
    }
    const environmentVersion = hasVersion
      ? new RegExp(
          `^\\s*CARGO_FUZZ_VERSION:\\s*["']?${version.replaceAll(".", "\\.")}["']?\\s*$`,
          "mu",
        )
      : null;
    for (const expected of requiredInstallSteps) {
      const matches = installSteps.filter(
        (step) =>
          step.name === expected.name &&
          (expected.job === undefined || step.job === expected.job),
      );
      if (matches.length === 0) {
        const location =
          expected.job === undefined
            ? expected.name
            : `${expected.job}/${expected.name}`;
        fail(`${workflow} is missing cargo-fuzz install step ${location}`);
      }
      if (matches.length > 1) {
        const location =
          expected.job === undefined
            ? expected.name
            : `${expected.job}/${expected.name}`;
        fail(`${workflow} defines cargo-fuzz install step ${location} more than once`);
      }
    }
    for (const step of installSteps) {
      const command = normalizeWorkflowRunCommand(step.run);
      if (!/(?:^|\s)--locked(?:\s|$)/u.test(command)) {
        fail(`${workflow} cargo-fuzz installation must use --locked`);
      }
      if (hasGitSource) {
        const expected =
          `cargo install --git ${gitSource.url} --rev ${gitSource.revision} --locked cargo-fuzz`;
        if (command !== expected) {
          fail(`${workflow} cargo-fuzz installation must use the configured exact Git revision`);
        }
        continue;
      }
      if (versionFromWorkflowEnv) {
        const expected = 'cargo install cargo-fuzz --version "$CARGO_FUZZ_VERSION" --locked';
        if (command !== expected) {
          fail(`${workflow} cargo-fuzz installation must use CARGO_FUZZ_VERSION`);
        }
        continue;
      }
      const usesLiteralVersion = new RegExp(
        `(?:^|\\s)--version\\s+${resolvedVersion.replaceAll(".", "\\.")}(?:\\s|$)`,
        "u",
      ).test(command);
      const usesEnvironmentVersion =
        command.includes('--version "$CARGO_FUZZ_VERSION"') ||
        command.includes("--version '$CARGO_FUZZ_VERSION'") ||
        command.includes("--version $CARGO_FUZZ_VERSION");
      if (
        !usesLiteralVersion &&
        !(usesEnvironmentVersion && environmentVersion !== null && environmentVersion.test(text))
      ) {
        fail(
          `${workflow} cargo-fuzz installation must pin version ${resolvedVersion}`,
        );
      }
    }
  };


  const assertWorkflowToolVersion = (workflow, name, expectedVersion) => {
    if (
      expectedVersion !== null &&
      (typeof expectedVersion !== "string" || !/^\d+\.\d+\.\d+$/u.test(expectedVersion))
    ) {
      fail(`${name} policy version must be an exact semantic version`);
    }
    // Require a single top-level value so a job or step cannot silently
    // override the version validated for the release workflow.
    const lines = readText(workflow).replace(/\r\n/gu, "\n").split("\n");
    const hasUnsupportedEnvironmentSyntax = (line) => {
      if (/^\s*<<:\s*/u.test(line)) {
        return true;
      }
      const env = /^\s*env:\s*(.*?)\s*$/u.exec(line);
      return env !== null && stripWorkflowInlineComment(env[1]).trim().length !== 0;
    };
    if (lines.some(hasUnsupportedEnvironmentSyntax)) {
      fail(`${workflow} uses an unsupported inline environment or merge`);
    }
    const envHeaders = lines
      .map((line, index) => (/^env:\s*(?:#.*)?$/u.test(line) ? index : null))
      .filter((index) => index !== null);
    if (envHeaders.length !== 1) {
      fail(`${workflow} must define one top-level env mapping`);
    }
    const envStart = envHeaders[0];
    let envEnd = lines.length;
    for (let index = envStart + 1; index < lines.length; index += 1) {
      if (/^[^\s#]/u.test(lines[index])) {
        envEnd = index;
        break;
      }
    }
    const declarations = lines
      .map((line, index) => {
        if (line.trimStart().startsWith("#")) {
          return null;
        }
        const declarationPattern = new RegExp(
          `^([ \\t]+)(?:"${name}"|'${name}'|${name}):\\s*(.*?)\\s*$`,
          "u",
        );
        const match = declarationPattern.exec(line);
        return match === null ? null : { index, indent: match[1], value: match[2] };
      })
      .filter((declaration) => declaration !== null);
    if (
      declarations.length !== 1 ||
      declarations[0].index <= envStart ||
      declarations[0].index >= envEnd ||
      declarations[0].indent !== "  "
    ) {
      fail(`${workflow} must declare ${name} exactly once in top-level env`);
    }
    const version = unquoteWorkflowScalar(declarations[0].value);
    if (!/^\d+\.\d+\.\d+$/u.test(version)) {
      fail(`${workflow} ${name} must be an exact semantic version`);
    }
    if (expectedVersion !== null && version !== expectedVersion) {
      fail(`${workflow} ${name} does not match the configured version`);
    }
    return version;
  };

  return {
    assertWorkflowToolVersion,
    assertNodeWorkflowJobsPinNode,
    normalizeWorkflowRunCommand,
    stripWorkflowInlineComment,
    unquoteWorkflowScalar,
    parseWorkflowInlineSequence,
    parseWorkflowBlockSequence,
    normalizeWorkflowCoveragePath,
    assertWorkflowChangePathCovered,
    extractWorkflowSteps,
    readPublicWorkflow,
    readWorkflowStepInputs,
    assertWorkflowPermissionsPolicy,
    assertWorkflowRunStep,
    assertWorkflowUsesStep,
    assertWorkflowUsesStepPinnedTo,
    assertRequiredVerificationStep,
    assertPublicPolicyWorkflow,
    assertFuzzLockfileWorkflow,
    assertRustReleasePolicy,
    trackedKaniHarnesses,
    assertFormalVerificationWorkflow,
    assertWorkflowJobs,
    assertWorkflowPrivacyWiring,
    assertWorkflowPolicy,
    assertWorkflowActionsPinned,
    assertCargoFuzzWorkflowPolicy,
  };
}
