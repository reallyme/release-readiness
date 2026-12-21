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
    "// @generated by reallyme-buffa-codegen 0.1.4. DO NOT EDIT.\n" + "pub struct Line;\n".repeat(600),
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
