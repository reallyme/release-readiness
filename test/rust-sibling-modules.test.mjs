// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { siblingModules } from "../scripts/rust-runtime-matrix.mjs";
import { rustSourceGraph } from "../scripts/rust-targets.mjs";

const manifest = "transport/Cargo.toml";
const root = "transport/src/generated/lib.rs";
const adapter = "transport/src/guarded/mod.rs";
const child = "transport/src/guarded/request.rs";

function route(entry, nested = false) {
  const files = new Map([
    [manifest, ""],
    [child, "pub fn receive() {}"],
    [adapter, "pub mod request;"],
    ["transport/src/unused.rs", "pub fn unrelated() {}"],
    [root, entry],
  ]);
  if (nested) files.set("transport/src/guarded/Cargo.toml", "");
  const trackedFiles = new Set(files.keys());
  const graph = rustSourceGraph({
    trackedFiles, generated: new Set([root]), readText: name => files.get(name),
    cargo: () => new Map([["transport", { package: {}, lib: { path: "src/generated/lib.rs" } }]]),
  }, () => assert.fail("invalid source fixture"));
  return [...siblingModules(graph, root, manifest, trackedFiles)].sort();
}

const guarded = '#[path = "../guarded/mod.rs"] pub mod guarded;';
test("a generated library includes its uniquely imported handwritten siblings", () => {
  assert.deepEqual(route(guarded), [adapter, child]);
});

test("test-only, ambiguous, unreferenced and nested package files cannot grant visibility", () => {
  assert.deepEqual(route(""), []);
  assert.deepEqual(route("#[cfg(test)] " + guarded.replace("pub mod", "mod")), []);
  assert.deepEqual(route(guarded + guarded.replace("mod guarded", "mod other")), []);
  assert.deepEqual(route(guarded, true), []);
});
