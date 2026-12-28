// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { checkedReaderConsumers, readerConsumers } from "../scripts/rust-rmdoc-consumers.mjs";

const root = "src/lib.rs";
const module = "src/view.rs";
const path = "src/test_access_api.rs";
const owner = "pub struct View<'a> { value: &'a str, }";
const method = "#[must_use] pub const fn text(&self) -> &'a str { self.value }";
const source = owner + "\nimpl<'a> View<'a> { " + method + " }";
const caller = "fn _text<'a>(request: &crate::View<'a>) -> &'a str {\n    crate::View::text(request)\n}\n";
const hash = text => createHash("sha256").update(text).digest("hex");

// Spell out the reference tokens independently of the declaration parser.
// In particular the result borrows the input buffer, not the receiver.
const shape = "pub struct View < ' a > { value : & ' a str , }".split(" ");
const signature = JSON.stringify([
  JSON.stringify("impl < ' a > View < ' a >".split(" ")),
  JSON.stringify("# [ must_use ] pub const fn text ( & self ) - > & ' a str".split(" ")),
]);
const reviewed = {
  base: "src/", callers: ["test_access_api"], methods: { view: ["View::text"] },
  signatures: hash(JSON.stringify([[module, "View::text", shape, signature, "value"]])),
  tests: hash(JSON.stringify([[path, hash(caller)]])),
};

function fixture() {
  const files = new Map([
    [root, "mod view; pub use view::View;\n#[cfg(test)]\nmod test_access_api;"], [module, source], [path, caller],
  ]);
  const sources = { trackedFiles: new Set(files.keys()), generated: new Set(), readText: key => files.get(key) };
  const authored = new Set([root, module]);
  const inspect = () => checkedReaderConsumers(sources, authored, reviewed);
  return { files, sources, authored, inspect };
}

test("a matching Rust borrow queues only its exact authenticated caller for compiler verification", () => {
  const { inspect, files, sources, authored } = fixture();
  const checks = inspect();
  assert.equal(checks.length, 1);
  const [check] = checks;
  assert.equal(check.root, root);
  assert.equal(check.source, module);
  assert.equal(check.path, path);
  assert.equal(check.probe, caller.trim().replace("fn _text", "fn verify"));
  assert.equal(check.retired, true);
  assert.equal(check.schema, "");
  files.set(module, source + "\npub fn text() {}");
  assert.equal(inspect().length, 1);
  assert.deepEqual(readerConsumers(sources, authored, new Map([[root, {}]])), []);
});

test("a different owner, field read, ABI, signature or lifetime cannot reuse a released getter", () => {
  const { files, inspect } = fixture();
  for (const changed of [
    source.replace("pub const", "pub"), source.replace("-> &'a", "-> &"), source.replace("&self", "&'a self"),
    source.replace("&self", "&mut self"), source.replace("-> &'a", "-> &'static"),
    source.replace("pub const", "pub unsafe"), source.replace("pub const", 'pub extern "C"'),
    source.replace("value:", "pub value:"), source.replace("str,", "str, other: bool,"),
    source.replace("self.value", "self.other"), source.replace("self.value", "decode(self.value)"),
    source.replace("self.value", "self.value.as_ref()"), source.replace("View<'a> { #", "Other<'a> { #"),
    source.replace(method, method + "\n" + method), source + "\n" + owner, source + "\n" + source,
    "#[repr(C)]\n" + source, "#[derive(Serialize)]\n" + source, "#[wasm_bindgen]\n" + source,
  ]) {
    files.set(module, changed);
    assert.equal(inspect(), undefined);
  }
});

test("a missing caller, modified test, generated substitute or untracked source fails closed", () => {
  const { files, inspect, sources, authored } = fixture();
  for (const program of [
    caller + "\n", caller + caller, caller.replace("-> &'a", "-> &"), caller.replace("View::", "Other::"),
    caller.replace("text(request)", "other(request)"), caller.replace("crate::View::text(request)", '""'),
  ]) {
    files.set(path, program);
    assert.equal(inspect(), undefined);
  }
  files.set(path, caller);
  for (const file of [path, module, root]) {
    sources.trackedFiles.delete(file);
    assert.equal(inspect(), undefined);
    sources.trackedFiles.add(file);
    sources.generated.add(file);
    assert.equal(inspect(), undefined);
    sources.generated.delete(file);
  }
  authored.delete(module);
  assert.equal(inspect(), undefined);
});
