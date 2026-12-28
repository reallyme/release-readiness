// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { configurationErrors, providerArguments, runtimeDisposition } from "../scripts/rust-provider-guards.mjs";

const root = "/stage/identity";
const jose = "reallyme-jose requires a supported runtime lane: enable feature `native` for native Rust cryptography " +
  "or `wasm` for the WebAssembly lane with package-owned cryptography.";
const wallet = "reallyme-wallet-proto-codec requires either the `native` or `wasm` runtime feature";
const issuer = "openid4vci-issuer requires the `native` or `wasm` feature";

function event(path, name, version, line, message) {
  const member = "/stage/" + path;
  const file = member + "/src/lib.rs";
  const lines = message === wallet ? ["compile_error!(", '    "' + message + '"', ");"] : ['compile_error!("' + message + '");'];
  return {
    reason: "compiler-message", package_id: "path+file://" + member + "#" + name + "@" + version,
    manifest_path: member + "/Cargo.toml", target: { kind: ["lib"], name: name.replaceAll("-", "_"), src_path: file },
    message: { level: "error", message, code: null, spans: [{
      file_name: file, is_primary: true, column_start: 1, line_start: line, line_end: line + lines.length - 1,
      expansion: null, text: lines.map(text => ({ text })),
    }] },
  };
}

const guards = [
  event("jose/crates/jose", "reallyme-jose", "0.10.1", 32, jose),
  event("wallet/crates/proto-codec", "reallyme-wallet-proto-codec", "0.5.0", 12, wallet),
  event("openid4vci/crates/issuer", "openid4vci-issuer", "0.6.0", 14, issuer),
];

function rejection(events, identity = "facade") {
  const errors = configurationErrors(root, { identity });
  for (const entry of events) errors.observe(entry);
  errors.observe({ reason: "build-finished", success: false });
  return errors.rejection();
}

test("only the complete set of independent Identity provider refusals explains a facade failure", () => {
  for (const name of ["jose", "provider", "facade", "dispatch"]) {
    assert.deepEqual(providerArguments(name), ["--keep-going"]);
  }
  for (const name of ["binding", "wasm", false, undefined]) assert.deepEqual(providerArguments(name), []);
  assert.equal(rejection(guards), "facade");
  assert.equal(rejection([...guards].reverse()), "facade");
  for (const name of ["jose", "provider", "dispatch"]) assert.equal(rejection(guards, name), undefined);
  for (const entry of guards) {
    assert.equal(rejection(guards.filter(item => item !== entry)), undefined);
    assert.equal(rejection([...guards, entry]), undefined);
    for (const alter of [
      x => { x.package_id += "0"; }, x => { x.manifest_path += ".bak"; }, x => { x.target.name += "_other"; },
      x => { x.target.src_path += ".bak"; }, x => { x.message.spans[0].line_start++; },
      x => { x.message.spans[0].text[0].text += " "; }, x => { x.message.code = { code: "E0432" }; },
    ]) {
      const changed = structuredClone(guards);
      alter(changed[guards.indexOf(entry)]);
      assert.equal(rejection(changed), undefined);
      assert.equal(rejection([...guards, changed[guards.indexOf(entry)]]), undefined);
    }
  }
});

test("Cargo must confirm every facade refusal once on a provider-free row", () => {
  const summaries = guards.map(item => "error: could not compile `" + item.target.name.replaceAll("_", "-") +
    "` (lib) due to 1 previous error");
  const status = (row, lines, wasm) =>
    runtimeDisposition("facade", 101, ["native", "wasm", "mdoc", "mdoc-openid4vp"], row, wasm, lines.join("\n"));
  for (const target of [false, true]) {
    for (const row of [[], ["mdoc"], ["mdoc", "mdoc-openid4vp"]]) {
      assert.deepEqual(status(row, summaries, target), { unsupportedProvider: true });
      for (const extra of summaries) {
        assert.deepEqual(status(row, [...summaries, extra], target), {});
        assert.deepEqual(status(row, summaries.filter(s => s !== extra), target), {});
      }
      assert.deepEqual(status(row, [...summaries, "error[E0432]: unresolved import"], target), {});
    }
    for (const row of [["mdoc-openid4vp"], ["native"], ["wasm"], ["other"]]) assert.deepEqual(status(row, summaries, target), {});
  }
});

test("the optional runtime needs both independent guard sites and complete summaries", () => {
  const pair = guards.slice(0, 2);
  assert.deepEqual(providerArguments("provider-jose"), ["--keep-going"]);
  assert.equal(rejection(pair, "provider-jose"), "provider-jose");
  assert.equal(rejection([...pair].reverse(), "provider-jose"), "provider-jose");
  const unrelated = structuredClone(pair[0]);
  unrelated.message.code = { code: "E0432" };
  for (const events of [[], [pair[0]], [pair[1]], guards, [...pair, unrelated], [...pair, pair[1]]]) {
    assert.equal(rejection(events, "provider-jose"), undefined);
  }
  for (const event of pair) {
    const other = structuredClone(event);
    other.message.spans[0].line_start++;
    assert.equal(rejection(pair.map(entry => entry === event ? other : entry), "provider-jose"), undefined);
  }
});
