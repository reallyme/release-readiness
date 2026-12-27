// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { RELEASE_READINESS_VERSION } from "../core.mjs";
import { extractProtoDescriptorContract, verifySemanticContracts } from "../scripts/semantic-analysis.mjs";
import { createConsumer, runConsumer, stageFiles } from "./runner-fixtures.mjs";

const manifest = '[package]\nname="cursor-test"\nversion="0.1.0"\nedition="2024"\n';
const schema = 'syntax = "proto3"; message Packet { bytes data = 1; }';
const owner = "pub struct Cursor { position: usize }";
const current = "pub fn current(&self) -> usize { self.position }";
const source = owner + "\nimpl Cursor {\n    " + current + "\n}\n";
const lib = "src/lib.rs";
const environment = directory => ({ RELEASE_READINESS_CI_RUST_API_ROOT: directory });

function fixture({ code = source, proto = schema, module = false } = {}) {
  const root = createConsumer();
  const reference = createConsumer();
  const file = module ? "src/cursor.rs" : lib;
  for (const dir of [root, reference]) {
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "Cargo.toml"), manifest);
    writeFileSync(join(dir, file), code);
    if (module) writeFileSync(join(dir, lib), "pub mod cursor;");
  }
  writeFileSync(join(root, "api.proto"), proto);
  stageFiles(root, "Cargo.toml", "src", "api.proto");
  function inspect(body, directory = reference) {
    if (body !== undefined) writeFileSync(join(root, file), body);
    const run = runConsumer(root, undefined, environment(directory), ["--check-protobuf-sources", "--format=json"]);
    assert.ok([0, 1].includes(run.status), run.stderr);
    const issues = JSON.parse(run.stdout).diagnostics;
    assert.equal(run.status, Number(issues.length > 0), run.stderr);
    return issues;
  }
  return { root, reference, file, inspect };
}

test("an approved Rust receiver permits behavior changes and preserves the declared borrow", () => {
  const read = "pub fn read<'a>(&'a self, data: &'a [u8]) -> &'a [u8] { data }";
  const code = source.replace(current, current + "\n    " + read);
  const { inspect, root } = fixture({ code });
  assert.deepEqual(inspect(code.replace("self.position", "self.position.saturating_add(1)")
    .replace("&self)", "&self,)").replace("data }", "&data[..] }")), []);
  assert.ok(inspect(code.replace("&'a self", "&self")).some(d => d.rootCause === "rust-signature-drift"));
  assert.ok(inspect(code.replace("&'a [u8])", "&'static [u8])")).some(d => d.rule === "CONTRACT-002"));
  assert.ok(inspect(code, root).some(d => d.rule === "EVIDENCE-004"));
  const noReference = runConsumer(root, undefined, {}, ["--check-protobuf-sources"]);
  assert.equal(noReference.status, 1);
  assert.match(noReference.stdout, /handwritten public API/u);
});

test("signatures, owners and availability are independently reviewed, including method removal", () => {
  const { inspect } = fixture();
  for (const code of [
    source.replace("&self", "&mut self"),
    source.replace("pub fn", "pub const fn"),
    source.replace("usize { self.position", "u64 { 0"),
    source.replace("current", "position"),
    source.replaceAll("Cursor", "Other"),
    source.replace(current, ""),
    source.replace("pub fn", "#[cfg(unix)] pub fn"),
    source.replace("impl Cursor", "#[cfg(unix)] impl Cursor"),
  ]) assert.ok(inspect(code).some(d => d.rootCause === "rust-signature-drift"), code);
  const extra = inspect(source + "pub fn bypass() {}\nimpl Cursor { pub fn other(&self) {} }");
  assert.deepEqual(extra.map(d => [d.rule, d.line]), [["CONTRACT-002", 5], ["CONTRACT-002", 6]]);
});

test("a private tuple field and borrowed array stay Rust-only without granting public storage", () => {
  const code = "pub struct Window([u8; 16]);\nimpl Window { pub fn bytes(&self) -> &[u8] { &self.0 } }";
  const { inspect } = fixture({ code });
  assert.deepEqual(inspect(), []);
  assert.ok(inspect(code.replace("Window([", "Window(pub [")).some(d => d.rule === "CONTRACT-002"));
});

test("an approval needs a matching Cargo identity, public module route and compiler evidence", () => {
  const { inspect, root, reference } = fixture({ module: true });
  assert.deepEqual(inspect(), []);
  writeFileSync(join(reference, "Cargo.toml"), manifest.replace("cursor-test", "other"));
  assert.ok(inspect().some(d => d.rule === "CONTRACT-002"));
  writeFileSync(join(reference, "Cargo.toml"), manifest);
  writeFileSync(join(reference, lib), "pub mod unrelated;");
  assert.ok(inspect().some(d => d.rule === "CONTRACT-002"));
  writeFileSync(join(reference, lib), "pub mod cursor;");
  assert.ok(inspect(source.replace("self.position", "missing()")).some(d => d.rule === "EVIDENCE-004"));
  writeFileSync(join(root, lib), '#[path = "cursor.rs"] pub mod moved;');
  assert.ok(inspect(source).some(d => d.rule === "CONTRACT-002"));
});

test("a reference cannot be supplied by the checkout, a symlink or a malformed path", () => {
  const { root, reference, inspect } = fixture();
  for (const dir of [root, ".", join(root, "src"), join(root, "missing")]) {
    const issues = inspect(source, dir);
    assert.ok(issues.some(d => d.rule === "EVIDENCE-004"));
    assert.ok(issues.every(d => !d.message.includes(root)));
  }
  renameSync(join(reference, lib), join(reference, "saved.rs"));
  symlinkSync(join(root, lib), join(reference, lib));
  assert.ok(inspect().some(d => d.rule === "CONTRACT-002"));
});

test("a reviewed opaque owner can have a contract-like suffix without claiming a wire record", () => {
  for (const name of ["CursorOptions", "CursorRequest"]) {
    const code = source.replaceAll("Cursor", name);
    const { inspect, root } = fixture({ code });
    assert.deepEqual(inspect(code), []);
    assert.ok(inspect(code.replace("position:", "pub position:")).some(d => d.rule === "CONTRACT-002"));
    assert.ok(inspect("#[repr(C)] " + code).some(d => d.rule === "CONTRACT-002"));
    assert.ok(inspect("#[derive(serde::Serialize)] " + code).some(d => d.rule === "CONTRACT-003"));
    writeFileSync(join(root, "api.proto"), schema + " message " + name + " { uint64 position = 1; }");
    assert.ok(inspect(code).some(d => d.rule === "CONTRACT-001"));
  }
});

test("reviewed private storage cannot reproduce a differently named protocol record", () => {
  const code = source.replaceAll("Cursor", "CursorPolicy").replace("position: usize", "position: usize, limit: usize");
  const { inspect, root } = fixture({ code });
  assert.deepEqual(inspect(code), []);
  writeFileSync(join(root, "api.proto"), schema + " message Page { uint64 position = 1; uint64 limit = 2; }");
  assert.ok(inspect(code).some(d => d.rule === "CONTRACT-001" && d.message.includes("field set")));
});

test("a reviewed module function or associated constructor stays tied to its declaration", () => {
  const free = "pub const fn clamp_limit(n: usize) -> usize { n }";
  const constructor = "pub fn new(position: usize) -> Self { Self { position } }";
  const code = free + "\n" + source.replace(current, constructor);
  const { inspect } = fixture({ code, module: true });
  assert.deepEqual(inspect(code.replace("{ n }", "{ if n > 8 { 8 } else { n } }")), []);
  for (const candidate of [
    code.replace("const fn", "fn"),
    code.replace("usize) -> usize", "u32) -> u32"),
    code.replace(free, ""),
    code.replace(constructor, ""),
    code.replace(constructor, current),
  ]) assert.ok(inspect(candidate).some(d => d.rootCause === "rust-signature-drift"));
  assert.ok(inspect(code + "pub fn other() {}").some(d => d.rule === "CONTRACT-002"));
});

test("matching free functions still require Rust ABI and non-protocol types and behavior", () => {
  const { root, reference, inspect } = fixture();
  for (const code of [
    'pub extern "C" fn current() -> usize { 1 }',
    "#[unsafe(no_mangle)] pub fn current() -> usize { 1 }",
    "pub unsafe fn current() -> usize { 1 }",
    "pub fn decode_message(input: &[u8]) -> usize { input.len() }",
    "pub fn current(input: *const u8) -> usize { 0 }",
    "pub fn current() -> usize { current_impl() }",
    "pub fn current(input: Packet) -> usize { 0 }",
    "pub fn current<T>(input: T) -> usize { 0 }",
  ]) {
    writeFileSync(join(reference, lib), code);
    assert.ok(inspect(code).some(d => d.rule === "CONTRACT-002"), code);
  }
  const free = "pub fn current() -> usize { 1 }";
  writeFileSync(join(reference, lib), source);
  assert.ok(inspect(free).some(d => d.rule === "CONTRACT-002"));
  writeFileSync(join(reference, lib), free);
  writeFileSync(join(root, "api.proto"), schema + " service View { rpc Current(Packet) returns (Packet); }");
  assert.ok(inspect(free).some(d => d.rule === "CONTRACT-002"));
});

test("even matching reviewed source cannot authorize ABI exports, wire contracts, shims or aliases", () => {
  const { root, reference, inspect } = fixture();
  for (const code of [
    source.replace("pub fn", 'pub extern "C" fn'),
    source.replace("pub fn", "#[unsafe(no_mangle)] pub fn"),
    source.replace("pub fn", '#[unsafe(export_name = "cursor")] pub fn'),
    source.replace("pub fn", "#[wasm_bindgen] pub fn"),
    "#[repr(C)] " + source,
    source.replace("position:", "pub position:"),
    source.replace("-> usize", "-> *const u8"),
    source.replace("-> usize", "-> Packet"),
    "type Alias = Packet;\n" + source.replace("-> usize", "-> Alias"),
    "type usize = u32;\n" + source,
    "type r#usize = u32;\n" + source,
    "use crate::types::*;\n" + source,
    source.replace("current(&self", "current<usize>(&self"),
    source.replace("self.position", "self.current_impl()"),
    source.replace("current", "encode_json"),
    source.replace("&self", "&self, input: &[Packet]"),
    "pub trait Cursor { fn current(&self) -> usize; }",
  ]) {
    writeFileSync(join(reference, lib), code);
    assert.ok(inspect(code).some(d => d.rule === "CONTRACT-002"), code);
  }
  writeFileSync(join(reference, lib), source);
  for (const extra of ["message Cursor {}", "service View { rpc Current(Packet) returns (Packet); }"]) {
    writeFileSync(join(root, "api.proto"), schema + " " + extra);
    assert.ok(inspect(source).some(d => d.rule === "CONTRACT-002"), extra);
  }
});

test("approved Rust methods do not authorize codecs or public API waivers by symbol name", () => {
  const { inspect } = fixture();
  const code = source.replace("self.position", 'let _ = serde_json::to_string(&self.position); self.position');
  assert.ok(inspect(code).some(d => d.rule === "CONTRACT-003"));
  const result = verifySemanticContracts({
    protoContract: extractProtoDescriptorContract({ file: [{ name: "api.proto" }] }),
    rustApis: [{ symbols: [{ file: lib, line: 3, kind: "function", name: "current", originalName: "current",
      crateName: "cursor_test", inherentOwner: "Cursor" }] }],
    approvedPlatformSymbols: new Set(["Rust#src/lib.rs#function#current"]),
    rustReview: { symbols: new Set(["current"]) },
  });
  assert.deepEqual(result.diagnostics.map(d => d.rule), ["CONTRACT-002"]);
});

test("rustdoc approval follows the compiler-checked function kind, Rust ABI and source site", () => {
  const { root, reference } = fixture({ code: source + "pub fn count() -> u32 { 0 }" });
  const inventory = { root: 0, index: {
    0: { name: "cursor_test", inner: { module: { items: [1, 4] } } },
    1: { name: "Cursor", visibility: "public", span: { filename: lib, begin: [1, 1] },
      inner: { struct: { kind: { plain: { fields: [] } }, impls: [2] } } },
    2: { inner: { impl: { trait: null, items: [3] } } },
    3: { name: "current", visibility: "public", span: { filename: lib, begin: [3, 5] },
      inner: { function: { header: { abi: "Rust", is_unsafe: false, is_async: false } } } },
    4: { name: "count", visibility: "public", span: { filename: lib, begin: [5, 1] },
      inner: { function: { header: { abi: "Rust", is_unsafe: false, is_async: false } } } },
  } };
  const checker = join(root, "scripts/check_release_readiness.mjs");
  const url = new URL("../core.mjs", import.meta.url).href;
  writeFileSync(checker, `import { createReleaseReadinessContext } from ${JSON.stringify(url)};
    const context = createReleaseReadinessContext({ scriptUrl: import.meta.url, requireTrackedFiles: true });
    context.assertSemanticContractPolicy({
      descriptorSet: { file: [{ name: "api.proto" }] },
      rustdocPaths: ["api.json"],
    });`);
  writeFileSync(join(root, "api.json"), JSON.stringify(inventory));
  stageFiles(root, "api.json");
  function verify() {
    writeFileSync(join(root, "api.json"), JSON.stringify(inventory));
    return spawnSync(process.execPath, [checker], { cwd: root, encoding: "utf8", env: {
      ...process.env, ...environment(reference), RELEASE_READINESS_CORE_URL: url,
      RELEASE_READINESS_ENFORCED_VERSION: RELEASE_READINESS_VERSION,
    } });
  }
  const ok = verify();
  assert.equal(ok.status, 0, ok.stderr);
  const method = inventory.index[3].inner.function;
  const original = method.header;
  for (const invalid of [undefined, { ...original, abi: "C" }, { ...original, is_unsafe: true },
    { ...original, is_async: true }]) {
    method.header = invalid;
    assert.match(verify().stderr, /CONTRACT-002/u);
  }
  method.header = original;
  const header = inventory.index[4].inner.function.header;
  header.abi = "C";
  assert.match(verify().stderr, /CONTRACT-002/u);
  header.abi = "Rust";
  header.is_unsafe = true;
  assert.match(verify().stderr, /CONTRACT-002/u);
  header.is_unsafe = false;
  inventory.index[0].inner.module.items = [1];
  inventory.index[2].inner.impl.items.push(4);
  assert.match(verify().stderr, /CONTRACT-002/u);
  inventory.index[0].inner.module.items.push(4);
  inventory.index[2].inner.impl.items = [3];
  inventory.index[3].span.begin = [2, 5];
  assert.match(verify().stderr, /CONTRACT-002/u);
  inventory.index[3].span.begin = [3, 5];
  inventory.index[0].inner.module.items.push(3);
  inventory.index[2].inner.impl.items = [];
  assert.match(verify().stderr, /CONTRACT-002/u);
});
