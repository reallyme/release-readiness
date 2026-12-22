// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";

/** @typedef {Readonly<{root: string, trackedFiles: ReadonlySet<string>}>} Snapshot
 * @typedef {Readonly<{root: string, cargo: string, manifest: string, args: string[]}>} Build
 * @typedef {{name: string, source: string, files: Map<string,string>, stem: string}} Artifact
 * @typedef {{driver: string, test: string, modules: Map<string, string>, calls: Set<string>}} Test
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readBytes: (file:string) => Uint8Array}>} Inputs
 */

const MAX_REPORT = 32 * 1024 * 1024;
/** @type {WeakMap<object, {snapshot: string, test: Test}>} */
const receipts = new WeakMap();

/** @returns {never} */
function invalid() {
  throw new PolicyError(POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY, "incomplete Cargo build evidence");
}

/** @param {Uint8Array} bytes */
function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** @param {Inputs} inputs */
function fingerprint({ trackedFiles, readBytes }) {
  const hash = createHash("sha256");
  for (const file of [...trackedFiles].sort()) {
    if (!isSafeRepoPath(file)) invalid();
    hash.update(file).update("\0").update(digest(readBytes(file)));
  }
  return hash.digest("hex");
}

/** @param {string} dir @param {string} path */
function inside(dir, path) {
  return isSafeRepoPath(relative(dir, path).split(sep).join("/"));
}

/** @param {string} file */
function read(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > MAX_REPORT || realpathSync(file) !== file) invalid();
  return readFileSync(file);
}

/** @param {unknown} value @returns {value is Record<string,unknown>} */
function record(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Resolve dep-info beside the precise artifact announced by Cargo. Reading a
// directory of previous builds could attribute a module to the wrong target.
/** @param {string} root @param {string} out @param {Record<string, unknown>} item */
function artifact(root, out, item) {
  const { target, profile, filenames, fresh } = item;
  if (!record(target) || !record(profile) || !Array.isArray(filenames) || fresh !== false ||
      typeof target.name !== "string" || typeof target.src_path !== "string" ||
      !Array.isArray(target.kind) || target.kind.length !== 1) invalid();
  const kind = target.kind[0];
  if (kind !== "test" && kind !== "lib" || profile.test !== (kind === "test")) invalid();
  const file = kind === "test" ? item.executable : filenames.find(f => typeof f === "string" && f.endsWith(".rmeta"));
  if (typeof file !== "string" || !filenames.includes(file) || !inside(out, realpathSync(file))) invalid();
  const name = kind === "test" ? basename(file, ".exe") : basename(file, ".rmeta").replace(/^lib/u, "");
  if (!/^[\w-]+-[a-f0-9]+$/u.test(name)) invalid();
  const stem = join(dirname(file), name);
  const files = dependencies(root, stem);
  const source = relative(root, target.src_path);
  if (!files.has(source)) invalid();
  return { kind, name: target.name, source, files, stem };
}

/** @param {string} root @param {string} stem */
function dependencies(root, stem) {
  /** @type {Map<string, string>} */
  const files = new Map();
  const first = read(stem + ".d").toString("utf8").split("\n", 1)[0];
  const prefix = stem + ".d: ";
  if (!first?.startsWith(prefix) || first.includes("\\")) invalid();
  for (const path of first.slice(prefix.length).split(" ")) {
    const absolute = resolve(root, path);
    if (!inside(root, absolute)) invalid();
    if (path.endsWith(".rs")) files.set(relative(root, absolute), digest(read(absolute)));
  }
  return files;
}

/** @param {Build} build @param {string} out */
function compile({ cargo, manifest, root, args }, out) {
  if (!isAbsolute(cargo) || inside(root, cargo) || inside(root, realpathSync(cargo))) invalid();
  const result = spawnSync(cargo, ["rustc", "--locked", "--offline", "--manifest-path", manifest,
    "--target-dir", out, "--message-format=json-render-diagnostics", ...args, "--", "--emit=mir"], {
    cwd: root, timeout: 600_000, maxBuffer: MAX_REPORT, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, CARGO_HOME: process.env.CARGO_HOME,
      RUSTUP_HOME: process.env.RUSTUP_HOME, CARGO_BUILD_BUILD_DIR: out, CARGO_NET_OFFLINE: "true" },
  });
  if (result.status !== 0 || result.error) invalid();
  /** @type {Map<string, Artifact>} */
  const targets = new Map();
  let complete = false;
  for (const line of result.stdout.trimEnd().split("\n")) {
    /** @type {unknown} */
    const item = JSON.parse(line);
    if (!record(item) || complete) invalid();
    if (item.reason === "build-finished") {
      if (item.success !== true) invalid();
      complete = true;
    }
    if (item.reason !== "compiler-artifact" || item.manifest_path !== manifest) continue;
    const value = artifact(root, out, item);
    if (targets.has(value.kind)) invalid();
    targets.set(value.kind, value);
  }
  if (!complete) invalid();
  return targets;
}

/** @param {Artifact} test @param {Artifact} lib @param {string} driver */
function testEvidence(test, lib, driver) {
  const input = test.files.get(test.source);
  if (!input || test.source !== "tests/" + test.name + ".rs" || lib.source !== "src/lib.rs") invalid();
  const mir = read(test.stem + ".mir").toString("utf8");
  /** @type {Map<string, string>} */
  const modules = new Map();
  const calls = new Set();
  for (const line of mir.split("\n")) {
    const call = /^\s+_\d+ = (\w+)::(\w+)::(\w+)::<.*?, \{closure@tests\/([\w-]+)\.rs:/u.exec(line);
    if (!call || call[1] !== lib.name || call[4] !== test.name) continue;
    const name = call[2];
    const hash = lib.files.get("src/" + name + ".rs");
    if (!name || !hash) continue;
    modules.set(hash, name);
    calls.add(name + "::" + call[3]);
  }
  return { driver, test: input, modules, calls };
}

// Only a protected launcher may opt into running Cargo and its build scripts.
// The package is the disposable copy prepared by the approved test driver.
// Never execute a command from a repository setting or import saved reports.
/** @param {Snapshot & {driver: string, packageRoot: string, cargo: string, test: string,
 *   features?: readonly string[], noDefaultFeatures?: boolean}} spec */
export function compileStagedTest(spec) {
  try {
    return stagedBuild(spec);
  } catch {
    // Filesystem paths and compiler output may contain private input.
    return invalid();
  }
}

/** @param {Parameters<typeof compileStagedTest>[0]} spec @returns {object} */
function stagedBuild({ root, trackedFiles, driver, packageRoot, cargo, test,
  features = [], noDefaultFeatures = false }) {
  const source = realpathSync(root);
  const dir = realpathSync(packageRoot);
  if (!inside(source, dir) && !inside(dir, source) && dir !== source && trackedFiles.has(driver) &&
      driver.endsWith(".py") && /^[\w-]+$/u.test(test) && features.every(f => /^[\w-]+$/u.test(f))) {
    const args = ["--test", test];
    if (noDefaultFeatures) args.push("--no-default-features");
    if (features.length) args.push("--features", features.join(","));
    if (inside(source, cargo) || inside(source, realpathSync(cargo))) invalid();
    const out = realpathSync(mkdtempSync(join(tmpdir(), "cargo-proof-")));
    try {
      const snapshot = fingerprint({ trackedFiles, readBytes: path => read(join(source, path)) });
      const targets = compile({ root: dir, manifest: join(dir, "Cargo.toml"), cargo, args }, out);
      const integration = targets.get("test");
      const lib = targets.get("lib");
      if (!integration || integration.name !== test || !lib) invalid();
      const receipt = Object.freeze({});
      receipts.set(receipt, { snapshot, test: testEvidence(integration, lib, driver) });
      return receipt;
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }
  return invalid();
}

/** @param {Inputs} inputs @param {readonly object[]} evidence */
export function compiledTests(inputs, evidence) {
  if (!evidence.length) return [];
  const snapshot = fingerprint(inputs);
  return evidence.flatMap(receipt => {
    const proof = receipts.get(receipt);
    return proof && proof.snapshot === snapshot ? [structuredClone(proof.test)] : [];
  });
}
