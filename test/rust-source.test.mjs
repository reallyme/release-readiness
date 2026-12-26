// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import { createTrackedFixture, createContext, runFixtureScript } from "./core-fixtures.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

test("Rust source policy enforces a shrinking-only source-size baseline", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "crates", "example", "src"), { recursive: true });
  mkdirSync(join(root, "scripts", "policy"), { recursive: true });
  const sourcePath = "crates/example/src/worker.rs";
  writeFileSync(join(root, sourcePath), "one\ntwo\nthree\nfour\nfive\nsix\nseven\n");
  writeFileSync(
    join(root, "scripts", "policy", "source-size-baseline.tsv"),
    `${sourcePath}\t7\n`,
  );
  const gitAdd = spawnSync(
    "git",
    ["add", sourcePath, "scripts/policy/source-size-baseline.tsv"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);
  const policy = {
    roots: ["crates"],
    baselinePath: "scripts/policy/source-size-baseline.tsv",
    productionTargetLines: 5,
    productionHardLines: 10,
    testTargetLines: 8,
    testHardLines: 12,
    moduleHardLines: 4,
  };

  context.assertRustSourcePolicy(policy);

  writeFileSync(
    join(root, sourcePath),
    "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n",
  );
  const result = runFixtureScript(
    root,
    `context.assertRustSourcePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /grew from its baseline 7 to 8 lines/u);
});

test("Rust source policy rejects wildcard imports", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "crates", "example", "src"), { recursive: true });
  writeFileSync(
    join(root, "crates", "example", "src", "worker.rs"),
    `use crate::internal::{
    Item,
    *,
};

pub fn work() {}
`,
  );
  const gitAdd = spawnSync("git", ["add", "crates/example/src/worker.rs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const result = runFixtureScript(
    root,
    `context.assertRustSourcePolicy({
  roots: ["crates"],
  productionTargetLines: 10,
  productionHardLines: 20,
  testTargetLines: 20,
  testHardLines: 30,
  moduleHardLines: 10,
});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /worker\.rs must not use a wildcard import/u);
});

test("Rust source policy governs tracked Rust outside crates by default", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "bindings", "ffi", "src"), { recursive: true });
  writeFileSync(
    join(root, "bindings", "ffi", "src", "create.rs"),
    "pub fn create() {}\n",
  );
  const gitAdd = spawnSync("git", ["add", "bindings/ffi/src/create.rs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);

  context.assertRustSourcePolicy();
});

test("Rust source policy caps production and example files at 500 lines by default", () => {
  for (const sourcePath of [
    "crates/example/src/implementation.rs",
    "crates/example/examples/issuer.rs",
  ]) {
    const root = createTrackedFixture();
    mkdirSync(join(root, sourcePath, ".."), { recursive: true });
    writeFileSync(join(root, sourcePath), `${"line\n".repeat(501)}`);
    const gitAdd = spawnSync("git", ["add", sourcePath], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const result = runFixtureScript(
      root,
      "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, /501 lines, exceeding its hard limit 500/u);
  }
});

test("Rust source policy does not allow a consumer to raise hard ceilings", () => {
  const root = createTrackedFixture();
  const sourcePath = "crates/example/src/create.rs";
  mkdirSync(join(root, "crates", "example", "src"), { recursive: true });
  writeFileSync(join(root, sourcePath), "pub fn create() {}\n");
  const gitAdd = spawnSync("git", ["add", sourcePath], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);

  let result = runFixtureScript(
    root,
    `context.assertRustSourcePolicy({
  roots: ["crates"],
  productionHardLines: 501,
});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /production hard limit cannot exceed 500 lines/u);

  result = runFixtureScript(
    root,
    `context.assertRustSourcePolicy({
  roots: ["crates"],
  testHardLines: 801,
});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /separate-test hard limit cannot exceed 800 lines/u);
});

test("Rust source policy rejects uncovered source and untyped generated exclusions", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "crates", "example", "src"), { recursive: true });
  mkdirSync(join(root, "outside"), { recursive: true });
  writeFileSync(join(root, "crates", "example", "src", "create.rs"), "pub fn create() {}\n");
  writeFileSync(join(root, "outside", "create.rs"), "pub fn create() {}\n");
  const gitAdd = spawnSync("git", ["add", "crates", "outside"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);

  let result = runFixtureScript(
    root,
    'context.assertRustSourcePolicy({ roots: ["crates"] });',
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /source roots do not govern tracked source outside\/create.rs/u);

  result = runFixtureScript(
    root,
    `context.assertRustSourcePolicy({
  roots: ["crates"],
  generatedPrefixes: ["outside"],
});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PROVENANCE-005.*outside\/create.rs/u);
});

test("Rust source policy allows 800 lines only in separate test files", () => {
  const root = createTrackedFixture();
  const sourcePath = "crates/example/tests/integration.rs";
  mkdirSync(join(root, sourcePath, ".."), { recursive: true });
  writeFileSync(join(root, sourcePath), "#[test]\nfn example() {}\n" + "// line\n".repeat(798));
  writeFileSync(join(root, "crates/example/Cargo.toml"), '[package]\nname = "example"\nversion = "1.0.0"\n');
  let gitAdd = spawnSync("git", ["add", sourcePath, "crates/example/Cargo.toml"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  let result = runFixtureScript(
    root,
    "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
  );
  assert.equal(result.status, 0, result.stderr);

  writeFileSync(join(root, sourcePath), "#[test]\nfn example() {}\n" + "// line\n".repeat(799));
  gitAdd = spawnSync("git", ["add", sourcePath], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  result = runFixtureScript(
    root,
    "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /801 lines, exceeding its hard limit 800/u);
});

test("Rust source policy requires test implementations to live in separate files", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "crates", "example", "src"), { recursive: true });
  writeFileSync(
    join(root, "crates", "example", "src", "implementation.rs"),
    `pub fn implementation() {}

#[cfg(test)]
mod tests {
    #[test]
    fn implementation_works() {}
}
`,
  );
  let gitAdd = spawnSync("git", ["add", "crates/example/src/implementation.rs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  let result = runFixtureScript(
    root,
    "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must keep test implementations in a separate test file/u);

  writeFileSync(
    join(root, "crates", "example", "src", "implementation.rs"),
    `const POLICY_EXAMPLE: &str = r#"#[test] use crate::internal::*; panic!(); Result<(), String>"#;

/*
#[cfg(test)]
mod commented_out_tests {
    use crate::internal::*;
    panic!("commented out");
}
*/

pub fn implementation() {}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
`,
  );
  writeFileSync(
    join(root, "crates", "example", "src", "tests.rs"),
    `#[test]
fn implementation_works() {}
`,
  );
  gitAdd = spawnSync(
    "git",
    ["add", "crates/example/src/implementation.rs", "crates/example/src/tests.rs"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  result = runFixtureScript(
    root,
    "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
  );
  assert.equal(result.status, 0, result.stderr);

  writeFileSync(
    join(root, "crates", "example", "src", "implementation.rs"),
    `pub fn implementation() {}

#[cfg(test)]
#[path = "tests.rs"]
mod basic;
#[cfg(test)]
#[path = "implementation_tests.rs"]
mod tests;
`,
  );
  writeFileSync(
    join(root, "crates", "example", "src", "implementation_tests.rs"),
    `#[test]
fn implementation_works_from_sibling_file() {}
`,
  );
  gitAdd = spawnSync(
    "git",
    [
      "add",
      "crates/example/src/implementation.rs",
      "crates/example/src/implementation_tests.rs",
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  result = runFixtureScript(
    root,
    "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
  );
  assert.equal(result.status, 0, result.stderr);
});

test("names, directories, alternate newlines and overrides cannot relax hard ceilings", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src", "tests"), { recursive: true });
  const path = "src/tests/runtime_tests.rs";
  writeFileSync(join(root, path), "pub fn run() {}\r" + "// #[test]\r".repeat(500));
  const added = spawnSync("git", ["add", path], { cwd: root });
  assert.equal(added.status, 0);
  for (const [policy, reason] of [
    [{}, /501 lines, exceeding its hard limit 500/u],
    [{ moduleHardLines: 101 }, /moduleHardLines cannot exceed 100/u],
  ]) {
    const result = runFixtureScript(root, `context.assertRustSourcePolicy(${JSON.stringify(policy)});`);
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
  }
});

test("Rust source policy keeps lib.rs and mod.rs as thin facades", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "crates", "example", "src"), { recursive: true });
  writeFileSync(
    join(root, "crates", "example", "src", "lib.rs"),
    "pub fn create() {}\n",
  );
  let gitAdd = spawnSync("git", ["add", "crates/example/src/lib.rs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  let result = runFixtureScript(
    root,
    "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /lib\.rs must remain a declaration-and-re-export-only facade/u);

  writeFileSync(
    join(root, "crates", "example", "src", "lib.rs"),
    "pub mod create;\npub use create::create;\n",
  );
  writeFileSync(
    join(root, "crates", "example", "src", "create.rs"),
    "pub fn create() {}\n",
  );
  gitAdd = spawnSync(
    "git",
    ["add", "crates/example/src/lib.rs", "crates/example/src/create.rs"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  result = runFixtureScript(
    root,
    "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
  );
  assert.equal(result.status, 0, result.stderr);
});

test("Rust source policy rejects panic shortcuts and dynamic error surfaces", () => {
  for (const [source, expected] of [
    ["pub fn create() { panic!(\"failed\"); }\n", /forbidden production panic macro/u],
    [
      "pub fn create() -> Result<(), String> { Err(String::new()) }\n",
      /forbidden string Result error/u,
    ],
    [
      "pub enum CreateError { Invalid(String) }\n",
      /error definition CreateError contains a dynamic or string field/u,
    ],
  ]) {
    const root = createTrackedFixture();
    mkdirSync(join(root, "crates", "example", "src"), { recursive: true });
    writeFileSync(join(root, "crates", "example", "src", "create.rs"), source);
    const gitAdd = spawnSync("git", ["add", "crates/example/src/create.rs"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const result = runFixtureScript(
      root,
      "context.assertRustSourcePolicy({ roots: [\"crates\"] });",
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
});

test("an unchanged Buf output after a no-op freshness command cannot bypass the production ceiling", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "crates", "proto", "src", "generated"), { recursive: true });
  writeFileSync(
    join(root, "buf.gen.yaml"),
    "version: v2\nplugins:\n  - local: protoc-gen-reallyme-buffa\n    out: crates/proto/src/generated\n",
  );
  writeFileSync(
    join(root, "crates", "proto", "src", "generated", "model.rs"),
    "// @generated by reallyme-buffa-codegen 0.1.6. DO NOT EDIT.\n" + "pub struct Line;\n".repeat(600),
  );
  const gitAdd = spawnSync("git", ["add", "buf.gen.yaml", "crates/proto/src/generated/model.rs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const result = runFixtureScript(
    root,
    `context.assertGeneratedArtifactsFresh({
       generatedPaths: ["crates/proto/src/generated"],
       commands: [[process.execPath, ["--eval", "process.exit(0)"]]],
     });
     context.assertRustSourcePolicy({ roots: ["crates"], generatedPrefixes: ["crates/proto/src/generated"] });`,
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PROVENANCE-005.*verified regeneration/u);
});

function checkHarness(files) {
  const root = createTrackedFixture();
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  const added = spawnSync("git", ["add", "--", ...Object.keys(files)], { cwd: root, encoding: "utf8" });
  assert.equal(added.status, 0, added.stderr);
  return runFixtureScript(root, "context.assertRustSourcePolicy({});");
}

test("Kani verification requires a proof-only module on every route and keeps the test hard limit", () => {
  const owner = '#[cfg(kani)] #[path = "checks.rs"] mod proof;';
  const proof = "#[kani::proof] fn verify() { assert_eq!(Some(1).unwrap(), 1); }\n";
  const check = (source, body = proof, more = {}) => checkHarness({
    "src/lib.rs": source, "src/checks.rs": body, ...more,
  });
  const valid = check(owner, proof + "\n".repeat(799));
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(check(owner, proof + "\n".repeat(800)).stderr, /hard limit 800/u);
  const helper = "fn check() { let n: u8 = kani::any(); assert!(n <= 255); }";
  assert.equal(check(owner, helper).status, 0);
  assert.match(check(owner, 'wrap!{' + proof + '}').stderr, /forbidden production unwrap/u);
  assert.match(check(owner, proof + "type Error = String;").stderr, /string error alias/u);
  assert.match(check(owner, proof + "fn pending() { todo!() }").stderr, /forbidden harness todo/u);
  for (const source of [
    "mod checks;", owner + " mod checks;", owner.replace("kani", "any(kani, unix)"),
    "wrap!{" + owner + "}", owner + ' include!(env!("RUNTIME"));',
  ]) assert.match(check(source).stderr, /forbidden production unwrap/u, source);
  assert.match(check(owner, proof, { "Cargo.toml": "[invalid" }).stderr, /EVIDENCE-004.*Cargo targets/u);
  assert.match(check(owner, proof, { "other/src/lib.rs": 'include!("../../src/checks.rs");' }).stderr,
    /forbidden production unwrap/u);
  assert.match(check(owner, "fn runtime() { panic!(); } // #[kani::proof]").stderr, /forbidden production panic/u);
});

test("a libFuzzer assertion needs a dedicated Cargo harness with no production loads", () => {
  const manifest = `[package]
name = "parser"
version = "0.0.0"
publish = false
[package.metadata]
cargo-fuzz = true
[dependencies]
libfuzzer-sys = "0.4"
[[bin]]
name = "decode"
test = false
bench = false
path = "checks/input.rs"`;
  const harness = "#![no_main]\nuse libfuzzer_sys::fuzz_target;\nfuzz_target!(|bytes: &[u8]| { assert!(!bytes.is_empty()); });\n";
  const check = (cargo, source = harness, extra = {}) => checkHarness({
    "Cargo.toml": cargo, "checks/input.rs": source, ...extra,
  });
  const valid = check(manifest);
  assert.equal(valid.status, 0, valid.stderr);
  for (const field of ["publish", "cargo-fuzz", "libfuzzer-sys", "path"]) {
    assert.match(check(manifest.replace(field, "other")).stderr, /forbidden production assert/u);
  }
  assert.match(check(manifest.replace('"0.4"', '{ path = "local" }')).stderr, /forbidden production assert/u);
  for (const edit of ["no_main", "libfuzzer_sys", "fuzz_target!"]) {
    assert.match(check(manifest, harness.replace(edit, "other")).stderr, /forbidden production assert/u);
  }
  assert.match(check(manifest, harness, { "src/lib.rs": '#[path = "../checks/input.rs"] mod other;' }).stderr,
    /forbidden production assert/u);
  const build = checkHarness({
    "Cargo.toml": manifest.replace("checks/input.rs", "build.rs"), "build.rs": harness,
  });
  assert.match(build.stderr, /forbidden production assert/u);
  assert.match(check(manifest, harness + "fn pending() { unimplemented!() }").stderr, /forbidden harness unimplemented/u);
  assert.match(check(manifest, harness + "fn main() { panic!() }").stderr, /forbidden production panic/u);
});

test("conjunctive proof guards and separate test loads must cover every inclusion", () => {
  const proof = "#[kani::proof] fn check() { assert!(true); }\n";
  const owner = '#[cfg(all(feature = "on", kani))] mod checks;';
  const mixed = owner + '\n#[cfg(test)] #[path = "checks.rs"] mod unit;';
  const check = (source, body = proof) => checkHarness({ "src/lib.rs": source, "src/checks.rs": body });
  assert.equal(check(owner).status, 0);
  assert.equal(check(mixed, proof + "#[test] fn unit() {}").status, 0);
  assert.match(check(owner, proof + "#[test] fn unit() {}").stderr, /separate test file/u);
  for (const flag of ['any(kani, unix)', 'not(kani)', 'feature = "kani"']) {
    assert.match(check(owner.replace("kani", flag)).stderr, /forbidden production assert/u);
  }
  assert.match(check(mixed + '\ninclude!("checks.rs");').stderr, /forbidden production assert/u);
});

test("detached verification requires a whole-file guard and real entry point", () => {
  const check = (body, root = "") => checkHarness({ "src/lib.rs": root, "inputs/check.rs": body });
  const proof = "#![cfg(kani)]\n#[kani::proof] fn check() { assert!(true); }";
  const unit = "#![cfg(test)]\n#[test] fn check() { assert!(true); }";
  for (const body of [proof, unit]) {
    assert.equal(check(body).status, 0);
    assert.match(check(body, 'include!("../inputs/check.rs");').stderr, /separate test file|production assert/u);
    assert.match(check(body + "\n".repeat(800)).stderr, /hard limit 800/u);
    assert.match(check(body + " fn pending() { todo!() }").stderr, /forbidden harness todo/u);
    assert.match(check(body.replace("#!", "#")).stderr, /separate test file|production assert/u);
  }
  assert.match(check("#![cfg(kani)] fn check() { assert!(true); }").stderr, /production assert/u);
  assert.match(check("#![cfg(test)] wrap!{#[test] fn check() { assert!(true); }}").stderr,
    /separate test file|production assert/u);
});

test("streaming verified Rust retains production edges beyond the ordinary token budget", async () => {
  const { rustSourceRoles } = await import("../scripts/rust-targets.mjs");
  const files = new Map([
    ["src/lib.rs", "#[cfg(test)] mod checks; mod generated;"],
    ["src/generated.rs", "const _: u8 = 1;\n".repeat(80000) + 'include!("checks.rs");'],
    ["src/checks.rs", "fn check() { assert!(true); }"],
  ]);
  const sources = { trackedFiles: new Set(files.keys()), readText: path => files.get(path), cargo: () => new Map() };
  const reject = (_path, reason) => assert.fail(reason);
  const roles = rustSourceRoles({ ...sources, generated: new Set(["src/generated.rs"]) }, reject);
  assert.equal(roles.tests.has("src/checks.rs"), false);
  assert.throws(() => rustSourceRoles(sources, reject), /token/iu);
});

test("shared test helpers need a whole-module guard and a verified proof child", () => {
  const guard = 'any(kani, all(test, any(feature = "native", all(target_arch = "wasm32", feature = "wasm"))))';
  const check = (condition, extra = "", proof = "#[kani::proof] fn ordered() { assert!(true); }", prefix = "#!") =>
    checkHarness({
      "src/lib.rs": "pub(crate) mod queue;" + extra,
      "src/queue.rs": prefix + "[cfg(" + condition + ")]\n" +
        "#[cfg(kani)] #[path = \"order.rs\"] mod order;\n#[cfg(test)] fn count() { Some(1).expect(\"count\"); }",
      "src/order.rs": proof,
    });
  const actual = check(guard);
  assert.equal(actual.status, 0, actual.stderr);
  for (const invalid of ['any(test, kani, unix)', 'any(test, feature = "kani")',
    'any(kani, not(test))', 'any(kani, all(any(test, unix), feature = "test"))']) {
    assert.notEqual(check(invalid).status, 0);
  }
  assert.notEqual(check(guard, "", "fn no_proof() {}").status, 0);
  assert.notEqual(check(guard, 'include!("queue.rs");').status, 0);
  assert.notEqual(check(guard, "", undefined, "#").status, 0);
});

test("qualified and shared libFuzzer targets require exclusive verification loads", () => {
  const manifest = '[package]\nname="checks"\nversion="0.0.0"\npublish=false\n' +
    '[package.metadata]\ncargo-fuzz=true\n[dependencies]\nlibfuzzer-sys="0.4"\n' +
    '[[bin]]\nname="decode"\ntest=false\nbench=false\npath="checks/input.rs"';
  const qualified = "#![no_main]\nlibfuzzer_sys::fuzz_target!(|data: &[u8]| { assert!(valid(data)); });";
  const target = (source, extra = {}) => checkHarness({
    "Cargo.toml": manifest, "checks/input.rs": source, ...extra,
  });
  assert.equal(target(qualified).status, 0);
  for (const bad of [qualified.replace("libfuzzer_sys", "other"), qualified + " fn other() {}",
    qualified.replace("no_main", "allow(dead_code)"), qualified.replace("u8", "i8")]) {
    assert.match(target(bad).stderr, /forbidden production assert/u);
  }
  const module = '#[path = "../checks/model.rs"] mod model;';
  const forward = "#![no_main]\nuse libfuzzer_sys::fuzz_target;\n" + module +
    "\nfuzz_target!(|bytes: &[u8]| model::fuzz(bytes));";
  const source = '#[path = "child.rs"] mod child;\npub fn fuzz(bytes: &[u8]) { assert!(child::valid(bytes)); }';
  const child = "pub fn valid(bytes: &[u8]) -> bool { assert!(!bytes.is_empty()); true }";
  const inputs = { "tests/unit.rs": module, "checks/model.rs": source, "checks/child.rs": child };
  const valid = target(forward, inputs);
  assert.equal(valid.status, 0, valid.stderr);
  const restricted = source.replace("pub fn fuzz", "#[allow(dead_code)]\npub(super) fn fuzz");
  const shared = { ...inputs, "checks/model.rs": restricted };
  for (const model of [restricted, restricted.replace("#[allow(dead_code)]", "")]) {
    const result = target(forward, { ...shared, "checks/model.rs": model });
    assert.equal(result.status, 0, result.stderr);
  }
  for (const model of [
    restricted.replace("#[allow", "#[cfg(unix)] #[allow"),
    restricted.replace("pub(super)", "pub(crate)"),
    restricted.replace("pub(super)", "pub(self)"),
    restricted.replace("&[u8]", "&[i8]"),
    restricted.replace("pub(super)", "mod nested { pub(super)") + " }",
  ]) assert.match(target(forward, { ...shared, "checks/model.rs": model }).stderr, /forbidden production assert/u);
  for (const extra of [
    { "src/lib.rs": module },
    { "src/lib.rs": 'include!("../checks/child.rs");' },
    { "tests/unit.rs": "" },
    { "checks/child.rs": child.replace("true", "value.unwrap()") },
  ]) assert.match(target(forward, { ...shared, ...extra }).stderr, /forbidden production/u);
  for (const extra of [
    { "tests/unit.rs": "" }, { "src/lib.rs": module },
    { "src/lib.rs": 'include!("../checks/child.rs");' },
    { "checks/model.rs": source.replace("fn fuzz", "fn other") },
    { "checks/model.rs": "#[cfg(unix)] " + source },
    { "checks/model.rs": source.replace("mod child", "pub mod child") },
  ]) assert.match(target(forward, { ...inputs, ...extra }).stderr, /forbidden production assert/u);
  assert.match(target(forward.replace("fuzz(bytes)", "fuzz(extra)"), inputs).stderr, /forbidden production assert/u);
  for (const statement of ["todo!()", "panic!()", "value.unwrap()", "value.expect(msg)"]) {
    const code = "fn pending() { " + statement + "; }";
    assert.match(target(forward, { ...inputs, "checks/child.rs": code }).stderr, /forbidden production/u);
    assert.match(target(qualified.replace("assert!(valid(data))", statement)).stderr, /forbidden production/u);
  }
});

test("a private fuzz assertion needs an exclusive module and the actual closure call", () => {
  const manifest = '[package]\nname="isolated"\nversion="0.0.0"\npublish=false\n' +
    '[package.metadata]\ncargo-fuzz=true\n[dependencies]\nlibfuzzer-sys="0.4"\n' +
    '[[bin]]\nname="input"\ntest=false\nbench=false\npath="entries/input.rs"';
  const entry = "#![no_main]\nuse libfuzzer_sys::fuzz_target; mod checks;\n" +
    "fuzz_target!(|bytes: &[u8]| { if let Ok(text) = core::str::from_utf8(bytes) { checks::verify(text); } });";
  const helper = "pub(super) fn verify(text: &str) { assert_eq!(text.len(), text.as_bytes().len()); }";
  const run = (root, body, extra = {}) => checkHarness({
    "Cargo.toml": manifest, "entries/input.rs": root, "entries/checks.rs": body, ...extra,
  });
  const good = run(entry, helper);
  assert.equal(good.status, 0, good.stderr);
  for (const [root, body, extra] of [
    [entry.replace("checks::verify", "other::verify"), helper],
    [entry.replace("mod checks;", "pub mod checks;"), helper],
    [entry, helper.replace("verify", "other")],
    [entry, helper.replace("pub(super)", "pub")],
    [entry, helper + " fn other() {}"],
    [entry, helper, { "src/lib.rs": '#[path = "../entries/checks.rs"] mod live;' }],
    [entry, helper.replace("text.len()", "text.parse().unwrap()")],
  ]) assert.match(run(root, body, extra).stderr, /forbidden production/u);
});
