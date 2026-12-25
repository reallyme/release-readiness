// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { javascriptRoles } from "../scripts/javascript-roles.mjs";
import { descriptorCommand } from "../scripts/javascript-verification.mjs";
import { nativeAssertions } from "../scripts/protobuf-kotlin-tests.mjs";

const runner = "scripts/check_release_readiness.mjs";
const policy = "scripts/release-readiness/policy.mjs";
const command = ".release-readiness/scripts/run-consumer-check.mjs";
const program = `import { check } from "./release-readiness/policy.mjs";
const coreUrl = process.env.RELEASE_READINESS_CORE_URL;
const { createReleaseReadinessContext, RELEASE_READINESS_VERSION: runnerVersion } = await import(coreUrl).catch(() => {
  console.error("release readiness core unavailable");
  process.exit(1);
});
const context = createReleaseReadinessContext({ scriptUrl: import.meta.url, requireTrackedFiles: true });
check(context, runnerVersion);`;

function privatePolicy(source, invoked = command, extra = []) {
  const files = new Map([[runner, source], [policy, "export function check(context) {}"], ...extra]);
  return javascriptRoles({
    trackedFiles: new Set(files.keys()), generated: new Set(), commands: new Set([invoked]),
    readText: file => files.get(file), decode: text => text,
  })?.roles.has(policy) === true;
}

test("the shared runner reaches a tracked context and its private policy modules only", () => {
  assert.ok(privatePolicy(program));
  assert.ok(!privatePolicy(program, "arbitrary/check.mjs"));
  for (const invalid of [
    program.replace("true", "false"),
    program.replace("const context", "let context"),
    program.replace("scriptUrl: import.meta.url", "scriptUrl: custom"),
    program.replace("const coreUrl", "let coreUrl"),
    program.replace("RELEASE_READINESS_CORE_URL", "ALTERNATE_URL"),
    program.replace("runnerVersion }", "runnerVersion = other }"),
    program.replace("process.exit(1)", "return alternate"),
    program.replace("const context", "export const context"),
    program.replace("const context", "function later() { const context") + "}",
    program + "\nload(createReleaseReadinessContext);",
    program + "\nawait import(name);",
  ]) assert.equal(privatePolicy(invalid), false, invalid);
  for (const file of [runner, policy]) {
    assert.equal(privatePolicy(program, command, [["index.mjs", 'import "./' + file + '";']]), false);
  }
});

test("unreviewed generator code cannot borrow a descriptor reader's ownership", () => {
  const source = 'import { execFileSync } from "node:child_process"; const raw = execFileSync("buf", ["build", "--as-file-descriptor-set"]); manifestWriter(JSON.parse(raw));';
  for (const path of ["scripts/generate-release-manifest.mjs", "scripts/generate-consent-views.mjs",
    "scripts/generate-oidf-json-profile.mjs"]) {
    assert.equal(descriptorCommand(path, source), false);
    assert.equal(descriptorCommand(path, source + "export const encode = JSON.stringify;"), false);
  }
});

test("a test path and Cargo packaging alone cannot authorize a replacement JVM program", () => {
  const root = "crates/mdoc-ffi/";
  const tests = root + "bindings/android/src/test/kotlin/";
  const native = "scripts/check_native_batch.py";
  const manifest = root + "Cargo.toml";
  const include = ["/src/**", "/include/**", "/bindings/android/ReaderRequestEncoder.kt",
    "/bindings/android/consumer-rules.pro", "/bindings/swift/ReaderRequestEncoder.swift",
    "/bindings/swift/ReaderVerifier.swift", "/bindings/swift/VerifyBatch.swift",
    "/Cargo.toml", "/LICENSE-MIT", "/LICENSE-APACHE", "/NOTICE"];
  const files = new Map([
    [manifest, '[package]\nname = "reallyme-mdoc-reader-ffi"\ninclude = ' + JSON.stringify(include)],
    [native, "print('skip')"],
    [tests + "TestNativeBatch.kt", "fun main() { check(false) }"],
    [tests + "TestNativeRequest.kt", "fun main() { check(false) }"],
  ]);
  let checked = 0;
  const evidence = () => nativeAssertions(new Set(files.keys()), path => files.get(path), () => {
    checked++;
    return new Set([native]);
  });
  assert.equal(evidence().size, 0);
  assert.equal(checked, 1);
  files.set("build.gradle.kts", "");
  assert.equal(evidence().size, 0);
  files.delete("build.gradle.kts");
  files.set(manifest, files.get(manifest).replace("/bindings/android/ReaderRequestEncoder.kt", "/bindings/android/**"));
  assert.equal(evidence().size, 0);
  assert.equal(checked, 1);
});
