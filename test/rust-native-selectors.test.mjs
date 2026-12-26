// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { analyzeProtobufBindings } from "../scripts/protobuf-source.mjs";

const root = "src/lib.rs";
const schema = "crates/proto/native/reallyme/wallet/native/v1/access.proto";
const operations = schema.replace("access.proto", "operations.proto");
const path = "gen/native.native-api.json";
const handle = {
  source: root, guard: "", declaration: "pub struct Receipt {}",
  probe: "fn verify(_: &crate::Receipt) {}",
};

function getter(name) {
  return {
    source: root, guard: "", declaration: "impl Receipt { pub fn " + name + "(&self) -> u32 {} }",
    probe: "fn verify(s: &crate::Receipt) -> u32 { crate::Receipt::" + name + "(s) }",
  };
}

const body = "pub struct Receipt { sequence: u32, limit: u32 }\n" +
  "impl Receipt { pub fn sequence(&self) -> u32 { self.sequence } pub fn limit(&self) -> u32 { self.limit } }";
const access = 'syntax="proto3"; package reallyme.wallet.native.v1; message NativeAccess { ' +
  "message U32 {} message ReceiptView { U32 sequence = 1; U32 limit = 2; } }";
const selector = 'syntax="proto3"; package reallyme.wallet.native.v1; message NativeOperations { ' +
  "message Types { message Owner {} } message Receipt { message Handle {} message New { Types.Owner returns = 1; } } }";

function inspect({ source = body, input = access, marker = selector, items = [handle, getter("sequence"), getter("limit")],
  inputs = [schema, operations], generated = true, extra = [] } = {}) {
  const files = new Map([[root, source], [schema, input], [operations, marker], ...extra,
    [path, JSON.stringify({ version: 1, root, schema, items })]]);
  const messages = [];
  analyzeProtobufBindings({
    trackedFiles: new Set(files.keys()), readText: file => files.get(file), fail: message => messages.push(message),
  }, new Set(generated ? [path] : []), { generatorInputs: new Set(inputs) });
  return messages.join("\n");
}

test("only verified getter and opaque handle inventories distinguish selector groups from storage", () => {
  assert.equal(inspect(), "");
  for (const option of [
    { generated: false }, { inputs: [schema] }, { inputs: [operations] },
    { source: body.replace("sequence: u32", "pub sequence: u32") },
    { source: "#[derive(Serialize)] " + body },
    { marker: selector.replace("message Handle {}", "bytes token = 1;") },
    { marker: selector.replace("Types.Owner returns", "Types.Owner payload") },
    { items: [handle, getter("sequence")] },
    { items: [getter("sequence"), getter("limit")] },
    { items: [handle, getter("sequence"), { ...getter("limit"), guard: '#[cfg(feature = "never")]' }] },
    { items: [handle, getter("sequence"), { ...getter("limit"), probe: "fn verify(_: &crate::Receipt) {}" }] },
    { extra: [["wire.proto", "message Receipt {}"]] },
    { extra: [["wire.proto", "message Other { uint32 sequence = 1; uint32 limit = 2; }"]] },
  ]) assert.match(inspect(option), /duplicate|handwritten|compiler evidence/u);
});

test("a suffix-bearing handle needs its own complete getter view and no competing wire owner", () => {
  const replace = text => text.replaceAll("Receipt", "ReceiptRequest");
  const options = {
    source: replace(body).replaceAll("sequence: u32", "sequence: u32, tag: bool"),
    input: replace(access), marker: 'syntax = "proto3";',
    items: [handle, getter("sequence"), getter("limit")].map(item => ({
      ...item, declaration: replace(item.declaration), probe: replace(item.probe),
    })),
  };
  assert.equal(inspect(options), "");
  assert.match(inspect({ ...options, input: options.input.replace("ReceiptRequestView", "Other") }), /contract type/u);
  assert.match(inspect({ ...options, extra: [["wire.proto", "message ReceiptRequest {}"]] }), /contract type/u);
});

test("a selector requires the actual getter on the borrowed handle", () => {
  const item = getter("limit");
  for (const probe of [
    'fn verify() -> u32 { crate::Other::limit("::Receipt::limit(") }',
    "fn verify(s: &crate::Other) -> u32 { crate::Receipt::limit(s) }",
    "fn verify(s: &crate::Receipt) -> u32 { crate::Receipt::limit(s.clone()) }",
    "fn verify(s: &crate::Receipt) -> u32 { crate::Other::limit(crate::Receipt::limit(s)) }",
  ]) {
    assert.match(inspect({ items: [handle, getter("sequence"), { ...item, probe }] }), /duplicate|compiler evidence/u);
  }
  const moved = "pub fn limit(self)";
  assert.match(inspect({
    source: body.replace("pub fn limit(&self)", moved),
    items: [handle, getter("sequence"), {
      ...item, declaration: item.declaration.replace("pub fn limit(&self)", moved),
      probe: item.probe.replace("&crate", "crate"),
    }],
  }), /duplicate|compiler evidence/u);
});
