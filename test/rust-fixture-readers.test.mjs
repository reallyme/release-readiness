// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { check } from "./source-fixtures.mjs";

const read = 'std::fs::read(root.join("vectors/v1/reference.json")).map_err(|_| Failure::Read)?';
const shape = `#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reference { expected: String, rows: Vec<Row> }
#[derive(Deserialize)] struct Row { wire: String, }`;
const verify = `#[test] fn compare() -> Result<(), Failure> {
    let data = ${read};
    let loaded: Reference = serde_json::from_slice(&data).map_err(|_| Failure::Shape)?;
    assert_eq!(loaded.rows[0].wire, loaded.expected);
    Ok(())
}`;
const source = `#![cfg(test)]
use serde::Deserialize;
${shape}
${verify}`;
const run = text => check([["conformance/fixtures.rs", text]]);

test("private fixture metadata follows literal file reads in compiler-isolated tests", () => {
  run(source);
  run(source.replace(shape, "").replace("let data", shape + " let data"));
  run(source.replace("let data = " + read + ";", "")
    .replace("&data)", '&std::fs::read(root.join("references.json")).unwrap(),)'));
});

test("fixture evidence cannot license production or arbitrary codecs", () => {
  for (const text of [
    source.replace("#![cfg(test)]", ""),
    source.replace("cfg(test)", "cfg(any(test, unix))"),
    source.replace("#[test]", ""),
    source.replace("assert_eq!", "compare!"),
    source.replace("struct Reference", "pub struct Reference"),
    source.replace("wire: String", "pub wire: String"),
    source.replace("struct Row", "struct Unrelated"),
    source.replace("rename_all", "deserialize_with"),
    source.replace("derive(Deserialize)", "derive(Deserialize, Serialize)"),
    source.replace(read, "incoming()"),
    source.replace('"vectors/v1/reference.json"', "argument"),
    source.replace("&data", "&other"),
    source.replace("let loaded", "let data = input(); let loaded"),
    source.replace("from_slice", "to_vec"),
    source.replace("(&data)", "(&data).map(convert)"),
    source.replace("vectors/v1", "../private"),
    source.replace("let loaded", "if false { let loaded").replace("Ok(())", "} Ok(())"),
    source + " fn decode(data: &[u8]) { serde_json::from_slice::<Reference>(data); }",
    source + " #[derive(Deserialize)] struct Other { input: String }",
    source + " fn send(value: Row) { serde_json::to_vec(&value); }",
    source.replaceAll("Reference", "Transfer"),
  ]) assert.throws(() => run(text), /protobuf-first|handwritten|contract/u, text);
});

test("a production inclusion defeats test target evidence for the same fixture", () => {
  const files = new Map([
    ["Cargo.toml", '[package]\nname = "example"\nversion = "1.0.0"\n[[test]]\nname = "interop"\npath = "interop.rs"'],
    ["interop.rs", source.replace("#![cfg(test)]", "")],
  ]);
  check(files);
  files.set("src/lib.rs", '#[path = "../interop.rs"] mod shared;');
  assert.throws(() => check(files), /handwritten JSON/u);
});

const counter = `#[cfg(all(test, any(feature = "local", unix)))]
enum QueueEvent { Enqueue, Drain }
impl Stats {
  fn count(&mut self, op: QueueEvent) {
    let slot = match op {
      QueueEvent::Enqueue => &mut self.added,
      QueueEvent::Drain => &mut self.drained,
    };
    *slot = slot.checked_add(1).unwrap();
  }
}
fn visit(mut notify: impl FnMut(QueueEvent)) {
  notify(QueueEvent::Enqueue);
  notify(QueueEvent::Drain);
}`;

test("only guarded private counter notifications avoid the event suffix", () => {
  run(counter);
  for (const changed of [
    counter.replace("all(test", "any(test"),
    counter.replace("test,", "unix,"),
    counter.replace("enum", "pub(crate) enum"),
    "#[derive(Clone)] " + counter,
    counter.replace("Enqueue,", "Enqueue(u32),"),
    counter.replace("Drain }", "Drain = 2 }"),
    counter.replace("checked_add", "convert"),
    counter.replace("notify(QueueEvent::Drain);", ""),
    counter + " fn store(item: QueueEvent) {}",
    counter + " impl Serialize for QueueEvent {}",
  ]) assert.throws(() => run(changed), /contract|handwritten/u);
  assert.throws(() => check([["src/tests.rs", counter],
    ["extra.proto", "enum Action { ACTION_ENQUEUE = 0; ACTION_DRAIN = 1; }"]]), /contract/u);
});

const spy = `use core::cell::Cell;
#[kani::proof] fn verifies_call() {
  let spy = Source::new(kani::any());
  spy.check();
  assert!(spy.called.get());
}
struct Source<'a> { data: &'a str, called: Cell<bool>, state: u32 }
impl<'a> Source<'a> {
  fn new(data: &'a str) -> Self { Self { data, called: Cell::new(false), state: 0 } }
}
impl Check for Source<'_> {
  fn check(&self) { assert!(!self.called.replace(true)); }
}`;

test("unrelated schema names require an exclusively proven mock with observed local state", () => {
  const verify = (text, extra = "") => check([
    ["extra.proto", "message Source { string uri = 1; bytes content = 2; }"],
    ["src/lib.rs", "#[cfg(kani)] mod mock;" + extra], ["src/mock.rs", text],
  ]);
  verify(spy);
  for (const changed of [
    spy.replace("struct Source", "pub struct Source"),
    spy.replace("data:", "uri:"),
    spy.replace("called:", "pub called:"),
    spy.replace("core::cell", "custom::cell"),
    spy.replace("Cell::new(false)", "Cell::new(true)"),
    spy.replace("assert!(!self.called.replace(true));", ""),
    spy.replace("spy.called.get()", "true"),
    spy.replace("impl Check for Source", "impl Check for Other"),
    spy.replace("struct Source", "#[derive(Serialize)] struct Source"),
  ]) assert.throws(() => verify(changed), /contract|handwritten/u);
  assert.throws(() => verify(spy, ' #[path = "mock.rs"] mod production;'), /contract/u);
});
