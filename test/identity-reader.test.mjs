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
