// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { readdirSync } from "node:fs";

export function createWorkflowPaths({
  assertRepositoryDirectory,
  fail,
  readPublicWorkflow,
  extractWorkflowStepsFromLines,
  normalizeWorkflowCoveragePath,
  readText,
  stripWorkflowInlineComment,
  coreModuleUrl,
  releaseReadinessVersion,
  parseWorkflowInlineSequence,
  unquoteWorkflowScalar,
  countLeadingSpaces,
  parseWorkflowBlockSequence,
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

  return { assertWorkflowChangePathCovered, assertNodeWorkflowJobsPinNode };
}
