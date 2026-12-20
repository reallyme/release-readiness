// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { posix, resolve } from "node:path";
import { spawnSync } from "node:child_process";

export const TOOLING_COMPATIBILITY_CONFIG = ".github/tooling-compatibility.json";
const defaultRunner = ".release-readiness/scripts/tooling-compatibility.mjs";
const workflowPattern = /^[a-z0-9][a-z0-9_-]*\.ya?ml$/u;
const jobPattern = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const versionPattern = /^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/u;
const pathSegment = /^[A-Za-z0-9_.-]+$/u;
const compileTask = /^(?::(?:[A-Za-z0-9_.-]+:)*)?compile[A-Za-z0-9]+$/u;
const excludedTask = /^(?::(?:[A-Za-z0-9_.-]+:)*)?(?!compile|classes)[A-Za-z][A-Za-z0-9]+$/iu;
const maximumBytes = 16 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export class ToolingCompatibilityError extends Error {
  constructor(code, details = []) {
    super(code);
    this.name = "ToolingCompatibilityError";
    this.code = code;
    this.details = Object.freeze(details);
  }
}
const reject = (code, ...details) => { throw new ToolingCompatibilityError(code, details); };
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value, required, optional = []) => record(value) &&
  required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
const path = (value) => typeof value === "string" && value.length <= 512 &&
  value.split("/").every((part) => part !== "." && part !== ".." && pathSegment.test(part)) &&
  !value.startsWith("-");
const directoryPath = (value) => value === "." || path(value);
const strings = (value, validate, minimum = 1) => Array.isArray(value) &&
  value.length >= minimum && value.length <= 128 && new Set(value).size === value.length &&
  value.every((item) => typeof item === "string" && validate(item));
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const workflowPath = (file) => `.github/workflows/${file}`;

function readRegularFile(absolute, limit = maximumBytes) {
  try {
    const status = lstatSync(absolute);
    if (!status.isFile() || realpathSync(absolute) !== absolute || status.size === 0 || status.size > limit) {
      reject("INVALID_TOOLING_FILE", absolute);
    }
    const bytes = readFileSync(absolute);
    if (bytes.length !== status.size) reject("INVALID_TOOLING_FILE", absolute);
    return utf8.decode(bytes);
  } catch (error) {
    if (error instanceof ToolingCompatibilityError) throw error;
    reject("UNREADABLE_TOOLING_FILE", absolute);
  }
}

function readJson(absolute) {
  const content = readRegularFile(absolute);
  try {
    return JSON.parse(content);
  } catch {
    reject("INVALID_TOOLING_JSON", absolute);
  }
}

export function parseToolingCompatibility(config) {
  if (!keys(config, ["schema", "workflows"], ["runner", "pinChecker"]) || config.schema !== 1 ||
      !record(config.workflows) || Object.keys(config.workflows).length === 0 ||
      Object.keys(config.workflows).length > 32 || Object.hasOwn(config, "runner") !== Object.hasOwn(config, "pinChecker") ||
      (Object.hasOwn(config, "runner") && (!path(config.runner) || !config.runner.endsWith(".mjs") ||
        !path(config.pinChecker) || !config.pinChecker.endsWith(".mjs") || config.runner === config.pinChecker))) {
    reject("INVALID_TOOLING_POLICY");
  }
  const workflows = new Map();
  for (const [file, entry] of Object.entries(config.workflows)) {
    if (!workflowPattern.test(file) ||
        !keys(entry, ["job", "adapter", "query", "sourceRoots", "sourceExtensions", "projects"], ["fallback", "testSourceRoots"]) ||
        !matches(entry.job, jobPattern) || entry.adapter !== "codeql-gradle" ||
        !path(entry.query) || !entry.query.endsWith(".ql") ||
        !strings(entry.sourceRoots, path) || !strings(entry.sourceExtensions, (value) => ["java", "kt"].includes(value), 2) ||
        (Object.hasOwn(entry, "testSourceRoots") && !strings(entry.testSourceRoots,
          (value) => path(value) && /(?:^|\/)src\/(?:test|androidTest|testFixtures)$/u.test(value))) ||
        !Array.isArray(entry.projects) || entry.projects.length === 0 || entry.projects.length > 32) {
      reject("INVALID_TOOLING_WORKFLOW", file);
    }
    const directories = new Set();
    const lockOwners = new Set();
    for (const project of entry.projects) {
      if (!keys(project, ["directory", "tasks"], ["excludeTasks", "lockDirectories", "wrapper"]) ||
          !directoryPath(project.directory) ||
          directories.has(project.directory) ||
          !strings(project.tasks, (value) => value.length <= 512 && compileTask.test(value)) ||
          (Object.hasOwn(project, "excludeTasks") && !strings(project.excludeTasks,
            (value) => value.length <= 512 && excludedTask.test(value), 0)) ||
          (Object.hasOwn(project, "lockDirectories") && !strings(project.lockDirectories, directoryPath)) ||
          (Object.hasOwn(project, "wrapper") && (!path(project.wrapper) || posix.basename(project.wrapper) !== "gradlew"))) {
        reject("INVALID_EXTRACTION_PROJECT", file);
      }
      directories.add(project.directory);
      for (const directory of project.lockDirectories ?? ["."]) {
        const owner = posix.join(project.directory, directory);
        if (lockOwners.has(owner)) reject("DUPLICATE_GRADLE_LOCK_OWNER", owner);
        lockOwners.add(owner);
      }
    }
    if (Object.hasOwn(entry, "fallback")) {
      const fallback = entry.fallback;
      if (!keys(fallback, ["supportedFrom", "upstreamIssue", "initScript", "lockfile", "compiler", "productionCompiler", "audit"]) ||
          !matches(fallback.supportedFrom, versionPattern) || !matches(fallback.compiler, versionPattern) ||
          !matches(fallback.productionCompiler, versionPattern) || fallback.compiler === fallback.productionCompiler ||
          !matches(fallback.upstreamIssue, /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/[1-9][0-9]*$/u) ||
          !path(fallback.initScript) || !fallback.initScript.endsWith(".gradle") ||
          !matches(fallback.lockfile, /^[a-z][a-z0-9-]*-gradle\.lockfile$/u) ||
          !keys(fallback.audit, ["workflow", "job", "scanner", "checksumJob", "checksumScript"]) ||
          !matches(fallback.audit.workflow, workflowPattern) || fallback.audit.workflow === file ||
          !matches(fallback.audit.scanner, workflowPattern) || fallback.audit.scanner === file ||
          fallback.audit.scanner === fallback.audit.workflow ||
          !matches(fallback.audit.job, jobPattern) || !matches(fallback.audit.checksumJob, jobPattern) ||
          fallback.audit.job === fallback.audit.checksumJob || !path(fallback.audit.checksumScript) ||
          !fallback.audit.checksumScript.endsWith(".py")) {
        reject("INVALID_TOOLING_FALLBACK", file);
      }
    }
    workflows.set(file, entry);
  }
  return { runner: config.runner ?? defaultRunner, pinChecker: config.pinChecker, workflows };
}

function gitFiles(root) {
  const result = spawnSync("git", ["ls-files", "-z"], { cwd: root, maxBuffer: maximumBytes, timeout: 30_000 });
  if (result.error !== undefined || result.status !== 0) reject("TOOLING_GIT_FAILED");
  return new Set(utf8.decode(result.stdout).split("\0").filter(Boolean));
}

function configuredPolicy(root, trackedFiles, required) {
  if (!trackedFiles.has(TOOLING_COMPATIBILITY_CONFIG)) {
    if (required.length !== 0) reject("MISSING_TOOLING_POLICY", ...required);
    return null;
  }
  const policy = parseToolingCompatibility(readJson(resolve(root, TOOLING_COMPATIBILITY_CONFIG)));
  if (required.some((file) => !policy.workflows.has(file))) reject("MISSING_TOOLING_WORKFLOW", ...required);
  return policy;
}

function requireTracked(root, trackedFiles, file) {
  if (!trackedFiles.has(file)) reject("UNTRACKED_TOOLING_INPUT", file);
  return readRegularFile(resolve(root, file));
}

const compilerCoordinate = "org.jetbrains.kotlin:kotlin-compiler-embeddable:";
function hasCompiler(lock, version) {
  const entries = lock.split(/\r?\n/u).filter((line) => line.startsWith(compilerCoordinate) &&
    line.split("=")[1]?.split(",").includes("kotlinBuildToolsApiClasspath"));
  return entries.length === 1 && entries[0].startsWith(`${compilerCoordinate}${version}=`);
}

function sourceSet(entry, trackedFiles) {
  const extensions = new Set(entry.sourceExtensions);
  const hasRoot = (file, roots) => roots.some((root) => file.startsWith(`${root}/`));
  const sources = [];
  const unclassified = [];
  for (const file of trackedFiles) {
    if (!extensions.has(file.split(".").at(-1))) continue;
    if (hasRoot(file, entry.sourceRoots)) sources.push(file);
    else if (!hasRoot(file, entry.testSourceRoots ?? [])) unclassified.push(file);
  }
  if (unclassified.length > 0) reject("UNCLASSIFIED_ANALYZER_SOURCES", ...unclassified.sort());
  if (sources.length === 0) reject("EMPTY_PRODUCTION_SOURCE_SET");
  return sources.sort();
}

function gradleBuilds(entry) {
  return entry.projects.map(({ directory, tasks, excludeTasks = [], wrapper, lockDirectories = ["."] }) => ({
    directory, tasks, excludeTasks,
    wrapper: wrapper ?? posix.join(directory, "gradlew"),
    verificationMetadata: posix.join(directory, "gradle/verification-metadata.xml"),
    // Gradle verifies dependencies at the build root. Subprojects own their
    // lockfiles independently, even when they share one wrapper and metadata.
    locks: lockDirectories.map((owner) => ({
      production: posix.join(directory, owner, "gradle.lockfile"),
      ...(entry.fallback === undefined ? {} : { analysis: posix.join(directory, owner, entry.fallback.lockfile) }),
    })),
  }));
}

function validateInputs(root, trackedFiles, policy, file, entry) {
  requireTracked(root, trackedFiles, workflowPath(file));
  requireTracked(root, trackedFiles, entry.query);
  const productionSources = sourceSet(entry, trackedFiles);
  if (policy.pinChecker !== undefined) {
    requireTracked(root, trackedFiles, policy.runner);
    requireTracked(root, trackedFiles, policy.pinChecker);
  }
  const { fallback } = entry;
  if (fallback !== undefined) {
    requireTracked(root, trackedFiles, fallback.initScript);
    requireTracked(root, trackedFiles, fallback.audit.checksumScript);
  }
  const builds = gradleBuilds(entry);
  for (const { wrapper, verificationMetadata, locks } of builds) {
    requireTracked(root, trackedFiles, wrapper);
    requireTracked(root, trackedFiles, verificationMetadata);
    for (const lock of locks) {
      const production = requireTracked(root, trackedFiles, lock.production);
      if (fallback !== undefined) {
        const analysis = requireTracked(root, trackedFiles, lock.analysis);
        if (analysis === production || !hasCompiler(analysis, fallback.compiler) ||
            !hasCompiler(production, fallback.productionCompiler)) reject("INVALID_COMPILER_LOCKS", lock.analysis);
      }
    }
  }
  return { productionSources, builds };
}

export function selectToolingMode(fallback, installedVersion) {
  if (!matches(installedVersion, versionPattern)) reject("INVALID_UPSTREAM_TOOL_VERSION");
  if (fallback === undefined) return "production";
  const supported = fallback.supportedFrom.split(".").map(Number);
  const installed = installedVersion.split(".").map(Number);
  const firstDifference = installed.findIndex((part, index) => part !== supported[index]);
  return firstDifference >= 0 && installed[firstDifference] < supported[firstDifference] ? "fallback" : "expired";
}

export function assertSourceCoverage(expected, evidence) {
  if (!Array.isArray(expected) || expected.length === 0) reject("EMPTY_PRODUCTION_SOURCE_SET");
  const tuples = evidence?.["#select"]?.tuples;
  if (!Array.isArray(tuples) || tuples.length > 100_000 ||
      tuples.some((row) => !Array.isArray(row) || row.length !== 1 || typeof row[0] !== "string")) {
    reject("INVALID_SOURCE_COVERAGE");
  }
  const extracted = new Set(tuples.map(([file]) => file));
  const missing = expected.filter((file) => !extracted.has(file));
  if (missing.length !== 0) reject("INCOMPLETE_SOURCE_COVERAGE", ...missing);
}

export {
  workflowPath,
  reject,
  configuredPolicy,
  validateInputs,
  matches,
  readJson,
  workflowPattern,
  gitFiles,
};
