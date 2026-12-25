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
