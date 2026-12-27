// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import { MAX_DEPTH, MAX_SOURCE_BYTES } from "../scripts/protobuf-lex.mjs";
import { analyzeProtobufBindings, assertProtobufSources } from "../scripts/protobuf-source.mjs";
import { createConsumer, runConsumer, stageFiles } from "./runner-fixtures.mjs";

function inspect(entries, readBytes) {
  const files = new Map(entries);
  const collector = createDiagnosticCollector();
  const failures = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: file => files.get(file), readBytes,
    collector, fail: message => failures.push(message),
  });
  assert.equal(collector.hasErrors(), failures.length > 0);
  return collector.all();
}

function schema(source) {
  return inspect([["rules.proto", source]]);
}

test("FileOptions forbid Rust calling conventions, both on extensions and on assignments", () => {
  for (const field of [
    "rust_signature", "rust_lifetime", "lifetimes", "borrowed", "borrow_lifetime", "borrow_receiver",
    "trait", "rust_traits", "trait_bounds", "supertraits", "outlives", "impl_fn", "pub_fn", "rust_shim",
  ]) {
    for (const source of [
      "extend .google.protobuf.FileOptions {\n  optional string " + field + " = 51111;\n}",
      "option (company.bindings)." + field + ' = "value";',
      "option (company.bindings) = { methods: [{ " + field + ': "value" }] };',
    ]) {
      const issues = schema(source);
      assert.equal(issues.length, 1, source);
      assert.equal(issues[0].rootCause, "rust-file-options", source);
      assert.equal(issues[0].line, source.startsWith("extend") ? 2 : 1);
      assert.equal(issues[0].classification, "policy-violation");
    }
  }
});

test("custom file options cannot hide a signature or forwarding target inside a literal", () => {
  for (const option of [
    'option (extension) = "pub fn call(x: &str) { call_impl(x) }";',
    'option (extension) = { delegate: "call_impl" };',
    'option (extension) = "pub " /* join */ "trait Source {}";',
    String.raw`option (extension) = "\x70ub\040fn call()";`,
    'option (extension) = { result: "&\'view [u8]" };',
    'extend google.protobuf.FileOptions { optional string text = 52222 [default = "pub async fn call()"]; }',
    'extend google.protobuf.FileOptions { optional string rust_fn_signature = 52222 [(hint) = { flag: true }]; }',
  ]) {
    const [issue] = schema(option);
    assert.equal(issue?.rootCause, "rust-file-options", option);
    assert.doesNotMatch(issue.message, /call_impl|Source|view/u);
  }
});

test("file option ownership follows nested, qualified and recursive message types across schemas", () => {
  const extension = ["options.proto", `package config;
    import "values.proto";
    extend /* metadata */ google.protobuf.FileOptions { repeated .values.Module config = 52123; }`];
  const values = ["values.proto", `package values;
    message Module {
      message Entry { oneof item { Details detail = 1; } }
      map<string, Entry> entries = 1;
    }
    message Details {
      Module parent = 1;
      repeated string receiver_lifetime = 2;
    }`];
  const unrelated = ["wire.proto", "package wire; message Details { string trait_bounds = 1; }"];
  for (const files of [[extension, values, unrelated], [unrelated, values, extension]]) {
    assert.deepEqual(inspect(files).map(d => [d.file, d.line, d.rootCause]),
      [["values.proto", 8, "rust-file-options"]]);
  }
  assert.deepEqual(inspect([values, unrelated]), []);
});

test("wire data, durations, metadata, other extension scopes and Rust implementations remain valid", () => {
  const source = `syntax = "proto2";
    // extend google.protobuf.FileOptions { optional string trait_bound = 52225; }
    message Wire { optional string lifetime = 1; optional bytes signature = 2; }
    message Policy { optional uint64 token_lifetime_secs = 1; optional string native_type = 2; }
    extend google.protobuf.MessageOptions { optional Wire statement = 52223; }
    extend google.protobuf.FileOptions { optional Policy settings = 52222; }
    option (settings) = { token_lifetime_secs: 3600 native_type: "U64" };
    message Record { option (statement).lifetime = "pub fn example()"; }
    enum Selection { NONE = 0; ITEM = 1; }
    extend google.protobuf.FileOptions { repeated Selection selected = 52224; }
    option (selected) = ITEM;`;
  assert.deepEqual(inspect([
    ["wire.proto", source],
    ["lib.rs", "pub(crate) fn read<'a, T: AsRef<str>>(s: &'a T) -> &'a str { s.as_ref() }"],
  ]), []);
});

test("excessive nesting and oversized schemas remain blocking verification failures", () => {
  for (const source of [
    "option (x) = " + "{".repeat(MAX_DEPTH + 1) + "}".repeat(MAX_DEPTH + 1) + ";",
    "option (x) = { lifetime: [ };",
    "package " + "nested.".repeat(MAX_DEPTH) + "item;",
    "message A {".repeat(MAX_DEPTH + 1) + "}".repeat(MAX_DEPTH + 1),
    " ".repeat(MAX_SOURCE_BYTES + 1),
  ]) assert.ok(schema(source).some(d => d.rule === "EVIDENCE-004"));
});

test("native generators are rejected without a schema or a configured generator inventory", () => {
  for (const [file, source] of [
    ["tools/generation/generate-native.py", "main()"],
    ["scripts/generate_native.py", "main()"],
    ["scripts/native-api.mjs", 'const declaration = "pub fn " + name;'],
    ["scripts/native-operations.mjs", 'const dest = module + ".native-api.json";'],
    ["scripts/native-code.mjs", 'writeFileSync("bindings.rs", "pub fn bind() { bind_impl() }");'],
    ["scripts/generate-native-bindings.cjs", 'const decl = "pub trait Port {}";'],
    ["tools/codegen/emitter.rs", 'fn emit() { let decl = "pub fn run() {}"; }'],
    ["misc/project.py", 'def render(): return f"pub fn {name}()"'],
    ["tools/output.mjs", 'writeFileSync("view.rs", `pub fn ${name}() { ${name}_impl() }`);'],
  ]) {
    const issues = inspect([[file, source]]);
    assert.equal(issues[0]?.rootCause, "repository-native-generator", file);
    assert.equal(issues[0].file, file);
  }
});

test("wire records and private consumer probes alone do not declare a native API", () => {
  const emitter = "scripts/generate-wire-projections.mjs";
  const wire = [
    'const record = "pub struct " + message.name + " { " + fields + " }";',
    'const labels = "pub enum " + enumeration.name + " { " + variants + " }";',
    'const probe = "fn verify(value: &Message) { let _ = value.id(); }";',
    'const borrow = header ? "borrow, " : "";',
    'const attribute = "#[serde(" + borrow + "default)]";',
    `const reader = "fn read<'de>(input: &'de str) {}";`,
  ].join("\n");
  assert.deepEqual(inspect([[emitter, wire]]), []);
  assert.deepEqual(inspect([["scripts/native-models.mjs", wire +
    '\nwriteFileSync("messages.rs", record + labels); spawnSync("rustfmt", ["messages.rs"]);']]), []);
  for (const [file, source] of [
    [emitter, wire + '\nconst shim = "pub fn check() { check_impl() }";'],
    [emitter, wire + '\nconst port = "pub trait Storage {}";'],
  ]) {
    assert.ok(inspect([[file, source]]).some(d => d.rootCause === "repository-native-generator"));
  }
  const unowned = inspect([
    ["user.proto", "message User { string id = 1; }"],
    [emitter, wire],
    ["src/generated/user.rs", "pub struct User { pub id: String }"],
  ]);
  assert.ok(unowned.some(d => d.file === "src/generated/user.rs" && d.severity === "error"));
});

test("borrow inference is forbidden even in a reviewed JavaScript or TypeScript generation input", () => {
  for (const [file, source] of [
    ["scripts/generate.mjs", 'function inferBorrow(type) { return type.startsWith("&"); }'],
    ["scripts/generate-views.mjs", 'const borrowed = type.startsWith("&");'],
    ["scripts/generate-wire.mjs", "const value = borrowed ?\n  \"&'a str\" : \"String\";"],
    ["scripts/generate-wire.mjs", "const value = \"&'a \" + borrowedType;"],
    ["tools/codegen/helpers.ts", 'const inferLifetime = (t: string) => t.includes("&");'],
    ["scripts/native-operations.mjs", 'const borrowedResult = output.includes("&");\nconst result = borrowedResult ? "&\'view " + t : t;'],
  ]) {
    const files = new Map([["input.proto", "message Input {}"], [file, source]]);
    const collector = createDiagnosticCollector();
    analyzeProtobufBindings({
      trackedFiles: new Set(files.keys()), readText: path => files.get(path), collector, fail: () => {},
    }, new Set(), { generatorInputs: new Set([file]) });
    assert.ok(collector.all().some(issue => issue.file === file && issue.rootCause === "rust-borrow-inference"), file);
  }
});

test("public Rust diagnostics require boundary verification without prescribing a signature DSL", () => {
  const issues = inspect([
    ["contract.proto", "message Input {}"],
    ["src/lib.rs", "pub fn pass<'a>(value: &'a str) -> &'a str { value }"],
  ]);
  const issue = issues.find(d => d.rule === "CONTRACT-002");
  assert.equal(issue?.severity, "error");
  assert.equal(issue.remediation, "verify-rust-contract-boundary");
  assert.match(issue.message, /Keep non-wire Rust signatures out of protobuf/u);
});

test("renamed emitters still fail alongside unrelated verification scripts", () => {
  const probe = `from pathlib import Path
from tempfile import TemporaryDirectory
with TemporaryDirectory() as temp:
    root = Path(temp)
    (root / "src").mkdir()
    (root / "Cargo.toml").write_text('[package]\\nname="probe"\\nversion="0.1.0"')
    source = str(Path.cwd() / "src/input.rs")
    fixture = (Path.cwd() / "fixtures/extra.rs").read_text()
    (root / "src/lib.rs").write_text("pub fn probe() {}" + fixture)
`;
  const issues = inspect([
    ["contract.proto", "message Input {}"],
    ["scripts/assemble.mjs", 'writeFileSync("bindings.rs", "pub fn read() { read_impl() }");'],
    ["scripts/inspect.mjs", 'assertContains("src/lib.rs", "pub fn read()");'],
    ["scripts/check.py", probe],
    ["scripts/export.py", probe + '(Path.cwd() / "tests/output.rs").write_text("pub fn read() {}")'],
  ]);
  assert.deepEqual(issues.filter(d => d.rootCause === "repository-native-generator").map(d => d.file),
    ["scripts/assemble.mjs", "scripts/export.py"]);
});

test("wire generators, native build utilities, assertions and quoted examples are separate from Rust emitters", () => {
  assert.deepEqual(inspect([
    ["scripts/generate-protos.mjs", 'spawnSync("buf", ["generate"]); // emit pub fn or inferBorrow'],
    ["scripts/native-build.mjs", 'spawnSync("cargo", ["build"]);'],
    ["scripts/native-proto-policy.mjs", 'assertContains("src/lib.rs", "pub fn submit(");'],
    ["scripts/check.mjs", 'process.stderr.write("checking"); assertContains("src/lib.rs", "pub fn submit(");'],
    ["scripts/generate-docs.py", '# pub fn sample()\nprint("lifetime")'],
    ["src/native_timestamp.rs", 'include!("generated/values.rs");'],
    ["test/codegen.test.mjs", 'import test from "node:test"; test("emits", () => assert.match(text, "pub fn run"));'],
    ["src/store.rs", "pub trait Store { fn read<'a>(&'a self) -> &'a str; }"],
  ]), []);
});

test("duplicate generated trees require the complete relative inventory and matching bytes", () => {
  const a = [["a/src/generated/wire/a.bin", "one"], ["a/src/generated/mod.rs", "mod wire;"]];
  const b = [["b/generated/mod.rs", "mod wire;"], ["b/generated/wire/a.bin", "one"]];
  const c = [["c/generated/mod.rs", "mod wire;"], ["c/generated/wire/a.bin", "two"]];
  for (const entries of [[...a, ...b, ...c], [...c, ...b, ...a]]) {
    const [issue, ...rest] = inspect(entries);
    assert.deepEqual(rest, []);
    assert.equal(issue?.rootCause, "duplicate-generated-tree");
    assert.equal(issue.file, "b/generated/mod.rs");
    assert.equal(issue.authoritativeSource, "a/src/generated/mod.rs");
  }
  assert.deepEqual(inspect([...a, ...c, b[0], ["b/generated/different.bin", "one"]]), []);
  assert.deepEqual(inspect([...a, ...b, ["b/generated/extra.rs", ""]]), []);
  const pair = [["gen/data.bin", ""], ["packages/client/generated/data.bin", ""]];
  assert.deepEqual(inspect(pair, file => Uint8Array.of(file.startsWith("gen/") ? 255 : 254)), []);
  assert.equal(inspect(pair, () => Uint8Array.of(0, 255))[0]?.rootCause, "duplicate-generated-tree");
  assert.deepEqual(inspect(pair, () => null).map(issue => issue.rule), ["EVIDENCE-004", "EVIDENCE-004"]);
});

test("the shared runner blocks file option DSLs before a consumer checker and reports the source in SARIF", () => {
  const root = createConsumer();
  writeFileSync(join(root, "schema.proto"), "extend google.protobuf.FileOptions {\n  optional string trait_bound = 50001;\n}\n");
  stageFiles(root, "schema.proto");
  const run = runConsumer(root);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /schema\.proto.*:2.*FileOptions/u);
  const report = runConsumer(root, undefined, {}, ["--check-protobuf-sources", "--format=sarif"]);
  assert.equal(report.status, 1, report.stderr);
  assert.match(report.stdout, /rust-file-options/u);
  assert.match(report.stdout, /schema\.proto/u);
});
