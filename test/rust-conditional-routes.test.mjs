// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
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
  for (const reverse of [true, false]) {
    const graph = inspectRoutes(root, body, reverse);
    for (const path of paths) {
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
