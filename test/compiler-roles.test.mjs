// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { catalogHost, compilerDescriptors, descriptorOffsets } from "../scripts/compiler-descriptors.mjs";
import { installedExercises, previewCompilations, previewFixtureSites } from "../scripts/javascript-test-programs.mjs";
import { calledByTest, snippetSites, wheelSuite } from "../scripts/sdk-test-programs.mjs";
import { parseTool } from "../scripts/typescript-compiler.mjs";
import { compilerSites, operationExports, projectionModules } from "../scripts/typescript-overlay.mjs";

const path = "integrations/mcp/test-vectors.ts";
const entry = "integrations/mcp/index.ts";
const suite = "integrations/mcp/check.test.ts";
const verifier = "scripts/check-package.mjs";
const consume = 'import { fixture } from "./test-vectors.ts";';

function preview(changes = {}) {
  const files = new Map(Object.entries({
    "tsconfig.package.json": JSON.stringify({ include: [entry] }),
    [entry]: "export const release = 1;",
    [path]: "export const fixture = 0;",
    [suite]: consume,
    [verifier]: 'import "../integrations/mcp/test-vectors.ts";',
    ...changes,
  }));
  return { trackedFiles: new Set(files.keys()), readText: file => files.get(file) };
}

test("fixture compilation needs both consumers and excludes the published graph", () => {
  assert.equal(previewCompilations(preview(), path), true);
  for (const changes of [
    { [entry]: consume },
    { [entry]: 'import "./helper.ts";', "integrations/mcp/helper.ts": consume },
    { [entry]: 'import "./check.test.ts";' },
    { [verifier]: "" }, { [suite]: "" }, { [suite]: consume + " const invalid =" },
    { "tsconfig.package.json": '{"include":[]}' },
    { "tsconfig.package.json": '{"include":["missing.ts"]}' },
  ]) assert.equal(previewCompilations(preview(changes), path), undefined);
  // The compiler graph alone cannot authenticate an unreviewed checkout.
  assert.equal(previewFixtureSites(preview(), path, []), undefined);
});

test("descriptor roles require both the reviewed compiler calls and authenticated regeneration", () => {
  const tool = "project-hosted-mcp-descriptor";
  const read = "doc = json.loads(source.read_text())";
  const write = "return json.dumps(descriptor)";
  const source = ["import json", read, write].join("\n");
  const offsets = descriptorOffsets(tool, source);
  assert.equal(offsets.size, 5);
  for (const word of ["json.loads", "loads", "json.dumps", "dumps"]) assert.ok(offsets.has(source.indexOf(word)));
  for (const invalid of [read, write, source + "\n" + read, source + "\njson.loads(client)",
    source.replace("source", "payload"), source.replace("descriptor", "response")]) {
    assert.equal(descriptorOffsets(tool, invalid), undefined);
  }
  assert.equal(descriptorOffsets("other", source), undefined);
  const file = "scripts/" + tool + ".py";
  const analysis = { scopes: new Map([[file, { source, quotes: new Set() }]]) };
  const inputs = new Set([file, "scripts/generate-contracts.sh"]);
  assert.equal(compilerDescriptors({ trackedFiles: inputs, readText: () => source,
    generatorInputs: inputs, generated: new Set() }, analysis), analysis);
});

test("a descriptor tool can still have unverified application reads and writes", () => {
  const read = 'JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))';
  const fixture = "JSON.stringify(commandFixture(image))";
  const source = [
    read, fixture, "JSON.parse(payload)", "JSON.stringify(response)",
    read.replace("true", "false"), fixture.replace("image", "input"),
    "const note = `// SPDX-FileCopyrightText: ${name}`",
  ].join(";\n");
  const tool = parseTool(source, 128);
  assert.ok(tool);
  assert.deepEqual(compilerSites("scripts/identity-descriptor.mjs", tool).sites, new Set([0]));
  assert.deepEqual(compilerSites("scripts/generate-identity.mjs", tool).sites, new Set([source.indexOf(fixture)]));
  assert.equal(compilerSites("scripts/application.mjs", tool).sites.size, 0);
});

test("test names, binder names and partial inventories cannot establish private or generated ownership", () => {
  const files = new Map([
    ["scripts/generate-identity.mjs", 'export function project() {}'],
    ["integrations/mcp/test-vectors.ts", 'export const fixture = 1;'],
    ["integrations/mcp/generated/commands.ts", 'export function bindDidCommand(x) { return x; }'],
    ["packages/ts/package.json", "{}"],
    ["packages/ts/test/tool.test.mjs", 'import "./helper.mjs";'],
    ["packages/ts/test/helper.mjs", "export const response = 1;"],
    ["packages/python/tests/test_tool.py", "def test_data(): pass"],
    ["packages/python/pyproject.toml", ""],
    [".github/workflows/python-package.yml", ""],
  ]);
  const sources = { trackedFiles: new Set(files.keys()), readText: path => files.get(path),
    generatorInputs: new Set(["scripts/generate-identity.mjs"]),
    generated: new Set(["integrations/mcp/generated/commands.ts"]) };
  assert.equal(operationExports(sources).size, 0);
  assert.equal(projectionModules(sources).size, 0);
  assert.equal(installedExercises(sources).size, 0);
  assert.equal(wheelSuite(sources.trackedFiles, sources.readText, sources.generated), false);
});


test("installed Python examples need the wheel entry or a collected test calling the exact import", () => {
  const script = String.raw`
import ast
from pathlib import PurePosixPath
import sys
sys.path.insert(0, "scripts")
from protobuf_python_tools import installed_example_calls

directory = PurePosixPath("examples/quickstart/python")
main = directory / "quickstart.py"
helper = directory / "sample.py"
suite = PurePosixPath("packages/python/tests/test_example.py")
source = """from sample import demo
def run(): return demo()
if __name__ == "__main__": print(run())
"""
modules = {
    main: ast.parse(source),
    helper: ast.parse("def demo(): pass\ndef recover(): pass\ndef unused(): pass"),
    suite: ast.parse("from sample import recover\ndef test_help(): recover()"),
}
cases = {suite: {2}}
assert installed_example_calls(modules, cases) == {main: {2}, helper: {1, 2}}
assert not installed_example_calls(modules, {})
assert installed_example_calls(modules, {suite: set()}) == {main: {2}, helper: {1}}
for replacement in ("from other import demo", "from sample import demo as other"):
    changed = ast.parse(source.replace("from sample import demo", replacement))
    assert installed_example_calls({**modules, main: changed}, cases)[helper] == {2}
for body in ("def unused(): recover()", "if False: recover()", "return; recover()",
             "raise RuntimeError(); recover()", "recover = other; recover()", "pytest.skip(); recover()",
             "lazy = lambda: recover()", "False and recover()"):
    changed = ast.parse("from sample import recover\ndef test_help():\n    " + body)
    assert installed_example_calls({**modules, suite: changed}, cases)[helper] == {1}, body
for changed in ("from sample import recover\n@pytest.mark.skip\ndef test_help(): recover()",
                "from sample import recover\nrecover = other\ndef test_help(): recover()"):
    assert installed_example_calls({**modules, suite: ast.parse(changed)}, {suite: {3}})[helper] == {1}
for old, new in [('print(run())', 'print(other())'), ('def run', '@decorate\ndef run')]:
    changed = ast.parse(source.replace(old, new))
    assert not installed_example_calls({**modules, main: changed}, cases)
`;
  execFileSync("python3", ["-I", "-S", "-B", "-c", script], {
    cwd: new URL("../", import.meta.url), timeout: 10_000,
  });
});

function observesSave(source) {
  const suite = parseTool(source, 128, true);
  assert.ok(suite);
  return calledByTest(suite, "./tools.ts", "save");
}

test("only runtime test imports and directly executed helper calls prove ownership", () => {
  const fixture = 'import test from "node:test"; import { save } from "./tools.ts"; test("check", () => { save(1); });';
  assert.ok(observesSave(fixture));
  assert.ok(observesSave(fixture.replace("import test", "import { test }")));
  const assertion = 'import assert from "node:assert/strict"; ' +
    fixture.replace("() => { save(1); }", "async () => { try { assert.equal(await save(1), 2); } finally { clear(); } }");
  assert.ok(observesSave(assertion));
  for (const [before, after] of [
    ["import test", "import type test"], ["import test", "import { type test }"],
    ["import { save", "import type { save"], ["import { save", "import { type save"],
    ["node:test", "other"], ["./tools.ts", "./different.ts"],
    ['test("check"', 'test?.("check"'], ['test("check"', 'test.skip("check"'],
    ['test("check"', 'test("check", { skip: true }'], ['test("check"', 'test("check", { todo: true }'],
    ['test("check"', 'if (false) test("check"'], ["() =>", "(t) =>"],
    ["save(1);", "function unused() { save(1); }"], ["save(1);", "const run = () => save(1);"],
    ["save(1);", "save?.(1);"], ["save(1);", "if (false) save(1);"],
    ["save(1);", "false && save(1);"], ["save(1);", "return; save(1);"],
    ["save(1);", "const save = other; save(1);"], ["save(1);", "assert.throws(() => save(1));"],
  ]) {
    const changed = fixture.replace(before, after);
    assert.notEqual(changed, fixture);
    assert.equal(observesSave(changed), false, after);
  }
  assert.equal(observesSave(assertion.replace("assert.equal", "assert?.equal")), false);
  assert.equal(observesSave(assertion.replace("node:assert/strict", "other")), false);
});

test("a service host needs the exact trait import and a real implementation", () => {
  const prefix = "connect::reallyme::api::identity::v1";
  const check = text => catalogHost(text, "ReadHost", "ReaderService", prefix);
  const source = `use reallyme_cloud_contract::generated::${prefix}::{OTHER, ReaderService, Extra};
struct ReadHost<H> { host: H }
impl<H> ReaderService for ReadHost<H> {}`;
  assert.equal(check(source), true);
  for (const changed of [
    source.replace("impl<H>", "// impl<H>"),
    source.replace("impl<H>", 'const EXAMPLE: &str = "impl<H>') + '";',
    source.replace("ReaderService,", "ReaderService as Other,"),
    source.replace("identity", "other"), source.replace("struct ReadHost", "pub struct ReadHost"),
    source.replace("for ReadHost", "for Another"), source.replace("impl<H>", "impl<H> Other for H {} //"),
  ]) assert.equal(check(changed), false);
});

test("a private snippet region identifies only complete named functions", () => {
  const body = 'import type { Client } from "@reallyme/identity";\n// docs:start demo\n' +
    'export function run(client: Client) { client.read(); }\n// docs:end demo\nexport const other = 1;';
  const sites = source => snippetSites(parseTool(source, 128, true), "demo");
  assert.deepEqual(sites(body), new Set([body.indexOf("export")]));
  for (const change of [body.replace("identity", "unknown"), body.replace("docs:end", "docs:stop"),
    body.replace("export function", "export default function"), body + "\n// docs:start demo\n"]) {
    assert.equal(sites(change)?.size ?? 0, 0);
  }
});
