// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";

test("collecting native declaration failures also checks adjacent items", () => {
  const files = new Map([
    ["schema/ledger.proto", 'syntax = "proto3"; message Transfer {}'],
    ["src/bridge.rs", "#[wasm_bindgen]\npub struct Draft {}\npub fn adjacent() {}"],
  ]);
  const findings = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: (path) => files.get(path),
    fail: (reason) => findings.push(reason),
  });
  assert.ok(findings.some((reason) => reason.includes(":1 ") && /without matching generated native declaration/u.test(reason)));
  assert.ok(findings.some((reason) => reason.includes(":3 ") && /handwritten public API/u.test(reason)));
});
