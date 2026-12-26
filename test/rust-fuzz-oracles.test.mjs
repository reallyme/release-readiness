// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { cargoManifestReader } from "../scripts/cargo-manifests.mjs";
import { spawnSync } from "node:child_process";
import { oracleSnapshot } from "../scripts/rust-fuzz-oracles.mjs";
import { rustSourceGraph } from "../scripts/rust-targets.mjs";

const root = "fuzz/src/lib.rs";
const exports = "fuzz/src/define_oracle_exports.rs";
const constants = "fuzz/src/define_constants.rs";
const errors = "fuzz/src/define_errors.rs";
const source = "fuzz/src/exercise_bytes.rs";
const caller = "fuzz/fuzz_targets/exercise_bytes_tests.rs";
const manifest = "fuzz/Cargo.toml";

const files = {
  "Cargo.toml": '[workspace]\nmembers=["sdk"]\nexclude=["fuzz"]',
  "Cargo.lock": 'version = 4\n[[package]]\nname = "sdk"\nversion = "1.0.0"',
  "sdk/Cargo.toml": '[package]\nname="sdk"\nversion="1.0.0"',
  "sdk/src/lib.rs": "fn entry() {}",
  [root]: '#![forbid(unsafe_code)] mod define_constants; mod define_errors; mod exercise_bytes; include!("define_oracle_exports.rs");',
  [exports]: 'pub use define_errors::{InvariantError, InvariantReason}; pub use define_constants::{MAX_FUZZ_INPUT_BYTES, MAX_OWNED_BYTES}; pub use exercise_bytes::exercise_bytes;',
  [constants]: 'pub const MAX_FUZZ_INPUT_BYTES: usize = 4096; pub const MAX_OWNED_BYTES: usize = 256;',
  [errors]: `use thiserror::Error;
    #[derive(Clone, Copy, Debug, Eq, PartialEq, Error)]
    pub enum InvariantReason { #[error("local check failed")] Invalid, }
    #[derive(Clone, Copy, Debug, Eq, PartialEq, Error)]
    #[error("{reason}")]
    pub struct InvariantError { reason: InvariantReason, }
    impl InvariantError { #[must_use] pub const fn reason(self) -> InvariantReason { self.reason } }
    impl From<InvariantReason> for InvariantError {
      fn from(reason: InvariantReason) -> Self { Self { reason } }
    }`,
  [source]: 'use crate::{InvariantError, InvariantReason}; pub fn exercise_bytes(data: &[u8]) -> Result<(), InvariantError> { Ok(()) }',
  [caller]: '#![no_main] use libfuzzer_sys::fuzz_target; fuzz_target!(|data: &[u8]| { assert!(mdoc_fuzz::exercise_bytes(data).is_ok()); });',
  [manifest]: `[workspace]
members = ["."]
[package]
name = "mdoc-fuzz"
publish = false
autobins = false
version = "1.0.0"
[package.metadata]
cargo-fuzz = true
[dependencies]
libfuzzer-sys = "=0.4.13"
[[bin]]
name = "bytes"
path = "fuzz_targets/exercise_bytes_tests.rs"
test = false
doc = false
bench = false`,
};

function plan(overrides) {
  const current = { ...files, ...overrides };
  const trackedFiles = new Set(Object.keys(current));
  const readText = file => current[file];
  const sources = { trackedFiles, readText, cargo: cargoManifestReader(trackedFiles, readText) };
  const graph = rustSourceGraph(sources, assert.fail);
  return { snapshot: oracleSnapshot(sources, graph, { readText, changed: () => false }), graph };
}

function check(overrides = {}, uncompiled = "") {
  const { snapshot, graph } = plan(overrides);
  const compiled = new Map([...graph.reachable].filter(f => f !== uncompiled).map(f => [f, new Set()]));
  return snapshot.oracleSites(compiled);
}

test("a standalone libFuzzer assertion witnesses only the exercised library declaration and local caps", () => {
  const result = check();
  assert.deepEqual(result.get(source), new Set([10]));
  assert.deepEqual(result.get(constants), new Set([0, 11]));
  assert.equal(result.get(errors).size, 3);
  assert.equal(result.size, 3);
  const extra = check({ [constants]: files[constants] + " pub fn serialize() {}" });
  assert.equal(extra.size, 0);
  for (const file of [source, root, exports]) assert.equal(check({}, file).size, 0);
});

test("a renamed dependency, an additional source route or an unresolved include invalidates isolation", () => {
  for (const override of [
    { "sdk/Cargo.toml": files["sdk/Cargo.toml"] + '\n[dependencies]\nother = { package = "mdoc-fuzz", path = "../fuzz" }' },
    { "sdk/Cargo.toml": files["sdk/Cargo.toml"] + '\n[dependencies]\nother = { package = "mdoc-\\u0066uzz", version = "*" }' },
    { "sdk/src/lib.rs": 'include!("../../fuzz/src/exercise_bytes.rs");' },
    { "sdk/src/lib.rs": 'include!(source!());' },
    { "sdk/src/lib.rs": "pub use mdoc_fuzz::*;" },
    { "Cargo.lock": 'name = "mdoc-fuzz"' },
    { ".cargo/config.toml": "paths = ['fuzz']" },
    { "fuzz/examples/example.rs": "fn main() { let _ = mdoc_fuzz::exercise_bytes(b\"\"); }" },
    { "fuzz/benches/example.rs": "fn main() {}" },
    { [manifest]: files[manifest] + '\n[dev-dependencies]\nmdoc_fuzz = { package="other",version="*" }' },
    { [manifest]: files[manifest].replace("publish = false", "publish = true") },
    { [manifest]: files[manifest].replace('"=0.4.13"', '{ path = "../shim" }') },
    { [manifest]: files[manifest] + "\nrequired-features = ['other']" },
  ]) assert.equal(check(override).size, 0);
});

test("a binary registration alone does not authorize aliases, additional APIs or altered sinks", () => {
  for (const override of [
    { [caller]: files[caller].replace("assert!", "consume!") },
    { [caller]: files[caller].replace("exercise_bytes", "exercise_other") },
    { [exports]: files[exports].replace("::exercise_bytes;", "::other as exercise_bytes;") },
    { [source]: files[source].replace("&[u8]", "PaymentRequest") },
    { [source]: files[source].replace("()", "Response") },
    { [source]: files[source] + " pub fn submit() {}" },
    { [source]: files[source].replace("pub fn", "#[no_mangle] pub fn") },
    { [source]: files[source].replace("crate::{InvariantError, InvariantReason}", "std::io::Error as InvariantError") },
  ]) assert.equal(check(override).size, 0);
});


test("compiled oracle probes reject shadowed result constructors even if is_ok would succeed", () => {
  for (const shadow of [false, true]) {
    const body = shadow ? files[source].replace("pub fn", "type Result<T,E> = std::result::Result<(T,String),E>; pub fn")
      .replace("Ok(())", "Ok(((),String::new()))") : files[source];
    const { snapshot } = plan({ [source]: body });
    assert.equal(snapshot.changed(root), true);
    const probe = snapshot.readText(root).slice(files[root].length);
    const input = "pub struct InvariantError; pub enum InvariantReason {} mod exercise_bytes {" +
      body + "} pub use exercise_bytes::exercise_bytes;" + probe;
    const result = spawnSync("rustc", ["--edition=2024", "--crate-type=lib", "--emit=metadata", "-o", "-", "-"],
      { input, timeout: 30000 });
    assert.equal(result.status, shadow ? 1 : 0, String(result.stderr));
    if (shadow) assert.match(String(result.stderr), /E0308/u);
  }
});
