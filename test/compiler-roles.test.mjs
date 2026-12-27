// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { catalogHost, catalogRoles, compilerDescriptors, descriptorOffsets, hostDeclaration, presetAssertion, trustBorrow } from "../scripts/compiler-descriptors.mjs";
import { installedExercises, previewCompilations, previewFixtureSites } from "../scripts/javascript-test-programs.mjs";
import { cloudCommandGraph, commandImportUses, validatedImports } from "../scripts/cloud-command-graph.mjs";
import { calledByTest, fixtureTest, requiredWasmSuites, snippetSites, wheelSuite } from "../scripts/sdk-test-programs.mjs";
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

test("fixture-only Node roots require the actual rerun and both TAP assertions", () => {
  const path = "packages/ts/test/example.test.mjs";
  const workflow = ".github/workflows/typescript-package.yml";
  const wrapper = "scripts/conformance/with_sdk_wallet_fixtures.py";
  const trackedFiles = new Set([path, workflow, wrapper]);
  const step = `required_node_tests() {
    node --test --test-reporter=tap --test-concurrency=2 "$@" | tee "$work/required.tap"
    grep -Ex '# skipped 0' "$work/required.tap"
    grep -Ex '# pass [1-9][0-9]*' "$work/required.tap"
  }
  REALLYME_IDENTITY_WASM="$work/web/module.js" required_node_tests ${path}`;
  const suite = body => requiredWasmSuites({ trackedFiles, readText: f => f === workflow ? body : "" });
  assert.deepEqual(suite(step).get(path), new Set(["REALLYME_IDENTITY_WASM"]));
  for (const altered of [
    step.replace("# skipped 0", "# skipped 1"), step.replace("# pass", "# todo"),
    step.replace('"$@"', '"$1"'), step.replace("--test ", "--test-only "),
    step.replace("required_node_tests ", "node --test "), step.replace(path, "*.test.mjs"),
    step + "\nrequired_node_tests() {\n  :\n}",
    step.replace(path, path + " || true"), step.replace(path, "packages/ts/test/missing.test.mjs"),
  ]) assert.equal(suite(altered).size, 0);
});

test("the skip expression must resolve directly to supplied fixture inputs", () => {
  const source = `import { test } from "node:test";
    const entry = process.env.REALLYME_IDENTITY_WASM;
    const browser = process.env.REALLYME_IDENTITY_TEST_BROWSER;
    test("browser", { skip: !entry || !browser, timeout: 20_000 }, async () => { await exercise(); });`;
  const env = new Set(["REALLYME_IDENTITY_WASM", "REALLYME_IDENTITY_TEST_BROWSER"]);
  const accepts = text => fixtureTest(parseTool(text, 128), env);
  assert.equal(accepts(source), true);
  for (const altered of [
    source.replace("node:test", "./test.mjs"), source.replace('test("browser"', 'test.skip("browser"'),
    source.replace("const entry", "let entry"), source.replace("!entry", "true"),
    source.replace("!entry", "entry"), source.replace("||", "&&"),
    source.replace("REALLYME_IDENTITY_WASM", "REALLYME_IDENTITY_ABSENT"),
    source.replace("process.env.", "config.env."), "const process = fake;" + source,
    source.replace("timeout:", "todo:"), source.replace("20_000", "0"),
    source.replace("async () =>", "async (context) =>").replace("await exercise();", "context.skip();"),
    source.replace("await exercise();", ""), source.replace("skip:", "...options, skip:"),
  ]) assert.equal(accepts(altered), false);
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

test("host policy evidence binds real code, declaration identity and visibility", () => {
  const source = "pub struct HostPolicy { state: Session }\nimpl HostPolicy { pub fn check(&self) {} }";
  const inspect = text => hostDeclaration(text, "struct HostPolicy", ["state: Session", "pub fn check("]);
  assert.deepEqual(inspect(source), { kind: "struct", name: "HostPolicy", line: 1, match: "suffix" });
  for (const other of [source.replace("pub ", ""), source.replace("state", "wire") + "// state: Session",
    source.replace("check", "parse"), source.replace("HostPolicy", "Different"), source + "\n" + source,
    source.replace("state:", "pub state:"), source.replace("state:", "#[serde(default)] state:"),
    source.replace("state:", "other: Other } struct Decoy { state:"),
    source.replace("Session", "SessionExtra"), "/*" + source + "*/"]) {
    assert.equal(inspect(other), undefined);
  }
  const inputs = new Set(["scripts/generate-hosted-codecs.py"]);
  const outputs = new Set(["crates/loopback/src/provision/presentation_claims.rs", "conformance/connect-request.ts"]);
  const files = new Set([...inputs, ...outputs]);
  assert.equal(catalogRoles(files, () => source, inputs, outputs), undefined);
  assert.equal(catalogRoles(files, assert.fail, undefined, outputs), undefined);
  assert.equal(catalogRoles(files, assert.fail, inputs, undefined), undefined);
  assert.equal(catalogRoles(files, assert.fail, undefined, undefined), undefined);
});

test("the trust provider import only supports borrowed inputs to the reviewed checks", () => {
  const source = [
    "use serde_json::Value;",
    'include!("provision/presentation_claims.rs");',
    "impl SdJwtTrustProvider for PinnedTrust {",
    "  fn check_disclosure(self, resolved: &Value) { if age_answer(resolved).is_none() {} }",
    "  fn verify_credential_status(&self, issuer: &Value, disclosed: &Value) {",
    "    if has_status(issuer) || has_status(disclosed) {}",
    "  }",
    "}",
  ].join("\n");
  assert.equal(trustBorrow(source, "PinnedTrust"), 1);
  for (const invalid of [source.replace("&Value", "Value"), source.replace("PinnedTrust", "Other"),
    source.replace("has_status(issuer)", "true"), source.replace("age_answer", "read"),
    source.replace("has_status(issuer)", "false") + "\n// if has_status(issuer) || has_status(disclosed)",
    source.replace("include!", "// include!"),
    source.replace("presentation_claims", "other"), source + "\ntype Document = Value;",
    source + "\nuse serde_json::from_slice;"]) {
    assert.equal(trustBorrow(invalid, "PinnedTrust"), undefined);
  }
});

test("only a single policy assertion owns the quoted preset", () => {
  const source = `context.assertTypeScriptSourcePolicy({ staticAnalysis: { files: [{ path: "biome.json", required: ['"preset": "recommended"'] }] } });`;
  assert.equal(presetAssertion(source, "biome.json"), source.indexOf("'"));
  for (const other of [source.replace("required", "write"), source.replace("context", "other"),
    source.replace("biome.json", "other.json"), source.replace("staticAnalysis:", "...policy, staticAnalysis:"),
    source.replace("staticAnalysis:", "staticAnalysis: {}, staticAnalysis:"), "// " + source,
    source.replace("recommended", "disabled"), source + source]) assert.equal(presetAssertion(other, "biome.json"), undefined);
});

test("private controls must be reached only by tests, never packaged or used for archive verification", () => {
  const helper = "integrations/mcp/messaging-test-controls.ts";
  const use = 'import { testControls } from "./messaging-test-controls.ts"; testControls();';
  const files = { [helper]: "export function testControls() {}", [suite]: consume + use };
  assert.equal(previewCompilations(preview(files), helper), true);
  assert.equal(previewFixtureSites(preview(files), helper, []), undefined);
  for (const changes of [
    { [suite]: consume }, { [entry]: use }, { [verifier]: 'import "../' + helper + '";' },
    { [entry]: 'import "./leak.ts";', "integrations/mcp/leak.ts": use },
  ]) assert.equal(previewCompilations(preview({ ...files, ...changes }), helper), undefined);
});

test("verified qualification helpers remain direct and confined to a standalone executable", () => {
  const script = String.raw`
import ast
import runpy
from pathlib import PurePosixPath

worker = runpy.run_path("scripts/protobuf-python.py")
path = PurePosixPath("scripts/conformance/test_installed_rust.py")
source = """def patches(value):
    return value
def main():
    patches(1)
if __name__ == "__main__":
    main()
"""

def roles(code, consumer=None):
    modules = {path: ast.parse(code)}
    if consumer:
        modules[PurePosixPath("consumer.py")] = ast.parse(consumer)
    users = worker["dependents"](modules)
    from protobuf_python_qualification import local_programs
    proof = local_programs(modules, users, worker["references"], worker["reachable"])
    return proof.get(path, set())

assert roles(source) == {1, 3}
assert not roles('__name__ = "__main__"\n' + source)
for branch in ["def unused(): patches(1)", "callback = lambda: patches(1)"]:
    assert 1 not in roles(source.replace("patches(1)", branch))
for extra in ["exposed = patches", "publish(patches)", "def shadow(patches): pass",
              "__all__ = ['patches']", "unknown = globals()", "patches = other"]:
    assert 1 not in roles(source.replace("if __name__", extra + "\nif __name__"))
for consumer in ["import test_installed_rust", "from test_installed_rust import patches", "__import__(key)"]:
    assert not roles(source, consumer)
for old, new in [("main()", "run()"), ("patches(1)", "pass"), ("patches(1)", "submit(patches)")]:
    assert 1 not in roles(source.replace(old, new))
`;
  execFileSync("python3", ["-I", "-S", "-B", "-c", script], {
    cwd: new URL("../", import.meta.url), timeout: 10_000,
  });
});

test("a wheel fixture needs a collected caller and cannot escape to another module", () => {
  const script = String.raw`
import ast
from pathlib import PurePosixPath
import runpy

worker = runpy.run_path("scripts/protobuf-python.py")
from protobuf_python_qualification import exercise_helpers, qualify_programs

path = PurePosixPath("packages/python/tests/test_provider.py")
original = """class Provider:
    def invoke(self): pass
def test_read():
    Provider().invoke()
"""

def proof(code, roots, consumer=None):
    modules = {path: ast.parse(code)}
    if consumer:
        modules[PurePosixPath("service.py")] = ast.parse(consumer)
    users = worker["dependents"](modules)
    args = modules, users, {path: roots}, worker["references"], worker["reachable"]
    result = exercise_helpers(*args)
    # A structural match by itself cannot substitute for observed test calls.
    original_roots = set(roots)
    qualify_programs(*args)
    assert roots == original_roots
    return result

assert proof(original, {3}) == {path: {1}}
# Even if a fixture has both callbacks, evidence for one does not
# authorize the other. A different owner with that method is unrelated.
path = path.with_name("test_capabilities.py")
observed = """class CapabilityExecutor:
    def execute(self): pass
    def other(self): pass
def test_read():
    CapabilityExecutor().execute()
"""
assert proof(observed, {4}) == {path: {1, 2}}
assert proof(observed.replace("CapabilityExecutor", "OtherExecutor"), {4}) == {path: {1}}
path = path.with_name("test_provider.py")
assert not proof(original, set())
assert not proof(original.replace("Provider().invoke()", "pass"), {3})
for consumer in ["from test_provider import Provider", "__import__(entry)"]:
    assert not proof(original, {3}, consumer)
for other in ["export = Provider", "publish(Provider)", "Provider = object", "globals()", "__all__ = ['Provider']"]:
    assert not proof(original + other, {3})
`;
  execFileSync("python3", ["-I", "-S", "-B", "-c", script], {
    cwd: new URL("../", import.meta.url), timeout: 10_000,
  });
});

test("Wallet fixture context permits only direct provider cleanup", () => {
  const body = `import {test} from "node:test";
    const binary = process.env.REALLYME_WALLET;
    function fixtureProviders(t) { t.after(async () => { await close(); }); return invoke; }
    test("node", {skip: !binary}, async (context) => {
      const provider = fixtureProviders(context);
      await exercise(provider);
    });`;
  const accepts = source => fixtureTest(parseTool(source, 128), new Set(["REALLYME_WALLET"]));
  assert.equal(accepts(body), true);
  for (const change of [
    body.replace('test("node"', 'fixtureProviders = t => t.skip(); test("node"'),
    body.replace('test("node"', 'const alias = fixtureProviders; test("node"'),
    body.replace('test("node"', 'use({fixtureProviders}); test("node"'),
    body.replace('test("node"', 'function escape(){ return fixtureProviders; } test("node"'),
    body.replace('test("node"', 'const x = () => {const u = fixtureProviders(t)}; test("node"'),
    body.replace("t.after", "t.skip"), body.replace("t.after", "t?.after"),
    body.replace("t.after", "t['after']"), body.replace("await close()", "await close(t)"),
    body.replace("return invoke", "return () => t"), body.replace("return invoke", "return {t}"),
    body.replace("return invoke", "return arguments[0]"), body.replace("await close()", "eval('t.skip()')"),
    body.replace("exercise(provider)", "exercise(provider, context)"),
    body.replace("exercise(provider)", "exercise(() => context)"),
    body.replace("(context) =>", "(context, done) =>"), body.replace("(t) {", "(t = other) {"),
    body.replace("fixtureProviders(context)", "foreign.fixtureProviders(context)"),
    body.replace("fixtureProviders(context)", "fixtureProviders(context, other)"),
  ]) assert.equal(accepts(change), false);
});

test("a command import must resolve to the same declaration and preserve its usage kind", () => {
  function uses(statement, binding = "{ run }") {
    const tool = parseTool(`import ${binding} from "./helper.ts"; ${statement}`, 128, true);
    assert.ok(tool);
    const specifier = tool.file.statements[0].importClause.namedBindings.elements[0];
    return commandImportUses(tool, specifier)?.map(([, kind]) => kind);
  }
  assert.deepEqual(uses("run();"), ["call"]);
  assert.deepEqual(uses("new run();"), ["class"]);
  assert.deepEqual(uses("use(run);"), ["value"]);
  assert.deepEqual(uses("type T = typeof run;"), ["type"]);
  assert.deepEqual(uses("run();", "type { run }"), []);
  assert.deepEqual(uses("run();", "{ type run }"), []);
  assert.deepEqual(uses("function hidden(run) { run(); }"), []);
  assert.deepEqual(uses("void run;"), []);
  assert.equal(uses("run();", "{ other as run }"), undefined);
});

test("an external probe namespace goes straight into validation", () => {
  const load = "await import(pathToFileURL(settings.sdk).href)";
  const source = `import { pathToFileURL } from "node:url"; parse(schema, ${load}, "CONFIGURATION");`;
  function accepts(text) {
    const tool = parseTool(text, 128, true);
    return !!tool && validatedImports(tool);
  }
  assert.equal(accepts(source), true);
  for (const changed of [
    source.replace("node:url", "./redirect.ts"), source.replace("parse(", "log("),
    source.replace(load, "wrap(" + load + ")"), source.replace("await ", ""),
    source.replace(".href", ".pathname"), source + "\n" + load + ";",
  ]) assert.equal(accepts(changed), false);
});

test("copies of private command layouts cannot supply the reviewed source graph", () => {
  const files = new Map();
  const scripts = {};
  const fixture = "crates/application/src/adapters/issuer_credential_status_tests.rs";
  const manifest = "conformance/package.json";
  files.set(fixture, 'let probe = dir.join("../../conformance/issuer-status-localhost.ts"); Command::new("node").arg(&probe);');
  const clients = {
    credential: ["credential-client", "credential-input"],
    presentation: ["presentation-input"],
    "issuer-status": ["issuer-status-input"],
    "issuer-trust": ["issuer-trust-input"],
    "verification-session": ["verification-resources", "verification-client", "verification-input"],
  };
  for (const [name, helpers] of Object.entries(clients)) {
    const command = name + "-localhost.ts";
    if (name !== "issuer-status") scripts["smoke:" + name] = "node " + command;
    const caller = helpers.map((child, index) => {
      const role = "check" + index;
      files.set("conformance/" + child + ".ts", "export const " + role + " = () => true;");
      return 'import { ' + role + ' } from "./' + child + '.ts"; ' + role + "();";
    });
    files.set("conformance/" + command, caller.join("\n"));
  }
  const pkg = { private: true, type: "module", scripts };
  files.set(manifest, JSON.stringify(pkg));
  const inspect = (target, value) => cloudCommandGraph(new Set(files.keys()), path => path === target ? value : files.get(path));
  // A copied command layout is not the byte-reviewed program.
  assert.equal(inspect(), undefined);
  assert.equal(inspect(manifest, JSON.stringify({ ...pkg, exports: {} })), undefined);
  assert.equal(inspect(fixture, ""), undefined);
});
