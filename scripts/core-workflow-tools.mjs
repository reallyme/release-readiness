// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { readdirSync } from "node:fs";

export function createWorkflowTools({
  fail,
  assertWorkflowJobs,
  assertContains,
  assertNotContains,
  assertWorkflowRunStep,
  assertWorkflowUsesStepPinnedTo,
  assertWorkflowUsesStep,
  assertWorkflowPrivacyWiring,
  assertRepositoryDirectory,
  readText,
  unquoteWorkflowScalar,
  resolveRepositoryPath,
  countLeadingSpaces,
  extractWorkflowSteps,
  normalizeWorkflowRunCommand,
  stripWorkflowInlineComment,
}) {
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
    assertWorkflowPolicy,
    assertWorkflowActionsPinned,
    assertCargoFuzzWorkflowPolicy,
  };
}
