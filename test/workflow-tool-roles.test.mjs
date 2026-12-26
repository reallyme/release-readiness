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

test("inherited sibling commands have the same exposure boundary as the workflow driver", () => {
  const sibling = "scripts/sibling.mjs";
  const program = commandRoot + ';\nexecFileSync("node", ["scripts/check.mjs"], { cwd: root, stdio: "inherit" });\n' +
    'execFileSync("node", ["scripts/sibling.mjs"], { cwd: root, stdio: "inherit" });';
  function roles(body, extra = []) {
    return roleMap(new Map([...files, [runner, body], [sibling, "inspect();"], ...extra]));
  }
  assert.equal(roles(program)?.get(sibling), "tool");
  assert.equal(roles(program.replace('sibling.mjs"], { cwd: root', 'sibling.mjs"], { cwd: outside'))?.has(sibling), false);
  assert.equal(roles(program.replace("scripts/check.mjs", "scripts/sibling.mjs"))?.has(sibling), false);
  assert.equal(roles(program, [["src/use.mjs", 'import "../scripts/inspect.mjs";']])?.has(sibling), false);
  assert.equal(roles(program, [["src/use.mjs", 'import "../scripts/sibling.mjs";']])?.has(sibling), false);
});

test("metadata capture accepts literal limits through immutable bindings only", () => {
  const program = commandRoot.replace("const root", "const limit = 100_000;\nfunction check() {\nconst root") +
    'return JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--format-version", "1"], ' +
    '{cwd: root, encoding: "utf8", stdio: ["ignore","pipe","pipe"], maxBuffer: limit})); }\ncheck();';
  assert.deepEqual(codecFindings(program), []);
  for (const invalid of [
    program.replace("const limit", "let limit"), program.replace("100_000", "fromCaller()"),
    program.replace("check() {", "check(limit) {"), program.replace('"pipe","pipe"', '"inherit","pipe"'),
  ]) assert.ok(codecFindings(invalid).length, invalid);
});

test("all calls must constrain a private inventory reader to tracked command inputs", () => {
  const file = "conformance/upstream/tests.json";
  const tracked = [[file, "{}"]];
  const program = commandRoot + `
import { readFileSync } from "node:fs";
const read = (name) => JSON.parse(readFileSync(resolve(root, name), "utf8"));
inspect(read("${file}"));`;
  assert.deepEqual(codecFindings(program, tracked), []);
  assert.ok(codecFindings(program).length);
  for (const bad of [
    program + "\ninspect(read(untrusted));",
    program + "\nregister(read);",
    program.replace("const read", "export const read"),
    program.replace("name) => JSON", "name) => { name = input; return JSON").replace(";\ninspect", "; };\ninspect"),
    program.replace("node:fs", "fs-reader"),
    program.replace(' "utf8"))', ' "utf8"), transform)'),
    program.replace("root, name", "root, name, secret"),
  ]) assert.ok(codecFindings(bad, tracked).length, bad);
  assert.ok(codecFindings(program, [...tracked, ["src/index.mjs", 'import "../scripts/check.mjs";']]).length);
});

test("source diagnostic quoting can only feed the private console failure list", () => {
  const program = [
    "const failures = [];",
    "function check(path, needle) {",
    "  failures.push(`${path}: missing ${JSON.stringify(needle)}`);",
    "}",
    "if (failures.length > 0) {",
    "  for (const failure of failures) { console.error(`check failed: ${failure}`); }",
    "  process.exit(1);",
    "}",
  ].join("\n");
  assert.deepEqual(codecFindings(program), []);
  for (const bad of [
    program + "\nsend(failures);",
    program + "\nfailures.push = send;",
    program.replace("console.error", "send"),
    program.replace("needle)}", "needle)}${JSON.stringify(data)}"),
    program.replace("JSON.stringify", "foreign.JSON.stringify"),
    'import { createHash } from "node:crypto"; createHash("sha256").update(JSON.stringify(payload)).digest("hex");',
  ]) assert.ok(codecFindings(bad).length, bad);
});

test("managed runner version checks and terminal import failures preserve tool isolation", () => {
  const file = "scripts/inspect.mjs";
  const declaration = "const core = process.env.RELEASE_READINESS_CORE_URL;\n" +
    "const { createReleaseReadinessContext, RELEASE_READINESS_VERSION } = await import(core)";
  const checked = declaration +
    '.catch(() => { console.error("release readiness core unavailable"); process.exit(1); });';
  const classify = source => javascriptRoles({
    trackedFiles: new Set([file, "scripts/check.mjs"]), generated: new Set(), commands: new Set([file]),
    readText: path => path === file ? "export function inspect() {}" : source, decode: text => text,
  })?.roles.get(file);
  assert.equal(classify(declaration + ";"), "tool");
  assert.equal(classify(checked), "tool");
  for (const source of [
    checked.replace("const core", "let core"), checked.replace("import(core)", "import(other)"),
    checked.replace("import(core)", "import(core ?? fallback)"), checked.replace("catch(()", "catch((error)"),
    checked.replace("release readiness core unavailable", "other"),
    checked.replace("process.exit(1)", "return other"), checked.replace("exit(1)", "exit(0)"),
    checked.replace("exit(1)", "exit?.(1)"), checked.replace("exit(1)", "exit(1); return fallback"),
    checked.replace("RELEASE_READINESS_VERSION", "other"), checked.replace("VERSION }", "VERSION, other }"),
    checked.replace("VERSION }", "VERSION: alias }"), checked.replace("VERSION }", "VERSION = load() }"),
    "const console = other;\n" + checked, checked + "await import(extra);",
  ]) assert.equal(classify(source), undefined, source);
});

const failureList = [
  "const failures = [];",
  "if (failures.length !== 0) {",
  "  for (const failure of failures) { console.error(`- ${failure}`); }",
  "  process.exit(1);",
  "}",
];

test("source markers are literal checks of tracked text with only a console failure sink", () => {
  const path = "policy.json";
  const policy = '{"enabled": false}';
  const program = [
    'import { readFileSync } from "node:fs";',
    'import { resolve } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'const root = resolve(fileURLToPath(new URL("..", import.meta.url)));',
    'const read = (path) => readFileSync(resolve(root, path), "utf8");',
    failureList[0],
    "const requireText = (path, text) => {",
    "  if (!read(path).includes(text)) {",
    "    failures.push(`${path}: missing required boundary marker ${JSON.stringify(text)}`);",
    "  }",
    "};",
    `requireText("policy.json", '"enabled": false');`,
    ...failureList.slice(1),
  ].join("\n");
  const inspect = source => codecFindings(source, [[path, policy]]);
  assert.deepEqual(inspect(program), []);
  assert.equal(codecFindings(program).length, 1);
  assert.equal(inspect(program.replace('"enabled": false', '"enabled": true')).length, 1);
  assert.equal(inspect(program + "\nJSON.stringify(payload);").length, 1);
  for (const bad of [
    program.replace("node:fs", "wrapper"),
    program.replace('URL(".."', 'URL("../other"'),
    program.replace("!read(path)", "!other(path)"),
    program.replace("includes(text)", "includes(text.toString())"),
    program.replace("  if (!read", "  send(text); if (!read"),
    program.replace("${path}", "${submit(path)}"),
    program.replace("JSON.stringify(text)", "JSON.stringify(text, replacer)"),
    program.replace("const read =", "let read ="),
    program.replace("const failures", "export const failures"),
    program.replace("console.error", "log"),
    program.replace("failures.push", "send"),
    program + "\nconst alias = requireText;",
    program + "\nrequireText(...args, 'plain');",
    program + "\nrequireText('input', data);",
    program + "\nexport { failures };",
    program + "\nsubmit({ failures });",
    program + "\nforward(failures.length !== 0);",
    program + "\nconsole.error = submit;",
    program + "\nconst console = logger;",
    program + "\nconst URL = Foreign;",
  ]) assert.ok(inspect(bad).length, bad);
});

test("source searches interpolate only one item from a closed string list", () => {
  const inspect = code => codecFindings(code, [["policy.json", '{"enabled": false}']]);
  const program = [
    'import { readFileSync } from "node:fs";',
    'import { resolve } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'const root = resolve(fileURLToPath(new URL("..", import.meta.url)));',
    'const read = (path) => readFileSync(resolve(root, path), "utf8");',
    failureList[0],
    "const requireText = (path, needle) => {",
    "  if (!read(path).includes(needle)) {",
    "    failures.push(`${path}: missing required marker ${JSON.stringify(needle)}`);",
    "  }",
    "};",
    "const rejectText = (path, needle) => {",
    "  if (read(path).includes(needle)) {",
    "    failures.push(`${path}: contains forbidden boundary text ${JSON.stringify(needle)}`);",
    "  }",
    "};",
    `requireText("policy.json", '"enabled": false');`,
    'for (const item of ["encode", "decode"]) {',
    '  requireText("lib.rs", "mod " + item + ";");',
    '  requireText("lib.rs", `fn ${item}`);',
    '  rejectText("lib.rs", `pub mod ${item}`);',
    "}",
    ...failureList.slice(1),
  ].join("\n");
  assert.deepEqual(inspect(program), []);
  assert.equal(inspect(program.replace('"enabled": false', '"enabled": true')).length, 1);
  for (const bad of [
    program.replace("const item", "let item"),
    program.replace('"decode"', "external"),
    program.replace('"decode"', "...external"),
    program.replace("includes(needle)", "includes(other)"),
    program.replace("stringify(needle)", "stringify(other)"),
    program.replace("fn ${item}", "fn ${item}${payload}"),
    program.replace("pub mod ${item}", "pub mod ${serialize(item)}"),
    program.replace("+ item +", "+ get(item) +"),
    program.replace("+ item +", "- item +"),
    program.replace('+ ";"', "+ suffix"),
    program.replace("  requireText(\"lib.rs\"", "  const item = external; requireText(\"lib.rs\""),
    program + "\nsubmit(failures);",
  ]) assert.ok(inspect(bad).length, bad);
});

test("boundary checks quote only the current item of closed string lists", () => {
  const program = [
    failureList[0],
    "const scan = (path, markers) => {",
    "  const source = read(path);",
    "  for (const marker of markers) {",
    "    if (source.includes(marker)) {",
    "      failures.push(`${path}: deprecated compatibility marker ${JSON.stringify(marker)}`);",
    "    }",
    "  }",
    "};",
    'scan("lib.rs", ["legacy", "removed"]);',
    ...failureList.slice(1),
  ].join("\n");
  assert.deepEqual(codecFindings(program), []);
  const local = program.replace("  const source", '  const forbidden = ["obsolete"]; const source')
    .replace("of markers", "of forbidden").replace("deprecated compatibility marker", "direct JSON boundary call")
    .replaceAll("marker", "text");
  assert.deepEqual(codecFindings(local), []);
  for (const bad of [
    program.replace("source.includes(marker)", "source.includes(other)"),
    program.replace("JSON.stringify(marker)", "JSON.stringify(payload)"),
    program.replace("legacy", "obsolete").replace('"removed"', "extra"),
    program.replace("of markers", "of userInput"),
    program.replace("scan(\"lib.rs\"", "scan(...args"),
    program + "\nscan(path, extras);",
    program + "\nregister(scan);",
    program.replace("const source", "markers.push(data); const source"),
    local.replace("const source", "forbidden.push(data); const source"),
  ]) assert.ok(codecFindings(bad).length, bad);
});

test("a managed Node verification child requires an anchored workflow caller and a checked status", () => {
  const child = "scripts/validate.mjs";
  const driver = `import { spawnSync } from "node:child_process";
    import { resolve } from "node:path";
    import { fileURLToPath } from "node:url";
    const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
    const failures = [];
    const validation = spawnSync(process.execPath, [resolve(root, "scripts/validate.mjs")], {
      cwd: root, stdio: "inherit",
      env: {
        ...process.env,
        RELEASE_READINESS_CORE_URL: process.env.RELEASE_READINESS_CORE_URL ??
          new URL("../.release-readiness/core.mjs", import.meta.url).href,
        RELEASE_READINESS_ENFORCED_VERSION: process.env.RELEASE_READINESS_ENFORCED_VERSION ?? "0.10.0",
      },
    });
    if (validation.error !== undefined || validation.status !== 0) { failures.push("failed"); }
    if (failures.length !== 0) { process.exit(1); }`;
  function entry(program, extra = []) {
    return new Map([...files, [cli, program], [child, 'import { inspect } from "./lib/check.mjs"; inspect();'], ...extra]);
  }
  const roles = roleMap(entry(driver));
  assert.equal(roles?.get(child), "tool");
  assert.equal(roles?.get(helper), "tool");
  for (const [from, to] of [
    ["node:child_process", "other"], ["node:url", "other"], ["node:path", "other"],
    ["process.execPath", '"node"'], ['new URL(".."', 'new URL("../other"'],
    ["resolve(root,", "resolve(other,"], ["cwd: root", "cwd: elsewhere"], ["env: {", "shell: true, env: {"],
    ["...process.env", "...mutable"], ["../.release-readiness/", "../other/"], ["0.10.0", "nightly"],
    ["scripts/validate.mjs", "../scripts/validate.mjs"], ["const validation", "let validation"],
    ["validation.status", "other.status"], ["validation.error", "other.error"], ["failures.push", "log.push"],
    ["process.exit(1)", "process.exit(0)"], ["failures.length", "other.length"],
  ]) assert.equal(roleMap(entry(driver.replace(from, to)))?.has(child), false, from);
  for (const binding of ["process", "URL", "undefined"]) {
    assert.equal(roleMap(entry("const " + binding + " = fake;\n" + driver))?.has(child), false);
  }
  for (const extra of [
    [workflow, ""], ["src/main.mjs", 'import "../scripts/check.mjs";'],
    ["src/main.mjs", 'import "../scripts/validate.mjs";'],
  ]) assert.equal(roleMap(entry(driver, [extra]))?.has(helper), false);
  const errors = [];
  const checked = entry(driver);
  analyzeProtobufBindings({
    trackedFiles: new Set(checked.keys()), readText: p => checked.get(p), fail: message => errors.push(message),
  }, new Set());
  assert.ok(errors.some(m => m.includes(helper) && m.includes("handwritten JSON")));
});
