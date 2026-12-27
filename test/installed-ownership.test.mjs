// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { reviewedIdentitySiblings, siblingFiles } from "../scripts/rust-cargo-siblings.mjs";
import { identityPatches } from "../scripts/rust-cargo-visibility.mjs";
import { exampleFunction } from "../scripts/rust-targets.mjs";
import { unsupportedSource } from "../scripts/rust-configuration.mjs";
import { sdkCompilerCalls } from "../scripts/sdk-compiler-calls.mjs";
import { nativeExercises } from "../scripts/sdk-native-exercises.mjs";

test("documentation callers cannot authorize additional public Rust declarations", () => {
  const inspect = text => exampleFunction(text, "fixture::verify");
  const fn = "pub fn verify() {}";
  assert.equal(inspect(fn), 0);
  for (const source of [
    "// " + fn, 'const S: &str = "pub fn verify() {}";', fn + fn,
    fn + "pub fn other() {}", "pub(crate) fn verify() {}", "pub struct Verify;",
    "pub fn verify_more() {}", fn + 'const S: &str = "',
  ]) assert.equal(inspect(source), undefined, source);
});

test("sibling staging requires the entire reviewed path and commit set", () => {
  const entry = { root: "/source", commit: "2".repeat(40), paths: ["Cargo.toml"] };
  for (const plan of [
    null, {}, { consumer: "identity", repositories: {} },
    { consumer: "identity", repositories: { platform: entry } },
    { consumer: "identity", repositories: { platform: { ...entry, paths: ["../Cargo.toml"] } } },
    { consumer: "identity", repositories: { platform: { ...entry, root: "./relative" } } },
  ]) assert.equal(reviewedIdentitySiblings(plan), false);
  const trackedFiles = new Set(["Cargo.lock", ".cargo/config.toml"]);
  const readText = file => file === "Cargo.lock" ? "version = 4" : "[build]";
  assert.equal(identityPatches({ trackedFiles, readText }), undefined);
});

test("unverified installed exercises and generator imports confer no source roles", () => {
  const trackedFiles = new Set(["scripts/generation/generate-sdk-views.mjs",
    "packages/kotlin/src/installedExamplesTest/kotlin/me/really/identity/ConsumerOpenedWalletTest.kt"]);
  const sources = { trackedFiles, generated: new Set(), readText: () => "public fun run() {}" };
  assert.equal(nativeExercises(sources).size, 0);
  assert.equal(sdkCompilerCalls({ ...sources, generatorInputs: trackedFiles }).size, 0);
});

test("a reviewed harness condition always requires both targets and the native feature", () => {
  const condition = 'all(feature = "native", not(target_arch = "wasm32"))';
  for (const clause of ["#![cfg(" + condition + ")]", "#[cfg(not(" + condition + "))]"]) {
    const targets = { wasm: false };
    const features = new Set();
    const inspect = code => unsupportedSource(code + " pub fn run() {}", false,
      features, "src/lib.rs", new Set(), () => new Set(), targets);
    assert.equal(inspect(clause), undefined);
    assert.equal(targets.wasm, true);
    assert.deepEqual([...features], ["native"]);
    for (const change of [clause.replace("native", "other"), clause.replace("wasm32", "wasm64"),
      clause.replace("all(", "any("), clause.replace("target_arch", "target_os")]) {
      assert.match(inspect(change), /unverified conditional/u, change);
    }
  }
});

test("platform metadata predicates cannot admit public, decorated or nested items", () => {
  const signature = "fn owner_only(metadata: &std::fs::Metadata) -> bool";
  const inspect = code => unsupportedSource("#[cfg(unix)] " + code, false, new Set(),
    "src/lib.rs", new Set(), () => new Set(), { wasm: false });
  assert.equal(inspect(signature + " { true }"), undefined);
  for (const prefix of ["pub ", "pub(crate) ", "#[inline] ", "unsafe "]) {
    assert.match(inspect(prefix + signature + " { true }"), /unverified conditional/u);
  }
  for (const body of ["mod hidden;", "fn hidden() {}", "other!();", "pub type A = u8;", "impl X {}"]) {
    assert.match(inspect(signature + " { " + body + " true }"), /unverified conditional/u);
  }
});

test("compiler documentation is bound to the reviewed Identity sibling, path and Git blob", () => {
  const path = "crates/codec/README.md";
  const id = "d67ecf39ca48fe8542dbc132b9a207c6c379c70e";
  const row = "100644 blob " + id + "\t" + path + "\0";
  const listing = row + row.replace("README.md", "NOTES.md");
  assert.deepEqual(siblingFiles(listing, false, "codec"), new Map([[path, id]]));
  for (const altered of ["", row + row, row.replace("codec", "other"), row.replace(id, "0".repeat(40)),
    row.replace("100644", "120000"), row.replace("README", "../README")]) {
    assert.equal(siblingFiles(altered, false, "codec"), undefined);
  }
  assert.equal(siblingFiles(row, false, "crypto"), undefined);
  assert.equal(siblingFiles(row, false, "buffa")?.size, 0);
  assert.equal(siblingFiles(row, false)?.size, 0);
  assert.equal(siblingFiles(row, true)?.size, 0);
});

test("Identity staging requires the exact ZK shim pair and cannot import adjacent native files", () => {
  const dir = "crates/backend-bb/native/";
  const shim = dir + "reallyme_bbapi_shim";
  const source = "83edff9c42100044bdee226c49389612ab1b57a5";
  const header = "dd09de7e03552e5da1c07075d0ac3b99d127f1b5";
  const row = (hash, path) => "100644 blob " + hash + "\t" + path + "\0";
  const cc = row(source, shim + ".cc");
  const h = row(header, shim + ".h");
  const pair = cc + h;
  const adjacent = row(source, dir + "other.cc") + row(header, dir + "other.h") +
    row(source, dir + "libbb-external.a");
  assert.deepEqual(siblingFiles(pair + adjacent, false, "zk"),
    new Map([[shim + ".cc", source], [shim + ".h", header]]));
  for (const changed of [cc, h, pair + h, pair.replace(header, source), pair.replace(source, header),
    pair.replace(".cc", ".cpp"), pair.replace("100644", "120000"), pair.replace(dir, "../" + dir)]) {
    assert.equal(siblingFiles(changed, false, "zk"), undefined);
  }
  assert.equal(siblingFiles(pair, false)?.size, 0);
  assert.equal(siblingFiles(pair, true)?.size, 0);
  assert.equal(siblingFiles(pair, false, "buffa")?.size, 0);
});
