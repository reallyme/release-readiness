// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

export function createWorkflowJobs({
  stripWorkflowInlineComment,
  countLeadingSpaces,
  unquoteWorkflowScalar,
  fail,
  readText,
  parseWorkflowInlineSequence,
  parseWorkflowBlockSequence,
}) {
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

  return {
    readPublicWorkflow,
    extractWorkflowStepsFromLines,
    extractWorkflowJobs,
    assertWorkflowPermissionsPolicy,
  };
}
