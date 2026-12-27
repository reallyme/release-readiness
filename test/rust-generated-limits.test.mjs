// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { unsupportedSource } from "../scripts/rust-configuration.mjs";
import { singleExpansion, testIndices } from "../scripts/rust-visibility.mjs";

function inspect(source, generated = true) {
  const features = new Set();
  const path = "src/view.rs";
  const reason = unsupportedSource(source, generated, features, path, new Set(),
    tokens => testIndices(tokens, path, new Set(), new Set()), { wasm: false });
  return { reason, features: [...features].sort() };
}

test("only verified outputs stream complete Rust items across lexical budgets", () => {
  const items = "const _:u8=0;\n".repeat(37000);
  const source = '#[cfg(feature="first")] const _:u8=1;\n' + items +
    '#[cfg(feature="middle")] const _:u8=2;\n' + items + '#[cfg(feature="last")] const _:u8=3;';
  assert.deepEqual(inspect(source), { reason: undefined, features: ["first", "last", "middle"] });
  assert.equal(inspect(source, false).reason, "invalid Rust source");
});

test("a later valid group never cancels an invalid guard or inclusion", () => {
  const items = "const _:u8=0;\n".repeat(18000);
  for (const bad of ['#[cfg(custom_flag)] mod hidden {}', 'include!(env!("MISSING"));']) {
    for (const source of [bad + items, items + bad + items, items + bad]) {
      assert.match(inspect(source).reason, /unverified conditional|unresolved Rust include/);
    }
  }
  assert.equal(inspect(items + 'const _: &str = "').reason, "invalid Rust source");
  assert.equal(inspect(items + "fn f() {" + items.repeat(4) + "}").reason, "invalid Rust source");
});

test("incomplete lexing cannot prove a unique macro invocation", () => {
  const span = { expansion: { span: {}, macro_decl_name: "emit!" } };
  const files = new Map([["src/lib.rs", "emit!();"]]);
  assert.equal(singleExpansion(span, files), true);
  for (const source of ['const X: &str = "', "emit!();", "const _:u8=0;\n".repeat(73000) + "emit!();"]) {
    files.set("src/other.rs", source);
    assert.equal(singleExpansion(span, files), false);
  }
});
