// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { pythonScopes } from "../scripts/protobuf-package-surface.mjs";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";

test("large Python suites retain every out-of-suite reference, including late callbacks", () => {
  const path = "test_adapter.py";
  const count = 1152;
  const helpers = Array.from({ length: count }, (_, i) => `def fixture_${i}(): return ${i}`);
  const other = helpers.map((_, i) => `def operation_${i}(request): return check(request, ${i})`);
  const calls = helpers.map((_, i) => `    assert fixture_${i}() == ${i}`);
  const source = [
    ...helpers, ...other, "def test_suite():", ...calls,
    "alias = fixture_0",
    "def call(callback=fixture_1): return callback()",
    "def register():",
    "    return lambda: fixture_2",
    "@fixture_3",
    "def decorated(): pass",
    `if enabled: publish(fixture_${count - 1})`,
  ].join("\n");
  const result = pythonScopes({ trackedFiles: new Set([path]), readText: () => source }, new Set(), new Set());
  assert.equal(result.failure, undefined);
  const approved = result.scopes.get(path).implementation;
  const expected = new Set();
  for (let i = 4; i < count - 1; i++) expected.add(i + 1);
  expected.add(helpers.length + other.length + 1);
  assert.deepEqual(approved, expected);
});

function findings(path, source, extra = []) {
  const files = new Map([["api.proto", "message Operation {}"], [path, source], ...extra]);
  const errors = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: file => files.get(file),
    fail: message => errors.push(message),
  });
  return errors.filter(message => message.includes(path));
}

function requireApi(path, source, extra) {
  assert.ok(findings(path, source, extra).some(m => m.includes("handwritten public API")), source);
}

const tool = "scripts/check.py";
const processMain = `import argparse

def validate(config):
    return config is not None

def main() -> None:
    parser = argparse.ArgumentParser()
    args = parser.parse_args()
    if validate(args):
        return
    parser.error("missing configuration")

if __name__ == "__main__":
    main()
`;

test("a real argument parser can terminate without a result, including an early bare return", () => {
  assert.deepEqual(findings(tool, processMain), []);
  for (const invalid of [
    processMain.replace("return\n", "return args\n"),
    processMain.replace("-> None", "-> str"),
    processMain.replace("parser.parse_args()", "parser.parse_args([])"),
    processMain.replace("import argparse", "import local as argparse"),
    processMain.replace("    args =", "    parser = other\n    args ="),
    processMain.replace("    main()", "    consume(main())"),
  ]) requireApi(tool, invalid);
  requireApi(tool, processMain, [["lib.py", "from scripts.check import validate"]]);
});

test("private JSON validation callbacks never approve the command's decoder", () => {
  const source = `import argparse
import json

def unique(pairs):
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate")
        result[key] = value
    return result

def reject(value):
    raise ValueError("invalid number")

def main() -> None:
    parser = argparse.ArgumentParser()
    args = parser.parse_args()
    json.loads(args.data, object_pairs_hook=unique, parse_constant=reject)

if __name__ == "__main__":
    main()
`;
  const roles = (text, other = []) => {
    const files = new Map([[tool, text], ...other]);
    const result = pythonScopes({ trackedFiles: new Set(files.keys()), readText: file => files.get(file) },
      new Set(), new Set([tool]));
    assert.equal(result.failure, undefined);
    const lines = result.scopes.get(tool).implementation;
    return ["unique", "reject"].filter(name =>
      lines.has(text.split("\n").findIndex(line => line.startsWith("def " + name + "(")) + 1));
  };
  assert.deepEqual(roles(source), ["unique", "reject"]);
  const errors = findings(tool, source);
  assert.ok(errors.some(message => message.includes("handwritten JSON")), errors.join("\n"));
  assert.ok(!errors.some(message => message.includes("handwritten public API")), errors.join("\n"));
  for (const edit of [
    ["import json", "import other as json"], ["import json", "import json\njson.loads = custom"],
    ["import json", "import json\nexec(source)"], ["import json", "import json\nregister(json)"],
    ["import json", "import json\nregister(json.loads)"], ["args.data,", "args.data, cls=Custom,"],
    ["args.data,", "args.data, **options,"], ["args.data,", "*args.data,"],
    ["json.loads", "other.loads"], ["object_pairs_hook=unique, parse_constant=reject",
      "object_pairs_hook=reject, parse_constant=unique"],
    ["    json.loads", "    json = custom\n    json.loads"],
    ["    json.loads", "    export(unique, reject)\n    json.loads"],
  ]) assert.deepEqual(roles(source.replace(...edit)), [], edit[1]);
  for (const edit of [
    ["key in result", "key not in result"], ["result[key]", "result[rename(key)]"],
    ["= value\n", "= convert(value)\n"], ["return result", "return dict(result)"],
    ["def unique", "@export\ndef unique"], ["raise ValueError(\"duplicate\")", "continue"],
    ["in pairs:", "in pairs[1:]:"], ['raise ValueError("invalid number")', "return value"],
  ]) assert.deepEqual(roles(source.replace(...edit)), [], edit[1]);
  assert.deepEqual(roles(source.replace("def reject", "alias = unique\ndef reject")), ["reject"]);
  assert.deepEqual(roles(source.replace(", parse_constant=reject", "")), ["unique"]);
  assert.deepEqual(roles(source, [["json.py", "def loads(*args): pass"]]), []);
  assert.deepEqual(roles(source, [["api.py", "from scripts.check import unique, reject"]]), []);
});

test("ExitStack may own the CLI resources only if the driver still returns literal exit statuses", () => {
  const program = `import argparse
from contextlib import ExitStack

def run(args) -> int:
    with ExitStack() as stack:
        if args:
            return 1
        return 0

def main() -> int:
    parser = argparse.ArgumentParser()
    return run(parser.parse_args())

if __name__ == "__main__":
    raise SystemExit(main())
`;
  assert.deepEqual(findings(tool, program), []);
  for (const invalid of [
    program.replace("from contextlib", "from library"),
    program.replace("return 1", "return args"),
    program.replace("return 0", "return 256"),
    program.replace("return 0", "pass"),
    program.replace("with ExitStack()", "with ExitStack(), other()"),
    program.replace("def run", "ExitStack = other\ndef run"),
  ]) requireApi(tool, invalid);
  requireApi(tool, program, [["contextlib.py", "class ExitStack: pass"]]);
});

test("fixture roots require a fixed suite directory and a local byte writer", () => {
  const path = "crates/data/tests/support/fixtures.py";
  const program = `from pathlib import Path

def sample():
    return b"fixture"

def main():
    destination = Path(__file__).resolve().parents[1] / "fixtures" / "certificates"
    (destination / "sample.der").write_bytes(sample())

if __name__ == "__main__":
    main()
`;
  assert.deepEqual(findings(path, program), []);
  for (const invalid of [
    program.replace('"fixtures"', '"src"'),
    program.replace('"certificates"', '".."'),
    program.replace("from pathlib", "from fake"),
    program.replace("parents[1]", "parents[2]"),
    program.replace("sample.der", "../src/sample.der"),
    program.replace("sample.der", "/sample.der"),
    program.replace("(destination /", "(unrelated /"),
    program.replace("    (destination /", "    destination = external\n    (destination /"),
    program.replace("write_bytes", "send"),
  ]) requireApi(path, invalid);
  requireApi("src/support/fixtures.py", program);
  requireApi(path, program, [["app.py", "import fixtures"]]);
  const codec = program.replace("return b\"fixture\"", "import json\n    return json.dumps(data)");
  assert.ok(findings(path, codec).some(m => m.includes("handwritten JSON")));
});

test("a standalone test generator may pass only direct parsed arguments to its local driver", () => {
  const path = "crates/data/tests/make_vector.py";
  const program = `import argparse

def generate(output, *, alternate=False):
    save(output, alternate)

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output")
    parser.add_argument("--alternate", action="store_true")
    args = parser.parse_args()
    generate(args.output, alternate=args.alternate)
`;
  assert.deepEqual(findings(path, program), []);
  for (const invalid of [
    program.replace("import argparse", "import other as argparse"),
    program.replace("parser.parse_args()", "parser.parse_args(inputs)"),
    program.replace("args.output", "user.output"),
    program.replace("args.alternate", "factory(args)"),
    program.replace("    save(", "    return save("),
    program.replace("def generate", "@api\ndef generate"),
    program.replace("    generate(args", "    other(args"),
  ]) requireApi(path, invalid);
  requireApi("src/make_vector.py", program);
  requireApi(path, program, [["app.py", "from make_vector import generate"]]);
});

test("unpacked built-in map calls consume only the actual callable occurrence", () => {
  const source = processMain.replace("if validate(args):", "a, b = map(validate, args[:2])\n    if a and b:");
  assert.deepEqual(findings(tool, source), []);
  for (const invalid of [
    source.replace("import argparse", "import argparse\nfrom plugin import map"),
    source.replace("a, b =", "map = register\n    a, b ="),
    source.replace("a, b =", "lazy ="),
    source.replace("a, b =", "store.a, b ="),
    source.replace("a, b =", "callback = validate\n    a, b ="),
    source.replace("map(validate", "register(validate"),
  ]) requireApi(tool, invalid);
});

test("only a context manager yielding its acquired temporary path can be a private resource owner", () => {
  const source = `import argparse
from contextlib import contextmanager
import tempfile
from pathlib import Path

@contextmanager
def workspace():
    with tempfile.TemporaryDirectory(prefix="check-") as directory:
        root = Path(directory)
        prepare(root)
        yield root

def main():
    parser = argparse.ArgumentParser()
    args = parser.parse_args()
    with workspace() as path:
        inspect(path, args)

if __name__ == "__main__":
    main()
`;
  assert.deepEqual(findings(tool, source), []);
  for (const invalid of [
    source.replace("from contextlib", "from unrelated"),
    source.replace("@contextmanager", "@export\n@contextmanager"),
    source.replace("tempfile.TemporaryDirectory", "tempfile.TemporaryFile"),
    source.replace("Path(directory)", "Path(other)"),
    source.replace("yield root", "yield payload"),
    source.replace("yield root", "yield root\n        yield root"),
    source.replace("yield root", "root = other\n        yield root"),
    source.replace("prepare(root)", "return root"),
  ]) requireApi(tool, invalid);
  requireApi(tool, source, [["tempfile/__init__.py", ""]]);
  requireApi(tool, source, [["runtime.py", "from scripts.check import workspace"]]);
});

test("only the bounded stderr privacy diagnostic with its CI redaction is local", () => {
  const script = "scripts/check_repository_privacy.py";
  const program = `import json
import sys
import hashlib
import os
def run(excluded):
    for origin, name in excluded[:100]:
        if os.environ.get("GITHUB_ACTIONS") == "true":
            entry = {"source": origin, "path_sha256": hashlib.sha256(name.encode()).hexdigest()}
        else:
            entry = {"source": origin, "path": name}
        print(json.dumps(entry, ensure_ascii=True), file=sys.stderr)
` + processMain.replace("if validate(args):", "run(args.excluded)\n    if validate(args):");
  assert.deepEqual(findings(script, program), []);
  for (const invalid of [
    program.replace('== "true"', '!= "true"'),
    program.replace("[:100]", ""),
    program.replace("sys.stderr", "sys.stdout"),
    program.replace("sha256(name.encode()).hexdigest()", "value"),
    program.replace("import sys", "import sys\njson.dumps = send"),
  ]) assert.ok(findings(script, invalid).length, invalid);
  assert.ok(findings(tool, program).length);
});

test("only a resolved literal enum can supply a member default in an isolated test helper", () => {
  const path = "scripts/test_check.py";
  const definitions = `from enum import StrEnum
class Status(StrEnum):
    READY = "ready"
`;
  const suite = `import unittest
from check import Status

class LocalTests(unittest.TestCase):
    def matches(self, *, status=Status.READY):
        return status == Status.READY

    def test_default(self):
        self.assertTrue(self.matches())
`;
  assert.deepEqual(findings(path, suite, [[tool, definitions]]), []);
  for (const code of [
    suite.replace("status=Status.READY", "status=Status.MISSING"),
    suite.replace("status=Status.READY", "status=Status.READY.value"),
    suite.replace("status=Status.READY", "status=Status.READY()"),
    suite.replace("from check", "from other"),
    suite.replace("class LocalTests", "Status = other\nclass LocalTests"),
    suite.replace("class LocalTests", "Status.READY = other\nclass LocalTests"),
    suite.replace("class LocalTests", "setattr(Status, 'READY', other)\nclass LocalTests"),
  ]) requireApi(path, code, [[tool, definitions]]);
  for (const code of [
    definitions.replace("from enum", "from other"),
    definitions.replace("class Status", "@wrap\nclass Status"),
    definitions.replace('"ready"', "read_config()"),
    definitions + "    READY = 'again'\n",
    definitions + "Status = other\n",
    definitions + "Status.READY = other\n",
  ]) requireApi(path, suite, [[tool, code]]);
  for (const extra of [["src/check.py", definitions], ["enum.py", ""], ["scripts/__init__.py", ""],
    ["scripts/enum/__init__.py", ""], ["scripts/check/__init__.py", ""],
    ["src/main.py", "from test_check import LocalTests"]]) requireApi(path, suite, [[tool, definitions], extra]);
});

test("verified command inventory filters do not make every module a possible import", () => {
  const command = `def helper(): return 1
def main() -> int:
    print(helper())
    return 0
if __name__ == "__main__": raise SystemExit(main())`;
  const inventory = `import tempfile
import subprocess
from pathlib import Path
with tempfile.TemporaryDirectory(prefix="checks-") as temporary:
    directory = Path(temporary)
    source = directory / "source"
    module_names = {p.stem for p in (source / "scripts").glob("*.py")}
subprocess.run(["git","ls-files","-z","--cached","--others","--exclude-standard","--","*.rs","*.proto","scripts/*.py"],check=True)
`;
  const scan = (text, extra = []) => {
    const files = new Map([["check.py", command], ["tools.py", text], ...extra]);
    return pythonScopes({ trackedFiles: new Set(files.keys()), readText: path => files.get(path) },
      new Set(), new Set(["check.py"])).scopes.get("check.py").implementation;
  };
  assert.deepEqual([...scan(inventory)], [1, 2]);
  for (const text of [
    inventory.replace("Path(temporary)", "Path('.')"), inventory.replace("p.stem", "load(p)"),
    inventory.replace("temporary:", "temporary:\n    temporary = foreign"),
    inventory.replace("prefix=", "dir="), inventory.replace("source /", "other /"),
    inventory.replace("ls-files", "show"), inventory.replace("check=True", "shell=True"),
    inventory + "subprocess.run = invoke", inventory + "other('*.py')", inventory + "from tools import *",
    inventory + "__import__(name)", inventory + "importlib.import_module(name)", inventory + "load('check.py')",
    inventory + "from check import helper", inventory + "import check",
  ]) assert.equal(scan(text).size, 0, text);
  for (const shadow of ["pathlib.py", "tempfile/__init__.py", "subprocess.py"]) {
    assert.equal(scan(inventory, [[shadow, "pass"]]).size, 0);
  }
});

const argvCheck = `import sys

def verify(argument):
    return bool(argument)

def main(arguments: list[str]) -> int:
    if not verify(arguments):
        return 64
    return 0

if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
`;

test("an interpreter argument vector belongs to a closed command with explicit status returns", () => {
  assert.deepEqual(findings(tool, argvCheck), []);
  for (const invalid of [
    argvCheck.replace("import sys", "import other as sys"),
    argvCheck.replace("sys.argv", "['input']"),
    argvCheck.replace("sys.argv", "sys.argv[1:]"),
    argvCheck.replace("list[str]", "list[bytes]"),
    argvCheck.replace("return 64", "return arguments"),
    argvCheck.replace("return 0", "return 256"),
    argvCheck.replace("import sys", "import sys\nsys.argv = []"),
    argvCheck.replace("import sys", "import sys\nlist = custom"),
    argvCheck.replace("if not verify", "arguments = []\n    if not verify"),
  ]) requireApi(tool, invalid);
  for (const path of ["sys.py", "scripts/__init__.py", "pyproject.toml"]) {
    requireApi(tool, argvCheck, [[path, ""]]);
  }
  requireApi(tool, argvCheck, [["consumer.py", "from scripts.check import verify"]]);
  const codec = argvCheck.replace("import sys", "import sys, json").replace("bool(argument)", "json.loads(argument)");
  assert.ok(findings(tool, codec).some(m => m.includes("codec")));
});

test("disabling bytecode before the entry guard does not authorize unrelated interpreter changes", () => {
  const check = 'import sys\nsys.dont_write_bytecode = True\n' +
    processMain.replace("    main()", "    sys.dont_write_bytecode = True\n    try:\n        main()\n    except ValueError:\n        sys.exit(1)");
  assert.deepEqual(findings(tool, check), []);
  requireApi(tool, check.replace("sys.dont_write_bytecode = True", "sys.exit = other"));
  requireApi(tool, check.replaceAll("bytecode = True", "bytecode = False"));
  requireApi(tool, check.replace("import sys", "import other as sys"));
});

const signals = `import signal

def inspect_once():
    pass

def main() -> int:
    state = State()
    def cancel(signum, frame):
        state.stopped = True
    signal.signal(signal.SIGTERM, cancel)
    signal.signal(signal.SIGINT, cancel)
    while not state.stopped:
        inspect_once()
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
`;

test("process signal registrations must drive the same cancellation loop", () => {
  assert.ok(!findings(tool, signals).some(m => m.includes(":3 ")));
  for (const invalid of [
    signals.replace("SIGINT", "SIGTERM"),
    signals.replace("state.stopped:", "other.stopped:"),
    signals.replace("signum", "state"),
    signals.replace("import signal", "import other as signal"),
    signals.replace("SIGINT, cancel", "SIGINT, other"),
    signals.replace("return 0", "return state"),
    signals.replace("signal.signal(signal.SIGTERM", "cancel = other\n    signal.signal(signal.SIGTERM"),
  ]) assert.ok(findings(tool, invalid).some(m => m.includes(":3 ")), invalid);
  requireApi(tool, signals, [["signal.py", ""]]);
});

test("only a test-owned mock and directly called fixture helpers prove an isolated command consumer", () => {
  const path = "scripts/test_check.py";
  const tests = `import unittest
from unittest.mock import patch
import check

def sample():
    return value()

def value():
    return "x"

class Cases(unittest.TestCase):
    def test_result(self):
        with patch.object(check, "verify") as seen:
            check.verify(sample())
            seen.assert_called_once()
`;
  assert.deepEqual(findings(tool, argvCheck, [[path, tests]]), []);
  for (const invalid of [
    tests.replace("unittest.mock", "local"),
    tests.replace("seen.assert", "unknown.assert"),
    tests.replace("seen.assert", "seen = other\n            seen.assert"),
    tests.replace("return value()", "return value"),
    tests.replace("return value()", "return sample()"),
  ]) requireApi(tool, argvCheck, [[path, invalid]]);
  requireApi(tool, argvCheck, [[path, tests], ["api.py", "import test_check"]]);
});
