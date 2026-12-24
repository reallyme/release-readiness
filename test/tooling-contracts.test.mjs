// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";

function inspect(path, source, others = []) {
  const files = new Map([
    ["service.proto", "message Transfer { string owner_id = 1; uint32 amount = 2; } service Ledger { rpc Send(Transfer) returns (Transfer); }"],
    [path, source], ...others,
  ]);
  const failures = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: name => files.get(name),
    fail: message => failures.push(message),
  });
  return failures.filter(message => message.includes(JSON.stringify(path)));
}

test("Python RPC ownership distinguishes a matching request from an unresolved name collision", () => {
  const files = new Map([
    ["service.proto", `package api;
      message Item {} message Receipt {}
      service Ledger {
        rpc Verify(stream .api.Item) returns (Receipt);
        rpc Multiply(Receipt) returns (Item);
      }`],
    ["helper.py", [
      "def verify(item): return bool(item)",
      "def multiply(count, width): return count * width",
      "def _verify(item: Receipt): pass",
      "def _multiply(item: Item): pass",
      "async def _verify_item(item: Item): pass",
    ].join("\n")],
    ["private.py", "async def _verify(item: service_pb2.Item, /): pass\ndef _multiply(*, item: Receipt): pass"],
  ]);
  const collector = createDiagnosticCollector();
  const errors = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: path => files.get(path), collector, fail: m => errors.push(m),
  });
  const findings = collector.all();
  const lines = (path, rule) => findings.filter(d => d.file === path && d.rule === rule).map(d => d.line).sort();
  assert.deepEqual(lines("helper.py", "CONTRACT-001"), []);
  assert.deepEqual(lines("helper.py", "CONTRACT-002"), [1, 2]);
  assert.deepEqual(lines("helper.py", "EVIDENCE-004"), [1, 2, 3, 4]);
  assert.deepEqual(lines("private.py", "CONTRACT-001"), [1, 2]);
  assert.equal(errors.length, 8);
  assert.ok(findings.every(d => d.severity === "error"));
});

const plugin = `import sys
from google.protobuf.compiler import plugin_pb2 as pb

def generate(request):
    response = pb.CodeGeneratorResponse()
    response.file.add(name="types.rs", content=render(request))
    return response

def render(request):
    return request.proto_file[0].name

if __name__ == "__main__":
    data = sys.stdin.buffer.read(4096)
    result = generate(pb.CodeGeneratorRequest.FromString(data))
    sys.stdout.buffer.write(result.SerializeToString())
`;

test("only reachable implementation helpers of a protobuf compiler plugin are internal", () => {
  for (const path of ["apps/tool.py", "packages/kit/scripts/build.py", "compiler.py"]) {
    assert.deepEqual(inspect(path, plugin), []);
    assert.deepEqual(inspect(path, plugin.replaceAll("render", "transfer")), []);
    for (const source of [
      plugin.replace("import sys", "import sys\n__all__ = ['render']"),
      plugin.replace("def render", "@register\ndef render"),
      plugin.replace("if __name__", "if disabled and __name__"),
      plugin.replace("google.protobuf.compiler", "something_else"),
      plugin.replace("def generate", "pb = proxy\ndef generate"),
      plugin.replace("def generate", "sys.stdin = proxy\ndef generate"),
      plugin.replace("sys.stdin.buffer.read", "input"),
      plugin.replace("sys.stdout.buffer.write", "output.write"),
      plugin.replace("CodeGeneratorRequest.FromString", "from_bytes"),
      plugin.replace("CodeGeneratorResponse", "Reply"),
      plugin.replace(".file.add", ".emit"),
      plugin + "def endpoint(x): return x\n",
      plugin + "public = generate\n",
      plugin + "class Service: pass\n",
    ]) assert.match(inspect(path, source).join(), /handwritten public API/u, source);
    assert.match(inspect(path, plugin.replaceAll("render", "send")).join(), /parallel protobuf operation/u);
    assert.match(inspect(path, plugin + "class Transfer: pass\n").join(), /contract type/u);
    assert.match(inspect(path, plugin.replace("return request.proto_file[0].name",
      "return json.dumps(request)")).join(), /handwritten JSON/u);
  }
});

test("Python re-exports, package entry points and runtime consumers disprove tool confinement", () => {
  for (const consumer of [
    ["lib.py", "from compiler import render"],
    ["lib.py", "import compiler as c"],
    ["lib.py", 'import importlib\nc = importlib.import_module("compiler")'],
    ["lib.py", 'import runpy\nc = runpy.run_path("compiler.py")'],
    ["lib.py", "def broken("],
    ["test_lib.py", "from compiler import generate\ndef test_ok(): assert True\ndef api(): return generate"],
    ["test_lib.py", 'from compiler import generate\ndef test_ok(): assert True\n__all__ = ["generate"]'],
    ["pyproject.toml", '[project.scripts]\napi = "compiler:generate"'],
  ]) assert.ok(inspect("compiler.py", plugin, [consumer]).length, consumer[0]);
  const old = process.env.PATH;
  try {
    process.env.PATH = "";
    assert.match(inspect("compiler.py", plugin).join(), /handwritten public API/u);
  } finally {
    process.env.PATH = old;
  }
});

const generatorQuotes = plugin.replace("import sys", `import sys
import json
import re

def require(ok):
    if not ok:
        raise ValueError()

def identifier(value, pattern):
    require(re.fullmatch(pattern, value))
    return value
`).replace("return request.proto_file[0].name", `value = request.proto_file[0].name
    identifier(value, r"[0-9]+|[A-Z][A-Z0-9_]*")
    return "#[error(" + json.dumps(value) + ")]"`);

test("a validated generator attribute is distinct from a general JSON encoder", () => {
  const path = "compiler.py";
  assert.deepEqual(inspect(path, generatorQuotes), []);
  assert.deepEqual(inspect(path, generatorQuotes.replace('return "#[error("', 'hint = "λ"; return "#[error("')
    .replace("json.dumps(value)", 'json.dumps(identifier(value, "[a-z]+"))')), []);
  for (const source of [
    generatorQuotes.replace("dumps(value)", "dumps(request)"),
    generatorQuotes.replace("dumps(value)", "dumps({'x': value})"),
    generatorQuotes.replace("dumps(value)", "dumps(value, indent=2)"),
    generatorQuotes.replace("#[error(", "payload:"),
    generatorQuotes.replace("re.fullmatch", "always"),
    generatorQuotes.replace("raise ValueError()", "pass"),
    generatorQuotes.replace("return value", "return {}"),
    generatorQuotes + "payload = json.loads(data)\n",
    generatorQuotes + "extra = json.dumps(request)\n",
    generatorQuotes + "other = '[0, 1]'\n",
    generatorQuotes.replace('import json', 'import json\njson = encoder'),
  ]) assert.match(inspect(path, source).join(), /handwritten JSON/u, source);
});

test("a Buf command driver needs executable generation and a closed helper graph", () => {
  const source = `import argparse
import subprocess
import tempfile

def run(work, *args):
    subprocess.run(args, cwd=work, check=True)

def build():
    parser = argparse.ArgumentParser()
    parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        run(tmp, "buf", "generate", "--template", "buf.gen.yaml")

if __name__ == "__main__":
    build()
`;
  assert.deepEqual(inspect("tool.py", source), []);
  for (const invalid of [
    source.replace("buf", "echo"), source.replace("generate", "copy"),
    source.replace("subprocess.run", "other.run"), source.replace("args, cwd", "source, cwd"),
    source + "def serve(): return True", source + "handler = run",
  ]) assert.ok(inspect("tool.py", invalid).length);
  assert.match(inspect("tool.py", source + 'payload = json.dumps({})').join(), /handwritten JSON/u);
  assert.ok(inspect("tool.py", source, [["consumer.py", "from tool import build"]]).length);
});

test("test helpers must have a test caller and no independent public use", () => {
  const source = `import unittest
def normalize(x): return x.strip()
class Values(unittest.TestCase):
    def test_trim(self): self.assertEqual(normalize(" x "), "x")
`;
  for (const path of ["test_trim.py", "apps/pkg/tools/trim_test.py"]) {
    assert.deepEqual(inspect(path, source), []);
    for (const extra of [
      "def unused(): pass", "handler = normalize", "__all__ = ['normalize']",
      "def production(x): return normalize(x)", "class Transfer: pass",
    ]) assert.ok(inspect(path, source + extra).length, extra);
    assert.match(inspect(path, source.replace("x.strip()", "json.loads(x)")).join(), /handwritten JSON/u);
    assert.match(inspect(path, source.replaceAll("normalize", "send")).join(), /parallel protobuf operation/u);
  }
});

test("local command exceptions carry no public fields and CLI choices remain visible", () => {
  const command = `class LocalError(ValueError):
    """The fixed input cannot be processed."""
if __name__ == "__main__":
    raise LocalError()
`;
  assert.deepEqual(inspect("tool.py", command), []);
  for (const source of [
    command.replace("ValueError", "Other"), command.replace("    \"\"\"", "    code = 1\n    \"\"\""),
    command.replaceAll("LocalError", "Transfer"), command + "class Choices(Enum): ONE = 1\n",
    command + '__all__ = ["LocalError"]\n',
  ]) assert.ok(inspect("tool.py", source).length);
});

test("a frozen parser value may be shared only by private functions within one unpublished package", () => {
  const model = `from dataclasses import dataclass
@dataclass(frozen=True)
class Lexeme:
    text: str
    line: int
`;
  const parser = "from pkg.model import Lexeme\ndef _parse(x) -> Lexeme: return Lexeme(x, 1)";
  const scan = (source = model, usage = parser, init = "", extra = []) => inspect("pkg/model.py", source, [
    ["pkg/__init__.py", init], ["pkg/parser.py", usage], ...extra,
  ]);
  assert.deepEqual(scan(), []);
  assert.ok(scan(model, parser.replace("_parse", "parse")).length);
  assert.ok(scan(model, parser, "from .model import Lexeme").length);
  assert.ok(scan(model, parser, "", [["api.py", "from pkg.model import Lexeme"]]).length);
  assert.ok(scan(model, parser, "", [["setup.py", "setup()"]]).length);
  assert.ok(scan(model.replace("text:", "owner_id:").replace("line:", "amount:")).length);
  assert.ok(scan(model.replace("True", "False")).length);
  assert.ok(scan(model.replace("Lexeme", "Transfer"), parser.replaceAll("Lexeme", "Transfer")).length);
});

test("static diagnostic prose, real interpolation and handwritten vendored modules stay distinct", () => {
  const path = "scripts/release-readiness/core.mjs";
  assert.deepEqual(inspect(path, 'fail(`${path} is not valid JSON`);'), []);
  for (const source of [
    "export const RELEASE_READINESS_VERSION = '0.9.18';",
    'const value = JSON.parse(data);', 'const body = `${JSON.stringify(data)}`;',
    'const body = `{"value":${data}}`;', 'const method = `${JSON}`;',
  ]) assert.ok(inspect(path, source).length, source);
  const fixture = "import assert from 'node:assert'; export function verify(x) { assert.ok(JSON.parse(x)); }";
  assert.equal(inspect("apps/web/tests/fixture.mjs", fixture).length, 2);
});

test("a private process exit status does not declare an API or exempt its helpers", () => {
  const command = `import sys
def main() -> int:
    if not ready():
        return 1
    return 0
if __name__ == "__main__":
    sys.exit(main())
`;
  for (const path of ["apps/tools/check.py", "packages/tools/check.py", "check.py"]) {
    assert.deepEqual(inspect(path, command), []);
    const raised = command.replace("sys.exit(main())", "raise SystemExit(main())");
    assert.deepEqual(inspect(path, raised), []);
    assert.deepEqual(inspect(path, raised.replace("raise SystemExit(main())",
      "try:\n        raise SystemExit(main())\n    except ValueError:\n        raise SystemExit(2)")), []);
    for (const invalid of [
      command.replace("main()", "main(request)"), command.replace("def main", "@api\ndef main"),
      command.replace("return 0", "return payload"), command.replace("return 0", "return True"),
      command.replace("return 0", "yield 0"), command.replace("return 0", "return 256"),
      command.replace("return 0", "def helper(): return 0"),
      command.replace("if __name__", "match value:\n    case sys: pass\nif __name__"),
      command.replace("sys.exit", "report"), command.replace("sys.exit", "sys.exit = handler\n    sys.exit"),
      command.replace("import sys", "from wrapper import sys"),
      command.replace("if __name__", "__name__ = fake\nif __name__"),
      raised.replace("import sys", "SystemExit = custom"),
      command + "callback = main\n", command + '__all__ = ["main"]\n',
      command + "def helper(): return 1\n", command.replace("main() -> int", "main()"),
    ]) assert.match(inspect(path, invalid).join(), /handwritten public API/u, invalid);
    for (const consumer of [["api.py", "from check import main"], ["pyproject.toml", "[project]"],
      ["api.py", "import importlib; importlib.import_module(target)"]]) {
      assert.match(inspect(path, command, [consumer]).join(), /handwritten public API/u);
    }
    assert.match(inspect(path, command.replace("ready()", "json.loads(text)")).join(), /handwritten JSON/u);
    assert.match(inspect(path, command + "class Transfer: pass\n").join(), /contract type/u);
  }
});

test("test-only consumers of a command must be closed under imports", () => {
  const source = 'def main() -> int:\n    return 0\nif __name__ == "__main__":\n    raise SystemExit(main())\n';
  const tests = 'import runpy\nmodule = runpy.run_path("check.py")\ndef test_status():\n    assert module\n';
  const run = (consumer, ...others) => inspect("check.py", source, [["test_status.py", consumer], ...others]);
  assert.deepEqual(run(tests), []);
  for (const findings of [
    run(tests, ["entry.py", "from test_status import module"]),
    run(tests, ["other.py", "import importlib; importlib.import_module(name)"]),
    run(tests + '__all__ = ["module"]'),
    run(tests + "def serve(): return module"),
    run(tests.replace("assert module", "return module")),
  ]) assert.ok(findings.some(issue => issue.includes("check.py") && issue.includes("handwritten public API")));
});

function commandWorkflow(command, file = ".github/workflows/verify.yml") {
  return [file, `jobs:
  verify:
    steps:
      - name: Verify inputs
        run: ${command}
`];
}

test("workflow commands need process-only reachability across packages and apps", () => {
  const program = `def collect(value):
    def trim(text): return text.strip()
    return trim(value)

def main() -> int:
    collect("test")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
`;
  for (const root of ["packages", "apps"]) {
    const path = root + "/sample/scripts/validate.py";
    const command = "python3 " + path + " --check";
    const workflow = commandWorkflow(command);
    assert.deepEqual(inspect(path, program, [workflow]), []);
    const direct = program.slice(0, program.indexOf("def main")) +
      'if __name__ == "__main__":\n    if not collect("test"):\n        raise SystemExit(1)';
    assert.deepEqual(inspect(path, direct, [workflow]), []);
    for (const extras of [
      [], [commandWorkflow("echo " + command)], [commandWorkflow(command + " || true")],
      [workflow, ["client.py", "from validate import collect"]],
      [workflow, ["pyproject.toml", "[project]"]], [workflow, [root + "/sample/__init__.py", ""]],
      [workflow, ["load.py", "import importlib; importlib.import_module(name)"]],
      [workflow, ["test_case.py", "from validate import collect\ndef test_ok(): assert True"],
        ["client.py", "from test_case import collect"]],
    ]) assert.match(inspect(path, program, extras).join(), /handwritten public API/u);
    for (const invalid of [
      program + "callback = collect", program + "def unused(): return 1",
      program.replace("return trim(value)", "return trim"), program.replace("return 0", "return result"),
      program.replace("def collect", "@service\ndef collect"), program.replace("trim(value)", "json.loads(value)"),
      program.replaceAll("collect", "send"), program + "class Transfer: pass",
    ]) assert.ok(inspect(path, invalid, [workflow]).length, invalid);
  }
});

test("only a literal regex argument to the imported compiler proves a counted character range", () => {
  const pattern = 'import re\npattern = re.compile(r"[0-9a-f]{64}\\Z")';
  assert.deepEqual(inspect("check.py", pattern), []);
  for (const invalid of [
    pattern.replace("re.compile", "register"), pattern.replace("import re", "from proxy import re"),
    pattern.replace("pattern =", "re = foreign\npattern ="), pattern.replace("[0-9a-f]{64}\\Z", "[0,1]"),
    pattern + "\nother = json.loads(text)",
  ]) assert.match(inspect("check.py", invalid).join(), /handwritten JSON/u);
});

test("Node helpers need parsed module edges, an actual runner and no production reachability", () => {
  const helper = "apps/p/scripts/lib/check.mjs";
  const root = "apps/p/scripts/build.mjs";
  const source = "export const verifyText = (value) => value.trim();";
  const workflow = commandWorkflow("node " + root);
  const run = 'import { verifyText } from "./lib/check.mjs"; verifyText("input");';
  const files = [[root, run], workflow];
  const scan = (text = source, extra = []) => inspect(helper, text, [...files, ...extra]);
  assert.deepEqual(scan(), []);
  assert.deepEqual(inspect(helper, source, [[root, 'await import("./lib/check.mjs");'], workflow]), []);
  assert.deepEqual(scan("export class VerificationError extends Error {}"), []);
  assert.ok(scan(source, [
    ["apps/p/scripts/forward.mjs", 'const name = input; await import(name);'],
    commandWorkflow("node apps/p/scripts/forward.mjs", ".github/workflows/extra.yml"),
    ["apps/p/src/index.ts", 'import "../scripts/forward.mjs";'],
  ]).length);
  for (const unproven of [
    [], [[root, run]], [[root, "// " + run], workflow], [[root, 'const text = "./lib/check.mjs"'], workflow],
    [[root, run + "\nconst ="], workflow], [[root, run], commandWorkflow("echo node " + root)],
  ]) assert.ok(inspect(helper, source, unproven).length);
  for (const other of [
    'export * from "../scripts/lib/check.mjs";', 'import "../scripts/build.mjs";',
    'import "../scripts/lib/%63heck.mjs?source";', 'require("../scripts/lib/check.mjs");',
    'import("../scripts/lib/\\u0063heck.mjs")', 'await import(/* path */ computed);',
    'const url = new URL("../scripts/lib/check.mjs", import.meta.url);',
  ]) assert.ok(scan(source, [["apps/p/src/entry.ts", other]]).length, other);
  for (const invalid of [
    "export const Transfer = () => 1;", "export function send() {}", "export const send = () => 1;",
    "export const value = 1, Transfer = 2;", "export { verifyText as Transfer };",
    "export class Payload {}", "export const AccountRequest = () => 1;", "export * from '../dist/index.js';",
    "module.exports = {};", 'module["exports"] = {};', 'module[key] = {};', "exports.model = 1;",
    source + " JSON.parse(payload);", source + " class Transfer {}",
  ]) assert.ok(scan(invalid).length, invalid);
  assert.deepEqual(scan('const exports = "file"; assertNotContains(exports, "needle");'), []);
  assert.deepEqual(scan("for (const [module] of rows) { consume(module[0]); }"), []);
});

test("a test hook and loader can reach a private fixture but cannot publish it", () => {
  const fixture = "packages/p/test/fixture.mjs";
  const source = 'export * from "../dist/index.js"; export const reset = () => false;';
  const entry = 'import test from "node:test"; import "./hook.mjs"; test("check", () => {});';
  const manifest = {
    exports: { ".": { default: "./dist/index.js" } }, files: ["dist"], types: "./dist/index.d.ts",
  };
  const scan = (pkg, script, extra = []) => inspect(fixture, source, [
    ["packages/p/package.json", JSON.stringify(pkg)], ["packages/p/test/unit.test.mjs", script],
    ["packages/p/test/hook.mjs", 'import { register } from "node:module"; register("./loader.mjs", import.meta.url);'],
    ["packages/p/test/loader.mjs", 'export const resolve = () => new URL("./fixture.mjs", import.meta.url);'],
    ...extra,
  ]);
  assert.deepEqual(scan(manifest, entry), []);
  for (const pkg of [
    { files: ["dist", "test"] }, { exports: "./test/fixture.mjs" }, { exports: "./dist/../test/fixture.mjs" },
    { main: "test/loader.mjs" }, { bin: "./test/hook.mjs" }, { imports: { "#leak": "./test/fixture.mjs" } },
    { publishConfig: { directory: "test" } },
  ]) assert.ok(scan({ ...manifest, ...pkg }, entry).length);
  assert.ok(scan(manifest, 'import "./hook.mjs";').length);
  assert.ok(scan(manifest, entry, [["packages/p/src/index.ts", 'import "../test/hook.mjs";']]).length);
  assert.ok(scan(manifest, entry, [["packages/p/tsconfig.json", '{"compilerOptions":{"paths":{"a":["test/fixture.mjs"]}}}']]).length);
});

test("only the bound source assertion can consume exact tracked text", () => {
  const path = "scripts/check.mjs";
  const needle = '"strict": true';
  const run = `const { createReleaseReadinessContext } = await import(process.env.RELEASE_READINESS_CORE_URL);
const context = createReleaseReadinessContext({scriptUrl: import.meta.url, requireTrackedFiles: true});
const { assertContains } = context;
assertContains("tsconfig.json", '${needle}');`;
  const files = [commandWorkflow("node " + path), ["tsconfig.json", "{" + needle + "}"]];
  assert.deepEqual(inspect(path, run, files), []);
  assert.deepEqual(inspect(path, run.replace("const context =", "const { assertContains } =")
    .replace("const { assertContains } = context;", ""), files), []);
  for (const invalid of [
    run.replace("context;", "transport;"), run.replace("true'", "false'"),
    run.replace("process.env.RELEASE_READINESS_CORE_URL", '"./proxy.mjs"'),
    'const process = proxy;\n' + run, 'process.env.RELEASE_READINESS_CORE_URL = other;\n' + run,
    run.replace("assertContains(", "send("), run.replace("assertContains(", "transport.assertContains("),
    run.replace("true'", "true' + suffix"), run.replace("tsconfig.json", "untracked.json"),
    run + "\nJSON.stringify(data);", run + "\nfunction wrap(assertContains) { return assertContains; }",
  ]) assert.match(inspect(path, invalid, files).join(), /handwritten JSON/u, invalid);
});

test("unrelated terminal messages do not turn escaped stderr paths into a wire codec", () => {
  const source = 'console.log("checked"); console.error(`missing ${count}`); console.error(JSON.stringify(path));';
  assert.deepEqual(inspect("scripts/check.mjs", source), []);
  for (const invalid of [
    'const console = transport; ' + source, source.replace("log(", "send("),
    source.replace("path", "payload"), source.replace("count", "JSON.stringify(payload)"),
  ]) assert.match(inspect("scripts/check.mjs", invalid).join(), /handwritten JSON/u);
});

test("module inspection, metadata and block-local collections are distinct from CommonJS exports", () => {
  const path = "scripts/build.mjs";
  const inspectTool = text => inspect(path, text, [commandWorkflow("node " + path)]);
  const local = "const exports = new Set(); exports.add(name); consume([...exports]);";
  for (const valid of [
    local, 'const manifest = { exports: { ".": root } }; read(manifest.exports);',
    "const members = WebAssembly.Module.exports(input);",
    "export function* enumerate(values) { yield* values; }",
    "export function transfer(metadata) { return metadata.fields; }",
  ]) assert.deepEqual(inspectTool(valid), [], valid);
  for (const invalid of [
    "module.exports = body;", "exports.transfer = send;", "module['exports'] = {};", "module[key] = payload;",
    "const value = module.exports;", "globalThis.exports = handler;", local + " module.exports = exports;",
    "if (ok) { " + local + " } exports.send = handler;", "export function* send() { yield value; }",
    "export function Transfer() {}", "export const Transfer = {};", local + "JSON.stringify(body);",
  ]) assert.ok(inspectTool(invalid).length, invalid);
});

test("unittest helper reachability includes fixtures and transitive calls only inside isolated suites", () => {
  const path = "packages/sample/scripts/test_probe.py";
  const source = `import unittest
class ProbeTests(unittest.TestCase):
    sample = "fixture"
    def setUp(self): self.initialize()
    def initialize(self): self.ready = True
    def read(self): return self.sample
    def exercise(self): return self.read()
    def test_value(self): self.assertEqual("fixture", self.exercise())
`;
  assert.deepEqual(inspect(path, source), []);
  for (const invalid of [
    source.replace("self.initialize()", "pass"), source.replace("self.read()", "self.read"),
    source.replace("sample =", "sample: str ="), source.replace('"fixture"', "load()"),
    source + "    def unused(self): return self.unused()\n", source + "    public = 'unused'\n",
    source + "__all__ = ['ProbeTests']\n",
  ]) assert.ok(inspect(path, invalid).length, invalid);
  assert.ok(inspect(path, source, [["api.py", "from test_probe import ProbeTests"]]).length);
});

test("command imports require a closed consumer graph and leave independent contracts governed", () => {
  const workflow = commandWorkflow("python3 -B verify.py --profile '${{ matrix.profile }}'");
  const source = `from helper import inspect as check
def main() -> int:
    try:
        check()
        return 0
    except ValueError:
        return 1
if __name__ == "__main__":
    raise SystemExit(main())
`;
  const helper = "from tools import read\ndef inspect(): return read()\n";
  const tools = "def read(): return 42\n";
  const scan = (text, extra = [], entry = source, via = helper) =>
    inspect("tools.py", text, [["helper.py", via], ["verify.py", entry], workflow, ...extra]);
  assert.deepEqual(scan(tools), []);
  assert.deepEqual(scan(tools, [["test_local.py", "from tools import read\ndef test_ok(): assert read()"]]), []);
  for (const consumer of [
    ["api.py", "import helper"], ["api.py", "from tools import read as exported"],
    ["api.py", "from verify import main"], ["api.py", "import importlib; importlib.import_module(variable)"],
    ["test_export.py", "from tools import read\ndef test_ok(): assert read()\ndef expose(): return read"],
    ["setup.cfg", "[metadata]"], ["other/tools.py", "def read(): return 0"],
  ]) assert.match(scan(tools, [consumer]).join(), /public API/u);
  for (const invalid of [tools + "__all__ = ['read']", tools + "exposed = read", "@endpoint\n" + tools,
    tools + "def unused(): pass", tools + "class Transfer: pass", tools.replace("42", "json.loads(data)")]) {
    assert.ok(scan(invalid).length, invalid);
  }
  assert.ok(scan(tools, [], source.replace("return 1", "return data")).length);
  assert.ok(scan(tools, [], source, helper + "publish = read").length);
});

test("counted regex comparisons are confined to an unshadowed pattern argument", () => {
  const source = 'import re\nre.fullmatch(r"[0-9a-f]{64}", value)\n';
  assert.deepEqual(inspect("check.py", source), []);
  assert.deepEqual(inspect("check.py", source.replace("[0-9a-f]{64}", "[0-9]+\\.[0-9]+")), []);
  for (const bad of [source + "value = json.loads(data)", source.replace("re.fullmatch", "report"),
    source.replace("re.fullmatch", "re = remote\nre.fullmatch"), source.replace("[0-9a-f]{64}", "[0,1]")]) {
    assert.match(inspect("check.py", bad).join(), /handwritten JSON/u);
  }
});

test("private command class methods require direct callers and no external binding", () => {
  const workflow = commandWorkflow("python3 verify.py");
  const caller = 'from worker import Worker\ndef main() -> int:\n    Worker().run()\n    return 0\n' +
    'if __name__ == "__main__": raise SystemExit(main())\n';
  const source = "class Worker:\n    def run(self):\n        def normalize(x): return x.strip()\n        return normalize('a')\n";
  const scan = (body, entry = caller, extras = []) => inspect("worker.py", body, [["verify.py", entry], workflow, ...extras]);
  assert.deepEqual(scan(source), []);
  assert.deepEqual(scan(source.replace("return normalize('a')", "return self.trim(normalize('a'))") +
    "    def trim(self, value): return value.strip()\n"), []);
  assert.ok(scan(source, caller.replace("Worker().run()", "Worker(); other.run()")).length);
  for (const invalid of [
    source + "    def unused(self): pass", source.replace("def run", "@service\n    def run"),
    source.replace("class Worker", "class Worker(Service)"), source.replace("Worker", "Transfer"),
    source.replace("normalize('a')", "normalize"), source.replace("x.strip()", "json.loads(x)"),
  ]) assert.ok(scan(invalid).length, invalid);
  assert.ok(scan(source, caller.replace("Worker().run()", "register(Worker().run)")).length);
  assert.ok(scan(source, caller, [["client.py", "from worker import Worker"]]).length);
  const registration = caller.replace("Worker().run()", "register(Worker)");
  assert.ok(scan("def Worker(): pass", registration).length);
});

test("LLVM array initializer comparisons cannot hide JSON arrays or document readers", () => {
  const source = "if value == '[1 x i8] zeroinitializer' or field != ('[7 x i8] undef' if wasm else '[4 x i8] undef'): pass";
  assert.deepEqual(inspect("check.py", source), []);
  for (const bad of [source.replace("[1 x i8] zeroinitializer", "[1,2]"),
    source.replace("value", "json.loads(data)"), "send('[1 x i8] zeroinitializer')"]) {
    assert.match(inspect("check.py", bad).join(), /handwritten JSON/u);
  }
});

test("a command may dispatch local work to an unmodified standard executor", () => {
  const path = "verify.py";
  const workflow = commandWorkflow("python3 verify.py");
  const source = `from concurrent.futures import ThreadPoolExecutor
def check(item): return item
if __name__ == "__main__":
    with ThreadPoolExecutor(max_workers=2) as pool:
        values = list(pool.map(check, entries))
    if not values: raise SystemExit(1)
`;
  const scan = (body, other = []) => inspect(path, body, [workflow, ...other]);
  assert.deepEqual(scan(source), []);
  for (const invalid of [
    source.replace("concurrent.futures", "service"), source.replace("pool.map", "service.map"),
    source.replace("pool.map", "pool.register"), source.replace("values = ", "pool = service\n        values = "),
    source + "register(check)", source + "ThreadPoolExecutor = service",
    source + "ThreadPoolExecutor.map = register", source + "register(pool)",
    source.replace("list(pool.map(check, entries))", "check"),
  ]) assert.ok(scan(invalid).length, invalid);
  assert.ok(scan(source, [["concurrent/futures.py", "def ThreadPoolExecutor(): pass"]]).length);
});

test("command discovery follows guarded process inputs without requiring a workflow step", () => {
  const source = `import argparse
def examine(data): return data.strip()
def main():
    parser = argparse.ArgumentParser()
    args = parser.parse_args()
    examine(args.input)
if __name__ == "__main__":
    main()
`;
  for (const path of ["verify.py", "packages/example/verify.py", "apps/example/verify.py"]) {
    const scan = (body, others = []) => inspect(path, body, others);
    assert.deepEqual(scan(source), []);
    assert.deepEqual(scan(source.replace("    main()", "    try: main()\n    except OSError: raise SystemExit(1)")), []);
    for (const bad of [
      source.replace("parse_args()", "parse_args(data)"), source.replace("parser.parse_args()", "other.parse_args()"),
      source.replace("def main()", "def main(request)"), source.replace("if __name__", "argparse = fake\nif __name__"),
      source.replace("if __name__", "    return args\nif __name__"), source.replace("    main()", "    publish(main())"),
      source.replace("def examine", "@api\ndef examine"), source + "registered = examine",
      source.replaceAll("examine", "send"), source + "class Transfer: pass",
      source.replace("data.strip()", "json.loads(data)"),
    ]) assert.ok(scan(bad).length, bad);
    for (const other of [["argparse.py", ""], ["api.py", "from verify import examine"],
      ["setup.py", ""], ["api.py", "from verify import main"]]) assert.ok(scan(source, [other]).length);
  }
});

test("subprocess results are exit statuses only when the selector belongs to that result", () => {
  const source = `import subprocess
import sys
def main() -> int:
    result = subprocess.run(["verify"], check=False)
    return result.returncode
if __name__ == "__main__":
    sys.exit(main())
`;
  const scan = body => inspect("invoke.py", body);
  assert.deepEqual(scan(source), []);
  for (const bad of [
    source.replace("result.returncode", "reply.returncode"), source.replace("result.returncode", "result.stdout"),
    source.replace("return result", "result = reply\n    return result"), source.replace("subprocess.run", "transport.run"),
    source.replace("import subprocess", "import transport as subprocess"), source.replace("sys.exit(main())", "send(main())"),
  ]) assert.ok(scan(bad).length, bad);
});

test("a void command reading process arguments cannot certify a returned model", () => {
  const source = `import sys
from pathlib import Path
def prepare(path: Path) -> None:
    path.mkdir()
if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
`;
  assert.deepEqual(inspect("run.py", source), []);
  for (const invalid of [
    source.replace("sys.argv", "request.argv"), source.replace("path.mkdir()", "return payload"),
    source + "expose = prepare", source.replace("prepare(Path", "send(Path"),
  ]) assert.ok(inspect("run.py", invalid).length);
});

test("closed commands distinguish instance calls, unused methods and callbacks which escape", () => {
  const entry = `from worker import Worker
def main() -> int:
    service = Worker()
    def execute(): return service.run()
    execute()
    return 0
if __name__ == "__main__": raise SystemExit(main())
`;
  const body = "class Worker:\n    def run(self): return 2\n";
  const workflow = commandWorkflow("python3 entry.py");
  const scan = (source, runner = entry, extra = []) => inspect("worker.py", source, [["entry.py", runner], workflow, ...extra]);
  assert.deepEqual(scan(body), []);
  for (const replacement of [
    "service = Worker(); service = other", "service = other; Worker()", "service = Worker(); register(service.run)",
  ]) assert.ok(scan(body, entry.replace("service = Worker()", replacement)).length, replacement);
  assert.ok(scan(body, entry.replace("execute():", "execute(service):")).length);
  assert.ok(scan(body + "    def other(self): pass").length);
  assert.ok(scan(body, entry, [["app.py", "from entry import Worker"]]).length);
  assert.ok(scan(body.replace("run", "send"), entry.replace(".run()", ".send()")).length);
});

test("a forwarded callback must terminate exclusively in calls to a closed local parameter", () => {
  const entry = `from worker import examine
def execute(value, *, check): return check(value)
def dispatch(fn): return execute(1, check=fn)
def main() -> int:
    dispatch(examine)
    return 0
if __name__ == "__main__": raise SystemExit(main())
`;
  const scan = (program, source = "def examine(item): return item") => inspect("worker.py", source,
    [["entry.py", program], commandWorkflow("python3 entry.py")]);
  assert.deepEqual(scan(entry), []);
  for (const replacement of ["return check", "register(check); return check(value)", "return dispatch(check)"]) {
    assert.ok(scan(entry.replace("return check(value)", replacement)).length, replacement);
  }
  assert.ok(scan(entry.replace("dispatch(examine)", "register(examine)")).length);
  assert.ok(scan(entry.replace("dispatch(fn)", "dispatch(fn, execute=register)")).length);
  assert.ok(scan(entry.replace("return execute(1", "execute = register; return execute(1")).length);
  assert.ok(scan(entry, "def examine(item): return json.loads(item)").length);
});

test("only the replacement slot of a bound regular expression consumes a local callback", () => {
  const program = `import re
pattern = re.compile("a")
def main() -> int:
    def replace(token): return token[0]
    pattern.sub(replace, text)
    return 0
if __name__ == "__main__": raise SystemExit(main())
`;
  const scan = source => inspect("entry.py", source, [commandWorkflow("python3 entry.py")]);
  assert.deepEqual(scan(program), []);
  assert.deepEqual(scan(program.replace("pattern.sub(replace", 're.sub("a", replace')), []);
  for (const bad of [
    program.replace("pattern.sub", "client.sub"), program.replace("replace, text", "text, replace"),
    program.replace("return 0", "register(replace)\n    return 0"), program.replace("re.compile", "remote.compile"),
    program.replace("token[0]", "json.loads(token)"),
    program.replace("pattern.sub", "pattern = client; pattern.sub"),
    program.replace("pattern.sub", "pattern.sub = client; pattern.sub"),
    program.replace("main() ->", "main(pattern=client) ->"),
    program.replace("pattern.sub(replace", 're.sub(*args, replace'),
  ]) assert.ok(scan(bad).length, bad);
});

test("an unused caller does not export the implementation it invokes", () => {
  const command = `def inspect_value(): return 1
def main() -> int:
    inspect_value()
    return 0
if __name__ == "__main__": raise SystemExit(main())
`;
  const scan = (extra, imports = []) => inspect("command.py", command + extra,
    [commandWorkflow("python3 command.py"), ...imports]);
  assert.equal(scan("def dormant(): return inspect_value()").length, 1);
  assert.equal(scan("def dormant(): return inspect_value").length, 2);
  assert.ok(scan("export = inspect_value").length);
  assert.ok(scan("", [["app.py", "from command import inspect_value"]]).length);
});

test("native inspection entry points require an isolated build and no other inclusion", () => {
  const target = "checks/inputs/inspect.rs";
  const driver = `import subprocess
import tempfile
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
def compile_probe(args, directory):
    subprocess.run(args, cwd=directory, check=True)
def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        (directory / "src").mkdir()
        (directory / "Cargo.toml").write_text('[package]\\nname="probe"\\nversion="0.0.0"\\npublish=false\\n[workspace]\\n')
        source = (ROOT / "checks/inputs/inspect.rs").read_text()
        (directory / "src/lib.rs").write_text(source)
        compile_probe(["cargo", "build", "--offline"], directory)
    return 0
if __name__ == "__main__": raise SystemExit(main())
`;
  const rust = '#[unsafe(no_mangle)] pub extern "C" fn inspect() -> u32 { 0 }';
  const scan = (source = rust, script = driver, others = []) => inspect(target, source,
    [["checks/run.py", script], commandWorkflow("python3 checks/run.py"), ...others]);
  assert.deepEqual(scan(), []);
  const indirect = driver.replace("def main()", "def build(directory):\n    " +
    driver.slice(driver.indexOf("source ="), driver.indexOf("    return 0")).trim().replaceAll("\n        ", "\n    ") +
    "\ndef main()").replace(/        source = [\s\S]*?    return 0/u, "        build(directory)\n    return 0");
  assert.deepEqual(scan(rust, indirect), []);
  const local = driver.replace('compile_probe(["cargo", "build", "--offline"], directory)', "compile_probe(directory)")
    .replace("compile_probe(args, directory):", 'compile_probe(directory, emit=True):\n    args = ["cargo", "rustc" if emit else "check", "--offline"]')
    .replace("    subprocess.run", '    if emit: args += ["--", "--emit=llvm-ir"]\n    subprocess.run');
  assert.deepEqual(scan(rust, local), []);
  for (const invalid of [
    driver.replace("publish=false", "publish=true"), driver.replace("[workspace]", "[dependencies]"),
    driver.replace("Path(tmp)", "ROOT"), driver.replace("src/lib.rs", "export.rs"),
    driver.replace("TemporaryDirectory()", 'TemporaryDirectory(dir="/shared")'),
    driver.replace('["cargo"', '["export"'), driver.replace('"build"', '"publish"'),
    driver.replace('"build"', '"publish", "build"'), driver.replace('"--offline"', '"--offline", "--manifest-path", "Cargo.toml"'),
    ...["--target-dir", "--config", "--artifact-dir", "--out-dir"].map(flag =>
      driver.replace('"--offline"', '"--offline", "' + flag + '", "dist"')),
    driver.replace("check=True", "check=True, shell=True"),
    driver.replace("check=True", 'executable="other"'),
    driver.replace("subprocess.run", 'args.append("--target-dir=dist"); subprocess.run'),
    local.replace("--emit=llvm-ir", "--emit=llvm-ir=dist/ir"),
    local.replace('["--", "--emit=llvm-ir"]', '["--target-dir", "dist"]'),
    local.replace("subprocess.run", "publish(args); subprocess.run"),
    local.replace("subprocess.run", "import other as args; subprocess.run"),
    local.replace("subprocess.run", 'args[1] = "publish"; subprocess.run'),
    driver.replace("cwd=directory", "cwd=ROOT"), driver + "\napi = main",
    driver.replace("write_text(source)", "write_text(source); publish(source)"),
    driver.replace("source = ", "source = other\n        source = "),
    driver.replace("import tempfile", "import other as tempfile"),
    driver.replace("directory = Path(tmp)", "directory = Path(tmp)\n        directory = ROOT"),
    indirect + "\nbuild(ROOT)",
  ]) assert.match(scan(rust, invalid).join(), /handwritten public API/u, invalid);
  for (const additional of [
    ["lib/src/lib.rs", 'include!("../../checks/inputs/inspect.rs");'],
    ["lib/src/lib.rs", '#[path = "../../checks/inputs/inspect.rs"] mod inspect;'],
    ["src/lib.rs", "include!(computed!());"],
    ["copy.py", 'ship("checks/inputs/inspect.rs")'],
    ["Cargo.toml", '[package]\nname = "example"\nversion = "1.0.0"\n[lib]\npath = "checks/inputs/inspect.rs"'],
  ]) assert.ok(scan(rust, driver, [additional]).length, additional[0]);
  assert.ok(scan(rust + "\npub fn api() {}").length);
  assert.ok(scan(rust + "\nstruct Transfer { owner_id: String, amount: u32 }").length);
  assert.ok(scan(rust + "\nfn write() { serde_json::to_vec(&data); }").length);
});

test("closed command dependencies require exclusive reachability, including indirect re-exports", () => {
  const helper = "support/Inspect.mjs";
  const body = "export function inspect() { return 1; }";
  const files = [
    ["package.json", '{"private":true,"exports":{},"scripts":{"check":"node scripts/check.mjs"}}'],
    ["scripts/check.mjs", 'import { inspect } from "../support/Inspect.mjs"; inspect();'],
  ];
  assert.deepEqual(inspect(helper, body, files), []);
  for (const source of ['export * from "../support/Inspect.mjs";', 'export * from "../support/%49nspect.mjs";',
    'import "../scripts/check.mjs";', 'import(name);']) {
    assert.match(inspect(helper, body, [...files, ["src/index.mjs", source]]).join(), /public API/u);
  }
  assert.match(inspect(helper, body, files.slice(0, 1)).join(), /public API/u);
  assert.match(inspect(helper, body.replace("inspect", "send"), files).join(), /parallel protobuf operation/u);
  assert.match(inspect(helper, body + " JSON.parse(input);", files).join(), /JSON/u);
});
