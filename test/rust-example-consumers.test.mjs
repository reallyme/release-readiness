// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { entryCalls, executableHelpers, executableInventory, privateBinary, reviewedExamples, separateInputs } from "../scripts/rust-example-consumers.mjs";

const dir = "examples/quickstart/rust";
const main = dir + "/src/main.rs";
const modulePath = dir + "/src/tasks.rs";
const program = "mod tasks; fn main() { let answer = tasks::read(data)?; }";
const body = "pub fn read<T>(input: T) -> Result<T, Reason> { Ok(input) }";
const manifest = { package: { publish: false }, workspace: {} };

function fixture({ parent = main, contents = body, extra = [], helpers = [], cargo = manifest } = {}) {
  const files = new Map([[main, program], [modulePath, contents], [dir + "/Cargo.lock", "version = 4"], ...extra]);
  const sources = {
    trackedFiles: new Set(files.keys()), readText: file => files.get(file),
    cargo: () => new Map([[dir, cargo]]),
  };
  const graph = {
    inclusions: new Map([[main, [{ parent: "", test: false }]],
      [modulePath, [{ parent, module: "tasks" }, ...helpers]]]),
    tests: new Set(), reachable: new Set([main, modulePath]), shared: new Set(),
  };
  return [sources, graph];
}

test("a reviewed example needs one closed executable without build or library targets", () => {
  assert.equal(privateBinary(...fixture()), true);
  for (const key of ["build", "links", "autobins", "autolib", "publish"]) {
    const cargo = { ...manifest, package: { publish: false, [key]: true } };
    assert.equal(privateBinary(...fixture({ cargo })), false);
  }
  for (const key of ["bin", "lib", "test", "features", "example", "bench"]) {
    assert.equal(privateBinary(...fixture({ cargo: { ...manifest, [key]: {} } })), false);
  }
  for (const file of ["src/lib.rs", "src/bin/extra.rs", "build.rs", "src/inner/Cargo.toml"]) {
    assert.equal(privateBinary(...fixture({ extra: [[dir + "/" + file, ""]] })), false);
  }
  const [sources, graph] = fixture();
  assert.equal(privateBinary(sources, { ...graph, unverified: { line: 1 } }), false);
  graph.inclusions.get(main).push({ parent: "src/lib.rs" });
  assert.equal(privateBinary(sources, graph), false);
});

test("entry calls exclude macros, shadow entry points, callbacks and inactive branches", () => {
  assert.equal(entryCalls(program).get("tasks::read"), 1);
  assert.equal(entryCalls("use tasks::{read, write}; fn main() { let a = read(x)?; }").get("tasks::read"), 1);
  assert.equal(entryCalls("use tasks::read as f; fn main() { let a = f(x)?; }").get("tasks::read"), 1);
  for (const code of [
    program.replace("let", "use other as tasks; let"),
    program.replace("let", "mod tasks {} let"),
    program.replace("let", "#[cfg(test)] let"),
    "use tasks::read as f; fn main() { let (f, g) = h(); let a = f(x)?; }",
    "use tasks::{read as f}; fn main() { let a = readasf(x)?; }",
    program + program, "#[cfg(test)] " + program.slice(program.indexOf("fn main")),
    program.replace("= tasks", "= other"), program.replace("read(data)?", "read"),
    program.replace("= tasks", "= || tasks"), program.replace("tasks::read(data)", "f(tasks::read(data))"),
    program.replace("let", "if false { let") + "}", program.replace("let", "log!({ let") + "); }",
    program.replace("let", "fn callback() { let") + "}",
  ]) assert.ok(!entryCalls(code)?.has("tasks::read"), code);
});

test("a call cannot transfer to a sibling, attributed function or library inclusion", () => {
  const clean = executableHelpers(...fixture({ contents: body + " pub fn other() {}" }));
  assert.deepEqual(clean.records, [[modulePath, "read", 1, 1]]);
  assert.deepEqual(clean.sites.get(modulePath), new Set([0]));
  for (const change of [
    { parent: "lib.rs" }, { helpers: [{ parent: "lib.rs" }] },
    { contents: "pub struct Read;" }, { contents: "impl Item { pub fn read() {} }" },
    { contents: "pub unsafe fn read() {}" }, { contents: "#[no_mangle] " + body },
    { contents: 'pub extern "C" fn read() {}' }, { contents: body + body },
  ]) assert.equal(executableHelpers(...fixture(change))?.sites.size, 0);
  const actual = executableInventory("source", "lock", clean.records);
  for (const args of [["source", "lock", []], ["drift", "lock", clean.records], ["source", "stale", clean.records],
    ["source", "lock", [[modulePath, "read", 1, 2]]]]) assert.notEqual(executableInventory(...args), actual);
  const inspected = new Map();
  reviewedExamples(...fixture(), inspected, new Map(), new Map());
  assert.equal(inspected.size, 0);
});

test("only detached components with no route into the executable can be independent", () => {
  const external = "support/copy.rs", linked = "support/local.rs";
  const info = path => ({ crateRoot: path, detached: true });
  const unknown = new Map([[external, info(external)], [linked, info(linked)]]);
  const [sources, graph] = fixture();
  graph.inclusions.set(external, []);
  graph.inclusions.set(linked, [{ parent: external }]);
  assert.equal(separateInputs(graph, unknown), true);
  const result = new Map();
  reviewedExamples(sources, graph, result, unknown, new Map());
  assert.equal(result.size, 0);
  assert.equal(unknown.size, 2);
  for (const stale of [undefined, {}, { crateRoot: external }, info(linked),
    { ...info(external), unresolved: "include" }, { ...info(external), detached: false }]) {
    assert.equal(separateInputs(graph, new Map([...unknown, [external, stale]])), false);
  }
  for (const path of [main, modulePath, "src/missing.rs"]) {
    assert.equal(separateInputs(graph, new Map([...unknown, [path, info(path)]])), false);
  }
  assert.equal(separateInputs(graph, new Map([[external, info(external)]])), false);
  assert.equal(separateInputs({ ...graph, unverified: { line: 1 } }, unknown), false);
  for (const key of ["reachable", "tests"]) {
    assert.equal(separateInputs({ ...graph, [key]: new Set([linked]) }, unknown), false);
  }
  const outside = "other/tests/driver.rs";
  graph.inclusions.set(outside, []);
  const incoming = graph.inclusions.get(external);
  for (const parent of ["", main, modulePath, outside]) {
    for (const test of [true, false]) {
      incoming.push({ parent, test, relocated: true });
      assert.equal(separateInputs(graph, unknown), false);
      incoming.pop();
    }
  }
  graph.tests.add(outside);
  incoming.push({ parent: outside, test: false, relocated: true });
  assert.equal(separateInputs(graph, unknown), true);
  for (const key of ["reachable", "shared"]) {
    assert.equal(separateInputs({ ...graph, [key]: new Set([outside]) }, unknown), false);
  }
  graph.inclusions.get(modulePath).push({ parent: linked });
  assert.equal(separateInputs(graph, unknown), false);
});
