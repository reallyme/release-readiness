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

test("file extensions cannot select receiver semantics or encode a native method table", () => {
  const extension = "extend google.protobuf.FileOptions { repeated Binding selected = 53001; }";
  for (const declaration of [
    "enum Binding { REQUEST_BORROWED_ENV = 0; }",
    "enum Binding { RECEIVER_SHARED = 0; }",
    "message Binding { string name = 1; Output result = 2; Owner owner = 3; Input input = 4; }",
    "message Binding { repeated NativeOperationSignature methods = 1; }",
  ]) {
    assert.equal(schema(extension + declaration)[0]?.rootCause, "rust-file-options", declaration);
    assert.deepEqual(schema(declaration), []);
  }
  assert.deepEqual(schema(extension + "message Binding { string name = 1; Owner owner = 2; uint32 limit = 3; }"), []);
});

test("generated Rust forwarding functions are detected in macro arms and method implementations", () => {
  const file = "src/generated/module.rs";
  for (const source of [
    "macro_rules! bind { (read) => { pub fn read(x: X) -> Y { read_impl(x) } }; }",
    "impl Store { pub async fn load(&self) -> Result<()> { self.load_impl().await } }",
    "impl Store { pub const fn new() -> Self { return Self::new_impl(); } }",
  ]) {
    assert.equal(inspect([[file, source]])[0]?.rootCause, "generated-rust-forwarder", source);
    assert.deepEqual(inspect([["src/module.rs", source]]), []);
  }
  for (const source of [
    'pub extern "C" fn load() { load_impl() }',
    "pub fn load() -> String { load_impl().to_string() }",
    "pub fn load() { read_impl() }",
    "pub fn load() { let result = load_impl(); consume(result) }",
    "// pub fn load() { load_impl() }",
  ]) assert.deepEqual(inspect([[file, source]]), []);
});

test("descriptor projections do not excuse Rust method generation or borrow inference", () => {
  const emitter = "scripts/generate-views.mjs";
  const wire = [
    "const records = schemaMessages(schema);",
    "const view = borrowed ? \"<'a>\" : \"\";",
    'const getter = "pub const fn {key}(&self) -> u32 {{ self.{key} }}";',
    'const accessor = "pub fn as_str(self) -> &\'static str { self.wire_label() }";',
  ].join("\n");
  assert.deepEqual(inspect([[emitter, wire]]), []);
  for (const suffix of [
    'const caller = "pub fn go() { go_impl() }";',
    'const api = "pub fn " + method.name + "(...)";',
    'const result = borrowedResult ? "&\'view str" : "String";',
    'const borrowed = rustType.startsWith("&");',
  ]) assert.equal(inspect([[emitter, wire + "\n" + suffix]]).length, 1, suffix);
  assert.equal(inspect([["generated/sdk.rs", "pub fn get<T>() -> T { Self::get_impl::<T>() }"]])[0]?.rootCause,
    "generated-rust-forwarder");
});

test("a wire descriptor does not authorize selecting borrows from Rust field types", () => {
  const file = "scripts/native-records.mjs";
  const wire = 'const records = schemaMessages(schema); const borrowed = new Set(["Request"]);\n';
  const conversion = 'if (borrowed.has(owner) && type === "String") type = "&\'a str";';
  for (const source of [
    conversion,
    'if (type == "Vec<u8>" && borrowed.has(owner)) { type = "&\'data [u8]"; }',
  ]) {
    const [issue] = inspect([[file, wire + source]]);
    assert.equal(issue?.rootCause, "rust-borrow-inference");
    assert.equal(issue.line, 2);
  }
  for (const source of [
    'if (borrowed.has(owner)) type = "&\'a str";',
    'if (borrowed.has(owner) && type === "String") type = "BoundedText";',
    'if (borrowed.has(owner) && type === "String") check(); type = "&\'a str";',
  ]) assert.deepEqual(inspect([[file, wire + source]]), []);
});

test("a nested Rust call table cannot replace a FileOptions signature", () => {
  const body = "message Operations { message Store { message Load { Types.RefBytes returns = 1; } } }";
  const types = "message Types { message RefBytes {} }";
  for (const order of [types + body, body + types]) {
    const source = "package service; message NativeOperations {" + order + "}";
    assert.equal(schema(source)[0]?.rootCause, "rust-signature-markers");
    assert.deepEqual(schema(source.replace("NativeOperations", "Receipt")), []);
    assert.deepEqual(schema(source.replace("returns", "payload")), []);
  }
});

test("an explicit higher-ranked FFI assertion is distinct from inferring an output borrow", () => {
  const file = "scripts/generate-native-abi.mjs";
  const probe = 'checks.push("const _: " + (lifetime ? "for<\'local> " : "") + abi + "fn(" + args + ") = crate::call;");';
  assert.deepEqual(inspect([[file, probe]]), []);
  assert.equal(inspect([[file, probe + 'const borrowedResult = output.includes("&");']])[0]?.rootCause,
    "rust-borrow-inference");
});

test("Rust callback directives require a path followed by a call signature", () => {
  const signature = "//   read(record: &[u8]) -> Result<Record, Failure>";
  for (const kind of ["callbacks", "signatures"]) {
    const directive = "// Rust " + kind + ": storage/port.rs#Store";
    const [issue] = schema(["syntax = \"proto3\";", directive, signature].join("\n"));
    assert.equal(issue?.rootCause, "rust-signature-markers");
    assert.equal(issue?.line, 2);
    assert.equal(schema(directive + "\n//   [wire] Storage::get(&self) -> u32")[0]?.rootCause, "rust-signature-markers");
    assert.deepEqual(schema(directive + "\n// The operation reads an existing record."), []);
    assert.deepEqual(schema("// Rust " + kind + ": wire compatibility\n" + signature), []);
  }
});

test("receiver dictionaries and Rust-only access views cannot encode ownership in nested messages", () => {
  const cases = [
    "package native; message ExclusiveReceiver {} message FillCall { ExclusiveReceiver receiver = 1; }",
    "message CoreOperations { message BoolType {} message OwnedReceiver {} " +
      "message ValueMethods { message Read { BoolType returns = 1; OwnedReceiver receiver = 2; } } }",
    "message StorageOperations { message ResultRecord {} message ReadStore {} " +
      "message Fetch { ResultRecord returns = 1; ReadStore receiver = 2; } }",
    "message NativeAccess { message BorrowedStr {} message User { BorrowedStr as_str = 1; } }",
    "message NativeRecords { message BorrowedBytes {} message Input { BorrowedBytes data = 1; } }",
    "extend .google.protobuf.MethodOptions { optional bool borrow_key = 51017; }",
  ];
  for (const src of cases) assert.equal(schema(src)[0]?.rootCause, "rust-signature-markers", src);
  assert.deepEqual(schema("message BookOperations { message Loan { string returns = 1; } }"), []);
  assert.deepEqual(schema("message Catalog { message BorrowedStr {} message Loan { BorrowedStr value = 1; } }"), []);
  assert.deepEqual(schema("extend google.protobuf.MethodOptions { optional bool requires_key = 51017; }"), []);
});

test("wire views and sealed codecs do not grant authority for Rust signature templates", () => {
  const file = "scripts/generate-sdk.mjs";
  const src = [
    "const fields = descriptor.messageType.map(messageFields);",
    'const readers = "mod sealed { pub trait Read {} pub trait Write {} }";',
    'const allowed = "pub trait Wire: Message + sealed::Read + serde::Serialize {}";',
    'const wasm = ["#[wasm_bindgen(js_name = read)]", "pub fn " + name + "(input: &[u8]) -> u32 { decode(input) }"];',
  ].join("\n");
  assert.deepEqual(inspect([[file, src]]), []);
  for (const code of [
    'lines.push("pub fn " + signature + " {");',
    'lines.push("pub fn " + method.name + "(" + parameters + ")");',
    'const closure = "pub fn with_stack<R>(operation: impl FnOnce() -> R) -> R {";',
    'const port = "pub trait Provider { fn load(&self); }";',
    'const shim = "pub fn sign() { sign_impl() }";',
    'const lifetime = fields.some(type => type.includes("\'a")) ? "<\'a>" : "";',
  ]) assert.equal(inspect([[file, src + "\n" + code]]).length, 1, code);
});

test("a descriptor driver must still reject local signature generation", () => {
  const file = "scripts/generate_native.py";
  const buf = 'subprocess.run(["buf", "build", "--as-file-descriptor-set", "-o", descriptor], check=True)';
  assert.deepEqual(inspect([[file, buf]]), []);
  for (const extra of ['lines.append("pub fn " + method)', 'write("core.native-api.json", api)']) {
    assert.equal(inspect([[file, buf + "\n" + extra]])[0]?.rootCause, "repository-native-generator");
  }
});

test("a local option definition cannot impersonate a shared wire view", () => {
  const definition = 'package buffa.ext; extend google.protobuf.FileOptions { repeated string borrowed = 50001; }';
  const source = 'import "buffa/ext/options.proto"; enum Kind { NONE = 0; } ' +
    'option (buffa.ext.file).adapters = { borrowed { file: "kind.rs" name: "Kind" ' +
    'source { kind: NATIVE_BORROWED_SOURCE_ENUM source: ".Kind" } } };';
  const findings = inspect([["buffa/ext/options.proto", definition], ["data.proto", source]]);
  assert.deepEqual(findings.map(f => f.file).sort(), ["buffa/ext/options.proto", "data.proto"]);
});

test("only option-backed selector enums describe Rust calling conventions", () => {
  for (const name of ["CALL_RECEIVER_SHARED", "GRANT_RECEIVER_BORROW", "OIDC_SIGNATURE_BORROWED_FLAG"]) {
    const values = "enum Role { ROLE_UNKNOWN = 0; " + name + " = 1; }";
    const extension = "extend google.protobuf.EnumValueOptions { Role role = 50177; }";
    assert.equal(schema(values + extension)[0]?.rootCause, "rust-signature-markers", name);
    assert.deepEqual(schema(values + "message Label { Role role = 1; }"), []);
  }
  const identifier = "message Id { enum Op { TEXT_OPERATION_AS_STR = 0; } repeated Op operation = 1; }";
  assert.equal(schema(identifier + "extend google.protobuf.FileOptions { Id id = 51123; }")[0]?.rootCause, "rust-file-options");
});

test("a generated mirror cannot duplicate a distributed Rust source tree", () => {
  const files = [["crates/store/src/read.rs", "pub mod read;"], ["crates/log/src/log.rs", "pub mod log;"]];
  const copy = files.map(([path, content]) => ["native/generated/" + path, content]);
  const [issue] = inspect([...files, ...copy]);
  assert.equal(issue?.rootCause, "duplicate-generated-tree");
  assert.equal(issue.authoritativeSource, "crates/log/src/log.rs");
  assert.deepEqual(inspect([...files, copy[0], [copy[1][0], "pub mod write;"]]), []);
  assert.deepEqual(inspect([files[0], ...copy]), []);
});

test("qualified Rust shims include generic calls but exclude real wrappers and ABI entry points", () => {
  const generated = code => inspect([["src/generated/view.rs", code]]);
  assert.equal(generated("pub fn read<T>() { crate::inner::read_impl::<T>() }")[0]?.rootCause, "generated-rust-forwarder");
  assert.equal(generated("pub fn read() { super::read_impl() }")[0]?.rootCause, "generated-rust-forwarder");
  assert.deepEqual(generated("pub fn read() { crate::inner::read_impl().validate() }"), []);
  assert.deepEqual(generated('pub extern "C" fn read() { super::read_impl() }'), []);
});

test("type name heuristics cannot decide Rust ownership across emitter statements", () => {
  const check = source => inspect([["generate-fields.mjs", "const input = schemaMessages(schema);\n" + source]]);
  for (const predicate of ['owner.startsWith("Proof")', 'owner.endsWith("Fields")']) {
    const decision = "const asView = " + predicate + ";\n";
    for (const choice of ['"String" : "&\'a str"', '"&\'a Value" : "Value"', '"<\'a>" : ""']) {
      assert.equal(check(decision + "type = asView ? " + choice + ";")[0]?.rootCause, "rust-borrow-inference");
    }
    assert.deepEqual(check(decision + 'attr = asView ? "borrow, " : "";'), []);
    assert.deepEqual(check(decision + 'type = "&\'a str";'), []);
  }
  assert.deepEqual(check('const view = field.isView; type = view ? "&\'a str" : "String";'), []);
});

test("empty native selectors require both a resolved field and a matching Rust mapping", () => {
  const source = "package sdk.native.v1; message Types { message Loan {} message State { Loan value = 1; } }";
  const emit = 'const schema = "sdk/views.proto"; const output = "view.rs"; const types = { Loan: "&\'a str" };';
  const check = (schema, generator) => inspect([["proto/sdk/views.proto", schema], ["tools/views.mjs", generator]]);
  assert.equal(check(source, emit)[0]?.rootCause, "rust-signature-markers");
  assert.deepEqual(check(source, emit.replace("sdk/views.proto", "other/views.proto")), []);
  assert.deepEqual(check(source, emit.replace("Loan:", "Another:")), []);
  assert.deepEqual(check(source, emit.replace("&'a str", "String")), []);
  assert.deepEqual(check(source.replace("Loan {}", "Loan { string id = 1; }"), emit), []);
  assert.deepEqual(check(source.replace("Loan value", "string value"), emit), []);
  assert.deepEqual(check(source.replace("sdk.native", "sdk.transport"), emit), []);
  const imported = "package sdk.native.v1; message Loan {}";
  assert.deepEqual(inspect([["proto/sdk/views.proto", source.replace("message Loan {}", "")],
    ["proto/sdk/other.proto", imported], ["tools/views.mjs", emit]]), []);
});

test("native marker checks follow Python tuple mappings, result aliases and facade exports", () => {
  const check = (file, schema, table) => inspect([["local.proto", "package native.v1; " + schema],
    [file, 'schema = "local.proto"; output = "api.rs"; ' + table]]);
  const view = "message Owner { message Context {} oneof input { Context context = 1; } }";
  const mapping = 'bindings = [("context", ".Owner.Context", "&\'a mut dyn Provider")]';
  assert.equal(check("tools/create_views.py", view, mapping)[0]?.rootCause, "rust-signature-markers");
  assert.deepEqual(check("tools/create_views.py", view, mapping.replace(".Owner.", ".Other.")), []);
  const aliases = "message Types { message ResultOf { message Error {} } } message Read { Types.ResultOf.Error target = 1; }";
  const alias = 'target = "ResultOf.Error"; code = "pub type " + name + "<T> = Result<T, Error>";';
  assert.equal(check("tools/views.mjs", aliases, alias)[0]?.rootCause, "rust-signature-markers");
  const facade = "message FacadeExports { message FromStore {} FromStore store = 1; }";
  const emit = 'owner = "FacadeExports"; key = "From" + symbol; body = "pub use " + target;';
  assert.equal(check("tools/views.mjs", facade, emit)[0]?.rootCause, "rust-signature-markers");
  assert.deepEqual(check("tools/views.mjs", facade, emit.replace("From", "To")), []);
});

test("a generic storage parameter is native when selected by a fieldless type", () => {
  const schema = "package sdk.native.v1; message StorageRecord {} message Versioned { StorageRecord record = 1; }";
  const code = 'schema = "owners.proto"; output = "owner.rs"; types = [["StorageRecord", "T"]]; ' +
    'generic = "<T>"; body = "pub struct Versioned" + generic;';
  const check = source => inspect([["owners.proto", schema], ["scripts/generate-owners.mjs", source]]);
  assert.equal(check(code)[0]?.rootCause, "rust-signature-markers");
  assert.deepEqual(check(code.replace('"<T>"', '"<U>"')), []);
  assert.deepEqual(check(code.replace('"T"', '"StorageRecord"')), []);
});

test("name-based Rust borrow checks follow lexical bindings and inline choices", () => {
  const check = (body, file = "scripts/generate-records.mjs") =>
    inspect([[file, "const wire = schemaMessages(input);\n" + body]]);
  for (const code of [
    'const type = owner.name.endsWith("Fields") ? "&\'a str" : "String";',
    'const flag = owner.name.endsWith("Fields"); const view = flag; type = view ? "&\'a str" : "String";',
    'const flag = isLocal && type.name.startsWith("Proof"); if (flag) { output = "&\'key Key"; }',
    'if (!name.endsWith("Fields")) type = "Value"; else type = "&\'a Value";',
    'const flag = name.endsWith("Fields"); fields.map(f => flag ? "<\'a>" : "");',
  ]) assert.equal(check(code)[0]?.rootCause, "rust-borrow-inference", code);
  assert.equal(check(
    'const mode: boolean = type.name.startsWith("Proof");\nconst output = mode ? "&\'a Value" : "Value";',
    "generate-records.ts")[0]?.line, 3);
  const route = 'function route(name) { const view = name.endsWith("Fields"); return view; }\n';
  assert.deepEqual(check(route + 'function render(view) { return view ? "&\'a str" : "String"; }'), []);
  assert.deepEqual(check('const flag = name.endsWith("Fields"); fields.map(flag => flag ? "&\'a str" : "String");'), []);
  assert.deepEqual(check('if (name.endsWith("Fields")) log("seen"); type = "&\'a str";'), []);
});

test("an empty selector cannot choose a Rust generic alias or wrapped parameter", () => {
  const schema = "package native.v1; message Item {} message Choice { Item value = 1; }";
  const check = source => inspect([["selector.proto", schema], ["scripts/generate-choices.mjs",
    'const file = "selector.proto"; const output = "choice.rs"; const records = schemaMessages(file); ' + source]]);
  const generic = 'const parameters = "<T>"; const fields = { Item: "Receipt<T>" };';
  const alias = 'const map = [["Item", ["<T>", "Result<T, Failure>"]]]; const code = "pub type " + name;';
  for (const source of [generic, alias]) assert.equal(check(source)[0]?.rootCause, "rust-signature-markers");
  assert.deepEqual(check(generic.replace("Receipt<T>", "Receipt<Wire>")), []);
  assert.deepEqual(check(generic.replace("<T>", "<U>")), []);
  assert.deepEqual(check(alias.replace("pub type ", "wire ")), []);
});

test("file options cannot construct generic Rust owners or alias a native type", () => {
  for (const source of [
    'option (native_module) = { records: { plain_constructor: { constant: true } } };',
    'option (sdk).records = { generics: "<TCore," " TPorts>" };',
    'message NativeAlias { string rust_type = 1; } extend google.protobuf.FileOptions { repeated NativeAlias aliases = 53412; }',
  ]) assert.equal(schema(source)[0]?.rootCause, "rust-file-options");
  assert.deepEqual(schema(`message RustAlias { string message_name = 1; string alias = 2; }
    extend google.protobuf.FileOptions { RustAlias rust_alias = 51203; }
    option (rust_alias) = { message_name: "UserKV" alias: "UserKv" };`), []);
});

test("selector options resolve Rust argument and return conventions through recursive records", () => {
  for (const value of ["ACCESS_MODE_BORROW_SERVER", "ACCESS_MODE_ASYNC_FREE", "STORE_RESULT_BORROW",
    "TOKEN_SIGNATURE_SHARED_CLIENT_ID_REF", "PORT_ARGUMENT_BORROWED", "STORAGE_MODE_BORROWED_RECORD"]) {
    const fields = `enum Mode { DEFAULT = 0; ${value} = 1; } message Group { Group child = 1; Mode mode = 2; }`;
    assert.deepEqual(schema(fields), []);
    const errors = schema(fields + " extend google.protobuf.EnumValueOptions { Group roles = 52000; }");
    assert.deepEqual(errors.map(e => e.rootCause), ["rust-signature-markers"], value);
  }
});

test("a constructor and a shared receiver must belong to the same option table", () => {
  const fields = "enum Mode { UNKNOWN = 0; ROUTE_API_MODE_SHARED = 1; ROUTE_API_MODE_CONSTRUCTOR = 2; }";
  const extension = "extend google.protobuf.EnumValueOptions { Mode mode = 52111; }";
  assert.equal(schema(fields + extension)[0]?.rootCause, "rust-signature-markers");
  assert.deepEqual(schema(fields), []);
  assert.deepEqual(schema(fields.replace("ROUTE_API_MODE_CONSTRUCTOR", "SORT_MODE_BY_VALUE") + extension), []);
});

test("Rust projections cannot turn bytes or empty binding fields into live trait objects", () => {
  for (const tuple of [
    '["Config.signer", ["TYPE_BYTES", "Arc<dyn RequestSigner + Send + Sync>", false]]',
    '["Config.floor", ["TYPE_BYTES", "[&\'a dyn RollbackFloor; 2]", false]]',
    '["clock", "SharedClockBinding", "Option<Arc<dyn Clock>>"]',
  ]) {
    const source = 'const mappings = [' + tuple + '];\nconst emit = field => "pub struct " + field.name;';
    const file = "scripts/router-views.mjs";
    const check = body => inspect([["input.proto", "message Input {}"], [file, body]]);
    assert.deepEqual(check(source).map(d => [d.rootCause, d.line]), [["repository-native-generator", 1]]);
    assert.deepEqual(check(source.replace("pub struct ", "expected ")), []);
    assert.deepEqual(check(source.replace("dyn ", "")), []);
  }
  const fields = 'const fields = [["Record.digest", ["TYPE_BYTES", "[u8; 32]", false]]];';
  assert.deepEqual(inspect([["scripts/generate.mjs", fields +
    '\nconst output = "pub struct Event {}"; const visitor = "fn validate(input: &dyn Visitor) {}";']]), []);
});

test("descriptor records and domain predicates need evidence of a generated Rust signature", () => {
  const script = "scripts/generate-native.py";
  const source = `schema = descriptor_pb2.FileDescriptorSet.FromString(data)
for message in schema.file[0].message_type:
    fields = [field.name for field in message.field]
    output.write("pub struct " + message.name + " {}")`;
  assert.deepEqual(inspect([[script, source]]), []);
  assert.equal(inspect([[script, source + '\noutput.write("pub fn run() {}")']])[0]?.rootCause,
    "repository-native-generator");
  const js = "scripts/generate-wire.mjs";
  const predicate = "const isBorrowed = messageType.fields.some(f => f.name === 'borrowed');";
  assert.deepEqual(inspect([[js, predicate]]), []);
  const decision = predicate + "\nconst type = isBorrowed ? \"&'a str\" : \"String\";";
  assert.equal(inspect([[js, decision]])[0]?.rootCause, "rust-borrow-inference");
});

test("a sibling emitter cannot use a native inventory to synthesize provider or parameter signatures", () => {
  const file = "scripts/handlers.py";
  const inspectPlugin = source => inspect([["input.proto", "message A {}"], [file, source]]);
  const plugin = `def _sources(schema):
    action = "pub fn {name}({params}) -> {output} {{}}"
    item = {"declaration": action, "probe": "fn verify(value: Request) {}"}
    return {"calls.native-api.json": [item], "wire.rs": "pub struct Request {}"}`;
  for (const roles of ['parameters = {"CLOCK": "&dyn Clock"}', 'owner = "google.protobuf.EnumValueOptions"']) {
    const problems = inspectPlugin(roles + "\n" + plugin);
    assert.deepEqual(problems.map(d => d.rootCause), ["repository-native-generator"]);
  }
  assert.deepEqual(inspectPlugin(plugin.replace("{name}({params})", "encode(value: &Request)")), []);
  assert.deepEqual(inspectPlugin('owner = "google.protobuf.EnumValueOptions"\n' +
    'names = {"probe": "probe", "declaration": "declaration"}\nread("calls.native-api.json")'), []);
});

test("custom options reject Rust types even without a pub fn or a reserved option name", () => {
  for (const text of [
    "fn(&Client, &Request) -> Result<Response, Error>", "fn(u64) -> u64",
    "send(key: &Key) -> Token", "read(&Reader, &Input) -> Result<Output, Error>",
    "impl Into<Vec<u8>>", "T: Clone + Send + Sync", "where T: AsRef<[u8]>", "&mut Client",
  ]) {
    const option = 'option (acme.config) = {\n  value: "' + text + '"\n};';
    const [issue] = schema(option);
    assert.equal(issue?.rootCause, "rust-file-options", text);
    assert.equal(issue.line, 2);
    assert.deepEqual(schema("message Request { " + option + " }"), []);
  }
  const extension = "extend google.protobuf.FileOptions { optional string mode = 51131 ";
  const source = String.raw`[default = "f" /* join */ "\x6e(u32) -> u32"]; }`;
  assert.equal(schema(extension + source)[0]?.rootCause, "rust-file-options");
  for (const text of [
    "Orders.Create: Request -> Response", "POST /token -> Response", "Fruits & Vegetables",
    "fn(value)", "GET /v1?q=order&mut=1", "T: temperature", "chain: X + Y", "impl status",
    "fn(".repeat(10_000),
  ]) assert.deepEqual(schema('option (acme.note) = "' + text + '";'), [], text.slice(0, 60));
});

test("wire generators may vary field and RPC names but cannot splice Rust parameter lists", () => {
  const file = "scripts/generate-models.mjs";
  const driver = "const fields = descriptor.messageType.map(messageFields);\n";
  for (const code of [
    'const line = `pub fn ${name}(${entry.parameters}) -> ${returnType}`;',
    'const line = `pub async fn ${operation.name}(${operation.args}) -> Response`;',
    'const line = "pub fn " + name + "(" + op.args + ") -> " + result;',
    'const line = "pub fn " + item.name + "(" + item.parameters + ")";',
    'const line = "pub fn lookup(" + row.params + ") -> Result<Item, Error>";',
  ]) {
    const [issue] = inspect([[file, driver + code]]);
    assert.equal(issue?.rootCause, "repository-native-generator", code);
    assert.equal(issue.line, 2);
  }
  const py = 'for field in messageType:\n    emit(f"pub fn {entry.name}({entry.args}) -> {output}")';
  assert.equal(inspect([["scripts/generate_models.py", py]])[0]?.rootCause, "repository-native-generator");
  for (const example of [
    'const params = fields.map(f => f.name + ": &[u8]").join(", "); const line = "pub fn seal(" + params + ") -> Output";',
    'const line = "pub fn " + symbol + "(" + args + ") -> " + output;',
    'const line = `pub fn ${name}(&self) -> ${fieldType} { self.${key} }`;',
    'const line = "pub fn " + name + "(input: &[u8]) -> u32 { decode(input) }";',
    'const line = `pub async fn ${op}(request: ${input}) -> ${output}`;',
    'const line = `pub fn validate() -> bool { check(${args}) }`;',
    'const line = "pub fn run() {" + emit(args) + "}";',
  ]) assert.deepEqual(inspect([[file, driver + example]]), [], example);
});

// Authored providers are still subject to independent public API review.
function providerIssues(entries) {
  return inspect(entries).filter(issue => issue.rootCause === "repository-native-generator");
}

test("generated parameters and fields cannot bind a repository's live provider", () => {
  const port = ["crates/host/src/entropy.rs", "pub trait Source { fn read(&mut self); }"];
  const root = ["wire.proto", "message Request {}"];
  for (const [file, declaration] of [
    ["crates/a/src/gen/input.rs", "pub fn send(r: Request, source: &mut impl Source) {}"],
    ["src/generated_contract/view.rs", "pub struct View<'a> { pub item: &'a dyn crate::ports::Source }"],
    ["gen/adapter.rs", "pub async fn run(source: &dyn Source) {}"],
    ["gen/adapter.rs", "pub fn run(source: impl Source) {}"],
    ["gen/adapter.rs", "pub fn run(source: Option<Box<dyn Source>>) {}"],
    ["gen/adapter.rs", "pub(crate) fn generate<T>(source: &mut impl entropy::Source) {}"],
    ["src/exposed.rs", "// @generated by protoc-gen-host\npub fn run(s: &dyn Source) {}"],
  ]) {
    for (const entries of [[root, port, [file, declaration]], [[file, declaration], port, root]]) {
      const [issue] = providerIssues(entries);
      assert.equal(issue?.rootCause, "repository-native-generator", declaration);
      assert.equal(issue.file, file);
    }
    assert.deepEqual(providerIssues([root, [file, declaration]]), []);
    const authored = inspect([root, port, ["src/lib.rs", declaration.split("\n").at(-1)]]);
    assert.ok(authored.some(issue => issue.rootCause === "undeclared-public-api"));
    assert.ok(!authored.some(issue => issue.rootCause === "repository-native-generator"));
  }
});

test("generated OpenID configuration cannot own runtime providers through type wrappers", () => {
  // Inspect the output independently of the language or layout of the emitter.
  const file = "crates/runtime/src/config_projection.rs";
  const schema = ["native.proto", "message Policy { bool require_proof = 1; }"];
  const ports = ["crates/runtime/src/ports.rs", [
    "pub trait RequestObjectSigner {}",
    "pub trait AccessTokenValidator {}",
    "pub trait HolderBindingVerifier {}",
    "pub trait ZkIssuerStatusRollbackFloor {}",
  ].join("\n")];
  const banner = "// Generated from runtime/native.proto.\n";
  for (const field of [
    "pub signer: Option<Arc<dyn RequestObjectSigner + Send + Sync>>",
    "pub access_token_validator: std::sync::Arc<dyn AccessTokenValidator>",
    "pub validator: ::std::sync::Arc<dyn AccessTokenValidator>",
    "pub holder_binding_verifier: Option<&'a dyn HolderBindingVerifier>",
    "pub(super) issuer_floors: Option<[&'a dyn ZkIssuerStatusRollbackFloor; 2]>",
    "pub(crate) signer: Option<Box</* dispatch */ dyn crate::ports::RequestObjectSigner>>",
  ]) {
    const lifetime = field.includes("'a") ? "<'a>" : "";
    const record = "pub struct Config" + lifetime + " {\n    " + field + ",\n}";
    const check = source => providerIssues([schema, ports, [file, source]]);
    assert.deepEqual(check(banner + record).map(d => [d.file, d.line]), [[file, 3]], field);
    assert.deepEqual(check(record), []);
  }
});

test("provider checks distinguish wire traits, local variables, ABI exports and comments", () => {
  const source = [
    "pub trait Source { fn read(&mut self); }",
    "pub fn with_external(source: &impl external::Source) {}",
    "pub struct Remote { pub reader: Option<Arc<dyn external::Source>> }",
    "pub struct Wire { pub bytes: Vec<u8>, private: Option<Arc<dyn Source>> }",
    "pub struct Flags { pub required: bool, pub count: Option<u32> }",
    'pub struct Abi { pub callback: Option<unsafe extern "C" fn(*mut u8)> }',
    "pub fn encode(buffer: &mut impl bytes::BufMut) {}",
    "pub fn run() { let provider: &dyn Source = get_source(); }",
    "fn private(s: &dyn Source) {}",
    'pub extern "C" fn export(s: &dyn Source) {}',
    'const EXAMPLE: &str = "pub fn run(s: &dyn Source) {}";',
    "pub fn data(value: &impl WireValue) {}",
    "// pub fn run(s: &dyn Source) {}",
  ].join("\n");
  assert.deepEqual(providerIssues([
    ["schema.proto", "message WireValue {}"],
    ["src/ports.rs", "pub trait Source {} // pub trait WireValue {}"],
    ["tests/fake.rs", "pub trait WireValue {}"],
    ["src/generated/codec.rs", source],
  ]), []);
});

test("Ruby selector patterns preserve subsequent Rust generator evidence", () => {
  const file = "scripts/coverage/wire_selectors.rb";
  const pattern = String.raw`selectors = ["src/*.rs", /["'](\w+)["']\s*,/]`;
  const check = source => inspect([["data.proto", "message Empty {}"], [file, source]]);
  assert.deepEqual(check(pattern + '\nputs "checked"'), []);
  const emit = 'File.write("src/api.rs", "pub fn bind() {}")';
  for (const ruby of [pattern, 'count = (total / width) # "quoted"', 'row = /a\\/b/']) {
    const [issue] = check(ruby + "\n" + emit);
    assert.equal(issue?.rootCause, "repository-native-generator");
    assert.equal(issue?.line, 2);
  }
  assert.deepEqual(check("selector = /abc/im"), []);
  for (const invalid of ["/#{emit}/", "/#@source/", "/x/unknown", "/[/]/", "/missing"]) {
    assert.ok(check('path = "src/*.rs"\npattern = ' + invalid).length > 0);
  }
});
