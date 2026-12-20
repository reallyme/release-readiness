// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

const sha256Buffer = (buffer) => createHash("sha256").update(buffer).digest("hex");

export function isSafeRepoPath(path) {
  return typeof path === "string" && !/[\\:\x00-\x1f\x7f]/u.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== "..");
}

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
      result.set(relative(rootDir, abs).split(sep).join("/"), sha256Buffer(readFileSync(abs)));
    } else {
      throw new PolicyError(POLICY_ERROR_CODES.ISOLATED_REGENERATION_UNSAFE, "invalid generated file");
    }
  }
  return result;
}

function stageIsolatedInputs(root, scratch, inputPaths, failures) {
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
  }
}

function pinnedCommands(commands, pins) {
  if (!Array.isArray(commands) || commands.length === 0 || !(pins instanceof Map) || pins.size === 0) return false;
  const binaries = new Map();
  for (const pin of pins.values()) {
    if (!isAbsolute(pin.executablePath)) return false;
    try {
      // Allow symlinked system toolchain binaries (e.g. Homebrew/nvm) while
      // strictly pinning the SHA-256 digest of the executed binary bytes.
      if (!statSync(pin.executablePath).isFile()) return false;
      if (sha256Buffer(readFileSync(pin.executablePath)) !== pin.executableDigest) return false;
    } catch {
      return false;
    }
    binaries.set(pin.executablePath, false);
  }
  for (const tuple of commands) {
    if (!Array.isArray(tuple) || tuple.length < 2 || tuple.length > 3) return false;
    const [command, args, options = {}] = tuple;
    if (!binaries.has(command) || !Array.isArray(args) || args.some(arg => typeof arg !== "string")) return false;
    if (!options || typeof options !== "object" || Object.keys(options).some(key => !["cwd", "timeoutMs"].includes(key))) return false;
    binaries.set(command, true);
  }
  return [...binaries.values()].every(Boolean);
}

// A fresh working directory separates inputs from outputs. These commands
// still run with the caller's privileges and must come from reviewed policy.
function runIsolatedCommands(scratch, commands, env, failures) {
  for (const [command, args, options = {}] of commands) {
    const timeout = options.timeoutMs ?? 120_000;
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 600_000 ||
        (options.cwd !== undefined && !isSafeRepoPath(options.cwd))) {
      failures.push("invalid regeneration timeout or working directory");
      return false;
    }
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

export function verifyIsolatedRegeneration({
  root,
  inputPaths,
  outputDirectories,
  commands,
  expectedArtifacts,
  trackedFiles,
  expectedGenerators,
  env = {},
}) {
  const failures = [];
  if (!Array.isArray(outputDirectories) || outputDirectories.length === 0 ||
      outputDirectories.some((dir) => !isSafeRepoPath(dir))) {
    return ["isolated regeneration requires non-empty repository-relative outputDirectories"];
  }
  const insideOutput = path => outputDirectories.some(dir => path === dir || path.startsWith(dir + "/"));
  if (inputPaths.some(path => !trackedFiles.has(path) || insideOutput(path))) {
    return ["regeneration inputs must be tracked and outside all output directories"];
  }
  const declared = new Set(expectedArtifacts.map(entry => entry.path));
  for (const path of trackedFiles) {
    if (insideOutput(path) && !declared.has(path)) return ["tracked output is missing from the manifest"];
  }
  const scratch = mkdtempSync(join(tmpdir(), "reallyme-provenance-"));
  try {
    if (!pinnedCommands(commands, expectedGenerators)) return ["unverified regeneration executable or command"];
    stageIsolatedInputs(root, scratch, inputPaths, failures);
    if (failures.length > 0 || !runIsolatedCommands(scratch, commands, env, failures)) return failures;
    compareOutputs(scratch, outputDirectories, expectedArtifacts, failures);
  } catch (error) {
    failures.push(error instanceof PolicyError ? error.message : "isolated regeneration failed unexpectedly");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return failures;
}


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
