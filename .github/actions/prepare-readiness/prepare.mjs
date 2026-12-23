// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { PolicyError, POLICY_ERROR_CODES } from "../../../scripts/diagnostics.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { generatorEnvironment } from "../../../scripts/provenance.mjs";
import { approvals } from "./approvals.mjs";

function requireInput(condition, message) {
  if (!condition) throw new PolicyError(POLICY_ERROR_CODES.INVALID_POLICY_CONFIG, message);
}

const configPath = "buf.gen.yaml";
const plugins = ["protoc-gen-reallyme-buffa", "protoc-gen-reallyme-buffa-packaging"];

function regularInput(root, file) {
  const path = resolve(root, file);
  requireInput(path.startsWith(root + sep) && realpathSync(path) === path && lstatSync(path).isFile(),
    "expected regular in-tree input: " + file);
  return readFileSync(path);
}

export function review(repository, root) {
  const match = /^reallyme\/(crypto|cose|jose)$/u.exec(repository);
  requireInput(match, "unsupported generator repository");
  const project = match[1];
  const approval = approvals[project];
  const files = new Set(execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0"));
  files.delete("");
  verifyInputs(root, files, approval);
  return { project, approval, files };
}

export function verifyInputs(root, files, approval, driverRoot = root) {
  const digest = createHash("sha256");
  for (const file of [...approval.generators, ...approval.driver].sort()) {
    requireInput(files.has(file), "missing tracked generator input: " + file);
    const bytes = regularInput(approval.driver.includes(file) ? driverRoot : root, file);
    digest.update(file + "\0").update(createHash("sha256").update(bytes).digest());
  }
  requireInput(digest.digest("hex") === approval.digest,
    "Generator or configuration changed. Review its inputs before updating the shared action.");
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

export function prepare(root, tools, { project, approval, files }) {
  const { outputs, generators, data } = approval;
  const extraInputs = [...generators.filter(file => file !== configPath), ...data];
  // Cargo fmt needs the module tree. Generated Rust must start absent.
  if (project !== "cose") {
    for (const file of files) {
      if (!/(?:^|\/)Cargo\.(?:toml|lock)$|\.rs$/u.test(file)) continue;
      if (!outputs.some(path => file === path || file.startsWith(path + "/"))) extraInputs.push(file);
    }
  }
  const binaries = plugins.map(id => realpathSync(join(tools, "bin", id)));
  const script = join(import.meta.dirname, "regenerate.mjs");
  const environment = generatorEnvironment({
    root, outputDirectories: outputs, extraInputs,
    generators: [
      { id: "node", executablePath: process.execPath, version: process.versions.node, configPath },
      ...plugins.map((id, index) => ({ id, executablePath: binaries[index], version: "0.1.5", configPath })),
    ],
    commands: [
      ...binaries.map(path => [path, ["--version"]]),
      [process.execPath, [script, project, tools], { timeoutMs: 450000 }],
    ],
  });
  if (project === "crypto") {
    environment.RELEASE_READINESS_CI_STAGED_TEST = stageTest(root, tools, files, approval);
  }
  return environment;
}

function main() {
  const [mode, workspace, directory] = process.argv.slice(2);
  const root = realpathSync(workspace);
  const tools = realpathSync(directory);
  requireInput(!tools.startsWith(root + sep) && tools !== root, "tools must be outside the checkout");
  requireInput(process.versions.node.startsWith("26."), "Node 26 is required");
  const reviewed = review(process.env.GITHUB_REPOSITORY, root);
  if (mode === "review") return;
  requireInput(mode === "launch", "invalid preparation mode");
  requireInput(!process.env.RELEASE_READINESS_GENERATOR_POLICY &&
    !process.env.RELEASE_READINESS_CI_GENERATORS && !process.env.RELEASE_READINESS_CI_STAGED_TEST,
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
