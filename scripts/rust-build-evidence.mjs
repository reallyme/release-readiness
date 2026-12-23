// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";
import { tokenize } from "./protobuf-lex.mjs";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";

/** @typedef {Readonly<{root: string, trackedFiles: ReadonlySet<string>}>} Snapshot
 * @typedef {Readonly<{root: string, cargo: string, manifest: string, args: string[]}>} Build
 * @typedef {{name: string, source: string, files: Map<string,string>, stem: string}} Artifact
 * @typedef {{driver: string, test: string, modules: Map<string, string>, calls: Set<string>}} Test
 * @typedef {{file: string, owner: string, name: string}} Command
 * @typedef {{test?: Test, command?: Command}} Roles
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readBytes: (file:string) => Uint8Array}>} Inputs
 */

const MAX_REPORT = 32 * 1024 * 1024;
/** @type {WeakMap<object, {snapshot: string, roles: Roles}>} */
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

/** @param {Build} build @param {string} out @param {string} [mir] */
function runCargo({ cargo, manifest, root, args }, out, mir) {
  if (!isAbsolute(cargo) || inside(root, cargo) || inside(root, realpathSync(cargo))) invalid();
  const result = spawnSync(cargo, ["rustc", "--locked", "--offline", "--manifest-path", manifest,
    "--target-dir", out, "--message-format=json-render-diagnostics", ...args, "--", mir ? "--emit=mir=" + mir : "--emit=mir",
    "-Fprivate_interfaces", "-Fprivate_bounds", "-Funnameable_types"], {
    cwd: root, timeout: 600_000, maxBuffer: MAX_REPORT, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, CARGO_HOME: process.env.CARGO_HOME,
      RUSTUP_HOME: process.env.RUSTUP_HOME, CARGO_BUILD_BUILD_DIR: out, CARGO_NET_OFFLINE: "true" },
  });
  if (result.status !== 0 || result.error) invalid();
  return result.stdout.trimEnd().split("\n");
}

/** @param {Build} build @param {string} out */
function compile(build, out) {
  const { root, manifest } = build;
  /** @type {Map<string, Artifact>} */
  const targets = new Map();
  let complete = false;
  for (const line of runCargo(build, out)) {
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

// Running Cargo can execute build scripts. Only a protected launcher may
// call this on a disposable checkout with approved tooling and dependencies.
// Neither repository settings nor stored reports can request a build.
/** @param {Snapshot} spec @param {(root:string, out:string) => Roles} build */
function capture({ root, trackedFiles }, build) {
  try {
    const source = realpathSync(root);
    const out = realpathSync(mkdtempSync(join(tmpdir(), "cargo-proof-")));
    try {
      const snapshot = fingerprint({ trackedFiles, readBytes: path => read(join(source, path)) });
      const roles = build(source, out);
      const receipt = Object.freeze({});
      receipts.set(receipt, { snapshot, roles });
      return receipt;
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  } catch {
    // Filesystem paths and compiler output may contain private input.
    return invalid();
  }
}

// The package is the isolated copy prepared by the approved test driver.
/** @param {Snapshot & {driver: string, packageRoot: string, cargo: string, test: string,
 *   features?: readonly string[], noDefaultFeatures?: boolean}} spec */
export function compileStagedTest(spec) {
  return capture(spec, (root, out) => {
    const { driver, cargo, test, features = [] } = spec;
    const dir = realpathSync(spec.packageRoot);
    if (inside(root, dir) || inside(dir, root) || dir === root || !spec.trackedFiles.has(driver) ||
        !driver.endsWith(".py") || !/^[\w-]+$/u.test(test) || features.some(f => !/^[\w-]+$/u.test(f)) ||
        inside(root, cargo) || inside(root, realpathSync(cargo))) invalid();
    const args = ["--test", test];
    if (spec.noDefaultFeatures) args.push("--no-default-features");
    if (features.length) args.push("--features", features.join(","));
    const targets = compile({ root: dir, manifest: join(dir, "Cargo.toml"), cargo, args }, out);
    const integration = targets.get("test");
    const lib = targets.get("lib");
    if (!integration || integration.name !== test || !lib) invalid();
    return { test: testEvidence(integration, lib, driver) };
  });
}

// As with regeneration, only a protected launcher may set this variable.
// Carry build inputs across the consumer process boundary, never a verdict.
// The compiler must run against the external scratch package in this process.
/** @param {Snapshot} source */
export function stagedTestBuilds(source) {
  const value = process.env.RELEASE_READINESS_CI_STAGED_TEST;
  if (value === undefined) return [];
  try {
    /** @type {unknown} */
    const input = JSON.parse(value);
    if (!record(input) || Object.keys(input).some(key =>
      !["driver", "cargo", "packageRoot", "test", "features", "noDefaultFeatures"].includes(key))) invalid();
    const { driver, cargo, packageRoot, test, features = [], noDefaultFeatures = false } = input;
    if (typeof driver !== "string" || typeof test !== "string" ||
        typeof cargo !== "string" || !isAbsolute(cargo) ||
        typeof packageRoot !== "string" || !isAbsolute(packageRoot) ||
        typeof noDefaultFeatures !== "boolean" || !Array.isArray(features) ||
        !features.every(feature => typeof feature === "string")) invalid();
    return [compileStagedTest({ ...source, driver, cargo, packageRoot, test, features, noDefaultFeatures })];
  } catch {
    return invalid();
  }
}

/** @param {Inputs} inputs @param {readonly object[]} evidence */
export function compiledRoles(inputs, evidence) {
  if (!evidence.length) return [];
  const snapshot = fingerprint(inputs);
  return evidence.flatMap(receipt => {
    const proof = receipts.get(receipt);
    return proof && proof.snapshot === snapshot ? [structuredClone(proof.roles)] : [];
  });
}

// Require the actual command pipeline in the compiler output. A public
// function containing a marker string or an unused parser is insufficient.
// Unsupported MIR layouts yield no evidence.
/** @param {string} mir */
function parserRole(mir) {
  const functions = mir.split(/^fn /mu).slice(1);
  const definitions = functions.filter(fn => /^\w+\(_1: impl IntoIterator<Item = (?:std::ffi::)?OsString>\) -> Result<\w*Options, \w+> \{/u.test(fn));
  const body = definitions[0];
  if (!body || definitions.length !== 1 || !body.includes(" as Iterator>::next(") ||
      !/ = const "--[a-z][\w-]*";/u.test(body) || !body.includes("OsStr::new::<str>(")) return;
  const binding = /^(\w+)\(.*\n(?:.*\n)? *let mut _0: std::result::Result<(\w+)::(\w*Options), /u.exec(body);
  if (!binding?.[1] || !binding[2] || !binding[3]) return;
  const [, parser, module, name] = binding;
  if (!body.includes(" = " + name + " { ") || !body.includes("::Ok(move ")) return;
  const uses = functions.filter(fn => fn !== body && fn.includes(name));
  const run = uses.find(fn => /^\w+\(_1: impl IntoIterator<Item = (?:std::ffi::)?OsString>\) -> Result<\(\), \w+> \{/u.test(fn));
  const consume = uses.find(fn => fn.includes("(_1: &" + name + ") -> Result<(), "));
  if (!run || !consume || uses.length !== 2 || !run.includes(" = " + parser + "::<impl IntoIterator<") ||
      !run.includes(": &" + module + "::" + name + ";") || !run.includes("_0 = " + consume.split("(")[0] + "(copy ")) return;
  return { module, name, run: run.split("(")[0] };
}

/** @param {string} source */
function rustTokens(source) {
  return tokenize(source, "rs", invalid);
}

// This proof covers unconditional command libraries and libraries split on
// one architecture predicate. Every side must have a successful build.
/** @param {string} text @param {Set<string>} arches */
function settings(text, arches) {
  const tokens = rustTokens(text);
  for (const [i, token] of tokens.entries()) {
    if (["cfg_attr", "include", "macro_rules", "macro"].includes(token.value)) return false;
    if (token.value === "path" && tokens[i - 1]?.value === "[") return false;
    if (token.value !== "cfg") continue;
    const parts = tokens.slice(i, i + 9).map(t => t.value).join(" ");
    if (parts.startsWith("cfg ( test ) ]")) continue;
    const negated = parts.startsWith("cfg ( not ( target_arch = <literal> ) )");
    if (!negated && !parts.startsWith("cfg ( target_arch = <literal> ) ]")) return false;
    const arch = tokens[i + (negated ? 6 : 4)]?.literal;
    if (!arch || negated && tokens[i + 9]?.value !== "]") return false;
    arches.add(arch);
  }
  return true;
}

/** @param {Build} build @param {string} out @param {string} main @param {string} operation */
function compiledEntry(build, out, main, operation) {
  const mir = join(out, "entry-" + build.args.at(-1) + ".mir");
  const messages = runCargo(build, out, mir);
  const found = messages.some(line => {
    /** @type {unknown} */
    const item = JSON.parse(line);
    return record(item) && item.reason === "compiler-artifact" && item.fresh === false &&
      item.manifest_path === build.manifest && record(item.target) && item.target.src_path === main &&
      Array.isArray(item.target.kind) && item.target.kind[0] === "bin";
  });
  if (!found) return false;
  const text = read(mir).toString("utf8");
  return text.includes(" = args_os() ->") && text.includes(" = " + operation + "::<Skip<ArgsOs>>(move ");
}

/** @param {Artifact} lib @param {Build} build @param {string} out @param {ReadonlySet<string>} files */
function commandRole(lib, build, out, files) {
  const { root } = build;
  const mir = read(lib.stem + ".mir").toString("utf8");
  const role = parserRole(mir);
  if (!role) return;
  const dir = dirname(lib.source);
  const file = join(dir, role.module + ".rs");
  const main = join(dir, "main.rs");
  if (!files.has(main) || !lib.files.has(file)) return;
  const body = rustTokens(read(join(root, main)).toString("utf8")).map(t => t.value).join(" ");
  const call = lib.name + " : : " + role.run + " ( std : : env : : args_os ( ) . skip ( 1 ) )";
  if (!body.endsWith("{ " + call + " }") || !body.startsWith("fn main ( )")) return;
  const tokens = rustTokens(read(join(root, file)).toString("utf8"));
  const records = tokens.filter((t, i) => t.value === "struct" && tokens[i + 1]?.value === role.name);
  if (records.length !== 1 || tokens.some(t => /^(?:Serialize|Deserialize|serde|extern)$/u.test(t.value))) return;
  if (role.run && compiledEntry(build, out, join(root, main), role.run)) return { file, owner: lib.source, name: role.name };
}

/** @param {ReadonlySet<string>} arches @param {readonly string[]} targets */
function coversConfigurations(arches, targets) {
  if (arches.size > 1) return false;
  for (const arch of arches) {
    if (!targets.some(t => t.startsWith(arch + "-")) || !targets.some(t => !t.startsWith(arch + "-"))) return false;
  }
  return true;
}

/** @param {Snapshot & {cargo: string, manifest: string, binary: string, targets?: readonly string[]}} spec */
export function compileCommandLibrary(spec) {
  return capture(spec, (root, out) => {
    const { cargo, targets = [], trackedFiles, binary } = spec;
    if (!/^[\w-]+$/u.test(binary) || !trackedFiles.has(spec.manifest) || !isSafeRepoPath(spec.manifest) || targets.length > 2 ||
        targets.some(t => !/^[\w-]+$/u.test(t))) invalid();
    const manifest = join(root, spec.manifest);
    const arches = new Set();
    let command;
    const absent = [];
    for (const target of targets.length ? targets : [""]) {
      const args = ["--lib", "--all-features"];
      if (target) args.push("--target", target);
      const lib = compile({ cargo, manifest, root, args }, out).get("lib");
      if (!lib) invalid();
      for (const file of lib.files.keys()) {
        if (!trackedFiles.has(file) || !settings(read(join(root, file)).toString("utf8"), arches)) return {};
      }
      const entry = { cargo, manifest, root, args: ["--bin", binary, ...args.slice(1)] };
      const role = commandRole(lib, entry, out, trackedFiles);
      if (!role) absent.push(lib.files);
      else if (command && (role.file !== command.file || role.name !== command.name)) return {};
      else command = role;
    }
    if (!command || absent.some(files => files.has(command.file)) || !coversConfigurations(arches, targets)) return {};
    return { command };
  });
}
