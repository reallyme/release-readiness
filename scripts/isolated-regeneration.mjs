// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import {
  closeSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { markQuotes, originalDigest } from "./javascript-output-probe.mjs";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

/**
 * @typedef {Readonly<{path: string, sha256: string}>} Artifact
 * @typedef {Readonly<{executablePath: string, executableDigest: string}>} Pin
 * @typedef {Pin & Readonly<{version: string, configPath: string, configDigest: string}>} Approval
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

// The consumer manifest describes outputs. Only the operator can select
// the executable, its configuration and arguments, and any additional inputs.
/** @param {string} root @param {unknown} path @returns {path is string} */
function outsideCheckout(root, path) {
  if (typeof path !== "string" || !isAbsolute(path) || !lstatSync(path).isFile()) return false;
  const rel = relative(realpathSync(root), realpathSync(path));
  return (rel.startsWith(".." + sep) || isAbsolute(rel)) && statSync(path).nlink === 1;
}

/** @param {unknown} pin @returns {pin is Approval} */
function validPin(pin) {
  return record(pin) && typeof pin.version === "string" && Boolean(pin.version.trim()) &&
    isSafeRepoPath(pin.configPath) && typeof pin.executablePath === "string" &&
    typeof pin.configDigest === "string" && /^[a-f0-9]{64}$/u.test(pin.configDigest) &&
    typeof pin.executableDigest === "string" && /^[a-f0-9]{64}$/u.test(pin.executableDigest);
}

// Capture the protected job's launch configuration before loading consumer
// code. A repository checker must not be able to select a different plan.
const ciGenerators = process.env.RELEASE_READINESS_CI_GENERATORS;

/** @param {ReadonlySet<string>} files @param {string} [manifest] */
export function requiresGeneration(files, manifest = "gen/provenance.json") {
  return ciGenerators !== undefined || files.has(manifest);
}

/** @param {string} root */
function policyText(root) {
  const path = process.env.RELEASE_READINESS_GENERATOR_POLICY;
  if (ciGenerators !== undefined) return path === undefined ? ciGenerators : null;
  if (!outsideCheckout(root, path) || statSync(path).size > 256 * 1024) return null;
  return readFileSync(path, "utf8");
}

/** @param {string} root */
export function generatorPolicy(root) {
  try {
    const text = policyText(root);
    if (!text || Buffer.byteLength(text) > 256 * 1024) return null;
    /** @type {unknown} */
    const data = JSON.parse(text);
    if (!record(data) || !record(data.generators) || !Array.isArray(data.outputDirectories) ||
        !data.outputDirectories.every(isSafeRepoPath) || !Array.isArray(data.commands) ||
        !data.commands.every(validCommand) || !record(data.inputs)) return null;
    /** @type {Map<string, Approval>} */
    const expectedGenerators = new Map();
    for (const [id, pin] of Object.entries(data.generators)) {
      if (!validPin(pin) || !outsideCheckout(root, pin.executablePath) ||
          posix.basename(pin.executablePath) !== id) return null;
      expectedGenerators.set(id, pin);
    }
    const isolatedRegeneration = {
      extraInputs: Object.keys(data.inputs), commands: data.commands, outputDirectories: data.outputDirectories,
    };
    if (!expectedGenerators.size || !data.commands.length || !data.outputDirectories.length) return null;
    return { expectedGenerators, isolatedRegeneration, inputs: data.inputs };
  } catch {
    return null;
  }
}

/** @param {string} root @param {unknown} entry @param {Record<string, Approval>} pinned */
function pinGeneratorEntry(root, entry, pinned) {
  if (!record(entry) || typeof entry.id !== "string" || !entry.id || Object.hasOwn(pinned, entry.id) ||
      typeof entry.version !== "string" || !entry.version.trim() || !isSafeRepoPath(entry.configPath) ||
      !outsideCheckout(root, entry.executablePath) || posix.basename(entry.executablePath) !== entry.id) {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_POLICY_CONFIG, "invalid generator pin in policy specification");
  }
  const configAbs = checkedPath(root, entry.configPath);
  if (!lstatSync(configAbs).isFile()) {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_POLICY_CONFIG, "generator configPath must be a regular file");
  }
  pinned[entry.id] = {
    version: entry.version,
    executablePath: entry.executablePath,
    executableDigest: digest(entry.executablePath),
    configPath: entry.configPath,
    configDigest: digest(configAbs),
  };
  return entry.executablePath;
}

/** @param {string} root @param {ReadonlyArray<string>} extraInputs */
function hashPolicyInputs(root, extraInputs) {
  /** @type {Record<string, string>} */
  const inputs = Object.create(null);
  for (const rel of [...new Set(extraInputs)].sort()) {
    const abs = checkedPath(root, rel);
    if (!lstatSync(abs).isFile()) {
      throw new PolicyError(POLICY_ERROR_CODES.INVALID_POLICY_CONFIG, "extraInput must be a regular file");
    }
    inputs[rel] = digest(abs);
  }
  return Object.freeze(inputs);
}

// Build an operator-owned generator policy JSON payload by hashing pinned
// executables outside the checkout alongside tracked config and input files.
/** @param {Readonly<{
 * root: string,
 * generators: ReadonlyArray<Readonly<{id: string, version: string, executablePath: string, configPath: string}>>,
 * commands: ReadonlyArray<Command>,
 * outputDirectories: ReadonlyArray<string>,
 * extraInputs?: ReadonlyArray<string>,
 * }>} input
 */
export function buildGeneratorPolicy({ root, generators, commands, outputDirectories, extraInputs = [] }) {
  const validSpec = typeof root === "string" && isAbsolute(root) && Array.isArray(generators) && generators.length > 0 &&
    Array.isArray(commands) && commands.every(validCommand) && Array.isArray(outputDirectories) &&
    outputDirectories.length > 0 && outputDirectories.every(isSafeRepoPath) &&
    Array.isArray(extraInputs) && extraInputs.every(isSafeRepoPath);
  if (!validSpec) {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_POLICY_CONFIG, "invalid generator policy specification");
  }
  /** @type {Record<string, Approval>} */
  const pinned = Object.create(null);
  const allowed = new Set(generators.map(entry => pinGeneratorEntry(root, entry, pinned)));
  const used = invokedExecutables([...commands]);
  if (!used || used.size !== allowed.size || [...used].some(path => !allowed.has(path))) {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_POLICY_CONFIG, "generator policy commands must match pinned generators");
  }
  return Object.freeze({
    generators: Object.freeze(pinned),
    commands: [...commands],
    inputs: hashPolicyInputs(root, extraInputs),
    outputDirectories: [...outputDirectories],
  });
}

// A trusted launcher can pass the reviewed plan directly to the runner and
// its child checks. Neither the plan nor a list of outputs needs a file.
/** @param {Parameters<typeof buildGeneratorPolicy>[0]} spec */
export function generatorEnvironment(spec) {
  return { RELEASE_READINESS_CI_GENERATORS: JSON.stringify(buildGeneratorPolicy(spec)) };
}

/** @param {Pin | undefined} declared @param {Approval} approved @param {ReadonlyMap<string,string>} inputs */
function matchesApproval(declared, approved, inputs) {
  return validPin(declared) && declared.version === approved.version && declared.configPath === approved.configPath &&
    declared.configDigest === approved.configDigest && declared.executableDigest === approved.executableDigest &&
    declared.executablePath === approved.executablePath && inputs.get(approved.configPath) === approved.configDigest &&
    digest(approved.executablePath) === approved.executableDigest;
}

// Buf launches plugins itself. Count their independent pins alongside
// direct commands, and never defer plugin selection to a repository file.
/** @param {Command[]} commands */
function invokedExecutables(commands) {
  const used = new Set();
  for (const [path, args] of commands) {
    used.add(path);
    if (posix.basename(path) !== "buf") continue;
    const index = args.indexOf("--template");
    const template = args[index + 1];
    if (args[0] !== "generate" || index < 1 || index !== args.lastIndexOf("--template") || !template) return null;
    if (args.some(arg => arg.startsWith("--template="))) return null;
    /** @type {unknown} */
    const config = JSON.parse(template);
    if (!record(config) || config.version !== "v2" || !Array.isArray(config.plugins) || !config.plugins.length) return null;
    for (const plugin of config.plugins) {
      if (!record(plugin) || typeof plugin.local !== "string" || !isAbsolute(plugin.local) ||
          Object.hasOwn(plugin, "remote") || Object.hasOwn(plugin, "protoc_builtin")) return null;
      used.add(plugin.local);
    }
  }
  return used;
}

/** @param {string} root @param {unknown} commands @param {ReadonlyMap<string, Pin>} pins
 * @param {ReadonlyMap<string,string>} inputs @param {readonly string[]} outputs @param {readonly string[]} extras
 */
function approvedCommands(root, commands, pins, inputs, outputs, extras) {
  const policy = generatorPolicy(root);
  if (!policy || !(pins instanceof Map) || !pins.size || policy.expectedGenerators.size !== pins.size) return null;
  const approved = policy.isolatedRegeneration;
  if (JSON.stringify(extras) !== JSON.stringify(approved.extraInputs) ||
      JSON.stringify(commands) !== JSON.stringify(approved.commands) ||
      JSON.stringify(outputs) !== JSON.stringify(approved.outputDirectories)) return null;
  for (const [file, hash] of Object.entries(policy.inputs)) {
    if (!isSafeRepoPath(file) || typeof hash !== "string" || inputs.get(file) !== hash) return null;
  }
  const allowed = new Set();
  for (const [id, pin] of policy.expectedGenerators) {
    if (!matchesApproval(pins.get(id), pin, inputs)) return null;
    allowed.add(pin.executablePath);
  }
  const used = invokedExecutables(approved.commands);
  if (!used || used.size !== allowed.size || [...used].some(path => !allowed.has(path))) return null;
  return approved.commands;
}

// A fresh working directory separates inputs from outputs. These commands
// still run with the caller's privileges and must come from reviewed policy.
/** @param {string} scratch @param {Command[]} commands
 * @param {string[]} failures
 */
function runIsolatedCommands(scratch, commands, failures) {
  for (const [command, args, options = {}] of commands) {
    const timeout = options.timeoutMs ?? 120_000;
    const cwd = options.cwd === undefined ? scratch : checkedPath(scratch, options.cwd);
    const result = spawnSync(command, args, {
      cwd,
      stdio: "ignore",
      env: { HOME: scratch, TMPDIR: scratch, REALLYME_PROVENANCE_ISOLATED: "1" },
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

/** @typedef {Readonly<{
 * root: string, inputPaths: ReadonlyArray<string>, outputDirectories: ReadonlyArray<string>,
 * commands: unknown, expectedArtifacts: ReadonlyArray<Artifact>, trackedFiles: ReadonlySet<string>,
 * expectedGenerators: ReadonlyMap<string, Pin>, env?: Readonly<Record<string, string>>,
 * inputDigests?: ReadonlyMap<string, string>, extraInputs?: readonly string[]
 * }>} Rebuild
 */
/** @type {WeakMap<ReadonlySet<string>,Rebuild>} */
const plans = new WeakMap();

/** @param {ReadonlyMap<string,string>} digests @param {Rebuild | undefined} plan */
export function verifiedInputs(digests, plan) {
  const files = new Set(digests.keys());
  if (plan) plans.set(files, plan);
  return files;
}

// A probe can only supply evidence of source roles after the original,
// unmodified inputs have independently reproduced every approved byte.
/** @param {ReadonlySet<string>} files @param {string} file @param {Map<number, Set<string>>} pending */
export function observedQuotes(files, file, pending) {
  const plan = plans.get(files);
  const offsets = [...pending.keys()].sort((a, b) => a - b);
  if (!plan || !offsets.length || !plan.extraInputs?.includes(file)) return [];
  if (rebuild(plan, { file, offsets, pending }).length) return [];
  return offsets.filter(site => pending.get(site)?.size === 0);
}

/** @param {Rebuild} input */
export function verifyIsolatedRegeneration(input) {
  return rebuild(input);
}

/** @param {Rebuild} input @param {import("./javascript-output-probe.mjs").Probe} [probe] */
function rebuild({
  root,
  inputPaths,
  outputDirectories,
  commands,
  expectedArtifacts,
  trackedFiles,
  expectedGenerators,
  env = {},
  extraInputs = [], inputDigests = new Map(),
}, probe) {
  /** @type {string[]} */
  const failures = [];
  const invalid = invalidInventory(inputPaths, outputDirectories, expectedArtifacts, trackedFiles, inputDigests);
  if (invalid) return [invalid];
  const scratch = mkdtempSync(join(tmpdir(), "reallyme-provenance-"));
  try {
    const approved = approvedCommands(root, commands, expectedGenerators, inputDigests, outputDirectories, extraInputs);
    if (!approved || Object.keys(env).length) return ["unverified regeneration executable, configuration or command"];
    const inputs = new Map(inputDigests);
    stageIsolatedInputs(root, scratch, inputPaths, inputs, failures);
    if (failures.length) return failures;
    if (probe) {
      const file = checkedPath(scratch, probe.file);
      if (!inputs.has(probe.file) || !markQuotes(file, probe)) return ["invalid source projection"];
      inputs.set(probe.file, digest(file));
    }
    if (!runIsolatedCommands(scratch, approved, failures)) return failures;
    for (const [path, expected] of inputs) {
      const staged = checkedPath(scratch, path);
      if (!lstatSync(staged).isFile() || digest(staged) !== expected) {
        failures.push("regeneration modified a staged input");
        return failures;
      }
    }
    compareOutputs(scratch, outputDirectories, expectedArtifacts, inputs, failures, probe);
  } catch (error) {
    failures.push(error instanceof PolicyError ? error.message : "isolated regeneration failed unexpectedly");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return failures;
}


/** @param {string} scratch @param {ReadonlyArray<string>} outputDirectories
 * @param {ReadonlyArray<Artifact>} expectedArtifacts @param {ReadonlyMap<string, string>} inputs
 * @param {string[]} failures @param {import("./javascript-output-probe.mjs").Probe} [probe]
 */
function compareOutputs(scratch, outputDirectories, expectedArtifacts, inputs, failures, probe) {
  // Account for the entire scratch tree. An unexpected side output outside
  // a declared directory must fail the same comparison as an extra sibling.
  const produced = collectDirectoryFiles(scratch);
  for (const path of inputs.keys()) produced.delete(path);
  for (const outputDir of outputDirectories) {
    const absOut = resolve(scratch, outputDir);
    let stat;
    try {
      stat = lstatSync(checkedPath(scratch, outputDir));
    } catch {
      failures.push(`isolated regeneration did not create output directory ${outputDir}`);
      continue;
    }
    // An exact path can share its parent with authored files. Only the
    // regular file enumerated in this rebuild can satisfy the path.
    if (!stat.isDirectory() && !(stat.isFile() && produced.has(outputDir))) {
      failures.push(`isolated regeneration output ${outputDir} is not a directory or a generated file`);
      continue;
    }
  }
  const expectedMap = new Map(expectedArtifacts.map((entry) => [entry.path, entry.sha256]));
  for (const [path, expectedDigest] of expectedMap) {
    const actualDigest = produced.get(path);
    if (actualDigest === undefined) failures.push(`isolated regeneration omitted tracked artifact ${path}`);
    else if (actualDigest !== expectedDigest &&
        (!probe || originalDigest(checkedPath(scratch, path), path, probe) !== expectedDigest)) {
      failures.push(`isolated regeneration produced different bytes for ${path}`);
    }
  }
  for (const path of produced.keys()) {
    if (!expectedMap.has(path)) failures.push(`isolated regeneration produced untracked artifact ${path}`);
  }
}
