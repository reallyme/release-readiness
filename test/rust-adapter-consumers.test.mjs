// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { adapterConsumers, checkedAdapterConsumers } from "../scripts/rust-adapter-consumers.mjs";
import { declarationIndex, matchingSite } from "../scripts/rust-native-declarations.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const api = "src/state.rs";
const declaration = "pub fn valid(value: u64) -> bool {}";
const implementation = "pub fn valid(value: u64) -> bool { value > 0 }";
const probe = `#[cfg(feature = "read")]
mod state_valid {
    use sample::state::valid;
    fn _verify(value: u64) -> bool {
        valid(value)
    }
}
`;

function reviewed(code = implementation, program = probe, signature = declaration, module = "state_valid") {
  const root = "src/lib.rs";
  const path = "tests/api.rs";
  const schema = "storage.proto";
  const files = new Map([[root, "pub mod state;"], [api, code], [path, program], [schema, 'syntax = "proto3";']]);
  const trackedFiles = new Set(files.keys());
  const authored = new Set([api]);
  const source = { trackedFiles, readText: name => files.get(name), generated: new Set() };
  const index = declarationIndex(signature);
  const site = matchingSite(index, signature);
  assert.ok(site);
  const identity = [...index.keys()][0];
  const signatures = digest(JSON.stringify([[module, api, identity]]));
  const review = { root, path, schema, modules: ["state"], crate: "sample", tests: digest(program), signatures };
  const checks = () => checkedAdapterConsumers(source, authored, review);
  return { files, authored, review, source, checks };
}

test("consumer checks keep a reviewed gate and only the exact public signature", () => {
  const { source, checks, files, review } = reviewed();
  const [check] = checks();
  assert.equal(check.site.name, "valid");
  assert.equal(check.guard, '#[cfg(feature = "read")]');
  assert.match(check.probe, /use crate::state::valid;/u);
  assert.ok(check.probe.includes("fn verify(value: u64) -> bool"));
  assert.deepEqual(adapterConsumers(source, new Set([api]), new Map([[review.root, {}]])), []);
  files.set(api, implementation.replace("> 0", "> 1"));
  assert.equal(checks().length, 1);
  files.set(api, implementation + "\npub fn other() {}");
  assert.equal(checks().length, 1);
});

test("changed signatures, ambiguous declarations and substituted callers cannot borrow approval", () => {
  for (const code of [
    implementation.replace("u64", "u32"), implementation.replace("pub ", "pub(crate) "),
    implementation.replace("fn ", "unsafe fn "), implementation.replace("fn ", 'extern "C" fn '),
    implementation + "\n" + implementation, implementation.replace("valid", "other"),
  ]) assert.equal(reviewed(code).checks(), undefined);
  for (const program of [
    probe.replace("valid(value)", "true"), probe.replace("valid(value)", "other(value)"),
    probe.replace("valid(value)", "valid!(value)"), probe + probe,
  ]) assert.equal(reviewed(implementation, program).checks(), undefined);
  const { review, files, checks } = reviewed();
  for (const value of [probe.replace("read", "other"), probe.replace("u64", "u32"), probe + "\n"]) {
    files.set(review.path, value);
    assert.equal(checks(), undefined);
  }
});

test("untracked and generated test substitutes cannot establish an independent caller", () => {
  const { review, authored, source, checks } = reviewed();
  for (const key of [review.root, review.path, review.schema, api]) {
    source.trackedFiles.delete(key);
    assert.equal(checks(), undefined);
    source.trackedFiles.add(key);
  }
  authored.delete(api);
  assert.equal(checks(), undefined);
  authored.add(api);
  source.generated.add(review.path);
  assert.equal(checks(), undefined);
});

test("an approved tuple return still needs calls to all the methods of the reviewed trait", () => {
  const port = "pub trait Store { fn load(&self) -> u32; fn ready(&self) -> bool; }";
  const caller = `mod state_store {
    use sample::state::Store;
    type _Calls<'a> = (u32, bool);
    fn _verify<'a, T: Store>(port: &'a T) -> _Calls<'a> {
        (port.load(), port.ready())
    }
}
`;
  const [check] = reviewed(port, caller, port, "state_store").checks();
  assert.ok(check.probe.includes("-> (u32, bool)"));
  assert.equal(reviewed(port, caller.replace("port.ready()", "true"), port, "state_store").checks(), undefined);
});
