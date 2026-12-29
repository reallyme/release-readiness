// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { PolicyError, POLICY_ERROR_CODES } from "../../../scripts/diagnostics.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { generatorEnvironment } from "../../../scripts/provenance.mjs";
import { isSafeRepoPath } from "../../../scripts/isolated-regeneration.mjs";
import { supportedBuffaVersion } from "../../../scripts/protobuf-buffa.mjs";
import { checkedAgentDriver, stageAgents } from "./agents.mjs";
import { approvals } from "./approvals.mjs";

function requireInput(condition, message) {
  if (!condition) throw new PolicyError(POLICY_ERROR_CODES.INVALID_POLICY_CONFIG, message);
}

const plugins = ["protoc-gen-reallyme-buffa", "protoc-gen-reallyme-buffa-packaging"];

// Selection belongs to the reviewed generator profile. Installation and
// regeneration must use the same exact patch, regardless of the consumer lock.
export function pluginVersion(approval) {
  requireInput(typeof approval.buffa === "string" && supportedBuffaVersion(approval.buffa),
    "expected an exact supported Buffa release");
  return approval.buffa;
}

function regularInput(root, file) {
  const path = resolve(root, file);
  requireInput(path.startsWith(root + sep) && realpathSync(path) === path && lstatSync(path).isFile(),
    "expected regular in-tree input: " + file);
  return readFileSync(path);
}

// SSI runs both at workspace root and beside its pinned schema checkout.
// Never follow a checkout-controlled link or select a nested tree over Git.
export function checkoutRoot(repository, workspace) {
  const base = realpathSync(workspace);
  if (repository !== "reallyme/ssi" || existsSync(join(base, ".git"))) return base;
  const root = join(base, repository);
  requireInput(existsSync(join(root, ".git")) && realpathSync(root) === root &&
    lstatSync(join(root, ".git")).isDirectory(), "expected a regular nested SSI checkout");
  return root;
}

export function stageDidSchema(root, tools, temporary) {
  const directory = realpathSync(temporary);
  requireInput(directory !== root && !directory.startsWith(root + sep), "DID schema must be external");
  const bytes = regularInput(directory, "ssi-did.proto");
  // me-id/didme at f50fd82b88a69b0872227b1d079b30c0cfd60041.
  const digest = "901e3e8bc959230fa656bf9cfdeb3141475b9bcf35afa730f657aa3b72e3053d";
  requireInput(createHash("sha256").update(bytes).digest("hex") === digest, "unexpected DID schema");
  const target = join(tools, "didme/meid/did/v1/did.proto");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes, { flag: "wx" });
}

export function review(repository, root) {
  const match = /^reallyme\/([a-z0-9][a-z0-9._-]*)$/u.exec(repository);
  requireInput(match && Object.hasOwn(approvals, match[1]), "unsupported generator repository");
  const project = match[1];
  const approval = approvals[project];
  const files = new Set(execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0"));
  files.delete("");
  const reviewed = verifyInputs(root, files, approval);
  if (approval.buf) verifyBufProfile(approval, files);
  if (project === "ssi") verifySsiSchemas(files);
  if (["agents", "openid4vci", "openid4vp", "rmdoc", "wallet"].includes(project)) {
    verifySdkSchemas(approval, files);
  }
  for (const file of approval.data) requireInput(files.has(file), "missing tracked data input: " + file);
  return { project, approval, files, reviewed };
}

export function verifySdkSchemas(approval, files) {
  // The code generator and all schemas share one approval digest. Extra
  // files could affect Buf discovery even if no imports have changed.
  const allowed = new Set(approval.generators.filter(path => path.endsWith(".proto")));
  const schemas = [...files].filter(path => path.endsWith(".proto"));
  requireInput(allowed.size > 0 && schemas.length === allowed.size &&
    schemas.every(path => isSafeRepoPath(path) && allowed.has(path)), "unexpected SDK schema inventory");
}

// SSI constructs its multi-module Buf workspace in the reviewed shell driver.
export function verifySsiSchemas(files) {
  const schemas = [...files].filter(file => file.endsWith(".proto"));
  const roots = ["crates/proto/proto/identity/", "crates/proto/proto/reallyme/", "crates/proto/native/identity/"];
  const fixed = ["crates/proto/tools/plugin/transport.proto", "crates/proto/tools/inspection/ssi/inspection/v1/syntax.proto"];
  // The release tool loads its private descriptor directly, independent of the Rust plugin.
  const evidence = "crates/proto/tools/release/ssi/release/v1/evidence.proto";
  requireInput(fixed.every(file => files.has(file)) && roots.every(root => schemas.some(file => file.startsWith(root))) &&
    schemas.every(file => isSafeRepoPath(file) && (file === evidence || fixed.includes(file) || roots.some(root => file.startsWith(root)))),
    "missing or unsupported SSI schema root");
}

export function verifyInputs(root, files, approval, driverRoot = root) {
  const digest = createHash("sha256");
  const reviewed = new Map();
  for (const file of [...approval.generators, ...approval.driver].sort()) {
    requireInput(files.has(file), "missing tracked generator input: " + file);
    const bytes = regularInput(approval.driver.includes(file) ? driverRoot : root, file);
    const hash = createHash("sha256").update(bytes).digest();
    reviewed.set(file, hash.toString("hex"));
    digest.update(file + "\0").update(hash);
  }
  requireInput(digest.digest("hex") === approval.digest,
    "Generator or configuration changed. Review its inputs before updating the shared action.");
  return reviewed;
}

// Copy only reviewed tool inputs. A checkout cannot add a build
// script, Cargo configuration or auxiliary module to this compilation.
export function stageCompiler(root, tools, { files, approval }) {
  const source = join(tools, "compiler");
  for (const file of [...approval.driver, ...approval.generators]) {
    const target = join(source, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, regularInput(root, file), { flag: "wx" });
  }
  verifyInputs(source, files, approval);
}

function stageTest(root, tools, files, approval) {
  const source = join(tools, "source");
  // The rustup proxy propagates one compiler to child builds even when an
  // individual dependency contains a different toolchain file.
  const cargo = join(process.env.CARGO_HOME || join(homedir(), ".cargo"), "bin/cargo");
  writeFileSync(join(tools, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.100.1"\n', { flag: "wx" });
  // Only the reviewed Python modules may be imported. Cargo needs the
  // workspace manifests and targets for its locked metadata query.
  for (const file of files) {
    if (!approval.driver.includes(file) && !/(?:^|\/)Cargo\.(?:toml|lock)$|\.rs$/u.test(file) &&
        !/^vectors\/external\/(?:hpke\/[^/]+|provenance|nist-acvp\/ml-kem\/encap-decap\/internalProjection)\.json$/u.test(file)) continue;
    const target = join(source, file);
    const content = regularInput(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, { flag: "wx" });
  }
  // Verify the staged bytes before importing any driver code.
  verifyInputs(root, files, approval, source);
  const env = {
    HOME: homedir(), PATH: join(tools, "bin") + ":" + process.env.PATH,
    CARGO_HOME: process.env.CARGO_HOME, RUSTUP_HOME: process.env.RUSTUP_HOME,
  };
  execFileSync(cargo, ["fetch", "--locked"], { cwd: source, env, stdio: "inherit" });
  const result = execFileSync("python3", ["-I", "-S", "-B", "-c", [
    "import sys",
    "from pathlib import Path",
    "sys.path.insert(0, str(Path('formal/hpke').resolve()))",
    "import check_schedule_vectors as driver",
    "print(driver.prepare_schedule_test(Path.cwd().parent).parent)",
  ].join("\n")], { cwd: source, env, encoding: "utf8" }).trim();
  requireInput(realpathSync(result).startsWith(tools + sep), "unexpected staged package");
  return JSON.stringify({
    driver: "formal/hpke/check_schedule_vectors.py", cargo, packageRoot: result,
    test: "rfc9180_schedule_tests", noDefaultFeatures: true,
    features: ["aes", "alloc", "chacha", "mlkem", "nistp", "x25519"],
  });
}

// For standard Buf projects the action owns the schema root and output
// inventory. Nested workspaces use the same isolated driver as root ones.
export function verifyBufProfile({ buf, generators, outputs, driver, data }, files) {
  const directory = dirname(buf);
  const modules = generators.filter(file => file.endsWith("/buf.yaml") || file === "buf.yaml").map(dirname);
  const roots = modules.map(dir => join(dir, "proto") + "/");
  const schemas = [...files].filter(file => file.endsWith(".proto"));
  requireInput(isSafeRepoPath(buf) && buf === join(directory, "buf.gen.yaml") &&
    generators.includes(buf) && generators.includes(join(directory, "buf.yaml")) &&
    driver.every(isSafeRepoPath) && data.every(isSafeRepoPath), "invalid Buf profile");
  requireInput(modules.every(dir => generators.includes(join(dir, "buf.gen.yaml")) &&
    outputs.some(output => output.startsWith(dir + "/"))), "incomplete Buf module");
  requireInput(roots.every(root => schemas.some(file => file.startsWith(root))) &&
    schemas.every(file => roots.some(root => file.startsWith(root))),
    "schema outside the approved Buf module");
  requireInput(outputs.length && outputs.every(output => isSafeRepoPath(output) &&
    ![...generators, ...schemas, ...data, ...driver].some(input => input === output || input.startsWith(output + "/"))),
    "invalid Buf output roots");
}

// A reviewed compiler is built outside the checkout. Bind its sources to
// the plan as well so role analysis sees the very same compiler inputs.
function generatorSources(approval) {
  // The isolated runner stages the entire tracked schema set separately.
  // The Agents compiler review depends on precisely its extra input set.
  if (approval === approvals.agents) return approval.generators.filter(file => !file.endsWith(".proto"));
  return [...approval.generators, ...(approval.driver ?? []).filter(file => file.endsWith(".rs"))];
}

// Bind the exact plan handed to the runner to the reviewed bytes, including
// a change between the review and the launcher's independent file reads.
export function verifyPlan(environment, reviewed, approval, configPath) {
  const plan = JSON.parse(environment.RELEASE_READINESS_CI_GENERATORS);
  for (const file of generatorSources(approval)) {
    const hash = reviewed.get(file);
    requireInput(hash && (file === configPath
      ? Object.values(plan.generators).every(pin => pin.configPath === file && pin.configDigest === hash)
      : plan.inputs[file] === hash), "reviewed generator changed before launch");
  }
}

export function prepare(root, tools, { project, approval, files, reviewed }) {
  const configPath = approval.buf ?? approval.config ?? "buf.gen.yaml";
  const { outputs, data } = approval;
  const extraInputs = [...generatorSources(approval).filter(file => file !== configPath), ...data];
  // Cargo fmt needs the module tree. Generated Rust must start absent.
  if (project === "crypto" || project === "jose") {
    for (const file of files) {
      if (!/(?:^|\/)Cargo\.(?:toml|lock)$|\.rs$/u.test(file)) continue;
      if (!outputs.some(path => file === path || file.startsWith(path + "/"))) extraInputs.push(file);
    }
  }
  if (project === "agents") {
    const environment = generatorEnvironment({
      root, outputDirectories: outputs, extraInputs,
      generators: [{ id: "node", executablePath: process.execPath, version: process.versions.node, configPath }],
      commands: [[process.execPath, [checkedAgentDriver(tools)], { timeoutMs: 210000 }]],
    });
    verifyPlan(environment, reviewed, approval, configPath);
    return environment;
  }
  const binaries = plugins.map(id => realpathSync(join(tools, "bin", id)));
  const script = join(import.meta.dirname, "regenerate.mjs");
  const environment = generatorEnvironment({
    root, outputDirectories: outputs, extraInputs,
    generators: [
      { id: "node", executablePath: process.execPath, version: process.versions.node, configPath },
      ...plugins.map((id, index) => ({ id, executablePath: binaries[index], version: pluginVersion(approval), configPath })),
    ],
    commands: [
      ...binaries.map(path => [path, ["--version"]]),
      [process.execPath, [script, project, tools], { timeoutMs: 450000 }],
    ],
  });
  verifyPlan(environment, reviewed, approval, configPath);
  if (approval.wasmNative) environment.RELEASE_READINESS_CI_WASM_NATIVE = JSON.stringify(approval.wasmNative);
  if (project === "crypto") {
    environment.RELEASE_READINESS_CI_STAGED_TEST = stageTest(root, tools, files, approval);
  }
  return environment;
}

function main() {
  const [mode, workspace, directory] = process.argv.slice(2);
  const root = checkoutRoot(process.env.GITHUB_REPOSITORY, workspace);
  const tools = realpathSync(directory);
  requireInput(!tools.startsWith(root + sep) && tools !== root, "tools must be outside the checkout");
  requireInput(process.versions.node.startsWith("26."), "Node 26 is required");
  const reviewed = review(process.env.GITHUB_REPOSITORY, root);
  if (mode === "review") {
    if (reviewed.project === "agents") {
      stageAgents(root, tools, process.env.RUNNER_TEMP);
      return;
    }
    if (reviewed.project === "ssi") stageDidSchema(root, tools, process.env.RUNNER_TEMP);
    if (reviewed.project === "wallet" || (reviewed.approval.driver.length && reviewed.project !== "crypto")) {
      stageCompiler(root, tools, reviewed);
    }
    process.stdout.write(pluginVersion(reviewed.approval) + "\n");
    return;
  }
  requireInput(mode === "launch", "invalid preparation mode");
  requireInput(!process.env.RELEASE_READINESS_GENERATOR_POLICY &&
    !process.env.RELEASE_READINESS_CI_WASM_NATIVE && !process.env.RELEASE_READINESS_CI_GENERATORS && !process.env.RELEASE_READINESS_CI_STAGED_TEST,
    "conflicting verification environment");
  const environment = prepare(root, tools, reviewed);
  appendFileSync(process.env.GITHUB_ENV, environmentText(environment));
}

// GitHub uses one assignment per line. Linux limits each variable, including
// the terminator, to 32 pages on the supported x86-64 runners.
export function environmentText(environment) {
  const lines = [];
  for (const [key, value] of Object.entries(environment)) {
    const line = key + "=" + value;
    requireInput(!/[\r\n]/u.test(line) && Buffer.byteLength(line) < 131072, "invalid or oversized generator environment");
    lines.push(line + "\n");
  }
  return lines.join("");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
