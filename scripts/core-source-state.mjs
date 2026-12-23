// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import {
  checkSourceComplexityLimits,
  checkVerbBasedFilename,
  validateComplexityOptions,
  validateVerbNamingOptions,
} from "./source-complexity.mjs";
import {
  lineCount, MAX_FACADE_LINES, MAX_PRODUCTION_SOURCE_LINES, MAX_SEPARATE_TEST_SOURCE_LINES, verifySourceExclusions,
} from "./core-source-limits.mjs";
import { relative } from "node:path";
import { dedicatedTest } from "./protobuf-package-surface.mjs";

export function createSourceState({
  fail,
  run,
  resolveRepositoryPath,
  root,
  assertRepositoryDirectory,
  loadTrackedFiles,
  generatedPaths,
  pathIsInside,
  readText,
  assertTextPolicy,
}) {
  const assertLanguageVerificationPolicy = (language, verification, requiredRoles, assertCommand) => {
    if (!Array.isArray(verification) || verification.length === 0) {
      fail(`${language} verification policy requires at least one command`);
    }
    const allowedRoles = new Set(requiredRoles);
    const observedRoles = new Set();
    for (const [index, entry] of verification.entries()) {
      const { roles, command, args, options = {} } = entry ?? {};
      if (
        !Array.isArray(roles) ||
        roles.length === 0 ||
        roles.some((role) => typeof role !== "string" || !allowedRoles.has(role))
      ) {
        fail(`${language} verification command ${index} has invalid roles`);
      }
      if (new Set(roles).size !== roles.length) {
        fail(`${language} verification command ${index} has duplicate roles`);
      }
      for (const role of roles) {
        if (observedRoles.has(role)) {
          fail(`${language} verification role ${role} is configured more than once`);
        }
        observedRoles.add(role);
      }
      if (typeof command !== "string" || command.length === 0) {
        fail(`${language} verification command ${index} requires a command`);
      }
      if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
        fail(`${language} verification command ${index} arguments must be strings`);
      }
      if (options === null || typeof options !== "object" || Array.isArray(options)) {
        fail(`${language} verification command ${index} options must be an object`);
      }
      assertCommand?.({ command, args, roles, options });
    }
    for (const role of requiredRoles) {
      if (!observedRoles.has(role)) {
        fail(`${language} verification policy is missing the ${role} role`);
      }
    }
    for (const entry of verification) {
      run(entry.command, entry.args, entry.options ?? {});
    }
  };

  const checkPaths = (language, roots, generatedPrefixes, facadeFiles, baselinePath) => {
    for (const [name, values, allowEmpty] of [
      ["roots", roots, false],
      ["generatedPrefixes", generatedPrefixes, true],
      ["facadeFiles", facadeFiles, true],
    ]) {
      if (
        !Array.isArray(values) ||
        (!allowEmpty && values.length === 0) ||
        values.some((value) => typeof value !== "string" || value.length === 0)
      ) {
        fail(`${language} source ${name} policy must be an array of non-empty strings`);
      }
      if (new Set(values).size !== values.length) {
        fail(`${language} source ${name} policy must not contain duplicates`);
      }
    }
    if (baselinePath !== null && (typeof baselinePath !== "string" || baselinePath.length === 0)) {
      fail(`${language} source baselinePath policy must be null or a non-empty string`);
    }
  };

  const checkLimits = (language, limits) => {
    const { productionTargetLines, productionHardLines, testTargetLines, testHardLines, facadeHardLines } = limits;
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        fail(`${language} source ${name} policy must be a positive safe integer`);
      }
    }
    if (
      productionTargetLines > productionHardLines ||
      testTargetLines > testHardLines ||
      facadeHardLines > productionHardLines
    ) {
      fail(`${language} source line limits are inconsistent`);
    }
    if (facadeHardLines > MAX_FACADE_LINES) {
      fail(`facadeHardLines cannot exceed ${MAX_FACADE_LINES} lines`);
    }
    if (productionHardLines > MAX_PRODUCTION_SOURCE_LINES) {
      fail(
        `${language} production hard limit cannot exceed ${MAX_PRODUCTION_SOURCE_LINES} lines`,
      );
    }
    if (testHardLines > MAX_SEPARATE_TEST_SOURCE_LINES) {
      fail(
        `${language} separate-test hard limit cannot exceed ${MAX_SEPARATE_TEST_SOURCE_LINES} lines`,
      );
    }
  };

  const createSourcePolicyState = ({
    language,
    policy,
    extensions,
    isTestPath,
    verifiedTest,
    inferredFacadePath = () => false,
    isSourcePath = () => true,
  }) => {
    const {
      roots = ["."],
      generatedPrefixes = [],
      facadeFiles = [],
      baselinePath = null,
      productionTargetLines = 500,
      productionHardLines = 500,
      testTargetLines = 800,
      testHardLines = 800,
      facadeHardLines = 100,
    } = policy;
    checkPaths(language, roots, generatedPrefixes, facadeFiles, baselinePath);
    const limits = {
      productionTargetLines,
      productionHardLines,
      testTargetLines,
      testHardLines,
      facadeHardLines,
    };
    const validatedVerbNaming = (() => {
      try { return validateVerbNamingOptions(policy.verbBasedNaming, language); }
      catch (err) { fail(err.message); }
    })();
    const validatedComplexity = (() => {
      try { return validateComplexityOptions(policy.complexity, language); }
      catch (err) { fail(err.message); }
    })();
    checkLimits(language, limits);

    const normalizePath = (path, description, allowRepositoryRoot = false) => {
      const absolute = resolveRepositoryPath(path, description);
      const normalized = relative(root, absolute).replaceAll("\\", "/").replace(/\/+$/u, "");
      if (normalized.length === 0) {
        if (allowRepositoryRoot) {
          return ".";
        }
        fail(`${description} must not be the repository root`);
      }
      return normalized;
    };
    const normalizedRoots = roots.map((path) =>
      normalizePath(path, `${language} source root`, true),
    );
    const normalizedGeneratedPrefixes = generatedPrefixes.map((path) =>
      normalizePath(path, `${language} generated source prefix`),
    );
    for (const sourceRoot of normalizedRoots) {
      assertRepositoryDirectory(sourceRoot, `${language} source root`);
    }
    const trackedLanguageFiles = [...loadTrackedFiles()]
      .map((path) => path.replaceAll("\\", "/"))
      .filter(
        (path) =>
          extensions.some((extension) => path.endsWith(extension)) && isSourcePath(path),
      );
    verifySourceExclusions(normalizedGeneratedPrefixes, trackedLanguageFiles, generatedPaths, pathIsInside, fail);
    const uncoveredLanguageFiles = trackedLanguageFiles.filter(
      (path) =>
        !normalizedRoots.some(
          (sourceRoot) => sourceRoot === "." || pathIsInside(path, sourceRoot),
        ) &&
        !normalizedGeneratedPrefixes.some((prefix) => pathIsInside(path, prefix)),
    );
    if (uncoveredLanguageFiles.length !== 0) {
      fail(
        `${language} source roots do not govern tracked source ${uncoveredLanguageFiles[0]}`,
      );
    }
    const sourceFiles = trackedLanguageFiles
      .filter(
        (path) =>
          normalizedRoots.some(
            (sourceRoot) => sourceRoot === "." || pathIsInside(path, sourceRoot),
          ) &&
          !normalizedGeneratedPrefixes.some((prefix) => pathIsInside(path, prefix)),
      )
      .sort();
    if (sourceFiles.length === 0) {
      fail(`${language} source policy found no governed source files`);
    }
    const sourceFileSet = new Set(sourceFiles);
    const normalizedFacadeFiles = new Set(
      facadeFiles.map((path) => normalizePath(path, `${language} facade file`)),
    );
    for (const path of normalizedFacadeFiles) {
      if (!sourceFileSet.has(path)) {
        fail(`${language} facade file ${path} is not a governed source file`);
      }
    }

    const baseline = new Map();
    if (baselinePath !== null) {
      const normalizedBaselinePath = normalizePath(
        baselinePath,
        `${language} source baseline path`,
      );
      for (const [index, line] of readText(normalizedBaselinePath).split("\n").entries()) {
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#")) {
          continue;
        }
        const fields = line.split("\t");
        if (fields.length !== 2 || !/^[1-9][0-9]*$/u.test(fields[1])) {
          fail(`${language} source baseline line ${index + 1} must be path<TAB>positive-lines`);
        }
        const path = normalizePath(
          fields[0],
          `${language} source baseline line ${index + 1} path`,
        );
        const allowedLines = Number(fields[1]);
        if (!Number.isSafeInteger(allowedLines)) {
          fail(`${language} source baseline line ${index + 1} exceeds the safe integer range`);
        }
        if (baseline.has(path)) {
          fail(`${language} source baseline path ${path} is duplicated`);
        }
        if (!sourceFileSet.has(path)) {
          fail(`${language} source baseline path ${path} is not a governed source file`);
        }
        baseline.set(path, allowedLines);
      }
    }

    const assertFileLimits = (path, text, testImplementation) => {
      const lines = lineCount(text);
      const isFacade = normalizedFacadeFiles.has(path) || inferredFacadePath(path);
      // A mixed module still ships its public surface, even when it also
      // invokes a test runner. Apply the same boundary as the contract gate.
      const isTest = !isFacade && isTestPath(path) &&
        (verifiedTest?.(path) || (testImplementation && dedicatedTest(path, text)));
      if (isFacade && lines > facadeHardLines) {
        fail(`${path} has ${lines} lines, exceeding the facade hard limit ${facadeHardLines}`);
      }
      const target = isTest ? testTargetLines : productionTargetLines;
      const hardLimit = isTest ? testHardLines : productionHardLines;
      if (lines > hardLimit) {
        fail(`${path} has ${lines} lines, exceeding its hard limit ${hardLimit}`);
      }
      const allowedLines = baseline.get(path);
      if (lines > target && allowedLines === undefined) {
        fail(`${path} has ${lines} lines and requires a shrinking-only baseline above ${target}`);
      }
      if (allowedLines !== undefined && allowedLines <= target) {
        fail(`${path} baseline ${allowedLines} is stale because it is not above target ${target}`);
      }
      if (allowedLines !== undefined && lines > allowedLines) {
        fail(`${path} grew from its baseline ${allowedLines} to ${lines} lines`);
      }
      if (allowedLines !== undefined && lines <= target) {
        fail(`${path} baseline is stale because the file is now within target ${target}`);
      }
      return { isFacade, isTest };
    };
    const assertStyleAndComplexity = (path, scrubbedSource, { isFacade, isTest }) => {
      if (validatedVerbNaming !== null) {
        const namingIssue = checkVerbBasedFilename(path, { isTest, isFacade, ...validatedVerbNaming });
        if (namingIssue !== null) fail(`[${namingIssue.rule}] ${namingIssue.message}`);
      }
      if (!isTest && validatedComplexity !== null) {
        const { diagnostics: complexityIssues } = checkSourceComplexityLimits(
          path,
          scrubbedSource,
          language.toLowerCase(),
          validatedComplexity,
        );
        if (complexityIssues.length > 0) fail(`[${complexityIssues[0].rule}] ${complexityIssues[0].message}`);
      }
    };
    return { assertFileLimits, assertStyleAndComplexity, sourceFiles };
  };

  const assertBooleanPolicyOptions = (language, options) => {
    for (const [name, value] of Object.entries(options)) {
      if (typeof value !== "boolean") {
        fail(`${language} source ${name} policy must be a boolean`);
      }
      if (!value) {
        fail(`${language} source ${name} policy is mandatory and cannot be disabled`);
      }
    }
  };

  const assertLanguageConfigurationPolicy = (language, configuration) => {
    if (
      configuration === null ||
      typeof configuration !== "object" ||
      Array.isArray(configuration)
    ) {
      fail(`${language} source policy requires a configuration text policy`);
    }
    const files = configuration.files;
    if (
      !Array.isArray(files) ||
      files.length === 0 ||
      files.some((entry) => {
        const requiredCount = Array.isArray(entry?.required) ? entry.required.length : 0;
        const requiredMatchCount = Array.isArray(entry?.requiredMatches)
          ? entry.requiredMatches.length
          : 0;
        return requiredCount + requiredMatchCount === 0;
      })
    ) {
      fail(`${language} configuration policy must require evidence from every file`);
    }
    assertTextPolicy(configuration);
  };

  return {
    assertBooleanPolicyOptions,
    assertLanguageConfigurationPolicy,
    createSourcePolicyState,
    assertLanguageVerificationPolicy,
  };
}
