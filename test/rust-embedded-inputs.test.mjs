// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { analyzeProtobufBindings } from "../scripts/protobuf-source.mjs";
import { check } from "./source-fixtures.mjs";

const pkg = name => '[package]\nname="' + name + '"\nversion="0.1.0"\nedition="2021"\n';

test("Kani literal modules require a private, exclusive route and actual proof operations", () => {
  const owner = '#[cfg(kani)] #[path="../proofs/key.rs"] mod proofs;';
  const proof = '#[kani::proof] fn check() { assert!(true); }';
  const verify = (item, body = proof) => check([
    ["Cargo.toml", pkg("guard")],
    ["src/lib.rs", "mod internal; " + item],
    ["src/internal.rs", "pub fn private_helper() {}"],
    ["proofs/key.rs", body],
  ]);
  verify(owner);
  for (const item of [
    owner.replace("mod proofs", "pub mod proofs"),
    owner.replace("kani", "any(kani, feature=\"api\")"),
    owner.replace("key.rs", "missing.rs"),
    owner + ' #[path="../proofs/key.rs"] mod live;',
  ]) assert.throws(() => verify(item), /insufficient compiler evidence/u);
  assert.throws(() => verify(owner, "fn helper() {}"), /insufficient compiler evidence/u);
  assert.throws(() => verify(owner + " pub use internal::private_helper;"), /handwritten public API/u);
});

test("literal binary seeds and nested certificate inputs are staged byte-for-byte", () => {
  const seed = "fuzz/seeds/issuer/anchor-0";
  const der = "vectors/issuer/root.der";
  const embedded = 'include_bytes!("../seeds/issuer/anchor-0")';
  const nested = 'vec![parse(include_bytes!("../../vectors/issuer/root.der"))]';
  function scan(expr, binary = true) {
    const files = new Map([
      ["api.proto", "message Entry {}"], ["fuzz/Cargo.toml", pkg("seeds")],
      ["fuzz/src/lib.rs", "mod inner;"],
      ["fuzz/src/inner.rs", "fn parse(_: &[u8; 3]) {} pub fn run() { let _ = " + expr + "; }"],
      [seed, Buffer.from([255, 0, 128])], [der, Buffer.from([255, 0, 128])],
    ]);
    const errors = [];
    analyzeProtobufBindings({
      trackedFiles: new Set(files.keys()), readText: path => files.get(path).toString(),
      readBytes: binary ? path => Buffer.from(files.get(path)) : undefined, fail: message => errors.push(message),
    }, new Set());
    return errors.join("\n");
  }
  assert.equal(scan(nested), "");
  assert.equal(scan("parse(" + embedded + ")"), "");
  assert.equal(scan("[" + embedded + "]"), "");
  assert.equal(scan("vec![parse(" + embedded + ")]"), "");
  assert.match(scan(embedded, false), /insufficient compiler evidence/u);
  for (const bad of [
    nested.replace("vec!", "other!"), nested.replace("root.der", "missing.der"),
    nested.replace("../../", "../../../"), embedded.replace("include_bytes", "include_str"),
    embedded.replace("include_bytes", "include"), embedded.replace("anchor-0", "missing"),
    embedded.replace("../seeds", "../other"), "wrap!(" + embedded + ")",
    'include_bytes!(concat!("../seeds/", "issuer/anchor-0"))',
  ]) assert.match(scan(bad), /insufficient compiler evidence/u);
});

test("Cargo stages tracked SQL, TSV and exact binary protobuf bytes only as embedded data", () => {
  const scan = (file, literal, macro, binary = true) => {
    const files = new Map([
      ["api.proto", "message Entry {}"], ["Cargo.toml", pkg("resources")],
      ["src/lib.rs", "mod internal;"],
      ["src/internal.rs", 'pub fn run() { let _ = ' + macro + '!("' + literal + '"); }'],
      [file, Buffer.from([255, 0, 128])],
    ]);
    if (file.endsWith(".sql")) files.set(file, "SELECT 1;");
    if (file.endsWith(".tsv")) files.set(file, "region\tpolicy\n");
    const errors = [];
    analyzeProtobufBindings({
      trackedFiles: new Set(files.keys()), readText: path => files.get(path).toString(),
      readBytes: binary ? path => Buffer.from(files.get(path)) : undefined, fail: message => errors.push(message),
    }, new Set());
    return errors.join("\n");
  };
  assert.equal(scan("vectors/profile-root.der", "../vectors/profile-root.der", "include_bytes"), "");
  assert.match(scan("vectors/profile-root.der", "../vectors/profile-root.der", "include_bytes", false), /insufficient compiler evidence/u);
  assert.equal(scan("config/test.binpb", "../config/test.binpb", "include_bytes"), "");
  assert.equal(scan("requirements/profile.tsv", "../requirements/profile.tsv", "include_str"), "");
  assert.equal(scan("migrations/create.sql", "../migrations/create.sql", "include_str"), "");
  for (const [file, literal, macro] of [
    ["data.der", "../data.der", "include_str"], ["data.der", "../data.der", "include"],
    ["data.der", "../../data.der", "include_bytes"], ["data.der", "../absent.der", "include_bytes"],
    ["profile.tsv", "../../profile.tsv", "include_str"], ["profile.tsv", "../profile.tsv", "include"],
    ["data.pb", "../data.pb", "include_str"], ["data.pb", "../other.pb", "include_bytes"],
    ["data.pb", "../../outside.pb", "include_bytes"], ["data.sql", "../data.sql", "include"],
  ]) assert.match(scan(file, literal, macro), /insufficient compiler evidence/u);
});

test("only the crate's own tracked README may supply a leading doc include", () => {
  const doc = '#![doc = include_str!("../README.md")]';
  function scan(header, name = "README.md") {
    const files = new Map([
      ["api.proto", "message Entry {}"], ["Cargo.toml", pkg("docs")],
      ["src/lib.rs", "// Legal header\n" + header + "\nmod inner;"],
      ["src/inner.rs", "pub fn local() {}"], [name, "# Library\n"],
    ]);
    const errors = [];
    analyzeProtobufBindings({
      trackedFiles: new Set(files.keys()), readText: path => files.get(path),
      readBytes: path => Buffer.from(files.get(path)), fail: message => errors.push(message),
    }, new Set());
    return errors.join("\n");
  }
  assert.equal(scan(doc), "");
  assert.match(scan(doc, "docs/README.md"), /insufficient compiler evidence/u);
  for (const bad of [
    doc.replace("../", "../../"), doc.replace("README", "NOTES"),
    doc.replace("include_str", "include_bytes"), doc.replace("include_str", "include"),
    'const DATA: &str = include_str!("../README.md");', "mod other { " + doc + " }",
    "macro_rules! docs { () => {" + doc + "} }",
  ]) assert.match(scan(bad), /insufficient compiler evidence/u);
  assert.match(scan(doc + "\npub use inner::local;"), /handwritten public API/u);
});
