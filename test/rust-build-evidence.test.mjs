// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import { unsupportedInput } from "../scripts/rust-configuration.mjs";
import { rustTokens } from "../scripts/rust-native-declarations.mjs";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";
import { compileCommandLibrary, compileStagedTest, stagedTestBuilds } from "../scripts/rust-build-evidence.mjs";

const driver = "probes/build.py";
const observer = "probes/observer.rs";
const entry = "probes/input.rs";
const script = `import tempfile
import subprocess
from pathlib import Path
HERE = Path(__file__).resolve().parent
def main():
    with tempfile.TemporaryDirectory() as location:
        output = Path(location)
        (output / "src" / "observe.rs").write_bytes((HERE / "observer.rs").read_bytes())
        source = HERE / "input.rs"
        (output / "tests" / source.name).write_bytes(source.read_bytes())
        subprocess.run(["cargo", "test", "--locked", "--offline", "--test", source.stem], cwd=output, check=True)
if __name__ == "__main__":
    main()
`;
const callback = "pub fn verify<T>(expected: u8, run: impl FnOnce() -> T) -> T { assert!(expected > 0); run() }";
// An ambiguous name forces rustc to retain the defining module in MIR.
const integration = "mod data { pub const VALUE: u8 = 1; pub(super) fn verify() {} }\n" +
  "#[test] fn example() { assert_eq!(stage::observe::verify(data::VALUE, || 2), 2); }";

function scan(files, ...rustBuilds) {
  const collector = createDiagnosticCollector();
  assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: p => files.get(p),
    readBytes: p => Buffer.from(files.get(p)), collector, rustBuilds, fail: () => {} });
  const issues = collector.all().filter(d => d.file.endsWith(".rs"));
  assert.ok(issues.every(d => d.severity === "error"));
  return issues.map(d => d.rule).sort();
}

function prepare(t, module = callback, source = integration, extra = []) {
  const temp = mkdtempSync(join(tmpdir(), "test-target-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "snapshot");
  const packageRoot = join(temp, "scratch");
  const files = new Map([
    ["schema.proto", "message Request { string id = 1; } service Gate { rpc Verify(Request) returns (Request); }"],
    ["Cargo.toml", '[package]\nname="app"\nversion="0.1.0"\nedition="2024"\n'],
    ["src/lib.rs", ""], [driver, script], [observer, module], [entry, source], ...extra,
  ]);
  for (const dir of ["src", "probes"]) mkdirSync(join(root, dir), { recursive: true });
  for (const [path, contents] of files) writeFileSync(join(root, path), contents);
  for (const dir of ["src", "tests"]) mkdirSync(join(packageRoot, dir), { recursive: true });
  writeFileSync(join(packageRoot, "Cargo.toml"), files.get("Cargo.toml").replace("app", "stage"));
  writeFileSync(join(packageRoot, "src/lib.rs"), "pub mod observe;");
  writeFileSync(join(packageRoot, "src/observe.rs"), module);
  writeFileSync(join(packageRoot, "tests/input.rs"), source);
  const cargo = execFileSync("which", ["cargo"], { encoding: "utf8" }).trim();
  execFileSync(cargo, ["generate-lockfile", "--offline"], { cwd: packageRoot });
  const spec = { root, trackedFiles: new Set(files.keys()), cargo, driver, packageRoot, test: "input" };
  return { files, spec };
}

const missing = ["CONTRACT-001", "EVIDENCE-004", "EVIDENCE-004"];

test("only a fresh isolated Cargo test and compiled callback resolve both copies", t => {
  const { files, spec } = prepare(t);
  const proof = compileStagedTest(spec);
  assert.deepEqual(scan(files), missing);
  assert.deepEqual(scan(files, { test: entry, modules: [observer] }), missing);
  assert.deepEqual(scan(files, structuredClone(proof)), missing);
  assert.deepEqual(scan(files, proof), []);
  for (const [path, changed] of [[driver, script + "\n"], [entry, integration + "\n"],
    [observer, callback + "\n"], ["Cargo.toml", files.get("Cargo.toml") + "\n"], ["other.sh", "cargo test"]]) {
    assert.deepEqual(scan(new Map([...files, [path, changed]]), proof), missing);
  }
  assert.throws(() => compileStagedTest({ ...spec, cargo: "/missing/compiler" }), { code: "INVALID_COMPILER_INVENTORY" });
  assert.throws(() => compileStagedTest({ ...spec, packageRoot: spec.root }), { code: "INVALID_COMPILER_INVENTORY" });
  assert.throws(() => compileStagedTest({ ...spec, test: "../input" }), { code: "INVALID_COMPILER_INVENTORY" });
});

test("a second consumer and a compiled but unused observer remain blocking", t => {
  const { files, spec } = prepare(t, callback, integration, [["publish.sh", "cp probes/observer.rs release"]]);
  assert.deepEqual(scan(files, compileStagedTest(spec)), ["CONTRACT-001", "EVIDENCE-004"]);
  const escaped = script.replace('        subprocess.run(["cargo"',
    '        subprocess.run(["cp", str(source), "deploy.rs"], check=True)\n        subprocess.run(["cargo"');
  const shared = prepare(t, callback, integration, [[driver, escaped]]);
  assert.deepEqual(scan(shared.files, compileStagedTest(shared.spec)), missing);
  const unused = prepare(t, callback, integration.replace("stage::observe::verify(data::VALUE, || 2)", "2"));
  assert.deepEqual(scan(unused.files, compileStagedTest(unused.spec)), ["CONTRACT-001", "EVIDENCE-004"]);
});

test("independent request, record and wire checks survive a real test build", t => {
  const module = "pub struct Request { pub id: String }\n" + callback.replace("expected: u8", "expected: Request")
    .replace("expected > 0", "!expected.id.is_empty()") + "\n#[cfg(test)] fn wire() { serde_json::to_vec(&1); }";
  const { files, spec } = prepare(t, module, integration.replace("data::VALUE", 'stage::observe::Request { id: "x".into() }'));
  assert.deepEqual(scan(files, compileStagedTest(spec)), ["CONTRACT-001", "CONTRACT-001", "CONTRACT-003"]);
});

const cli = new Map([
  ["Cargo.toml", '[package]\nname="example"\nversion="0.1.0"\nedition="2024"\n'],
  ["src/main.rs", "fn main() -> Result<(), example::Failure> { example::run(std::env::args_os().skip(1)) }"],
  ["src/lib.rs", `mod arguments;
#[derive(Debug)]
pub struct Failure;
fn consume(input: &arguments::Options) -> Result<(), Failure> {
    if input.out.is_empty() { Err(Failure) } else { Ok(()) }
}
pub fn run(args: impl IntoIterator<Item=std::ffi::OsString>) -> Result<(), Failure> {
    let options = arguments::parse(args)?;
    consume(&options)
}`],
  ["src/arguments.rs", `use std::ffi::{OsString, OsStr};
use crate::Failure;
pub(super) struct Options { pub(super) out: OsString }
pub(super) fn parse(args: impl IntoIterator<Item=OsString>) -> Result<Options, Failure> {
    let mut iter = args.into_iter();
    if iter.next().as_deref() != Some(OsStr::new("--output")) { return Err(Failure); }
    Ok(Options { out: iter.next().ok_or(Failure)? })
}`],
  ["contract.proto", "message Label { string text = 1; }"],
]);

function command(t, ...changes) {
  const root = mkdtempSync(join(tmpdir(), "command-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new Map([...cli, ...changes]);
  mkdirSync(join(root, "src"));
  for (const [path, text] of files) writeFileSync(join(root, path), text);
  const cargo = execFileSync("which", ["cargo"], { encoding: "utf8" }).trim();
  execFileSync(cargo, ["generate-lockfile", "--offline"], { cwd: root });
  const spec = { root, trackedFiles: new Set(files.keys()), cargo, binary: "example", manifest: "Cargo.toml" };
  const proof = compileCommandLibrary(spec);
  return scan(files, proof).filter(rule => rule === "CONTRACT-001");
}

test("a private options record needs an exclusive compiled command pipeline", t => {
  assert.ok(scan(cli).includes("CONTRACT-001"));
  assert.deepEqual(command(t), []);
  for (const change of [
    ["src/main.rs", "fn main() {}"],
    ["src/lib.rs", cli.get("src/lib.rs") + "\nfn save(_: &arguments::Options) {}"],
    ["src/lib.rs", '#[cfg(not(target_arch = "wasm32"))]\n' + cli.get("src/lib.rs")],
    ["src/arguments.rs", cli.get("src/arguments.rs").replace('"--output"', '"ordinary"')],
    ["contract.proto", "message Options { string remote = 1; }"],
  ]) assert.ok(command(t, change).length, change[0]);
});

test("protected staging passes only build inputs and requires a fresh external compile", t => {
  const { files, spec } = prepare(t);
  const { root, trackedFiles, ...request } = spec;
  const source = { root, trackedFiles };
  const previous = process.env.RELEASE_READINESS_CI_STAGED_TEST;
  t.after(() => {
    if (previous === undefined) delete process.env.RELEASE_READINESS_CI_STAGED_TEST;
    else process.env.RELEASE_READINESS_CI_STAGED_TEST = previous;
  });
  delete process.env.RELEASE_READINESS_CI_STAGED_TEST;
  assert.deepEqual(stagedTestBuilds(source), []);
  for (const invalid of ["{", null, { ...request, roles: {} }, { ...request, features: [1] },
    { ...request, packageRoot: root }, { ...request, cargo: "cargo" }, { ...request, test: "../input" }]) {
    process.env.RELEASE_READINESS_CI_STAGED_TEST = invalid === "{" ? invalid : JSON.stringify(invalid);
    assert.throws(() => stagedTestBuilds(source), { code: "INVALID_COMPILER_INVENTORY" });
  }
  process.env.RELEASE_READINESS_CI_STAGED_TEST = JSON.stringify(request);
  assert.deepEqual(scan(files, ...stagedTestBuilds(source)), []);
  writeFileSync(join(request.packageRoot, "src/observe.rs"), "invalid Rust");
  assert.throws(() => stagedTestBuilds(source), { code: "INVALID_COMPILER_INVENTORY" });
});

test("a macro path fragment before a fat arrow does not resolve a module", () => {
  const inspect = expansion => unsupportedInput(rustTokens(`macro_rules! map {
    ($value:expr, { $($source:path => $target:path),+ }) => { ${expansion} };
  }`), new Set(), "src/lib.rs", new Set(["src/lib.rs"]), new Set(), { wasm: false });
  assert.equal(inspect("match $value { $($source => $target),+ }"), undefined);
  for (const item of ['#[path = "../private.rs"] mod private;', "#[path = $target] mod child;",
    'include!("../private.rs");', '#[cfg_attr(test, path = "/absolute.rs")] mod other;']) {
    assert.match(inspect(item), /unresolved Rust include or module path|unverified conditional compilation/u);
  }
});
