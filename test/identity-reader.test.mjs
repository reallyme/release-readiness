// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { readerProgram } from "../scripts/sdk-test-programs.mjs";
import { pythonScopes } from "../scripts/protobuf-package-surface.mjs";

const file = "scripts/conformance/run_mdoc_reader_tests.py";
const loopback = "crates/mdoc/tests/support/test_native_reader_loopback.rs";
const call = "json.dumps(str(reader / 'crates' / crate))";
const driver = String.raw`import json
def prepare_test(identity, reader):
    patches = identity / "reader-patches.toml"
    patches.write_text(
        "[patch.crates-io]\n" + "".join(
            f"{package} = {{ path = {json.dumps(str(reader / 'crates' / crate))} }}\n"
            for package, crate in READER_PATCHES.items()
        ), encoding="utf-8")
    crate = identity / "crates/mdoc"
    return patches
`;

// Exercise the isolated worker protocol without turning a test fixture into a
// registered launcher. The public route below must deny this same input.
function positions(source, extra = [], options = [false, true]) {
  const files = [[file, source], ...extra];
  const input = JSON.stringify([files, false, [], [], [], [], [], false, ...options]);
  const evidence = JSON.parse(execFileSync("python3", ["-I", "-S", "-B", "scripts/protobuf-python.py"],
    { input, encoding: "utf8" }));
  assert.ok(Array.isArray(evidence));
  return evidence[0][2];
}

test("a verified bound launcher only contributes its Cargo path quote", () => {
  assert.deepEqual(positions(driver), [driver.indexOf("dumps")]);
  for (const options of [[], [true], [false, false], [1, true], [true, 1], [true, true, true]]) {
    assert.deepEqual(positions(driver, [], options), []);
  }
  const files = new Map([[file, driver], [loopback, ""]]);
  const read = path => files.get(path);
  assert.equal(readerProgram(new Set([file]), read), false);
  assert.equal(readerProgram(new Set([loopback]), read), false);
  assert.equal(readerProgram(new Set(files.keys()), read), false);
  const analysis = pythonScopes({ trackedFiles: new Set(files.keys()), readText: read }, new Set(), new Set());
  assert.equal(analysis.failure, undefined);
  assert.equal(analysis.scopes.get(file).quotes.size, 0);
});

test("reject changed f-string roles, alternate output, extra statements and binding capture", () => {
  for (const [before, after] of [
    [call, "json.loads(str(reader))"], [call, "json.dumps(READER_PATCHES)"],
    [call, call + "!r"], [call, call + ":{json.dumps(crate)}"],
    [call, "json.dumps(str(reader / crate))"], [call, "json.dumps(str(reader / 'crates' / crate), indent=2)"],
    ["READER_PATCHES.items()", "other.items()"], ["patches.write_text", "output.write_text"],
    ["reader-patches.toml", "report.json"], ["import json", "import json as other"],
    ["patches.write_text", "encode = json.dumps\n    patches.write_text"],
    ["patches.write_text", "json.dumps = encode\n    patches.write_text"],
    ["patches.write_text", "json = service\n    patches.write_text"],
    ["patches.write_text", "publish(patches)\n    patches.write_text"],
    ["    crate =", "    emit(patches)\n    crate ="], ["    crate =", "    #    crate = identity\n    crate ="],
    ["    patches =", "    #    patches = identity\n    patches ="],
  ]) {
    const input = driver.replace(before, after);
    assert.notEqual(input, driver);
    assert.deepEqual(positions(input), [], after);
  }
});

test("direct, indirect and ambiguous Python consumers invalidate the reader quote", () => {
  for (const other of [
    "from scripts.conformance.run_mdoc_reader_tests import prepare_test as execute",
    "from scripts.conformance import run_mdoc_reader_tests as copy",
    "import scripts.conformance.run_mdoc_reader_tests as runner",
    "from scripts.conformance import *", "__import__('scripts.conformance.run_mdoc_reader_tests')",
    "importlib.import_module(dynamic)", "runpy.run_path('scripts/conformance/run_mdoc_reader_tests.py')",
  ]) assert.deepEqual(positions(driver, [["other.py", other]]), [], other);
});

test("only isolated CLI calls qualify inside the separately packaged SDK", () => {
  const command = `import argparse
from pathlib import Path
import subprocess
import sys
import tempfile

def prepare(stage):
    return stage / "Cargo.lock"

def main() -> int:
    argparse.ArgumentParser().parse_args()
    with tempfile.TemporaryDirectory(prefix="test-") as directory:
        stage = Path(directory)
        prepare(stage)
        subprocess.run(["cargo", "update", "--offline", "--workspace"], cwd=stage, check=True)
        subprocess.run(["cargo", "test"], cwd=stage, check=True)
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
`;
  const path = "scripts/conformance/exercise.py";
  const files = new Map([[path, command], ["packages/python/pyproject.toml", "[project]"]]);
  // A package configuration on its own provides no installation proof.
  const { scopes } = pythonScopes({ trackedFiles: new Set(files.keys()), readText: f => files.get(f) }, new Set(), new Set());
  assert.equal(scopes.get(path).implementation.size, 0);

  const checks = String.raw`
import ast, json, runpy, sys
from pathlib import PurePosixPath
worker = runpy.run_path("scripts/protobuf-python.py")
from protobuf_python_cargo import temporary_runners
filename, code = json.load(sys.stdin)
def roles(source, other="", name=filename):
    path = PurePosixPath(name)
    tree = ast.parse(source)
    modules = {path: tree}
    if other:
        modules[PurePosixPath("app.py")] = ast.parse(other)
    users = worker["dependents"](modules)
    options = worker["references"], worker["exposes_names"]
    roots = worker["command_roots"](modules, (), worker["entry"], *options)
    private, _ = worker["command_scope"](modules, roots, users, {p: set() for p in modules}, *options)
    return temporary_runners(modules, roots, users, private).get(path, set())

assert roles(code) == {7, 10}
assert not roles(code, name="packages/python/exercise.py")
for importer in ["from scripts.conformance.exercise import prepare", "import exercise as cli",
                 "__import__(dynamic)", "importlib.import_module('exercise')"]:
    assert not roles(code, importer)
for old, new in [
    ("def prepare", "@register\ndef prepare"),
    ("def main", "publish = prepare\ndef main"),
    ("def main", "__all__ = ['prepare']\ndef main"),
    ("def main", "prepare = alias\ndef main"),
    ("def main", "danger = globals()\ndef main"),
    ("def main", "subprocess.run = other\ndef main"),
    ("def main", "Path = factory\ndef main"),
    ("def main", "def main_copy(prepare): pass\ndef main"),
    ("        prepare(stage)", "        submit(prepare)"),
    ("        prepare(stage)", "        def callback(): prepare(stage)"),
    ("        prepare(stage)", "        stage = other\n        prepare(stage)"),
    ("TemporaryDirectory", "nullcontext"), ("update", "build"), ("--offline", "--other"),
    ('"test"', '"build"'), ("check=True", "check=False"), ("check=True", "check=True, shell=True"),
    ("raise SystemExit(main())", "publish(main)"), ("return 0", "return stage"),
]:
    assert old in code and not roles(code.replace(old, new)), (old, new)
`;
  execFileSync("python3", ["-I", "-S", "-B", "-c", checks], {
    cwd: new URL("../", import.meta.url), input: JSON.stringify([path, command]), timeout: 10_000,
  });
});
