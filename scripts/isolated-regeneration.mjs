// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import {
  closeSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readSync, rmSync, statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

/**
 * @typedef {Readonly<{path: string, sha256: string}>} Artifact
 * @typedef {Readonly<{executablePath: string, executableDigest: string}>} Pin
 * @typedef {readonly [string, readonly string[], Readonly<{cwd?: string, timeoutMs?: number}>?]} Command
 */

/** @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Hash the opened file incrementally. Compiler binaries and WASM outputs
// can exceed the memory budget for a single source file.
/** @param {string} path */
function digest(path) {
  const fd = openSync(path, "r");
  try {
    const hash = createHash("sha256");
    const chunk = Buffer.alloc(64 * 1024);
    for (;;) {
      const length = readSync(fd, chunk, 0, chunk.length, null);
      if (!length) return hash.digest("hex");
      hash.update(chunk.subarray(0, length));
    }
  } finally {
    closeSync(fd);
  }
}

/** @param {unknown} path
 * @returns {path is string}
 */
export function isSafeRepoPath(path) {
  return typeof path === "string" && !/[\\:\x00-\x1f\x7f]/u.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== "..");
}

/** @param {string} root @param {string} path */
function checkedPath(root, path) {
  let current = root;
  for (const part of path.split("/")) {
    current = join(current, part);
    if (lstatSync(current).isSymbolicLink()) {
      throw new PolicyError(POLICY_ERROR_CODES.ISOLATED_REGENERATION_UNSAFE, "symlink in regeneration path");
    }
  }
  return current;
}

/** @param {string} rootDir
 * @param {string} [currentDir]
 * @param {Map<string, string>} [result]
 */
function collectDirectoryFiles(rootDir, currentDir = rootDir, result = new Map()) {
  for (const entry of readdirSync(currentDir).sort()) {
    const abs = resolve(currentDir, entry);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) {
      throw new PolicyError(
        POLICY_ERROR_CODES.ISOLATED_REGENERATION_UNSAFE,
        `isolated regeneration produced a symlink at ${relative(rootDir, abs)}`,
      );
    }
    if (stat.isDirectory()) {
      collectDirectoryFiles(rootDir, abs, result);
    } else if (stat.isFile() && stat.nlink === 1 && isSafeRepoPath(entry)) {
      result.set(relative(rootDir, abs).split(sep).join("/"), digest(abs));
    } else {
      throw new PolicyError(POLICY_ERROR_CODES.ISOLATED_REGENERATION_UNSAFE, "invalid generated file");
    }
  }
  return result;
}

/** @param {string} root @param {string} scratch
 * @param {ReadonlyArray<string>} inputPaths @param {Map<string, string>} inputs
 * @param {string[]} failures
 */
function stageIsolatedInputs(root, scratch, inputPaths, inputs, failures) {
  for (const relPath of inputPaths) {
    if (!isSafeRepoPath(relPath)) {
      failures.push(`unsafe input path for isolated regeneration: ${relPath}`);
      continue;
    }
    const src = checkedPath(root, relPath);
    if (!lstatSync(src).isFile()) {
      failures.push("regeneration input must be a regular file");
      continue;
    }
    const dst = resolve(scratch, relPath);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    const staged = digest(dst);
    if (inputs.has(relPath) && inputs.get(relPath) !== staged) {
      failures.push("regeneration input changed before staging");
      return;
    }
    inputs.set(relPath, staged);
  }
}

/** @param {unknown} tuple
 * @returns {tuple is Command}
 */
function validCommand(tuple) {
  if (!Array.isArray(tuple) || tuple.length < 2 || tuple.length > 3) return false;
  const [command, args, options = {}] = tuple;
  if (typeof command !== "string" || !Array.isArray(args) ||
      !args.every(arg => typeof arg === "string" && !arg.includes("\0"))) return false;
  if (!record(options) || Object.keys(options).some(key => !["cwd", "timeoutMs"].includes(key))) return false;
  const { timeoutMs, cwd } = options;
  return (cwd === undefined || isSafeRepoPath(cwd)) &&
    (timeoutMs === undefined || (typeof timeoutMs === "number" && Number.isSafeInteger(timeoutMs) &&
      timeoutMs > 0 && timeoutMs <= 600_000));
}

/** @param {unknown} commands @param {ReadonlyMap<string, Pin>} pins
 * @returns {commands is Command[]}
 */
function pinnedCommands(commands, pins) {
  if (!Array.isArray(commands) || commands.length === 0 || !(pins instanceof Map) || pins.size === 0) return false;
  const unused = new Set();
  for (const pin of pins.values()) {
    if (!record(pin) || typeof pin.executablePath !== "string" || !isAbsolute(pin.executablePath)) return false;
    if (unused.has(pin.executablePath) || !statSync(pin.executablePath).isFile() ||
        digest(pin.executablePath) !== pin.executableDigest) return false;
    unused.add(pin.executablePath);
  }
  const allowed = new Set(unused);
  for (const tuple of commands) {
    if (!validCommand(tuple) || !allowed.has(tuple[0])) return false;
    unused.delete(tuple[0]);
  }
  return unused.size === 0;
}

// A fresh working directory separates inputs from outputs. These commands
// still run with the caller's privileges and must come from reviewed policy.
/** @param {string} scratch @param {Command[]} commands
 * @param {Readonly<Record<string, string>>} env @param {string[]} failures
 */
function runIsolatedCommands(scratch, commands, env, failures) {
  for (const [command, args, options = {}] of commands) {
    const timeout = options.timeoutMs ?? 120_000;
    const cwd = options.cwd === undefined ? scratch : checkedPath(scratch, options.cwd);
    const result = spawnSync(command, args, {
      cwd,
      stdio: "ignore",
      env: { ...env, HOME: scratch, TMPDIR: scratch, REALLYME_PROVENANCE_ISOLATED: "1" },
      timeout,
      killSignal: "SIGKILL",
    });
    if (result.error || result.status !== 0) {
      failures.push("isolated regeneration command failed");
      return false;
    }
  }
  return true;
}

/** @param {ReadonlyArray<string>} inputPaths @param {ReadonlyArray<string>} outputDirectories
 * @param {ReadonlyArray<Artifact>} expectedArtifacts @param {ReadonlySet<string>} trackedFiles
 * @param {ReadonlyMap<string, string>} inputDigests
 */
function invalidInventory(inputPaths, outputDirectories, expectedArtifacts, trackedFiles, inputDigests) {
  if (!Array.isArray(outputDirectories) || outputDirectories.length === 0 ||
      outputDirectories.some((dir) => !isSafeRepoPath(dir))) {
    return "isolated regeneration requires non-empty repository-relative outputDirectories";
  }
  /** @param {string} path */
  const insideOutput = path => outputDirectories.some(dir => path === dir || path.startsWith(dir + "/"));
  if (!Array.isArray(inputPaths) || !inputPaths.length ||
      inputPaths.some(path => !isSafeRepoPath(path) || !trackedFiles.has(path) || insideOutput(path))) {
    return "regeneration inputs must be tracked and outside all output directories";
  }
  if (!Array.isArray(expectedArtifacts) || expectedArtifacts.some(entry =>
    !record(entry) || !isSafeRepoPath(entry.path) || typeof entry.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(entry.sha256))) return "invalid generated artifact inventory";
  const declared = new Set(expectedArtifacts.map(entry => entry.path));
  if (!declared.size || declared.size !== expectedArtifacts.length ||
      [...declared].some(path => !isSafeRepoPath(path) || !trackedFiles.has(path) || !insideOutput(path))) {
    return "regeneration requires unique tracked artifacts inside output directories";
  }
  for (const path of trackedFiles) {
    if (insideOutput(path) && !declared.has(path)) return "tracked output is missing from the manifest";
  }
  if (!(inputDigests instanceof Map) || [...inputDigests.keys()].some(path => !inputPaths.includes(path))) {
    return "regeneration digest supplied for an undeclared input";
  }
  return null;
}

/** @param {Readonly<{
 * root: string, inputPaths: ReadonlyArray<string>, outputDirectories: ReadonlyArray<string>,
 * commands: unknown, expectedArtifacts: ReadonlyArray<Artifact>, trackedFiles: ReadonlySet<string>,
 * expectedGenerators: ReadonlyMap<string, Pin>, env?: Readonly<Record<string, string>>,
 * inputDigests?: ReadonlyMap<string, string>
 * }>} input
 */
export function verifyIsolatedRegeneration({
  root,
  inputPaths,
  outputDirectories,
  commands,
  expectedArtifacts,
  trackedFiles,
  expectedGenerators,
  env = {},
  inputDigests = new Map(),
}) {
  /** @type {string[]} */
  const failures = [];
  const invalid = invalidInventory(inputPaths, outputDirectories, expectedArtifacts, trackedFiles, inputDigests);
  if (invalid) return [invalid];
  const scratch = mkdtempSync(join(tmpdir(), "reallyme-provenance-"));
  try {
    if (!pinnedCommands(commands, expectedGenerators)) return ["unverified regeneration executable or command"];
    const inputs = new Map(inputDigests);
    stageIsolatedInputs(root, scratch, inputPaths, inputs, failures);
    if (failures.length > 0 || !runIsolatedCommands(scratch, commands, env, failures)) return failures;
    for (const [path, expected] of inputs) {
      const staged = checkedPath(scratch, path);
      if (!lstatSync(staged).isFile() || digest(staged) !== expected) {
        failures.push("regeneration modified a staged input");
        return failures;
      }
    }
    compareOutputs(scratch, outputDirectories, expectedArtifacts, failures);
  } catch (error) {
    failures.push(error instanceof PolicyError ? error.message : "isolated regeneration failed unexpectedly");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return failures;
}


/** @param {string} scratch @param {ReadonlyArray<string>} outputDirectories
 * @param {ReadonlyArray<Artifact>} expectedArtifacts @param {string[]} failures
 */
function compareOutputs(scratch, outputDirectories, expectedArtifacts, failures) {
  const produced = new Map();
  for (const outputDir of outputDirectories) {
    const absOut = resolve(scratch, outputDir);
    let stat;
    try {
      stat = lstatSync(checkedPath(scratch, outputDir));
    } catch {
      failures.push(`isolated regeneration did not create output directory ${outputDir}`);
      continue;
    }
    if (!stat.isDirectory()) {
      failures.push(`isolated regeneration output ${outputDir} is not a directory`);
      continue;
    }
    for (const [rel, digest] of collectDirectoryFiles(absOut)) {
      produced.set(posix.join(outputDir, rel), digest);
    }
  }
  const expectedMap = new Map(expectedArtifacts.map((entry) => [entry.path, entry.sha256]));
  for (const [path, expectedDigest] of expectedMap) {
    const actualDigest = produced.get(path);
    if (actualDigest === undefined) failures.push(`isolated regeneration omitted tracked artifact ${path}`);
    else if (actualDigest !== expectedDigest) failures.push(`isolated regeneration produced different bytes for ${path}`);
  }
  for (const path of produced.keys()) {
    if (!expectedMap.has(path)) failures.push(`isolated regeneration produced untracked artifact ${path}`);
  }
}
