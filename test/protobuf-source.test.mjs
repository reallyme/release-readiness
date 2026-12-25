// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import { analyzeProtobufBindings, assertProtobufSources } from "../scripts/protobuf-source.mjs";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import { tokenize, MAX_DEPTH } from "../scripts/protobuf-lex.mjs";
import { check, checkUnverified, banner, codecFiles, codecOutput, codecSchema, framingPath } from "./source-fixtures.mjs";
import assert from "node:assert/strict";

test("a collecting diagnostic sink cannot resume with a truncated token stream", () => {
  for (const [source, reason] of [
    ["valid " + "/*".repeat(MAX_DEPTH + 1), "comment nesting limit exceeded"],
    ["valid /*", "unterminated comment"],
    ['valid "broken', "unterminated literal"],
    [";".repeat(500_001), "source token limit exceeded"],
  ]) {
    const problems = [];
    const tokens = tokenize(source, "rs", (line, message) => problems.push([line, message]));
    assert.deepEqual(problems, [[1, reason]]);
    assert.deepEqual(tokens, []);
  }
});

test("Rust literals preserve scalar boundaries and source locations", () => {
  const tokens = tokenize(`'🚀'\r\ncr#"a " b"#\rpub`, "rs", (_line, reason) => assert.fail(reason));
  assert.deepEqual(tokens.map(({ value, line }) => [value, line]), [
    ["<literal>", 1], ["<literal>", 2], ["pub", 3],
  ]);
  assert.throws(() => check([["src/lib.rs", "const C: char = '🚀'; pub fn transfer() {}"]]),
    /handwritten public API/u);
});

test("private invariant types, generated bindings and runtime implementations remain usable", () => {
  check([
    ["src/wrapper.rs", `pub use crate::generated_contract::values::CODE;
      struct PrivateState(u32);
      impl generated::Ledger for Local {
        fn send_funds(&self, request: generated::Transfer) -> generated::Receipt { todo!() }
      }
      pub(crate) fn validate<'a>(value: &'a str) -> &'a str { value }
      /* pub fn ignored() {} /* serde_json::Value */ */
      const NOTE: &str = r#"pub struct Transfer; //"#;`],
    ["src/adapter.ts", `import type { Transfer } from "./generated/ledger.js";
      class TransferAdapter implements Ledger { sendFunds(value: Transfer) { return runtime(value); } }
      const decode = (s: string) => fromJsonString(TransferSchema, s);
      const note = 'JSON.parse(payload)'; // export class Transfer {}
      export { Transfer } from "./generated/ledger.js";`],
    ["src/adapter.kt", `internal class Binding : Ledger {
      override fun sendFunds(value: Transfer): Receipt { val input = value; return runtime(input) }
    }`],
    ["Package.swift", "let package = Package(name: name, dependencies: [.package(url: url, from: version), .product(name: name, package: name)])"],
    ["src/adapter.swift", "private struct Guard { let count: Int }\n// public enum Status {}"],
    ["src/Binding.java", "final class Binding implements Ledger { @Override public Receipt sendFunds(Transfer input) { return run(input); } }"],
    ["buf.gen.yaml", "version: v2\nplugins:\n  - local: protoc-gen-es\n    out: src/generated\n"],
    ["src/generated/ledger.ts", banner + "export interface Transfer { accountId: string; amount: bigint }"],
  ]);
});

test("public APIs fail in every supported language, regardless of adapter or wrapper paths", () => {
  for (const [file, code] of [
    ["bridge.rs", "pub /* documentation */ async fn convenience() {}"],
    ["bridge.rs", "pub use internal::Handler as Service;"],
    ["bridge.rs", '#[unsafe(no_mangle)] extern "C" fn submit() {}'],
    ["bridge.ts", "export\n/* comment */ interface Other {}"],
    ["bridge.tsx", "export default function Extra() {}"],
    ["bridge.mts", "const op = () => {}; export { op };"],
    ["bridge.js", "module.exports = {}"],
    ["bridge.cjs", "module['exports'] = () => 1"],
    ["bridge.mjs", "export * from './manual.js';"],
    ["bridge.swift", "public extension Transfer { func convenience() {} }"],
    ["bridge.swift", "open class Other {}"],
    ["bridge.kt", "suspend fun submit() = Unit"],
    ["bridge.kt", "internal class Guard {}\nclass Other"],
    ["bridge.kt", "val api = { run() }"],
    ["bridge.java", "public final class Bridge {}"],
  ]) {
    assert.throws(() => check([[`sdk/adapters/wrappers/${file}`, code]]), /handwritten public API/u, code);
  }
});

test("private parallel models, renamed records and independent operations fail", () => {
  for (const [file, code] of [
    ["model.rs", "struct r#Transfer { id: u32 }"],
    ["model.rs", "enum Status { Ok }"],
    ["model.rs", "struct Payment { account_id: u32, amount: u64 }"],
    ["model.ts", "type Copy = { amount: bigint; accountId?: string };"],
    ["model.ts", "interface TransferDto {}"],
    ["model.kt", "private data class Other(val accountId: String, val amount: Long)"],
    ["model.kt", "internal typealias Receipt = String"],
    ["model.swift", "private struct TransferModel {}"],
    ["model.swift", "private enum Status {}"],
    ["model.java", "record Receipt(int code) {}"],
    ["model.ts", "function sendFunds(value: unknown) {}"],
  ]) assert.throws(() => check([[file, code]]), /contract type|contract field set|parallel protobuf operation/u, code);
});

test("manual JSON APIs, aliases, literals and interpolations fail without leaking source values", () => {
  for (const [file, code] of [
    ["api.ts", "const use = JSON /* split */ .parse;"],
    ["api.js", "const {stringify: encode} = globalThis.JSON;"],
    ["api.cjs", "globalThis['JSON']['parse'](input)"],
    ["api.mjs", "const raw = `\${JSON.stringify(data)}`"],
    ["api.ts", 'const raw = `{"private_value":\${id}}`'],
    ["api.rs", "use serde_json as reader;"],
    ["api.rs", "let value = json!({});"],
    ["api.rs", '#[derive(serde::Serialize)] struct Body;'],
    ["api.rs", 'let value = r#"{"key":1}"#;'],
    ["api.swift", "let bytes = try JSONEncoder().encode(value)"],
    ["api.swift", "let value = try JSONSerialization.jsonObject(with: bytes)"],
    ["api.kt", "private val body = Json.decodeFromString<Transfer>(input)"],
    ["api.kt", 'private val body = """{"key":1}"""'],
    ["api.kt", "private val body = buildJsonObject { put(key, 2) }"],
    ["api.java", "new ObjectMapper().readTree(input);"],
    ["api.java", "new JSONObject(body);"],
  ]) assert.throws(() => check([[`wrappers/${file}`, code + " // private_value"]]), (error) => {
    assert.match(error.message, /handwritten JSON/u, code);
    assert.doesNotMatch(error.message, /private_value/u);
    return true;
  });
});

test("Rust format selection requires receiver evidence outside assertion-bearing unit tests", () => {
  const inspect = source => {
    const files = new Map([["schema.proto", "message Transfer {}"], ["src/client.rs", source]]);
    const collector = createDiagnosticCollector();
    const errors = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: path => files.get(path),
      collector, fail: message => errors.push(message) });
    const result = collector.all();
    assert.equal(result.length, errors.length);
    assert.ok(result.every(d => d.severity === "error" && d.rule === "CONTRACT-003"));
    return result;
  };
  const body = "let client = Client::new().json().compress(true); assert_eq!(client.format, Format::Json);";
  const suite = '#[cfg(test)] mod cases { #[cfg(feature="json")] #[test] fn format() { ' + body + " } }";
  assert.deepEqual(inspect(suite), []);
  for (const source of [suite.replace("#[test]", ""), suite.replace("#[cfg(test)]", ""),
    suite.replace("assert_eq!", "record!"), "fn setup() { " + body + " }"]) {
    assert.equal(inspect(source)[0].rootCause, "unverified-codec-receiver");
  }
  assert.equal(inspect(suite.replace("mod cases {", "mod cases { use serde_json::json;"))[0].rootCause,
    "unverified-codec-import");
  for (const call of ["response.json().await", "request.json(&data).send()", "response.json()"]) {
    const [finding] = inspect(suite.replace("Client::new().json().compress(true)", call));
    assert.equal(finding.classification, "policy-violation");
  }
});

test("a Rust string constant used as data is independent of JSON codecs and literal payloads", () => {
  const mime = 'const JSON: &str = "application/json";';
  const call = "fn send() { response.with_mime_type(JSON); }";
  check([["src/transport.rs", mime + call]]);
  check([["src/transport.rs", call + mime]]);
  check([["src/transport.rs", mime + "fn send() { response.header(KEY, JSON); f(JSON, body); }"]]);
  for (const source of [
    call, mime.replace("application/json", '{\\"enabled\\":true}') + call,
    mime + "fn run() { JSON::parse(input); }", mime + "fn run() { JSON!(input); }",
    mime + "fn run() { let JSON = codec; send(JSON); }",
    mime + "fn run() { serde_json::from_str(input); }",
    mime + "use parser as JSON;", mime + "fn run() { json!({}); }",
    mime + "fn run() { export!(JSON); }", "fn run() { JSON(input); }",
    mime + "fn run() { emit!(header, JSON); }", mime + "fn run() { f(key, JSON(data)); }",
    mime + "fn run() { f(key, other::JSON); }", mime + "fn run() { f(key, JSON.decode(data)); }",
    '#[cfg(feature="internal")] ' + mime + call, "wrapper!{" + mime + "}" + call,
  ]) assert.throws(() => check([["src/transport.rs", source]]), /handwritten JSON/u);
  assert.throws(() => check([["src/transport.rs", "pub " + mime + call]]), /handwritten public API/u);
});

test("qualified Rust string data requires an unambiguous same-crate module and explicit import", () => {
  const root = "mod formats; mod server;";
  const media = 'pub mod media { pub const TEXT: &str = "text/plain"; pub const JSON: &str = "application/json"; }';
  const provider = media + " fn mime() -> &'static str { media::JSON }";
  const binding = "use crate::formats::media;";
  const usage = "fn send() { response.header(KEY, media::JSON); }";
  const scan = (server, source = provider, library = root, extra = []) => {
    const files = new Map([
      ["wire.proto", "message Envelope {}"],
      ["Cargo.toml", '[package]\nname="demo"\nversion="1.0.0"\nedition="2024"\n[lib]\npath="src/runtime.rs"'],
      ["src/runtime.rs", library], ["src/formats.rs", source], ["src/server/mod.rs", server], ...extra,
    ]);
    const collector = createDiagnosticCollector();
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: file => files.get(file),
      collector, fail: () => {} });
    return collector.all();
  };
  const codecs = findings => findings.filter(d => d.rule === "CONTRACT-003");
  const client = binding + usage;
  const good = scan(client + " fn get() { match v { A => media::JSON, } }" +
    "#[cfg(test)] mod checks { use super::*; #[test] fn mime() { assert_eq!(s, media::JSON); } }");
  assert.deepEqual(codecs(good), []);
  assert.ok(good.some(d => d.rule === "EVIDENCE-004"), "uncompilable public surface still requires evidence");
  const compiled = binding + "fn value() -> &'static str { media::JSON }";
  assert.deepEqual(scan(compiled), []);
  const exported = scan(compiled, provider, "pub mod formats; mod server;");
  assert.ok(exported.some(d => d.file === "src/formats.rs" && d.rule === "CONTRACT-002"));
  assert.deepEqual(codecs(exported), []);
  for (const args of [
    [usage], [binding.replace("formats", "different") + usage], [binding.replace("media", "*") + usage],
    [binding + " use alt::media; " + usage], [binding + " mod media {} " + usage],
    [binding + " mod shadow { " + usage + " }"],
    [binding + " mod shadow { use super::*; use other::*; " + usage + " }"],
    [binding + " fn send<media: Source>() { response.header(KEY, media::JSON); }"],
    [binding + " macro_rules! assert_eq { ($a:expr, $b:expr) => {} } fn send() { assert_eq!(s, media::JSON); }"],
    ["#[cfg(test)] " + client], [client, "#[cfg(test)] " + provider],
    [client, provider.replace("pub const JSON", '#[cfg(feature="data")] pub const JSON')],
    [client, provider.replace("&str", "Codec")], [client, provider.replace("application/json", '{\\"wire\\":1}')],
    [client, provider.replace("application/json", "[]")],
    [client, provider, '#[cfg(feature="enabled")] ' + root],
    [client, provider, '#[path="decoy.rs"] ' + root, [["src/decoy.rs", ""]]],
    [client, provider, root, [["src/formats/mod.rs", media]]],
    [client, provider, root, [["other/src/lib.rs", 'include!("../../src/server/mod.rs");']]],
    [client, "", root, [["other/src/lib.rs", "mod formats;"], ["other/src/formats.rs", media]]],
    [binding + " fn parse() { media::JSON::parse(input); }"],
    [binding + " fn send() { arbitrary!(media::JSON); }"],
    [binding + " fn send() { response.json(&payload); }"],
    [client + "fn parse() { serde_json::from_str(input); }"],
  ]) assert.ok(codecs(scan(...args)).some(d => d.severity === "error"), JSON.stringify(args));
});

test("regular expressions preserve lexical scope and do not mask code in a division expression", () => {
  const validation = `const valid = (input: string) => !/[<>'"\x60]|%(?![a-f0-9]{2})/iu.test(input);`;
  check([["validate.ts", validation]]);
  assert.throws(() => check([["validate.ts", validation + "\nexport const leaked = 1;"]]), /handwritten public API/u);
  assert.throws(() => check([["validate.ts", "const result = value! / JSON.stringify(input) / scale;"]]), /handwritten JSON/u);
});

test("object members named type do not become declarations of nearby object literals", () => {
  check([["adapter.ts", 'const request = { type: "transfer", body: { accountId: key, amount: units } };']]);
  assert.throws(() => check([["adapter.ts", "type Copy = { accountId: string; amount: bigint };"]]), /contract field set/u);
});

test("neither directory names, comments nor undeclared generator banners exempt authored sources", () => {
  for (const [path, header] of [
    ["gen/fake.ts", banner],
    ["src/generated/fake.ts", banner],
    ["src/generated/fake.ts", "const runtime = 1;\n" + banner],
    ["src/generated/fake.ts", "// generated file\n"],
    ["adapters/fake.ts", banner],
    ["test/wrappers/fake.ts", ""],
  ]) {
    assert.throws(() => checkUnverified([
      ["buf.gen.yaml", "plugins:\n  - local: protoc-gen-es\n    out: src/generated\n"],
      [path, header + "export function manual() {}"],
    ]), header === banner && path === "src/generated/fake.ts"
      ? /independent clean regeneration is required/u : /handwritten public API/u);
  }
});

test("Serde imports require an unconditional include of the matching verified model derives", () => {
  const host = "src/runtime/mod.rs";
  const output = "src/bindings/model.rs";
  const include = 'include!("../bindings/model.rs");';
  const source = "use serde::{Deserialize, Serialize};\n" + include;
  const model = "#[derive(Debug, Deserialize, Serialize)]\n#[serde(deny_unknown_fields)]\npub struct Receipt {}";
  function scan(text, generated, verified = true, extra) {
    const files = new Map([
      ["api.proto", "message Receipt {}"], ["buf.gen.yaml", "plugins:\n  - local: protoc-gen-models\n    out: src/bindings"],
      [host, text], [output, generated],
    ]);
    const outputs = new Set([output]);
    if (extra !== undefined) {
      files.set("src/bindings/values.rs", extra);
      outputs.add("src/bindings/values.rs");
    }
    const collector = createDiagnosticCollector();
    const failures = [];
    const input = { trackedFiles: new Set(files.keys()), readText: p => files.get(p), collector, fail: m => failures.push(m) };
    if (verified) analyzeProtobufBindings(input, outputs);
    else assertProtobufSources(input);
    assert.equal(Boolean(failures.length), Boolean(collector.all().length));
    return collector.all();
  }
  assert.deepEqual(scan(source, model), []);
  const values = 'include!("../bindings/values.rs");';
  const pair = source.replace(include, values + "\n" + include);
  const scalar = "#[derive(serde::Serialize)] pub struct Label(String);";
  const encoder = "#[derive(Serialize)] pub struct Label(String);";
  const decoder = model.replace(", Serialize", "");
  assert.deepEqual(scan(pair, model, true, scalar), []);
  assert.deepEqual(scan(pair, decoder, true, encoder), []);
  const reader = "impl<'de> Deserialize<'de> for Label { " +
    "fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> { read(d) } }";
  assert.deepEqual(scan(pair, encoder + reader, true, scalar.replaceAll("Label", "Value")), []);
  const streaming = encoder + reader;
  assert.deepEqual(scan(source, streaming), []);
  for (const altered of [
    encoder + "#[cfg(test)] " + reader, encoder + "mod inner { " + reader + " }",
    encoder + reader.replace("for Label", "for Other"), encoder + reader.replace("Deserialize<", "serde::Deserialize<"),
    encoder + reader.replace("impl<'de>", "impl<'a>"), "use other::Deserialize; " + streaming,
  ]) assert.ok(scan(source, altered).some(d => d.rule === "CONTRACT-003"), altered);
  assert.ok(scan(source, streaming, false).some(d => d.rule === "CONTRACT-003" && d.file === host));
  assert.ok(scan(source + " fn save() { item.serialize(out); }", streaming).some(d => d.rule === "CONTRACT-003"));
  assert.deepEqual(scan(pair + " fn addr(ptr: *const u8) {}", model, true, scalar), []);
  for (const [text, first, second] of [
    [pair, model, undefined], [pair, decoder, scalar], [pair, decoder, "#[cfg(test)] " + encoder],
    [pair, model, "macro_rules! include { () => {} }"],
    [pair, model, 'include!("more.rs");'], [pair, model, "use other::include;"],
    ["use other::*; " + pair, model, scalar], [pair + values, model, scalar],
    [pair.replace(values, "#[cfg(test)] " + values), model, scalar],
    [pair.replace(values, "mod nested {" + values + "}"), model, scalar],
    [pair + " impl<'de> Deserialize<'de> for Local {}", model, scalar],
    [pair + " fn save() { item.serialize(out); }", model, scalar],
  ]) assert.ok(scan(text, first, true, second).some(d => d.file === host && d.rule === "CONTRACT-003"), text);
  assert.deepEqual(scan("use serde::Deserialize;\n" + include, model), []);
  assert.deepEqual(scan(source + " impl History { fn include(&self) {} fn load(&self) { self.include(); } }", model), []);
  const pending = scan(source, banner + model, false);
  assert.ok(pending.some(d => d.rule === "PROVENANCE-005"));
  assert.ok(pending.some(d => d.rule === "CONTRACT-003" && d.file === host && d.authoritativeSource === output &&
    d.severity === "error" && d.rootCause === "unverified-derive-origin"));
  assert.ok(scan(source, model, false).some(d => d.file === host && d.rule === "CONTRACT-003"));
  for (const altered of [
    model.replace("Serialize", "Copy"), model.replace("Deserialize", "serde::Deserialize"),
    "#[cfg(test)] " + model, model.replace("#[serde", "#[cfg(test)] #[serde"), "mod inner {" + model + "}",
    'const NOTE: &str = "#[derive(Serialize, Deserialize)]";',
  ]) assert.ok(scan(source, altered).some(d => d.rule === "CONTRACT-003"), altered);
  for (const altered of [
    source.replace("model.rs", "other.rs"), source.replace(include, "#[cfg(test)] " + include),
    source.replace(include, "mod inner {" + include + "}"), source + include, "use other::include; " + source,
    source + " include!(concat!(root, file));",
    "pub " + source, source.replace("Serialize", "Serialize as Save"), source + " #[derive(Serialize)] struct Hand;",
    source + " fn load() { let _ = T::deserialize(raw); }", source + " fn save() { value.serialize(out); }",
    source + " fn read() { serde_json::from_str(raw); }", "macro_rules! include { ($p:tt) => {} } " + source,
  ]) assert.ok(scan(altered, model).some(d => d.rule === "CONTRACT-003"), altered);
});

test("malformed, excessive and ambiguous input fails closed", () => {
  for (const input of ["/*", "'unfinished", "\0", "a".repeat(8 * 1024 * 1024 + 1),
    "{".repeat(257), "\\u004aSON.parse(raw)", ";".repeat(500_001)]) {
    assert.throws(() => check([["adapter.ts", input]]), /violates protobuf-first policy/u);
  }
});

test("canonical ProtoJSON fixtures and verification tools are separate from the runtime", () => {
  const canonical = 'assert_eq!(actual, r#"{"accountId":"value","amount":"1"}"#);';
  check([
    ["crates/proto/Cargo.toml", '[package]\nname = "proto"\nversion = "1.0.0"'],
    ["crates/proto/src/lib.rs", "#[cfg(test)] mod round_trip_tests;"],
    ["crates/proto/tests/proto_json_parity_tests.rs", '#[path = "fixtures/canonical.rs"] mod canonical;\n' + canonical],
    ["crates/proto/src/round_trip_tests.rs", canonical],
    ["crates/proto/tests/fixtures/canonical.rs", canonical],
    ["packages/ts/test/proto-json-parity.test.mjs", "assert.deepEqual(JSON.parse(actual), expected);"],
    ["packages/swift/Tests/LedgerTests/Fixture.swift", "class Fixture: XCTestCase { func testValue() { _ = JSONDecoder() } }"],
    ["packages/kotlin/src/commonTest/kotlin/Fixture.kt", "@Test fun verify() { Json.parseToJsonElement(input) }"],
    ["scripts/check_ignored_files.mjs", "for (const path of error.paths) console.error(JSON.stringify(path));"],
    ["tools/check-schema/src/main.rs", "fn main() { check_schema(); }"],
    ["crates/proto/build.rs", "fn main() { build_protos(); }"],
  ]);
  for (const code of [
    "export function runtime(path) { console.error(JSON.stringify(path)); }",
    "const console = transport; console.error(JSON.stringify(path));",
    "console.error(JSON.stringify(payload));",
    "const message = JSON.stringify(path); console.error(message);",
  ]) assert.throws(() => check([["scripts/check.mjs", code]]), /handwritten (?:public API|JSON)/u);
  for (const file of ["tools/check-schema/src/main.rs", "crates/proto/build.rs"]) {
    assert.throws(() => check([[file, "fn main() { let data = serde_json::to_string(&path); }"]]), /handwritten JSON/u);
  }
  for (const file of ["packages/ts/__tests__/helpers.ts", "packages/ts/scripts/build.mjs"]) {
    assert.throws(() => check([[file, "export const settings = JSON.parse(input);"]]), /handwritten/u);
  }
  for (const file of ["src/runtime.rs", "crates/api/src/build.rs", "crates/api/src/fixtures/api.rs"]) {
    assert.throws(() => check([[file, canonical]]), /handwritten JSON/u);
  }
  for (const file of ["src/tools/api.ts", "src/scripts/api.js", "scripts/adapters/wire.js",
    "packages/ts/src/diagnostic.mjs", "tests/sdk/src/main.ts", "src/wrappers/testHelpers.js"]) {
    assert.throws(() => check([[file, "console.error(JSON.stringify(path));"]]), /handwritten JSON/u, file);
  }
});

const cExport = '#[unsafe(no_mangle)] pub unsafe extern "C" fn transfer(ptr: *const u8, len: usize) -> i32 { run(ptr, len) }';

const nativeConfig = ["buf.gen.yaml", "plugins:\n  - local: protoc-gen-ledger\n    out: gen/rust\n"];
const nativeSource = "// @generated by protoc-gen-ledger\n// source: schema/ledger.proto\n";
const nativePath = "gen/rust/ledger.rs";
const nativeDeclarations = `
  unsafe extern "C" {
    pub fn transfer(ptr: *const u8, len: usize) -> i32;
    pub safe fn abi_version() -> u32;
  }
  #[unsafe(export_name = "ledger_send")]
  pub extern "C" fn send_funds() { dispatch() }
  unsafe extern "system" {
    pub safe fn Java_me_really_probe(env: JNIEnv) -> jint;
  }
  #[wasm_bindgen(js_name = sendFunds)]
  pub fn send_funds(input: &Uint8Array) -> Uint8Array { runtime(input) }
`;
const nativeEvidence = [nativeConfig, [nativePath, nativeSource + nativeDeclarations]];

test("C, JNI and WebAssembly transports require the corresponding generated signature", () => {
  check([
    ["src/ffi.rs", `
      ${cExport}
      #[no_mangle] pub extern "C" fn abi_version() -> u32 { ABI_VERSION }
      #[unsafe(export_name = "ledger_send")] pub extern "C" fn send_funds() { dispatch() }
      #[no_mangle] pub extern "system" fn Java_me_really_probe(env: JNIEnv) -> jint { probe(env) }
      type Callback = unsafe extern "C" fn(*const u8, usize) -> i32;
    `],
    ["src/wasm.rs", `
      use wasm_bindgen::prelude::wasm_bindgen;
      #[wasm_bindgen(js_name = sendFunds)]
      #[must_use]
      pub fn send_funds(input: &Uint8Array) -> Uint8Array { runtime(input) }
    `],
    ...nativeEvidence,
  ]);
});

test("attributes, identical names and unverified declaration sources cannot authorize native exports", () => {
  const binding = ["src/bridge.rs", cExport];
  assert.throws(() => checkUnverified([binding, ...nativeEvidence]), /matching generated native declaration/u);
  for (const evidence of [
    [],
    [nativeConfig],
    [[nativePath, nativeSource + nativeDeclarations]],
    [nativeConfig, [nativePath, nativeDeclarations]],
    [nativeConfig, [nativePath, nativeSource.replace("ledger.proto", "unknown.proto") + nativeDeclarations]],
    [nativeConfig, ["src/generated/fake.rs", nativeSource + nativeDeclarations]],
    [nativeConfig, [nativePath, nativeSource + "#[cfg(test)] " + nativeDeclarations]],
    [nativeConfig, [nativePath, nativeSource + "mod tests {" + nativeDeclarations + "}"]],
    [nativeConfig, [nativePath, nativeSource + "ignore!(" + nativeDeclarations + ");"]],
    [nativeConfig, [nativePath, nativeSource + "#![cfg(test)]" + nativeDeclarations]],
    [nativeConfig, [nativePath, nativeSource + "// " + cExport]],
  ]) assert.throws(() => check([binding, ...evidence]), /matching generated native declaration/u);
  for (const changed of [
    cExport.replace("transfer", "other"),
    cExport.replace("unsafe extern", "extern"),
    cExport.replace('"C"', '"system"'),
    cExport.replace("*const", "*mut"),
    cExport.replace("len: usize", "len: u32"),
    cExport.replace("len: usize", "other: usize"),
    cExport.replace("i32", "u32"),
    '#[export_name = "other"] pub extern "C" fn send_funds() {}',
    "#[wasm_bindgen(js_name = other)] pub fn send_funds(input: &Uint8Array) -> Uint8Array {}",
    "#[wasm_bindgen(js_name = sendFunds)] pub fn send_funds(input: &JsString) -> Uint8Array {}",
  ]) assert.throws(() => check([...nativeEvidence, ["src/bridge.rs", changed]]), /matching generated native declaration/u);
  assert.throws(() => check([...nativeEvidence, binding,
    ["gen/rust/alternate.rs", nativeSource + nativeDeclarations.replace("i32", "u32")],
  ]), /conflicting generated native declarations/u);
});

test("matched transports cannot exempt neighboring code or hide handwritten contracts", () => {
  for (const [code, reason] of [
    ["pub fn convenience() {}", /handwritten public API/u],
    ["pub const ABI_VERSION: u32 = 2;", /handwritten public API/u],
    ["pub const ABI_VERSION: u32 = ledger_proto::ABI_VERSION;", /handwritten public API/u],
    ["pub const HASH_ID: u32 = ledger::Algorithm::Sha256.ffi_id();", /handwritten public API/u],
    ["#[repr(C)] pub struct Input { data: *const u8, len: usize }", /handwritten public API/u],
    ["struct LocalFfiRequest { input: *const u8, input_len: usize }", /contract type/u],
    ["struct Transfer { id: u32 }", /contract type/u],
    ["#[wasm_bindgen] pub struct Facade {}", /handwritten public API/u],
    ["#[no_mangle] pub fn convenience() {}", /handwritten public API/u],
    ['pub extern "C" fn unbound() {}', /handwritten public API/u],
    ['#[no_mangle] pub extern "C" fn abi_version() -> u32 { serde_json::from_slice(bytes) }', /handwritten JSON/u],
    ["#[wasm_bindgen(js_name = sendFunds)] pub fn send_funds(input: &Uint8Array) -> Uint8Array { json!({}) }", /handwritten JSON/u],
    ["#[cfg_attr(any(), no_mangle)] pub fn convenience() {}", /handwritten public API/u],
    ["#[no_mangle", /unterminated attribute/u],
    ["#[" + "[".repeat(257), /attribute nesting limit/u],
  ]) {
    assert.throws(() => check([...nativeEvidence, ["crates/ffi/src/adapter.rs", cExport + "\n" + code]]), reason, code);
  }
});

test("a packaged Swift copy needs independent coverage even for identical bytes", () => {
  const generated = "// DO NOT EDIT.\n// Generated by the Swift generator plugin for the protocol buffer compiler.\n" +
    "// Source: schema/ledger.proto\npublic struct Transfer {}\n";
  const config = ["buf.gen.yaml", "plugins:\n  - local: protoc-gen-swift\n    out: gen/swift\n"];
  const original = ["gen/swift/schema/ledger.pb.swift", generated];
  const path = "packages/swift/Sources/Ledger/Generated/LedgerProto.swift";
  const copy = [path, generated];
  for (const files of [
    [copy, config, original],
    [original, config, copy],
    [copy, config],
    [copy, original],
    [config, original, [path, generated + "public func extra() {}"]],
    [config, original, [path, generated.replace("Transfer", "Other")]],
    [config, original, ["src/adapter.swift", generated]],
    [config, ["gen/swift/schema/ledger.ts", generated], copy],
  ]) {
    const sources = new Map([["schema/ledger.proto", "message Transfer {}"], ...files]);
    const issues = [];
    assertProtobufSources({ trackedFiles: new Set(sources.keys()), readText: file => sources.get(file),
      fail: message => issues.push(message) });
    const packaged = files.find(([name]) => name === path || name === "src/adapter.swift")[0];
    assert.ok(issues.some(msg => msg.includes(packaged) && msg.includes("handwritten public API")), issues.join("\n"));
  }
});

test("JCS follows the same JSON and declaration checks as other production Rust", () => {
  const path = "crates/jcs/src/canonicalize.rs";
  const parser = "crates/jcs/src/parse_json.rs";
  check([
    [path, "pub(crate) fn canonicalize(input: &Value) { render(input) }"],
    ["crates/jcs/src/error.rs", "pub(crate) enum JcsError { InvalidJson }"],
    ["crates/jcs/src/limits.rs", "const MAX_NESTING_DEPTH: usize = 128;"],
  ]);
  for (const [file, code, reason] of [
    [path, "fn extra(value: &serde_json::Value) {}", /handwritten JSON/u],
    [path, "fn number(value: &serde_json::Number) {}", /handwritten JSON/u],
    [path, "fn object(values: &serde_json::Map<String, Value>) {}", /handwritten JSON/u],
    [path, "use serde_json::Value;", /handwritten JSON/u],
    [parser, "use serde::de::Deserializer;", /handwritten JSON/u],
    [parser, 'fn probe() { serde_json::Deserializer::from_str("1.5"); }', /handwritten JSON/u],
    [path, "pub fn canonicalize_json_text(input: &str) -> Result<String, JcsError> {}", /handwritten public API/u],
    ["crates/jcs/src/error.rs", "pub enum JcsError { InvalidJson }", /handwritten public API/u],
    ["crates/jcs/src/limits.rs", "pub const MAX_NESTING_DEPTH: usize = 128;", /handwritten public API/u],
    [path, "pub fn send(value: Transfer) {}", /handwritten public API/u],
    [path, "pub fn canonicalize_json_text(input: Transfer) -> Result<String, JcsError> {}", /handwritten public API/u],
    [path, "struct Transfer {}", /contract type/u],
    [path, "fn read() { serde_json::from_slice(input); }", /handwritten JSON/u],
    [path, "fn write() { serde_json::to_string(data); }", /handwritten JSON/u],
    [path, "fn build() { serde_json::Value::Object(fields); }", /handwritten JSON/u],
    [path, "fn build() { json!({}); }", /handwritten JSON/u],
    ["crates/jcs/src/parse_json.rs", "serde_json::Deserializer::from_str(input);", /handwritten JSON/u],
    ["crates/jcs/src/adapter.rs", "use serde_json::Value;", /handwritten JSON/u],
    ["crates/adapter/src/canonicalize.rs", "use serde_json::Value;", /handwritten JSON/u],
    ["crates/jcs/src/error.rs", "pub enum Other { Invalid }", /handwritten public API/u],
  ]) assert.throws(() => check([[file, code]]), reason, code);
});

test("JNI lifetime declarations and every reference must match the generated signature", () => {
  const signature = "Java_me_really_process<'local>(env: EnvUnowned<'local>, bytes: JByteArray<'local>) -> jbyteArray";
  const evidence = (declaration) => [nativeConfig, [nativePath, nativeSource +
    'unsafe extern "system" { pub safe fn ' + declaration + "; }"]];
  const binding = (declaration) => ["src/adapter.rs",
    '#[unsafe(no_mangle)] pub extern "system" fn ' + declaration + " { process(env, bytes) }"];
  check([...evidence(signature), binding(signature)]);
  for (const changed of [
    signature.replaceAll("'local", "'other"),
    signature.replace("JByteArray<'local>", "JByteArray<'static>"),
    signature.replace("<'local>", ""),
    signature.replace("<'local>", "<'local, 'extra>"),
  ]) assert.throws(() => check([...evidence(signature), binding(changed)]), /matching generated native declaration/u);
  for (const parameters of ["<T>", "<const N: usize>", "<'local, T>", "<'local: 'a>", "<'local, 'local>", "<>"]) {
    const unsupported = signature.replace("<'local>", parameters);
    assert.throws(() => check([...evidence(unsupported), binding(unsupported)]), /matching generated native declaration/u);
  }
});

test("only configured reallyme-buffa scalar policy methods can use Serde signatures", () => {
  for (const kind of ["Bytes", "String"]) {
    const path = "crates/proto/src/guarded/json_" + kind.toLowerCase() + ".rs";
    const bytes = kind === "Bytes";
    const code = `use super::Secret${kind};
      use buffa::json_helpers::Proto${kind}Json;
      impl Proto${kind}Json for Secret${kind} {
        fn serialize_json<S: serde::Serializer>(${bytes ? "value: &[u8], serializer: S," : "text: &str, serializer: S"})
          -> Result<S::Ok, S::Error> {
          ${bytes ? "serializer.collect_str(&Base64Text(value))" : "serializer.serialize_str(text)"}
        }
        fn deserialize_json<'de, D: serde::Deserializer<'de>>(deserializer: D,) -> Result<Self, D::Error> {
          struct Visitor;
          impl<'de> serde::de::Visitor<'de> for Visitor { type Value = Secret${kind}; }
          deserializer.deserialize_any(Visitor)
        }
      }`;
    const files = codecFiles(kind);
    check([...files, [path, code]]);
    for (const changed of [
      code.replace("impl Proto", "impl Other"),
      code.replace("for Secret", "for Other"),
      code.replace("use buffa", "use other"),
      code.replace("struct Visitor;", "serde_json::from_slice(input); struct Visitor;"),
      code.replace("struct Visitor;", "decoder.deserialize_map(visitor); struct Visitor;"),
      code + " fn serialize_json() {}",
      code + " fn other<S: serde::Serializer>() {}",
    ]) assert.throws(() => check([...files, [path, changed]]), /handwritten JSON/u);
    assert.throws(() => check([...files, [path, code + " pub fn bypass() {}"]]), /public API/u);
    for (const [file, before, after] of [
      ["Cargo.toml", "reallyme-buffa", "buffa"],
      ["crates/proto/Cargo.toml", "[dependencies]", "[dev-dependencies]"],
      ["buf.gen.yaml", "protoc-gen-reallyme-buffa", "protoc-gen-buffa"],
      ["buf.gen.yaml", "      - json_policy_type", "  - local: other\n      - json_policy_type"],
      ["buf.gen.yaml", "zeroize=true", "zeroize=false"],
      [codecOutput, "__requires_wipe_owner", "unused"],
      [codecOutput, "0.1.6", "0.1.3"],
      [codecOutput, codecSchema, "other.proto"],
    ]) {
      const modified = new Map(files);
      modified.set(file, modified.get(file).replace(before, after));
      assert.throws(() => check([...modified, [path, code]]), /handwritten JSON/u);
    }
  }
});

const framing = `use serde::Deserializer;
use serde_json::value::RawValue;
fn decode(input: &[u8], limits: Option<&Limits>) -> Result<DecodeResult, JsonError> {
  let mut budget = Budget::new(limits)?;
  if input.len() > budget.input { return Err(limit()); }
  budget.scan(input.len())?;
  let raw: &RawValue = serde_json::from_slice(input).map_err(|_| invalid_json())?;
  let value = parse(raw, &mut budget, 0)?;
  Ok(DecodeResult { value: MessageField::some(value), })
}
fn parse(raw: &RawValue, budget: &mut Budget, depth: usize) -> Result<Value, JsonError> {
  let text = raw.get();
  budget.scan(text.len())?;
  budget.node()?;
  string::decode(text, budget)?;
  let next = depth.checked_add(1).ok_or_else(overflow)?;
  if next > budget.depth { return Err(limit()); }
  let mut parser = serde_json::Deserializer::from_str(text);
  parser.deserialize_seq(ArrayVisitor { budget });
  parser.deserialize_map(ObjectVisitor { budget });
  parser.end().map_err(|_| invalid_json())?;
}
impl<'de> Visitor<'de> for ObjectVisitor<'_> {
  fn visit_map<A: MapAccess<'de>>(self, mut input: A) -> Result<Kind, A::Error> {
    while let Some(raw) = input.next_key::<&RawValue>()? {
      let name = string::decode(raw.get(), self.budget)?;
      if member.name == name { return Err(self.budget.reject(JsonError::new(
        R::CODEC_ERROR_REASON_CANONICAL_JSON_DUPLICATE_PROPERTY,))); }
      let raw = input.next_value::<&RawValue>()?;
    }
  }
}`;

test("RFC 8259 framing requires borrowed input, limits, decoded key checks and generated messages", () => {
  const files = codecFiles("Bytes");
  check([...files, [framingPath, framing]]);
  for (const changed of [
    framing.replace("&RawValue", "Record"),
    framing.replace("budget.scan(input.len())?;", "// budget.scan(input.len())?;"),
    framing.replace("next > budget.depth", "false"),
    framing.replace("member.name == name", "false"),
    framing.replace("string::decode(raw.get(), self.budget)", "raw.get()"),
    framing.replace("budget.node()?;", "budget.node()?; serde_json::json!({});"),
    framing + " fn other() { parser.deserialize_map(OtherVisitor); }",
    framing + " fn other() { let raw: &RawValue = serde_json::from_slice(input).map_err(|_| invalid_json())?; }",
  ]) assert.throws(() => check([...files, [framingPath, changed]]), /handwritten JSON/u);
  assert.throws(() => check([...files, ["src/wrapper.rs", framing]]), /handwritten JSON/u);
  assert.throws(() => check([...files, [framingPath, framing.replace("fn decode", "pub fn decode")]]), /public API/u);
  files.delete(codecOutput);
  assert.throws(() => check([...files, [framingPath, framing]]), /handwritten JSON/u);
});

test("wire guards can enforce limits without defining ProtoJSON fields or numeric syntax", () => {
  const path = "crates/proto/src/wire.rs";
  check([[path, "fn validate(bytes: &[u8]) { if bytes.len() > MAX { return Err(limit()); } }"]]);
  for (const source of [
    'const FIELD: &[u8] = b"accountId";',
    "match b { b'.' | b'e' | b'E' if in_number => return Err(malformed()), _ => {} }",
    "fn decode_json() {}",
    "fn parse() { serde_json::from_slice(bytes) }",
  ]) assert.throws(() => check([[path, source]]), /handwritten (?:Proto)?JSON/u);
});

test("only the manifest-bound Android R8 launcher class can be public", () => {
  const root = "packages/kotlin-android/consumer-r8-runtime/src/main/";
  const file = root + "java/me/really/codec/consumer/r8/ConsumerR8RuntimeActivity.java";
  const activity = "package me.really.codec.consumer.r8; import android.app.Activity; " +
    "public final class ConsumerR8RuntimeActivity extends Activity { private void run() {} }";
  const manifest = [root + "AndroidManifest.xml", '<activity android:name=".ConsumerR8RuntimeActivity" android:exported="true">'];
  check([manifest, [file, activity]]);
  assert.throws(() => check([[file, activity]]), /handwritten public API/u);
  for (const change of [
    [file + ".java", activity],
    [file, activity.replace("extends Activity", "extends Other")],
    [file, activity.replace("private", "public")],
    [file, activity.replace("run() {}", "run() { new JSONObject(); }")],
    [file, activity + " public class Extra {}"],
  ]) assert.throws(() => check([manifest, change]), /protobuf-first/u);
});

test("private calling conventions confer no public or exported binding", () => {
  for (const abi of ["C", "system"]) {
    const privateLeaf = 'unsafe extern "' + abi + '" fn clear() {}';
    const verify = source => check([["src/registers.rs", source]]);
    verify(privateLeaf);
    verify(privateLeaf.replace("unsafe ", ""));
    verify("#[cfg(target_arch = \"x86_64\")] #[unsafe(naked)] " + privateLeaf);
    for (const prefix of [
      "pub ", "#[unsafe(no_mangle)] ", "#[no_mangle] ", '#[export_name = "clear"] ',
      '#[unsafe(export_name = "clear")] ', "#[cfg_attr(feature = \"ffi\", no_mangle)] ",
      "#[wasm_bindgen] ", "#[wasm_bindgen::wasm_bindgen(js_name = clear)] ",
    ]) {
      assert.throws(() => verify(prefix + privateLeaf), /handwritten public API/u);
    }
    assert.throws(() => verify(privateLeaf + " pub fn unrelated() {}"), /handwritten public API/u);
    assert.throws(() => verify(privateLeaf.replace("{}", "{ serde_json::from_slice(bytes) }")), /handwritten JSON/u);
  }
});

test("Buffa wipe assertions do not index large messages as native declarations", () => {
  const header = "// @generated by reallyme-buffa-codegen 0.1.6. DO NOT EDIT.\n// source: schema/ledger.proto\n";
  const assertion = "const _: fn() = || {\n    fn __requires_wipe_owner<T>() {}\n    __requires_wipe_owner::<Transfer>();\n};\n";
  const large = header + assertion + "const A: u8 = 0;\n".repeat(75_000);
  const verify = (source, body = "") => check([
    ["buf.gen.yaml", "plugins:\n  - local: protoc-gen-bindings\n    out: src/generated"],
    ["src/generated/api.rs", source],
    ["src/lib.rs", 'mod parse; include!("generated/api.rs");'],
    ["src/parse.rs", body],
  ]);
  verify(large);
  assert.throws(() => verify(large, "pub fn read() {}"), /public API/u);
  const binding = "const _: fn() = parse::read;";
  verify(header + assertion + binding, "pub fn read() {}");
  assert.throws(() => verify(header + assertion + binding, "pub fn read(x: u8) {}"), /public API/u);
  assert.throws(() => verify(large + binding), /token limit/u);
});

test("a closed package proves internal exports against both source and emitted entrypoints", async () => {
  const { assertProtobufSources } = await import("../scripts/protobuf-source.mjs");
  const pkg = { type: "module", files: ["dist"],
    exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } } };
  const files = new Map([
    ["example.proto", 'syntax = "proto3"; message Request {}'],
    ["packages/client/package.json", JSON.stringify(pkg)],
    ["packages/client/src/index.ts", 'export { exposed } from "./helpers.js";'],
    ["packages/client/src/helpers.ts", "export const internal = 1;\nexport function exposed(): number { return 2; }"],
  ]);
  const artifacts = new Map([
    ["packages/client/dist/index.js", 'export { exposed } from "./helpers.js";'],
    ["packages/client/dist/index.d.ts", 'export { exposed } from "./helpers.js";'],
    ["packages/client/dist/helpers.js", "export const internal = 1;\nexport function exposed() { return 2; }"],
    ["packages/client/dist/helpers.d.ts", "export declare const internal: number;\nexport declare function exposed(): number;"],
  ]);
  const diagnose = () => {
    const found = [];
    assertProtobufSources({
      trackedFiles: new Set(files.keys()),
      readText: file => files.get(file),
      readPackageModule: file => artifacts.get(file),
      fail: message => found.push(message),
    });
    return found.filter(message => message.includes("helpers.ts"));
  };
  assert.deepEqual(diagnose(), ['"packages/client/src/helpers.ts":2 violates protobuf-first policy: handwritten public API']);
  files.set("packages/client/src/index.ts", 'export { internal as leaked } from "./helpers.js";');
  assert.ok(diagnose().some(message => message.includes("helpers.ts\":1")));
  files.set("packages/client/src/index.ts", 'export { exposed } from "./helpers.js";');
  artifacts.set("packages/client/dist/index.js", 'export { internal } from "./helpers.js";');
  assert.ok(diagnose().some(message => message.includes("helpers.ts\":1")));
  artifacts.set("packages/client/dist/index.js", 'export * as namespace from "./helpers.js";');
  assert.ok(diagnose().some(message => message.includes("helpers.ts\":1")));
  artifacts.delete("packages/client/dist/index.js");
  assert.ok(diagnose().some(message => message.includes("helpers.ts\":1")));
});

test("independent examples must belong to closed executable-only packages", () => {
  const rust = '[package]\nname = "cli-example"\npublish = false\n';
  const node = { private: true, type: "module", scripts: { test: "node --test run.test.mjs" } };
  const bin = ["examples/cli/src/bin/run.rs", 'fn main() { let _ = serde_json::Value::Null; }'];
  const script = ["examples/browser/src/keys.mjs", "export const exampleKey = () => 1;"];
  check([["examples/cli/Cargo.toml", rust], bin]);
  check([["examples/browser/package.json", JSON.stringify(node)], ["examples/browser/run.test.mjs", ""], script]);
  for (const sources of [
    [["examples/cli/Cargo.toml", rust.replace("false", "true")], bin],
    [["examples/cli/Cargo.toml", 'lib.path = "src/bin/run.rs"\n' + rust], bin],
    [["examples/cli/Cargo.toml", 'lib = { path = "src/bin/run.rs" }\n' + rust], bin],
    [["examples/cli/Cargo.toml", rust + 'publish = true\n'], bin],
    [["examples/cli/Cargo.toml", rust], bin, ["Cargo.toml", 'lib.path = "examples/cli/src/bin/run.rs"']],
    [["examples/cli/Cargo.toml", rust], bin,
      ["tools/Cargo.toml", '[package]\nname = "tool"\nbuild = "../examples/cli/src/bin/run.rs"']],
    [["examples/cli/Cargo.toml", rust + '[lib]\npath = "src/helper.rs"\n'], bin],
    [["examples/cli/Cargo.toml", rust + '["lib"]\npath = "src/helper.rs"\n'], bin],
    [["examples/cli/Cargo.toml", rust + '"build" = "src/helper.rs"\n'], bin],
    [["examples/cli/Cargo.toml", rust + 'autobins = false\n'], bin],
    [["examples/cli/Cargo.toml", rust], ["examples/cli/src/helper.rs", bin[1]]],
    [["examples/cli/Cargo.toml", rust], ["examples/cli/src/lib.rs", "pub fn open() {}"], bin],
    [["examples/browser/package.json", JSON.stringify(node)], script],
    [["examples/browser/package.json", JSON.stringify(node)], ["examples/browser/run.test.mjs", ""],
      ["examples/browser/index.js", 'export * from "./src/keys.mjs";'], script],
    [["examples/browser/package.json", JSON.stringify({ ...node, directories: { bin: "src" } })],
      ["examples/browser/run.test.mjs", ""], script],
    [["examples/browser/package.json", JSON.stringify(node)], ["examples/browser/run.test.mjs", ""],
      ["examples/browser/src/client/package.json", '{"type":"module"}'], script],
    [["examples/browser/package.json", JSON.stringify({ ...node, exports: "./src/keys.mjs" })],
      ["examples/browser/run.test.mjs", ""], script],
  ]) assert.throws(() => check(sources), /handwritten/u);
});

test("Go exports include named and parameterized receivers and Unicode uppercase identifiers", () => {
  for (const declaration of [
    "func (r *internal) Execute() {}", "func (r *store[T]) Find() {}", "func Écrire() {}",
    "type Result struct {}", "type Client = internal", "var Counter int", "const Limit = 10",
    "var first, Second int", "type ( local int; Result string )", "const (first = 1\nSecond = 2)",
    "var (first = nested(1, 2)\nSecond = 3)",
    "const (\n\ta = `hello!`\n\tExported = 1\n)",
    "const a = `foo\\`\nfunc Exported() {}",
  ]) assert.throws(() => check([["src/main.go", "package main\n" + declaration]]), /handwritten public API/u);
  check([["src/main.go", `package main
    type store[T any] struct {}
    func (r *store[T]) find() {}
    func local() { type Nested struct {} }
    var callback func(input string) (string, error)
    var read func() Result
    var ( local = pkg.New(
      ExportedArgument,
    ); next = Result{} )
    type ( entry struct {
       ExportedField string
    } )
  `]]);
});
