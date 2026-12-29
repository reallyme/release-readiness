// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { agents } from "./agents-profile.mjs";

// The isolated driver is copied alongside its profile outside the checkout.
// It must have no runtime imports from the consumer or its installed packages.
class InputError extends Error {
  constructor(reason) {
    super(reason);
    this.name = "AgentsInputError";
    this.code = "INVALID_AGENTS_INPUT";
  }
}

function requireInput(condition, message) {
  if (!condition) throw new InputError(message);
}

function readRegular(path, limit) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  requireInput(info?.isFile() && info.size <= limit && realpathSync(path) === path, "invalid generator file");
  const bytes = readFileSync(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK });
  requireInput(bytes.length === info.size, "generator file changed during staging");
  return bytes;
}

function place(path, bytes, mode = 0o400) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes, { flag: "wx", mode });
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest();
}

function checkedInputs(root) {
  const inputs = new Map();
  const hash = createHash("sha256");
  for (const path of agents.generators) {
    const bytes = readRegular(join(root, path), 1024 * 1024);
    inputs.set(path, bytes);
    hash.update(path + "\0").update(digest(bytes));
  }
  requireInput(hash.digest("hex") === agents.digest, "unreviewed Agents generator inputs");
  return inputs;
}

const messaging = "reallyme/messaging/v1/agent_mcp.proto";
// reallyme/messaging at 5e130b60e95b7af45331c32203dc3eb163234284.
const messagingPin = "baaca946aa9667dfc3205d6935a4e99766005aa88d9186d4954eed4f283f53a9";

export function stageSchema(source, target, pin) {
  const bytes = readRegular(source, 128 * 1024);
  requireInput(bytes.length && digest(bytes).toString("hex") === pin, "unexpected external Agents schema");
  place(target, bytes);
}

// Both owners import crypto.proto, but from different reviewed revisions.
// Never combine their search paths, inherit Buf configuration, or stage any
// other file from an external checkout.
function stageSources(inputs, source, destination) {
  for (const [name, count] of [["identity", 29], ["presentation", 38]]) {
    const manifest = inputs.get("scripts/" + name + ".inputs.json");
    const entries = Object.entries(JSON.parse(manifest.toString("utf8")));
    requireInput(entries.length === count, "unexpected Agents input inventory");
    for (const [path, pin] of entries) {
      requireInput(/^(?:[a-z0-9_]+\/)+[a-z0-9_]+\.proto$/u.test(path), "invalid Agents input path");
      stageSchema(join(source, name, path), join(destination, name, path), pin);
    }
  }
  stageSchema(join(source, "messaging", messaging), join(destination, "messaging", messaging), messagingPin);
}

const driverFiles = ["agents.mjs", "agents-profile.mjs"];

export function stageAgents(root, tools, temporary) {
  const source = join(realpathSync(temporary), "agents-inputs");
  requireInput(!source.startsWith(root + sep) && source !== root && realpathSync(source) === source,
    "Agents schemas must be external");
  const inputs = checkedInputs(root);
  stageSources(inputs, source, join(tools, "inputs"));
  for (const file of ["package.json", "package-lock.json"]) {
    place(join(tools, file), inputs.get(file));
  }
  for (const file of driverFiles) {
    copyFileSync(join(import.meta.dirname, file), join(tools, file), constants.COPYFILE_EXCL);
  }
}

// Check the installed binary again immediately before use. Neither the
// staged package nor the consumer gets to choose a replacement executable.
const buf176 = new Map([
  ["linux-x64", "a5207dc47826c273d84ce310b803e802c44d5de7d00e999ab3f240905696a0b8"],
  ["darwin-arm64", "e911a56bc976944429e4435e754a7bcd2431354e797be622eeed891611f2664c"],
]);

function checkedBin(tools) {
  const bin = join(tools, "bin");
  const bytes = readRegular(join(bin, "buf"), 128 * 1024 * 1024);
  requireInput(digest(bytes).toString("hex") === buf176.get(process.platform + "-" + process.arch),
    "unexpected Agents Buf executable");
  requireInput(realpathSync(join(bin, "node")) === process.execPath, "unexpected Node executable");
  requireInput(realpathSync(join(bin, "dirname")) === realpathSync("/usr/bin/dirname"), "unexpected dirname executable");
  return bin;
}

export function checkedAgentDriver(tools) {
  for (const file of driverFiles) {
    const staged = readRegular(join(tools, file), 64 * 1024);
    const reviewed = readRegular(join(import.meta.dirname, file), 64 * 1024);
    requireInput(staged.equals(reviewed), "Agents driver changed after staging");
  }
  checkedBin(tools);
  return join(tools, "agents.mjs");
}

// Only the portable ES plugin, its complete JS dependency closure and Zod
// run inside generation. Exclude platform-dependent tools and npm shims.
const dependencies = [
  "@bufbuild/protobuf", "@bufbuild/protoc-gen-es", "@bufbuild/protoplugin",
  "@typescript/vfs", "debug", "ms", "zod",
];

function stageDependencies(tools, state) {
  const modules = join(tools, "node_modules");
  const output = join(state, "node_modules");
  const files = [];
  function collect(prefix, depth) {
    const directory = join(modules, prefix);
    requireInput(depth < 16 && realpathSync(directory) === directory, "unexpected package directory");
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = prefix + "/" + entry.name;
      if (entry.isDirectory() && entry.name === ".bin") continue;
      if (entry.isDirectory()) collect(path, depth + 1);
      else {
        requireInput(entry.isFile() && files.length < 1433, "unexpected dependency file");
        files.push(path);
      }
    }
  }
  for (const packageName of dependencies) collect(packageName, 0);
  const plugin = "@bufbuild/protoc-gen-es/bin/protoc-gen-es";
  const hash = createHash("sha256");
  for (const path of files.sort()) {
    const bytes = readRegular(join(modules, path), 16 * 1024 * 1024);
    hash.update(path + "\0").update(digest(bytes));
    place(join(output, path), bytes, path === plugin ? 0o500 : 0o400);
  }
  requireInput(hash.digest("hex") === "8b44ef249f24d73e7736222fa14d96418dfe9bdd48fc07f17eea9e6daa1bc0db",
    "unexpected Agents generator dependency");
  mkdirSync(join(output, ".bin"));
  symlinkSync("../" + plugin, join(output, ".bin/protoc-gen-es"));
  return output;
}

function regenerate() {
  const tools = import.meta.dirname;
  const root = realpathSync(process.cwd());
  const state = mkdtempSync(join(tools, "stage-"));
  try {
    stageSources(checkedInputs(root), join(tools, "inputs"), state);
    const bin = checkedBin(tools);
    const modules = stageDependencies(tools, state);
    const env = {
      PATH: bin, HOME: state, TMPDIR: state,
      AGENTS_IDENTITY_PROTO_ROOT: join(state, "identity"),
      AGENTS_PRESENTATION_PROTO_ROOT: join(state, "presentation"),
    };
    // The checked-in command expects a Messaging project, not a module root.
    const project = join(state, "messaging");
    const schema = join(project, "crates/proto/proto", messaging);
    stageSchema(join(project, messaging), schema, messagingPin);
    symlinkSync(modules, "node_modules", "dir");
    try {
      execFileSync("/bin/bash", ["scripts/generate-workflow.sh", project], { env, stdio: "inherit", timeout: 180000 });
    } finally {
      unlinkSync("node_modules");
    }
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
}

if (import.meta.main) regenerate();
