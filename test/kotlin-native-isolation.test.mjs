// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { isolatedNativeConsumers, nativeAssertions } from "../scripts/protobuf-kotlin-tests.mjs";
import { MAX_SOURCE_BYTES } from "../scripts/protobuf-lex.mjs";
import { jvmExerciseFingerprint } from "../scripts/sdk-native-exercises.mjs";

const ffi = "crates/mdoc-ffi/";

test("installed JVM evidence cannot move across suites, lockfiles or binary fixtures", () => {
  const files = new Map([
    ["gradle/wrapper/gradle-wrapper.jar", Buffer.from([0xff, 0, 1])],
    ["bindings/jni/Cargo.lock", Buffer.from("version = 4")],
    ["examples/input.bin", Buffer.from([0xfe, 0, 1])],
  ]);
  const suite = "1".repeat(64);
  const snapshot = {
    trackedFiles: new Set(files.keys()),
    readBytes: file => files.get(file),
  };
  const fingerprint = jvmExerciseFingerprint(snapshot, suite);
  assert.match(fingerprint, /^[a-f0-9]{64}$/u);
  assert.equal(jvmExerciseFingerprint({ trackedFiles: snapshot.trackedFiles }, suite), undefined);
  assert.equal(jvmExerciseFingerprint(snapshot, suite.slice(1)), undefined);
  assert.notEqual(jvmExerciseFingerprint(snapshot, "2".repeat(64)), fingerprint);
  const oversized = { ...snapshot, readBytes: () => Buffer.alloc(8 * 1024 * 1024 + 1) };
  assert.equal(jvmExerciseFingerprint(oversized, suite), undefined);
  const reversed = new Set([...snapshot.trackedFiles].reverse());
  assert.equal(jvmExerciseFingerprint({ ...snapshot, trackedFiles: reversed }, suite), fingerprint);
  for (const file of files.keys()) {
    const missing = new Set(files.keys());
    missing.delete(file);
    assert.notEqual(jvmExerciseFingerprint({ ...snapshot, trackedFiles: missing }, suite), fingerprint);
    const changed = { ...snapshot, readBytes: path =>
      path === file ? Buffer.from([0xfd, 0, 1]) : files.get(path) };
    assert.notEqual(jvmExerciseFingerprint(changed, suite), fingerprint);
  }
});

function isolated(extra = []) {
  const files = new Map([
    [ffi + "include/module.modulemap", 'module Reader { header "reader.h" }'],
    [ffi + "src/lib.rs", "mod reader;"],
    [ffi + "bindings/android/ReaderRequestEncoder.kt", "package com.reallyme.mdoc"],
    [ffi + "bindings/swift/VerifyBatch.swift", "import Reader"],
    ["scripts/check.sh", "cargo test --workspace"],
    ...extra,
  ]);
  return isolatedNativeConsumers(new Set(files.keys()), path => files.get(path));
}

test("native production artifacts can use ordinary bindings without accessing the disposable fixture", () => {
  assert.equal(isolated(), true);
  const fixtures = new Set(["fuzz/seeds/authenticated_coverage/device-signature-0-0-1-0-0",
    "vectors/sdk_batch/outcome-positive.binpb", "contracts/mdoc_v1.binpb"]);
  assert.equal(isolatedNativeConsumers(fixtures, () => assert.fail("binary data is not source")), true);
});

test("native use from a second crate, build target or language binding revokes isolation", () => {
  const hook = "rmdoc_test_run_batch";
  for (const [path, contents] of [
    ["crates/app/src/lib.rs", '#[path="../../mdoc-ffi/tests/support/create_batch_language_harness.rs"] mod support;'],
    ["crates/app/Cargo.toml", '[lib]\npath = "../mdoc-ffi/tests/test_native_batch.rs"'],
    [ffi + "build.rs", "fn main() {}"],
    [ffi + "include/extra.hpp", 'extern "C" int ' + hook + "(void);"],
    [ffi + "include/reader", "#define run_batch " + hook],
    [ffi + "include/bridge.H", "void Java_com_reallyme_mdoc_NativeBatchHarness_nativeRun();"],
    [ffi + "src/adapter.mm", "int run() { return " + hook + "(); }"],
    [ffi + "bindings/swift/VerifyBatch.swift", '@_silgen_name("' + hook + '") func invoke()'],
    [ffi + "bindings/swift/Other.swift", "import Reader"],
    [ffi + "bindings/android/ReaderRequestEncoder.kt", "fun invoke() = NativeBatchHarness.nativeRun()"],
    ["vectors/untrusted.rs", "mod language_harness;"],
    ["fuzz/seeds/target/release.py", "load('librmdoc_batch_fixture.dylib')"],
  ]) assert.equal(isolated([[path, contents]]), false, path);
});

test("an extra build or packaging command cannot reuse the harness, including through a test path", () => {
  for (const [path, contents] of [
    [".cargo/config", 'rustflags = ["-lrmdoc_batch_fixture"]'],
    ["Makefile", "ship:\n\tswiftc bindings/swift/Tests/*.swift"],
    [".github/workflows/publish.yml", "run: kotlinc bindings/android/src/test/kotlin/*.kt"],
    ["scripts/package", "cp -r crates/mdoc-ffi/bindings/android/** out"],
    ["scripts/ship", "kotlinc TestNativeRequest.kt"],
    ["scripts/ship.cmd", "copy bindings\\swift\\Tests\\*.swift out"],
    ["scripts/tests/test_native_batch_runner.py", 'run("kotlinc", "TestNativeBatch.kt")'],
    ["scripts/tests/test_release_policy.test.mjs", 'copy("bindings/android/src/test/kotlin/")'],
  ]) assert.equal(isolated([[path, contents]]), false, path);
});

test("unreadable or excessive source cannot supply a negative reference proof", () => {
  for (const contents of ["\0", "\uFFFD", "x".repeat(MAX_SOURCE_BYTES + 1)]) {
    assert.equal(isolated([["crates/app/src/lib.rs", contents]]), false);
  }
  const chunk = "é".repeat(MAX_SOURCE_BYTES / 2);
  assert.equal(isolated([["a.rs", chunk], ["b.rs", chunk], ["c.rs", chunk], ["d.rs", chunk]]), false);
});

test("an explicit Cargo build hook stops native admission before the workflow is consulted", () => {
  const included = ["/src/**", "/include/**", "/bindings/android/ReaderRequestEncoder.kt",
    "/bindings/android/consumer-rules.pro", "/bindings/swift/ReaderRequestEncoder.swift",
    "/bindings/swift/ReaderVerifier.swift", "/bindings/swift/VerifyBatch.swift",
    "/Cargo.toml", "/LICENSE-MIT", "/LICENSE-APACHE", "/NOTICE"];
  const manifest = ffi + "Cargo.toml";
  const tests = ffi + "bindings/android/src/test/kotlin/";
  const files = new Set([manifest, tests + "TestNativeBatch.kt", tests + "TestNativeRequest.kt",
    "scripts/check_native_batch.py"]);
  const source = '[package]\nname = "reallyme-mdoc-reader-ffi"\nbuild = "custom.rs"\ninclude = ' + JSON.stringify(included);
  assert.equal(nativeAssertions(files, path => {
    assert.equal(path, manifest);
    return source;
  }, () => assert.fail("unexpected command check")).size, 0);
});
