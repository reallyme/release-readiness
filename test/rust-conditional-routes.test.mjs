// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";
import { rustSourceGraph } from "../scripts/rust-targets.mjs";
import { tokenize } from "../scripts/protobuf-lex.mjs";
import { unsupportedInput } from "../scripts/rust-configuration.mjs";
import { testIndices } from "../scripts/rust-visibility.mjs";

function inspect(source, routes = []) {
  const tokens = tokenize(source, "rs", () => assert.fail("invalid Rust fixture"));
  const features = new Set();
  const targets = { wasm: false };
  const guards = testIndices(tokens, "src/lib.rs", new Set(), new Set(routes));
  const failure = unsupportedInput(tokens, features, "src/lib.rs", new Set(), guards, targets);
  return { failure, features: [...features], wasm: targets.wasm };
}

test("ordinary Kani modules still require a unique private proof route", () => {
  const guard = "#[cfg(kani)] mod proof_tests;";
  const flat = "src/proof_tests.rs";
  const nested = "src/proof_tests/mod.rs";
  for (const path of [flat, nested]) assert.equal(inspect(guard, [path]).failure, undefined);
  for (const paths of [[], [nested, flat], ["src/unrelated.rs"]]) assert.ok(inspect(guard, paths).failure);
  for (const altered of [
    guard.replace("kani", "not(kani)"), guard.replace("mod ", "pub mod "),
    guard.replace("mod ", "pub(crate) mod "), guard.replace("kani", "any(kani, unix)"),
    "wrap! { " + guard + " }", "#[path=\"other.rs\"] " + guard,
  ]) assert.ok(inspect(altered, [flat]).failure, altered);
});

test("an arbitrary proof derive on an internal enum leaves its feature guards visible", () => {
  const item = '#[derive(Clone, Copy)] #[cfg_attr(kani, derive(kani::Arbitrary))] pub(super) enum Role { #[cfg(feature="wire")] Key }';
  assert.deepEqual(inspect(item), { failure: undefined, features: ["wire"], wasm: false });
  for (const value of [
    item.replace("super", "crate"), item.replace("kani::Arbitrary", "other::Arbitrary"),
    item.replace("Arbitrary", "Arbitrary, Serialize"), item.replace("enum", "struct"),
    item.replace("feature", "target_os"),
  ]) assert.ok(inspect(value).failure, value);
});

test("a conjunctive proof route preserves Cargo feature verification and requires exclusive ownership", () => {
  const source = '#[cfg(all(kani, feature="jose"))] #[path="checks.rs"] mod proofs;';
  const routes = ["src/checks.rs"];
  assert.deepEqual(inspect(source, routes), { failure: undefined, features: ["jose"], wasm: false });
  assert.ok(inspect(source).failure);
  const sharedProof = source.replace("mod proofs", "pub(crate) mod proofs");
  assert.deepEqual(inspect(sharedProof, routes), inspect(source, routes));
  assert.ok(inspect(sharedProof).failure);
  for (const altered of [
    source.replace("all", "any"),
    source.replace("kani", "not(kani)"),
    source.replace("feature", "target_os"),
    source.replace("mod proofs", "pub mod proofs"),
    source.replace("jose", "../bad"),
    source.replace('checks.rs', 'other.rs'),
    'capture! { ' + source + ' }',
  ]) assert.ok(inspect(altered, routes).failure, altered);
});

test("Kani comparison derives cannot authorize a public type, another derive or an unchecked body", () => {
  const item = "#[cfg_attr(kani, derive(Debug, PartialEq, Eq))] enum Choice { A }";
  assert.equal(inspect(item).failure, undefined);
  for (const altered of [
    item.replace("enum", "pub enum"),
    item.replace("Debug", "Serialize"),
    item.replace("kani", "other"),
    item.replace("A }", "#[cfg(other)] A }"),
    item.replace("A }", 'A = include!(env!("OUT_DIR")) }'),
    "tokens! { " + item + " }",
  ]) assert.ok(inspect(altered).failure, altered);
});

test("proof input generation leaves public Wallet enums and their variants in scope", () => {
  const item = "#[cfg_attr(kani, derive(kani::Arbitrary))] #[derive(Debug, Clone, Copy, PartialEq, Eq, Zeroize)] " +
    'pub enum State { #[cfg(feature="ready")] Ready, Waiting }';
  const expected = { failure: undefined, features: ["ready"], wasm: false };
  assert.deepEqual(inspect(item), expected);
  assert.deepEqual(inspect(item.replace(", Zeroize", "")), expected);
  for (const altered of [
    item.replace("kani::Arbitrary", "other::Arbitrary"),
    item.replace("kani::Arbitrary", "kani::Arbitrary, Serialize"),
    item.replace("kani,", "not(kani),"),
    item.replace("pub enum", "pub struct"),
    item.replace('feature="ready"', 'target_os="other"'),
    "capture! { " + item + " }",
  ]) assert.ok(inspect(altered).failure, altered);
});

test("reversed and negated Wasm predicates still require compiler evidence for both targets", () => {
  const target = 'target_arch = "wasm32"';
  const attr = 'feature = "test-harness"';
  const check = condition => inspect("#[cfg(" + condition + ")] pub mod service;");
  const expected = { failure: undefined, features: ["test-harness"], wasm: true };
  assert.deepEqual(check(`all(${target}, ${attr})`), expected);
  assert.deepEqual(check(`all(not(${target}), ${attr})`), expected);
  assert.deepEqual(check(`not(${target})`), { ...expected, features: [] });
  assert.ok(check(`any(${target}, ${attr})`).failure);
  assert.ok(check(`all(not(${target}), ${attr}, not(target_os="none"))`).failure);
  assert.ok(check(`all(${target}, feature="../bad")`).failure);
  assert.ok(check('not(target_arch="wasm64")').failure);
});

test("a native-only target predicate schedules both target checks and keeps the feature", () => {
  const item = '#[cfg(all(feature = "native", not(target_arch = "wasm32")))] pub use sdk::native;';
  assert.deepEqual(inspect(item), { failure: undefined, features: ["native"], wasm: true });
  const family = item.replace('"native"', '"native-transport"').replace('target_arch = "wasm32"', 'target_family = "wasm"');
  assert.deepEqual(inspect(family), { failure: undefined, features: ["native-transport"], wasm: true });
  assert.ok(inspect(family.replace("target_family", "target_os")).failure);
  assert.ok(inspect(item.replace("wasm32", "arm")).failure);
  assert.ok(inspect(item.replace("all", "any")).failure);
});

test("src/build.rs is a module unless another Cargo target also selects it", () => {
  const root = "crates/profiles";
  const file = root + "/src/build.rs";
  function graph(pkg = {}, extra = [], second = "") {
    const sources = new Map([
      [root + "/Cargo.toml", ""], [root + "/src/lib.rs", "pub mod build;" + second],
      [file, "pub fn policy() {}"], [root + "/build.rs", "fn main() {}"], ...extra,
    ]);
    return rustSourceGraph({
      trackedFiles: new Set(sources.keys()), readText: name => sources.get(name),
      cargo: () => new Map([[root, { package: pkg }]]),
    }, () => assert.fail("invalid fixture"));
  }
  const normal = graph();
  assert.equal(normal.shared.has(file), false);
  assert.equal(normal.reachable.has(file), true);
  assert.equal(normal.reachable.has(root + "/build.rs"), true);
  assert.equal(graph({ build: "src/build.rs" }).shared.has(file), true);
  assert.equal(graph({}, [[root + "/src/Cargo.toml", ""]]).shared.has(file), true);
  assert.equal(graph({}, [], ' #[path="build.rs"] mod duplicate;').shared.has(file), true);
});

test("a literal crate include resolves unguarded sibling modules in either file order", () => {
  const root = '#[cfg(all(feature="sdk", any(feature="native", feature="wasm")))] include!("api.rs");';
  const paths = ["src/alpha.rs", "src/beta/mod.rs"];
  function inspectRoutes(entry, body, reverse = false, extra = []) {
    const files = new Map([
      ["Cargo.toml", ""], ["src/lib.rs", entry], ["src/api.rs", body],
      ...paths.map(path => [path, "pub fn call() {}"]), ...extra,
    ]);
    const keys = [...files.keys()];
    return rustSourceGraph({
      trackedFiles: new Set(reverse ? keys.reverse() : keys), readText: name => files.get(name),
      cargo: () => new Map([[".", { package: {} }]]),
    }, () => assert.fail("invalid source fixture"));
  }
  const body = "mod alpha; mod beta; pub use alpha::call;";
  const exposed = 'pub mod alpha; #[cfg(feature = "jose")] pub mod beta;';
  for (const reverse of [true, false]) {
    const graph = inspectRoutes(root, body, reverse);
    const included = inspectRoutes(root, exposed, reverse);
    for (const path of paths) {
      assert.ok(included.reachable.has(path));
      assert.ok(!included.tests.has(path));
      assert.deepEqual(included.inclusions.get(path), [{ parent: "src/api.rs", test: false }]);
      assert.ok(inspectRoutes(root + root, exposed, reverse).shared.has(path));
      assert.ok(graph.reachable.has(path));
      assert.ok(!graph.shared.has(path));
      assert.ok(!graph.tests.has(path));
      assert.deepEqual(graph.inclusions.get(path), [{ parent: "src/api.rs", test: false }]);
      assert.ok(inspectRoutes(root + root, body, reverse).shared.has(path));
    }
  }
  for (const [entry, source] of [
    ["mod api;", body], ["tokens!(" + root + ");", body],
    ['mod tests { include!("api.rs"); }', body],
    [root, "#[cfg(test)] mod alpha;"], [root, '#[path="elsewhere.rs"] mod alpha;'],
    [root, "#[cfg(test)] pub mod alpha;"], [root, '#[path="elsewhere.rs"] pub mod alpha;'],
    [root, "mod nested { mod alpha; }"], [root, "tokens! { mod alpha; }"],
    [root, "mod alpha; #![cfg(test)] mod beta;"],
  ]) {
    const graph = inspectRoutes(entry, source);
    assert.ok(!graph.reachable.has(paths[0]), entry + source);
    assert.ok(!graph.tests.has(paths[0]));
  }
  const conflict = inspectRoutes(root, body, false, [["src/alpha/mod.rs", ""]]);
  assert.ok(!conflict.reachable.has(paths[0]));
  const onlyTest = inspectRoutes("", body, false, [["tests/check.rs", 'include!("../src/api.rs");']]);
  assert.ok(onlyTest.tests.has("src/api.rs"));
  assert.ok(!onlyTest.tests.has(paths[0]));
});

test("a literal path module resolves test siblings only through verified parents", () => {
  const file = "tests/support/fixtures.rs";
  const sibling = "tests/support/reader.rs";
  const nested = "tests/support/parser/mod.rs";
  const shadow = "tests/support/fixtures/reader.rs";
  const entry = '#[path = "support/fixtures.rs"] mod fixtures;';
  const body = "#![allow(dead_code)] mod reader; mod parser;";
  function inspectPaths({ reverse = false, source = body, library = "", extra = [], testRoot = entry } = {}) {
    const files = new Map([
      ["Cargo.toml", ""], ["src/lib.rs", library], ["tests/a.rs", testRoot], ["tests/b.rs", testRoot],
      [file, source], [sibling, ""], [nested, ""], [shadow, ""], ...extra,
    ]);
    const paths = [...files.keys()];
    return rustSourceGraph({
      trackedFiles: new Set(reverse ? paths.reverse() : paths), readText: path => files.get(path),
      cargo: () => new Map([[".", { package: {} }]]),
    }, () => assert.fail("unexpected route diagnostic"));
  }
  for (const reverse of [true, false]) {
    const only = inspectPaths({ reverse });
    assert(only.tests.has(file) && only.tests.has(sibling) && only.tests.has(nested));
    assert(!only.tests.has(shadow));
    const shared = inspectPaths({ reverse, library: '#[path = "../tests/support/reader.rs"] mod reader;' });
    assert(shared.reachable.has(sibling) && !shared.tests.has(sibling));
    assert(shared.tests.has(nested));
    const parent = inspectPaths({ reverse, library: '#[path = "../tests/support/fixtures.rs"] mod fixtures;' });
    assert(parent.reachable.has(sibling) && !parent.tests.has(sibling));
    assert(parent.reachable.has(nested) && !parent.tests.has(nested));
    for (const library of [
      '#[path = "../tests/support/shared.rs"] mod shared;',
      '#[cfg_attr(unix, path = "../tests/support/shared.rs")] mod shared;',
    ]) {
      const mixed = inspectPaths({ reverse, library, extra: [
        ["tests/support/shared.rs", '#[cfg(feature = "live")] pub(crate) mod reader;'],
      ] });
      assert(!mixed.tests.has(sibling));
      for (const source of ['#[cfg(test)] mod reader;', '#[path = "alternate.rs"] mod reader;']) {
        const distinct = inspectPaths({ reverse, library, extra: [
          ["tests/support/shared.rs", source], ["tests/support/alternate.rs", ""],
        ] });
        assert(distinct.tests.has(sibling));
      }
    }
  }
  for (const options of [
    { source: "tokens! { mod reader; }" }, { source: "mod inner { mod reader; }" },
    { source: "#[cfg(test)] mod reader;" }, { source: "mod reader; #![cfg(test)] mod parser;" },
    { testRoot: '#[cfg_attr(test, path = "support/fixtures.rs")] mod fixtures;' },
    { extra: [["tests/support/reader/mod.rs", ""]] },
  ]) assert(!inspectPaths(options).tests.has(sibling));
});

test("verified generated includes keep sibling routes across bounded token batches", () => {
  const file = "src/generated.rs";
  const inspect = (source, verified) => {
    const files = new Map([
      ["src/lib.rs", 'include!("generated.rs");'], ["src/first.rs", ""], ["src/last.rs", ""], [file, source],
    ]);
    const issues = [];
    const graph = rustSourceGraph({
      trackedFiles: new Set(files.keys()), generated: new Set(verified ? [file] : []),
      readText: path => files.get(path), cargo: () => new Map(),
    }, (path, reason) => issues.push([path, reason]));
    return { issues, graph };
  };
  const source = "mod first;" + "const _: () = ();\n".repeat(60_000) + "mod last;";
  const { issues, graph } = inspect(source, true);
  assert.deepEqual(issues, []);
  for (const path of ["src/first.rs", "src/last.rs"]) {
    assert(graph.reachable.has(path));
    assert.equal(graph.inclusions.get(path).length, 1);
  }
  for (const result of [
    inspect(source, false),
    inspect(source + "fn huge() {" + ";".repeat(500_001) + "}", true),
  ]) {
    assert(result.issues.some(([path, reason]) => path === file && reason === "source token limit exceeded"));
    assert(!result.graph.reachable.has("src/first.rs"));
  }
});

test("test-only Rust modules follow Cargo targets, guarded edges and their helpers, including adapters", () => {
  const cargo = '[package]\nname = "demo"\nversion = "1.0.0"\n';
  const child = "pub fn check() { assert_eq!(serde_json::to_string(&1), Ok(String::new())); }";
  function scan(root, manifest = cargo, extra = [], nestedPath = "src/adapters/nested.rs") {
    const files = new Map([
      ["contract.proto", "message Transfer {}"], ["Cargo.toml", manifest],
      ["src/lib.rs", root], ["src/adapters/tests.rs", "mod nested;"],
      [nestedPath, child], ["tests/api.rs", child], ...extra,
    ]);
    const messages = [];
    assertProtobufSources({
      trackedFiles: new Set(files.keys()), readText: path => files.get(path),
      fail: message => messages.push(message),
    });
    return messages;
  }
  const guarded = '#[cfg(test)] #[path = "adapters/tests.rs"] mod cases;';
  assert.deepEqual(scan(guarded), []);
  // A path attribute resolves children beside tests.rs. An ordinary
  // module resolves them inside tests/ instead.
  const ordinary = "#[cfg(test)] mod adapters { mod tests; }";
  const stem = "src/adapters/tests/nested.rs";
  assert.deepEqual(scan(ordinary, cargo, [], stem), []);
  assert.match(scan(ordinary).join(), /nested\.rs.*handwritten JSON/u);
  assert.match(scan(guarded, cargo, [], stem).join(), /nested\.rs.*handwritten JSON/u);
  const harness = 'include!(concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/api.rs"));';
  assert.deepEqual(scan(guarded, cargo, [["tests/harness.rs", harness]]), []);
  assert.deepEqual(scan(guarded + harness), []);
  const mixed = guarded + harness.replace("/fixtures/api.rs", "/src/adapters/nested.rs");
  assert.match(scan(mixed).join(), /nested\.rs.*handwritten JSON/u);
  // A single malformed input blocks verification without attributing
  // unrelated diagnostics to confirmed test targets.
  const errors = scan(guarded, cargo, [["other/src/lib.rs", "mod invalid; /*"]]);
  assert.ok(errors.length);
  assert.ok(errors.every(error => error.includes("other/src/lib.rs")), errors.join("\n"));
  for (const source of [
    guarded.replace("cfg(test)", 'cfg(any(test, feature = "live"))'),
    guarded.replace("#[cfg(test)]", ""), guarded + ' include!("adapters/nested.rs");',
    guarded + ' #[path = "adapters/nested.rs"] pub mod prod;',
    guarded + ' #[cfg_attr(feature = "live", path = "adapters/nested.rs")] mod prod;',
    guarded + " mod adapters { mod nested; }",
    guarded + ' include!(concat!("adapters/", "nested.rs"));',
    "// " + guarded,
  ]) assert.match(scan(source).join(), /nested\.rs.*handwritten JSON/u);
  assert.match(scan(guarded, cargo + 'autotests = false\n').join(), /api\.rs.*handwritten JSON/u);
  assert.deepEqual(scan(guarded, cargo + 'autotests = false\n[[test]]\nname = "api"\n'), []);
  assert.deepEqual(scan(guarded + '\ninclude!(concat!(env!("OUT_DIR"), "/generated.rs"));'), []);
  const testInclude = '#[cfg(test)] mod tools { include!(env!("HARNESS")); }';
  assert.deepEqual(scan(guarded + testInclude), []);
  for (const input of [
    "wrapper!{" + testInclude + "}", "wrapper!{" + guarded + "}",
    guarded + ' #[path="adapters/\\x6eested.rs"] pub mod other;',
    guarded + ' #[cfg_attr(unix, path="adapters/\\x6eested.rs")] mod other;',
  ]) assert.match(scan(input).join(), /nested\.rs.*handwritten JSON/u);
  assert.match(scan(guarded + '\ninclude!(concat!(env!("OUT_DIR"), "/../tests/api.rs"));').join(), /api\.rs.*handwritten JSON/u);
  assert.match(scan(guarded, cargo + '[[bin]]\nname="prod"\npath="tests/api.rs"').join(), /api\.rs.*handwritten JSON/u);
  assert.match(scan(guarded, cargo, [["src/orphan_tests.rs", child]]).join(), /orphan_tests\.rs.*handwritten JSON/u);
});

test("native feature groups require both targets and retain all feature names", () => {
  const native = 'not(target_arch="wasm32")';
  const group = 'any(feature="tenant-read",feature="verifier-read",feature="issuer-sqlite")';
  const checkGroup = predicate => {
    const { failure, features, wasm } = inspect(`#[cfg(${predicate})] pub(super) fn bearer() {}`);
    return { names: features.sort(), wasm, reason: failure };
  };
  assert.deepEqual(checkGroup(`all(feature="tenant-read",${native})`), {
    names: ["tenant-read"], wasm: true, reason: undefined,
  });
  assert.deepEqual(checkGroup(`all(test,${native},feature="a",feature="b")`), {
    names: ["a", "b"], wasm: true, reason: undefined,
  });
  assert.deepEqual(checkGroup(`all(${native},feature="a",feature="b",feature="c")`), {
    names: ["a", "b", "c"], wasm: true, reason: undefined,
  });
  for (const clause of [`all(${native},${group})`, `all(${group},${native})`]) {
    assert.deepEqual(checkGroup(clause), {
      names: ["issuer-sqlite", "tenant-read", "verifier-read"], wasm: true, reason: undefined,
    });
  }
  for (const clause of [
    `all(${native},feature="a",unix)`, `all(${native},feature="a",feature="")`,
    `all(${native},feature="a",not(feature="b"))`, `all(${native},feature="a",${group})`,
    `all(${native},feature="a",test)`, `all(${native},feature="a",target_os="macos")`,
    `all(not(test),${native},feature="a")`, `all(test,${native},feature="a",unix)`,
    `any(${native},${group})`, `all(${native},any())`, `all(${native},${group},unix)`,
    `all(${group},not(target_arch="arm"))`, `all(${native},any(feature="a",unix))`,
    `all(${native},any(feature=""))`, `all(${native},any(feature="a",feature="b/c"))`,
    `all(${group},not(target_arch="wasm32",unix))`,
  ]) assert.ok(checkGroup(clause).reason, clause);
});

test("local platform guards distinguish inequality from macro expansion", () => {
  const source = 'fn check() { #[cfg(unix)] { if m.nlink() != 1 { return } } }';
  assert.equal(inspect(source).failure, undefined);
  for (const expression of ["publish!()", "publish!{}", "publish![1]"]) {
    assert.ok(inspect(source.replace("m.nlink()", expression)).failure);
  }
  assert.ok(inspect(source.replace("return", "pub struct Hidden")).failure);
});

test("clock helpers need both targets even with a unit test caller", () => {
  const clock = 'not(target_arch = "wasm32"), feature = "wasm"';
  for (const arm of ["", ", test"]) {
    for (const body of ["use crate::LocalRuntime;", "fn execute_with_host_time() {}"]) {
      assert.deepEqual(inspect(`#[cfg(any(${clock}${arm}))] ${body}`), {
        failure: undefined, features: ["wasm"], wasm: true,
      });
    }
  }
  for (const predicate of [
    clock + ", unix", clock + ", test, unknown", clock + ", not(test)",
    clock.replace("wasm32", "wasm64"), clock.replace("target_arch", "target_os"),
    clock.replace('"wasm"', '"wasm2"'), clock.replace("not(", "any("),
    clock.replace('"wasm32"', '"wasm32", unix'),
  ]) assert.ok(inspect(`#[cfg(any(${predicate}))] fn run() {}`).failure);
  for (const arm of ["", ", test"]) {
    const attribute = `#[cfg(any(${clock}${arm}))]`;
    for (const body of ["pub fn visible() {}", "pub use crate::Item;", "mod inner;", "struct Data;"]) {
      assert.ok(inspect(attribute + body).failure);
    }
    assert.ok(inspect(`pub trait Port { ${attribute} fn run(); }`).failure);
    assert.ok(inspect(`${attribute} fn helper() { include!(concat!(env!("OUT_DIR"), "/missing.rs")); }`).failure);
    assert.ok(inspect(`${attribute} fn helper() { #[cfg(unix)] fn inner() {} }`).failure);
    assert.deepEqual(inspect(`#[cfg(feature="extra")] ${attribute} fn helper() {}`), {
      failure: undefined, features: ["extra", "wasm"], wasm: true,
    });
  }
  assert.ok(inspect(`#[cfg_attr(any(${clock}), path="other.rs")] mod inner;`).failure);
});

test("paired Kani and test harnesses require the same exclusively owned child", () => {
  const child = "src/validation_tests.rs";
  const testRoute = '#[cfg(test)] #[cfg(not(kani))] #[path = "validation_tests.rs"] mod checks;';
  const proof = '#[cfg(kani)] #[path = "validation_tests.rs"] mod checks;';
  const both = testRoute + " " + proof;
  assert.equal(inspect(both, [child]).failure, undefined);
  assert.ok(inspect(both).failure);
  for (const changed of [
    testRoute, both.replace("cfg(test)", "cfg(unix)"), both.replace("not(kani)", "any(kani, unix)"),
    both.replace("mod checks", "pub mod checks"), both.replace("validation_tests.rs", "other.rs"),
    both.replace("mod checks", "mod other"), "wrap! { " + both + " }",
  ]) assert.ok(inspect(changed, [child]).failure, changed);
});

test("a server fallback requires both targets and keeps the underlying feature in scope", () => {
  const fallback = '#[cfg(any(not(feature = "native-server"), target_arch = "wasm32"))]';
  const server = '#[cfg(all(feature = "native-server", not(target_arch = "wasm32")))]';
  const reversed = '#[cfg(all(not(target_arch = "wasm32"), feature = "native-server"))]';
  for (const guard of [fallback, server, reversed]) {
    for (const source of [
      guard + " fn transport() {}",
      "impl Host { " + guard + " fn transport(&self) {} }",
      "fn run() { " + guard + " let value = transport(); }",
    ]) {
      assert.deepEqual(inspect(source), { failure: undefined, features: ["native-server"], wasm: true });
    }
  }
  for (const altered of [
    fallback.replace("wasm32", "wasm64"),
    fallback.replace("target_arch", "target_os"),
    fallback.replace("native-server", ""),
    fallback.replace("not(feature", "any(feature"),
    fallback.replace("wasm32\"", "wasm32\", another"),
    fallback.replace("cfg(", "cfg_attr("),
    fallback + " #[cfg(unreviewed)]",
  ]) assert.ok(inspect(altered + " fn transport() {}").failure, altered);
});

test("feature conjunctions narrow only an exclusive private Kani path", () => {
  const route = ["src/harness.rs"];
  const feature = name => 'feature="' + name + '"';
  const a = feature("first"), b = feature("second"), c = feature("third");
  const module = guards => '#[cfg(all(kani,' + guards + '))] #[path="harness.rs"] mod proofs;';
  const expected = { failure: undefined, features: ["first", "second", "third"], wasm: false };
  for (const selection of [a + "," + b + "," + c, a + ",any(" + b + "," + c + ")",
    a + "," + b + ",not(any(" + b + "," + c + "))"]) {
    const item = module(selection);
    assert.deepEqual(inspect(item, route), expected);
    assert.deepEqual(inspect("#![cfg(any(" + a + "," + b + "))] " + item, route), expected);
    assert.ok(inspect(item).failure);
    for (const altered of [
      item.replace("all(kani", "any(kani"), item.replace("kani", "not(kani)"),
      item.replace(a, 'target_os="linux"'), item.replace(c, 'feature="../bad"'),
      item.replace("mod proofs", "pub mod proofs"), "#[rewrite] " + item, "capture! {" + item + "}",
      item.replace("harness.rs", "different.rs"),
    ]) assert.ok(inspect(altered, route).failure, altered);
  }
});

test("nested host and portable feature choices require the entire paired matrix", () => {
  const a = 'feature="first"', b = 'feature="second"', c = 'feature="third"';
  const wasm = 'target_arch="wasm32"';
  const portable = "not(all(" + c + ",not(" + wasm + ")))";
  const selected = "all(" + a + ",any(" + b + ",all(" + c + "," + wasm + ")))";
  assert.match(inspect("#[cfg(" + portable + ")] pub mod service;").failure, /unverified conditional/u);
  for (const [prefix, condition, names] of [
    ["#!", "any(" + a + ",all(" + b + "," + portable + "))", ["first", "second", "third"]],
    ["#!", "all(any(" + a + "," + b + "),not(" + wasm + "))", ["first", "second"]],
    ["#", "all(" + b + "," + portable + ")", ["second", "third"]],
    ["#", portable.replace("third", "ed448-openssl"), ["ed448-openssl"]],
    ["#", selected, ["first", "second", "third"]],
    ["#", "not(" + selected + ")", ["first", "second", "third"]],
    ["#", "not(any(" + a + ",all(" + b + ",not(" + wasm + "))))", ["first", "second"]],
    ["#", "all(" + a + ",not(" + wasm + "),not(" + b + "))", ["first", "second"]],
  ]) {
    const item = prefix + "[cfg(" + condition + ")] pub mod service;";
    assert.deepEqual(inspect(item), { failure: undefined, features: names, wasm: true });
    for (const altered of [
      item.replace("target_arch", "target_os"), item.replace("wasm32", "wasm64"),
      item.replace("feature=", "unknown="), item.replace("cfg(", "cfg_attr("),
      item.replace(wasm, wasm + ", extra"), item + " #[cfg(elsewhere)] mod other;",
      "capture! {" + item + "}", "macro_rules! capture { () => {" + item + "} }",
    ]) assert.ok(inspect(altered).failure, altered);
  }
});
