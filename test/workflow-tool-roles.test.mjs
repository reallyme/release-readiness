// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { workflowCommands } from "../scripts/core-workflow-steps.mjs";
import { javascriptRoles } from "../scripts/javascript-roles.mjs";
import { analyzeProtobufBindings } from "../scripts/protobuf-source.mjs";

const workflow = ".github/workflows/verify.yml";
const cli = "scripts/check.mjs";
const helper = "scripts/lib/check.mjs";
const pin = "a".repeat(40);
const checkout = `      - name: Checkout
        uses: actions/checkout@${pin}
        with:
          path: org/project
          persist-credentials: false`;
const command = `      - name: Verify
        working-directory: org/project
        run: node scripts/check.mjs`;
const repository = `name: Verify
on: push
jobs:
  check:
    runs-on: ubuntu-latest
    steps:`;
const source = (...steps) => [repository, ...steps, ""].join("\n");
const files = new Map([
  [workflow, source(checkout, command)],
  ["schema.proto", "message Input {}"],
  [cli, 'import { inspect } from "./lib/check.mjs"; inspect();'],
  [helper, 'export function inspect() { return JSON.parse(value); }'],
]);

function roots(text) {
  return [...workflowCommands(new Set(files.keys()), () => text)];
}

test("a nested command resolves only to a prior checkout of this repository in this job", () => {
  const sibling = checkout.replace("org/project", "org/contracts") + "\n          repository: org/contracts";
  assert.deepEqual(roots(source(checkout, sibling, command)), [cli]);
  assert.deepEqual(roots(source(checkout, command.replace("        working-directory: org/project\n", ""))), [cli]);
  for (const text of [
    source(command, checkout), source(checkout, checkout, command), source(sibling, command),
    source(checkout, sibling.replace("org/contracts", "org/project/scripts"), command),
    source(checkout, command.replace("org/project", "org/other")),
    source(checkout.replace("persist-credentials: false", "persist-credentials: true"), command),
    source(checkout, sibling.replace("org/contracts", "org/PROJECT"), command),
    source(checkout.replace(pin, "main"), command),
    source(checkout + "\n          ref: other", command),
    source(checkout + "\n          repository: org/other", command),
    source(checkout + "\n          sparse-checkout: scripts", command),
    source(checkout + "\n          path: org/project", command),
    source(checkout + "\n        if: false", command),
    source(checkout + "\n        continue-on-error: true", command),
    source(checkout, command + "\n        if: false"),
    source(checkout, command.replace("node scripts", "echo node scripts")),
    source(checkout, "  other:\n    runs-on: ubuntu-latest\n    steps:", command),
    source(checkout, command).replaceAll("org/project", "../project"),
    source(checkout, command).replaceAll("org/project", "${{ matrix.dir }}"),
  ]) assert.deepEqual(roots(text), [], text);
});

function roleMap(entries, generatorInputs = new Set()) {
  const trackedFiles = new Set(entries.keys());
  const readText = name => entries.get(name);
  const commands = workflowCommands(trackedFiles, readText);
  return javascriptRoles({
    trackedFiles, readText, commands, generated: new Set(), generatorInputs, decode: source => source,
  })?.roles;
}

test("a reviewed executable plugin can establish a tool root but an exported helper cannot", () => {
  const plugin = new Map(files);
  plugin.delete(workflow);
  assert.equal(roleMap(plugin)?.has(helper), false);
  assert.equal(roleMap(plugin, new Set([helper]))?.has(helper), false);
  const reviewed = new Set([cli, helper]);
  assert.equal(roleMap(plugin, reviewed)?.has(helper), false);
  plugin.set(cli, files.get(cli) + "process.stdout.write(result);");
  assert.equal(roleMap(plugin, reviewed)?.has(helper), false);
  plugin.set(cli, 'import { spawnSync } from "node:child_process";' + files.get(cli) +
    'const result = spawnSync("buf", ["convert"]); process.stdout.write(result.stdout);');
  assert.equal(roleMap(plugin, reviewed)?.get(helper), "tool");
  plugin.set("src/main.mjs", 'import "../scripts/check.mjs";');
  assert.equal(roleMap(plugin, reviewed)?.has(helper), false);
});

test("nested tooling evidence cannot authorize a codec or a production import", () => {
  assert.equal(roleMap(files)?.get(helper), "tool");
  const errors = [];
  analyzeProtobufBindings({
    trackedFiles: new Set(files.keys()), readText: p => files.get(p), fail: message => errors.push(message),
  }, new Set());
  assert.ok(errors.some(m => m.includes(helper) && m.includes("handwritten JSON")));
  assert.ok(!errors.some(m => m.includes(helper) && m.includes("handwritten public API")));
  const mixed = new Map(files);
  mixed.set("src/main.mjs", 'export * from "../scripts/lib/check.mjs";');
  assert.equal(roleMap(mixed)?.has(helper), false);
});

const runner = "scripts/inspect.mjs";
const commandRoot = `import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");`;

test("a top-level driver can run a verified workflow command from the checkout", () => {
  const source = commandRoot + '\nexecFileSync("node", ["scripts/check.mjs"], { cwd: root, stdio: "inherit" });';
  function roles(script, additions = []) {
    return roleMap(new Map([...files, [runner, script], ...additions]));
  }
  assert.equal(roles(source)?.get(runner), "tool");
  assert.equal(roles(source)?.get(helper), "tool");
  for (const invalid of [
    source.replace("node:child_process", "fake"),
    source.replace("node:url", "fake"),
    source.replace('import.meta.url', 'other.url'),
    source.replace('".."', '"../.."'),
    source.replace("cwd: root", "cwd: external"),
    source.replace("stdio:", "shell: true, stdio:"),
    source.replace("inherit", "pipe"),
    source.replace("execFileSync(", "if (false) execFileSync("),
    source.replace('"node"', '"wrapper"'),
    source.replace('"scripts/check.mjs"', '"--eval", "scripts/check.mjs"'),
    source + "\nexport const api = root;",
  ]) assert.equal(roles(invalid)?.has(runner), false, invalid);
  assert.equal(roles(source, [[workflow, ""]])?.has(runner), false);
  const exposed = roles(source, [["src/server.mjs", 'import "../scripts/inspect.mjs";']]);
  assert.equal(exposed?.has(runner), false);
  assert.equal(exposed?.has(helper), false);
});

function codecFindings(program, extra = []) {
  const inputs = new Map([...files, [cli, program], ...extra]);
  inputs.delete(helper);
  const errors = [];
  analyzeProtobufBindings({
    trackedFiles: new Set(inputs.keys()), readText: p => inputs.get(p), fail: message => errors.push(message),
  }, new Set());
  return errors.filter(message => message.includes(cli) && message.includes("handwritten JSON"));
}

test("only the direct JSON read of a fixed Cargo metadata command is tooling evidence", () => {
  const program = commandRoot + `
const workspace = JSON.parse(execFileSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], {
  cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 32 * 1024 * 1024,
}));
inspect(workspace.packages);`;
  assert.deepEqual(codecFindings(program), []);
  assert.deepEqual(codecFindings(program.replace('"--no-deps"', '"--locked", "--all-features"')), []);
  for (const invalid of [
    program.replace("node:child_process", "wrapper"),
    program.replace('"cargo"', '"other"'),
    program.replace('"metadata"', '"run"'),
    program.replace('"--no-deps"', '...args'),
    program.replace('"--no-deps"', '"--config", "other"'),
    program.replace('"--no-deps"', '"--no-deps", "--no-deps"'),
    program.replace('"1"', '"2"'),
    program.replace("cwd: root", "cwd: other"),
    program.replace("encoding:", "shell: true, encoding:"),
    program.replace("encoding:", "...other, encoding:"),
    program.replace("encoding:", "encoding: value, encoding:"),
    program.replace("}));", "}), revive);"),
    program.replace("}));", "}) + input);"),
    program.replace("const workspace", "const JSON = replacement;\nconst workspace"),
    program + "\nJSON.parse(other);",
  ]) assert.ok(codecFindings(invalid).length > 0, invalid);
  assert.ok(codecFindings(program, [["src/server.mjs", 'import "../scripts/check.mjs";']]).length > 0);
});
