// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { configurationErrors, productProvider, providerFreeRow, issuerProbeGuard, issuerProviderGuard, runtimeDisposition, walletProviderGuard } from "../scripts/rust-provider-guards.mjs";
import { guardedExampleEdges } from "../scripts/rust-configuration.mjs";
import { testIndices } from "../scripts/rust-visibility.mjs";
import { rustTokens } from "../scripts/rust-native-declarations.mjs";

const registry = "registry+https://github.com/rust-lang/crates.io-index#";
const workspace = "/staged";
const crypto = [
  "reallyme-crypto's `wasm` backend lane must be checked with",
  "`--target wasm32-unknown-unknown`. Host builds should use the `native`",
  "backend lane, or include `native` when running all-feature host checks.",
];

function diagnostic(name, id, path, line, message, lines) {
  return {
    reason: "compiler-message", package_id: id, target: { name, src_path: path },
    message: { message, level: "error", code: null, spans: [{
      file_name: path, line_start: line, column_start: 1, line_end: line + lines.length - 1,
      is_primary: true, expansion: null, text: lines.map(text => ({ text })),
    }] },
  };
}

function wasm() {
  return diagnostic("reallyme_crypto", registry + "reallyme-crypto@0.6.1",
    "/cache/reallyme-crypto-0.6.1/src/lib.rs", 28, crypto.join(" "),
    ["compile_error!(", '    "' + crypto[0] + " \\", "     " + crypto[1] + " \\", "     " + crypto[2] + '"', ");"]);
}
function codec() {
  const message = "reallyme-wallet-proto-codec requires either the `native` or `wasm` runtime feature";
  const path = "crates/proto-codec/src/lib.rs";
  const event = diagnostic("reallyme_wallet_proto_codec", "path+file:///staged/crates/proto-codec#reallyme-wallet-proto-codec@0.5.0",
    workspace + "/" + path, 12, message, ["compile_error!(", '    "' + message + '"', ");"]);
  event.message.spans[0].file_name = path;
  return event;
}
function jose() {
  const message = "reallyme-jose requires a supported runtime lane: enable feature `native` for native Rust cryptography or `wasm` for the WebAssembly lane with package-owned cryptography.";
  return diagnostic("reallyme_jose", registry + "reallyme-jose@0.10.1", "/cache/reallyme-jose-0.10.1/src/lib.rs",
    32, message, ['compile_error!("' + message + '");']);
}
function result(events, complete = true, walletGuard = true) {
  const errors = configurationErrors(workspace, { wallet: walletGuard });
  for (const event of events) errors.observe(event);
  if (complete) errors.observe({ reason: "build-finished", success: false });
  return errors.rejection();
}

function summary(name) {
  return "error: could not compile `" + name + "` (lib) due to 1 previous error";
}

test("compiler guards distinguish the WebAssembly rerun from an unsupported provider selection", () => {
  const names = ["native", "wasm", "codec"];
  assert.equal(result([wasm()]), "wasm");
  assert.equal(result([codec(), jose()]), "provider-jose");
  assert.deepEqual(runtimeDisposition("wasm", 101, names, ["wasm"], false, summary("reallyme-crypto")), { requiresWasm: true });
  assert.deepEqual(runtimeDisposition("provider", 101, names, ["codec"], false, summary("reallyme-wallet-proto-codec")),
    { unsupportedProvider: true });
  for (const [reason, code, features, enabled, target] of [
    ["provider", 101, names, ["native"], false], ["provider", 101, names, ["wasm"], false],
    ["provider", 101, ["unrelated"], [], false], ["provider", 0, names, [], false],
    ["wasm", 101, names, ["wasm"], true], ["wasm", 101, names, [], false],
    ["wasm", 101, names, ["native", "wasm"], false], ["wasm", 1, names, ["wasm"], false],
  ]) {
    const failure = summary(reason === "wasm" ? "reallyme-crypto" : "reallyme-wallet-proto-codec");
    assert.deepEqual(runtimeDisposition(reason, code, features, enabled, target, failure), {});
  }
});

test("each authenticated guard needs its own unambiguous Cargo failure summary", () => {
  const kinds = [
    [result([wasm()]), "reallyme-crypto", ["wasm"], { requiresWasm: true }],
    [result([jose()]), "reallyme-jose", [], { unsupportedProvider: true, unsupportedJose: true }],
    [result([codec()]), "reallyme-wallet-proto-codec", [], { unsupportedProvider: true }],
    ["issuer", "openid4vci-issuer", [], { unsupportedProvider: true }],
  ];
  for (const [reason, name, enabled, expected] of kinds) {
    const check = stderr => runtimeDisposition(reason, 101, ["native", "wasm"], enabled, false, stderr);
    const line = summary(name);
    assert.deepEqual(check(line), expected);
    assert.deepEqual(check("    Checking dep v1.0.0\n" + line + "; 2 warnings emitted\r\n"), expected);
    for (const [, other] of kinds) {
      if (name !== other) assert.deepEqual(check(summary(other)), {});
      assert.deepEqual(check(line + "\n" + summary(other)), {});
    }
    for (const bad of [undefined, "", "    Checking dep v1.0.0", line.slice(0, -1), line + "\n  error: failed",
      line.replace("1 previous error", "2 previous errors"), line + "\nprocess didn't exit successfully"]) {
      assert.deepEqual(check(bad), {});
    }
  }
  for (const sample of [wasm, jose, codec]) assert.equal(result([sample(), sample()]), undefined);
});

test("two independent runtime rejections may complete in either order without granting a JOSE-only proof", () => {
  const first = summary("reallyme-jose");
  const second = summary("reallyme-wallet-proto-codec");
  for (const events of [[codec(), jose()], [jose(), codec()]]) {
    const check = stderr => runtimeDisposition(result(events), 101, ["native", "wasm"], [], false, stderr);
    for (const [one, two] of [[first, second], [second, first]]) {
      assert.deepEqual(check(one + "\nwarning: build failed, waiting for other jobs to finish...\n" + two),
        { unsupportedProvider: true });
      assert.deepEqual(check(one), {});
      assert.deepEqual(check(one + "\n" + one), {});
      assert.deepEqual(check(one + "\n" + summary("openid4vci-issuer")), {});
    }
  }
});

test("partial, forged, ambiguous and mixed failures provide no exclusion evidence", () => {
  assert.equal(result([wasm(), jose()]), undefined);
  for (const sample of [wasm, jose, codec]) {
    assert.equal(result([sample()], false), undefined);
    for (const change of [
      event => { event.package_id += "-local"; },
      event => { event.target.name += "_shadow"; },
      event => { event.target.src_path += ".other"; },
      event => { event.message.message += "!"; },
      event => { event.message.code = { code: "E0432" }; },
      event => { event.message.spans[0].is_primary = false; },
      event => { event.message.spans[0].expansion = {}; },
      event => { event.message.spans[0].text[0].text += " "; },
      event => { event.message.spans[0].line_start++; },
      event => { event.message.spans.push(event.message.spans[0]); },
    ]) {
      const malformed = sample();
      change(malformed);
      assert.equal(result([malformed]), undefined);
      assert.equal(result([sample(), malformed]), undefined);
    }
  }
});

test("Kani can share a private example subject only through its literal guarded edge", () => {
  const parent = "crates/http/src/lib.rs";
  const proof = "crates/http/src/tests/prove.rs";
  const subject = "crates/http/examples/issuer/check.rs";
  const caller = "crates/http/examples/issuer/issue.rs";
  const edges = [{ parent, proof: true, relocated: true }, { parent: caller, proof: false, relocated: true }];
  const graph = { shared: new Set([subject]), reachable: new Set([parent, caller, proof, subject]), tests: new Set(),
    inclusions: new Map([[subject, edges], [proof, [{ parent, proof: true }]]]) };
  const proofs = new Set([proof]);
  const guarded = guardedExampleEdges(graph, proofs);
  const declaration = '#[cfg(kani)] #[path="../examples/issuer/check.rs"] mod check;';
  assert.equal(testIndices(rustTokens(declaration), parent, new Set(), guarded).size, 2);
  assert.equal(proofs.has(subject), false);
  for (const changed of [declaration.replace("mod", "pub mod"), declaration.replace("kani", "not(kani)"),
    declaration.replace("check.rs", "other.rs")]) {
    assert.equal(testIndices(rustTokens(changed), parent, new Set(), guarded).size, 0);
  }
  for (const change of [{ unverified: true }, { tests: new Set([caller]) }, { reachable: new Set() }]) {
    assert.equal(guardedExampleEdges({ ...graph, ...change }, proofs).has(subject), false);
  }
  edges.push({ parent: "src/lib.rs" });
  assert.equal(guardedExampleEdges(graph, proofs).has(subject), false);
});

test("the runtime rejection must be terminal, unambiguous and free of parallel failures", () => {
  const finished = { reason: "build-finished", success: false };
  assert.equal(result([jose()]), "jose");
  for (const event of [
    finished, { ...finished, success: true }, { reason: "unexpected" },
    { reason: "compiler-message" }, { reason: "compiler-message", message: { level: "fatal", spans: [] } },
  ]) assert.equal(result([jose(), event]), undefined);
  assert.equal(result([jose(), finished, { reason: "compiler-artifact" }], false), undefined);
  const summary = "error: could not compile `reallyme-jose` (lib) due to 1 previous error";
  const check = stderr => runtimeDisposition("jose", 101, ["native", "wasm"], [], false, stderr);
  assert.deepEqual(check(summary), { unsupportedProvider: true, unsupportedJose: true });
  for (const other of [
    "error: failed to run custom build command for `something`",
    "error[E0463]: missing dependency",
    "error: could not compile `other` (lib) due to 1 previous error",
  ]) assert.deepEqual(check(summary + "\n" + other), {});
});

test("the local codec cannot opt out by copying the error into a different guard", () => {
  const event = codec();
  const trackedFiles = new Set([event.message.spans[0].file_name]);
  const lines = event.message.spans[0].text.map(part => part.text).join("\n");
  const guard = '#[cfg(not(any(feature = "native", feature = "wasm")))]';
  const text = "\n".repeat(10) + guard + "\n" + lines;
  for (const [readText, accepted] of [
    [() => text, true], [() => text.replace(guard, "#[cfg(test)]"), false],
    [() => text.replace("\n", "#[cfg(feature = \"skip\")]\n"), false], [() => text.trim(), false],
  ]) {
    const evidence = walletProviderGuard({ trackedFiles, readText });
    assert.equal(evidence, accepted);
    assert.equal(result([event], true, evidence), accepted ? "provider" : undefined);
  }
  assert.equal(walletProviderGuard({ trackedFiles: new Set(), readText: () => text }), false);
});

test("a disabled issuer requires the exact rejection and the complementary implementation gate", () => {
  const root = "crates/issuer/src/lib.rs";
  const implementation = "crates/issuer/src/issuer_api.rs";
  const trackedFiles = new Set([root, implementation]);
  const message = "openid4vci-issuer requires the `native` or `wasm` feature";
  const line = 'compile_error!("' + message + '");';
  const enabled = '#[cfg(any(feature = "native", feature = "wasm"))]';
  const source = "\n".repeat(12) + '#[cfg(not(any(feature = "native", feature = "wasm")))]\n' +
    line + "\n\n" + enabled + '\ninclude!("issuer_api.rs");\n';
  const event = diagnostic("openid4vci_issuer", "path+file:///staged/crates/issuer#openid4vci-issuer@0.6.0",
    workspace + "/" + root, 14, message, [line]);
  event.message.spans[0].file_name = root;
  function check(data, events = [event], files = trackedFiles) {
    const issuer = issuerProviderGuard({ trackedFiles: files, readText: () => data });
    const errors = configurationErrors(workspace, { issuer });
    for (const entry of events) errors.observe(entry);
    errors.observe({ reason: "build-finished", success: false });
    return errors.rejection();
  }
  assert.equal(check(source), "issuer");
  assert.equal(check(source, [event, jose()]), undefined);
  assert.equal(check(source, [event], new Set([root])), undefined);
  const caller = "crates/issuer/src/operation_api_tests.rs";
  const files = new Set([...trackedFiles, caller]);
  const tested = source + "\n#[cfg(test)]\nmod operation_api_tests;\n";
  assert.equal(check(tested, [event], files), "issuer");
  assert.equal(check(tested), undefined);
  assert.equal(check(tested, [event, jose()], files), undefined);
  assert.equal(check(tested, [event], new Set([...files, caller.replace(".rs", "/mod.rs")])), undefined);
  assert.equal(issuerProviderGuard({
    trackedFiles: files, generated: new Set([caller]), readText: () => tested,
  }), false);
  for (const altered of [
    tested.replace("#[cfg(test)]", ""), tested.replace("cfg(test)", "cfg(not(test))"),
    tested.replace("cfg(test)", 'cfg(any(test, feature = "native"))'),
    tested.replace("mod operation", "pub mod operation"), tested.replace("operation_api_tests", "other"),
    tested.replace("mod operation", '#[path = "other.rs"]\nmod operation'),
    tested + "pub fn other() {}\n", tested + "mod extra;\n",
  ]) assert.equal(check(altered, [event], files), undefined);
  assert.equal(issuerProbeGuard(root, true), enabled + "\n");
  assert.equal(issuerProbeGuard(implementation, true), "");
  assert.equal(issuerProbeGuard(root, false), "");
  for (const changed of [
    source.replace("issuer_api.rs", "other.rs"), source.replace(enabled, ""),
    source.replace("not(any", "not(all"), source.replace(message, "unrelated"),
    source + "pub fn other() {}\n", source.replace("\n", "#[cfg(test)]\n"),
  ]) assert.equal(check(changed), undefined);
  const local = structuredClone(event);
  local.message.spans[0].file_name = implementation;
  assert.equal(check(source, [local]), undefined);
});

test("a Kani barrier replacement must be inert and exclusively referenced from a stub", () => {
  const parent = "crates/http/src/lib.rs";
  const module = "crates/http/src/tests/proof_support.rs";
  const harness = "crates/http/src/tests/prove.rs";
  const barrier = "omit_assembly_optimization_barrier";
  const stub = "#[kani::stub(zeroize::optimization_barrier, crate::proof_support::" + barrier + ")]";
  const original = new Map([
    [parent, '#[cfg(all(kani, feature = "axum"))] #[path = "tests/proof_support.rs"] mod proof_support;'],
    [module, "#[allow(dead_code)] pub(crate) fn " + barrier + "<T: ?Sized>(_value: &T) {}"],
    [harness, "#[kani::proof] " + stub + " fn verify() { assert!(true); }"],
  ]);
  function check(overrides = [], graphChanges = {}) {
    const files = new Map([...original, ...overrides]);
    const graph = {
      proofs: new Set([module, harness]), shared: new Set(), tests: new Set(),
      inclusions: new Map([[module, [{ parent, proof: true, relocated: true }]]]), ...graphChanges,
    };
    const proof = guardedExampleEdges(graph, new Set([harness]), {
      trackedFiles: new Set(files.keys()), readText: file => files.get(file),
    });
    return testIndices(rustTokens(files.get(parent)), parent, new Set(), proof).size;
  }
  assert.equal(check(), 2);
  for (const entry of [
    [module, original.get(module).replace("{}", "{ leak(_value); }")],
    [module, original.get(module).replace("pub(crate)", "pub")],
    [harness, original.get(harness).replace("zeroize", "other")],
    [harness, ""],
    ["crates/http/src/consumer.rs", "use crate::proof_support::*;"],
    [parent, original.get(parent).replace("all(", "any(")],
  ]) assert.equal(check([entry]), 0);
  assert.equal(check([], { shared: new Set([module]) }), 0);
  assert.equal(check([], { unverified: true }), 0);
});

test("an Identity provider refusal belongs to one authenticated sibling and consumer row", () => {
  const consumer = "/staging/identity";
  function sibling(expected) {
    const event = expected === "jose" ? jose() : codec();
    const root = expected === "jose" ? "/staging/jose/crates/jose" : "/staging/wallet/crates/proto-codec";
    const member = expected === "jose" ? "reallyme-jose@0.10.1" : "reallyme-wallet-proto-codec@0.5.0";
    event.package_id = "path+file://" + root + "#" + member;
    event.manifest_path = root + "/Cargo.toml";
    event.target.kind = ["lib"];
    event.target.src_path = root + "/src/lib.rs";
    event.message.spans[0].file_name = event.target.src_path;
    return event;
  }
  function check(root, identity, ...events) {
    const errors = configurationErrors(root, { identity });
    for (const event of events) errors.observe(event);
    errors.observe({ reason: "build-finished", success: false });
    return errors.rejection();
  }
  for (const [name, expected, other] of [
    ["reallyme-jose", "jose", "provider"],
    ["reallyme-wallet-proto-codec", "provider", "jose"],
  ]) {
    const event = sibling(expected);
    const rejection = check(consumer, expected, event);
    assert.equal(rejection, expected);
    const disposition = (features, code, output) =>
      runtimeDisposition(rejection, code, ["native", "wasm"], features, false, output);
    assert.equal(disposition([], 101, summary(name)).unsupportedProvider, true);
    for (const flags of [["native"], ["wasm"], ["native", "wasm"]]) {
      assert.deepEqual(disposition(flags, 101, summary(name)), {});
    }
    assert.deepEqual(disposition([], 0, summary(name)), {});
    assert.deepEqual(disposition([], 101, summary(name) + "\nerror: build script failed"), {});
    assert.equal(check(consumer, undefined, event), undefined);
    assert.equal(check(consumer, other, event), undefined);
    assert.equal(check("/other/identity", expected, event), undefined);
    assert.equal(check("/staging/other", expected, event), undefined);
    assert.equal(check(consumer, expected, event, event), undefined);
    assert.equal(check(consumer, expected, event, sibling(other)), undefined);
    assert.equal(check(consumer, expected, jose()), undefined);
    assert.equal(check(consumer, expected, codec()), undefined);
    for (const mutate of [
      e => { e.package_id += "0"; },
      e => { delete e.manifest_path; },
      e => { e.manifest_path = consumer + "/Cargo.toml"; },
      e => { e.target.src_path = consumer + "/src/lib.rs"; },
      e => { e.target.name += "_other"; },
      e => { e.target.kind = ["lib", "custom-build"]; },
      e => { e.message.code = { code: "E0432" }; },
      e => { e.message.message += "."; },
      e => { e.message.spans[0].file_name = "src/lib.rs"; },
      e => { e.message.spans[0].line_start++; },
      e => { e.message.spans[0].text[0].text += " "; },
      e => { e.message.spans[0].expansion = {}; },
    ]) {
      const changed = sibling(expected);
      mutate(changed);
      assert.equal(check(consumer, expected, changed), undefined);
    }
  }
});

test("Identity runtime and facade guards match only reviewed provider-free feature closures", () => {
  const runtime = [[], ["reallyme-trust"]];
  const facade = [[], ["mdoc"], ["mdoc", "mdoc-openid4vp"]];
  for (const [member, digest, accepted, cross] of [
    ["identity", "11d823be8f13eb33454f39e453f29f426bc81cfd23b9d3feca92409b462b5d6d", facade, true],
    ["runtime", "f8439a0743e2fdbdd280086ee3c885b6daa4e0216569f168ce7d09b5ca2d4f20", runtime, false],
    ["runtime", "6449cfbd5ff3720e5f8043d399d88c003c76da0860f2e85cd8b63618b3f17fc3", runtime, true],
  ]) {
    const matches = (row, wasm) => providerFreeRow(member, digest, row, wasm);
    for (const row of accepted) {
      assert.equal(matches(row, false), true);
      assert.equal(matches(row, true), cross);
      assert.equal(matches(row, undefined), false);
      assert.equal(providerFreeRow(member, digest.slice(1), row, false), false);
      assert.equal(providerFreeRow(member === "identity" ? "runtime" : "identity", digest, row, false), false);
      for (const flag of ["native", "wasm", "default", "sqlite-did-updates", "mdoc-crl", "other"]) {
        for (const wasm of [false, true]) {
          assert.equal(matches([flag, ...row], wasm), false);
          assert.equal(matches([...row, flag], wasm), false);
        }
      }
    }
    for (const row of [["mdoc-openid4vp"], ["mdoc-openid4vp", "mdoc"], ["mdoc", "mdoc"],
      ["reallyme-trust", "reallyme-trust"], ["mdoc", "reallyme-trust"], [member === "runtime" ? "mdoc" : "reallyme-trust"]]) {
      for (const wasm of [false, true]) assert.equal(matches(row, wasm), false);
    }
  }
});

test("the Wasm entropy backend error cannot be attributed to a native provider refusal", () => {
  const event = diagnostic("getrandom", registry + "getrandom@0.4.4", "/cache/getrandom-0.4.4/src/backends.rs",
    1, "unsupported target", ['compile_error!("unsupported target");']);
  const errors = configurationErrors("/staging/identity", { identity: "jose" });
  errors.observe(event);
  errors.observe({ reason: "build-finished", success: false });
  assert.equal(errors.rejection(), undefined);
  assert.deepEqual(runtimeDisposition("jose", 101, ["native", "wasm"], [], true, summary("getrandom")), {});
});

test("a sibling Crypto refusal must match the reviewed Identity build and original compiler span", () => {
  const root = "/staging/crypto/crates/crypto";
  const workspace = "/staging/identity";
  const event = wasm();
  event.package_id = "path+file://" + root + "#reallyme-crypto@0.6.1";
  event.target.kind = ["lib"];
  event.manifest_path = root + "/Cargo.toml";
  event.target.src_path = root + "/src/lib.rs";
  event.message.spans[0].file_name = event.target.src_path;
  const check = (identity, events, base = workspace) => {
    const errors = configurationErrors(base, { identity });
    for (const item of events) errors.observe(item);
    errors.observe({ reason: "build-finished", success: false });
    return errors.rejection();
  };
  for (const id of ["wasm", "binding"]) {
    assert.equal(check(id, [event]), id);
    for (const events of [[wasm()], [event, event], [event, jose()], [event, codec()]]) {
      assert.equal(check(id, events), undefined);
    }
    assert.equal(check(id, [event], "/other/identity"), undefined);
    for (const mutate of [
      e => e.package_id += "0", e => e.manifest_path += ".orig", e => e.target.kind.push("bin"),
      e => e.target.name += "_shim", e => e.target.src_path += ".orig", e => e.message.message += " ",
      e => e.message.spans[0].line_end++, e => e.message.spans[0].file_name += ".orig",
      e => e.message.spans[0].text[1].text += " ", e => e.message.spans[0].expansion = {},
    ]) {
      const copy = structuredClone(event);
      mutate(copy);
      assert.equal(check(id, [copy]), undefined);
    }
  }
  for (const other of [undefined, "provider", "jose", "unknown"]) assert.equal(check(other, [event]), undefined);
});

test("the optional reader cannot substitute one provider or target for another", () => {
  for (const wasm of [true, false]) {
    for (const row of [[], ["mdoc"]]) {
      assert.equal(productProvider(row, wasm), "jose");
      assert.equal(productProvider([...row, "wasm"], wasm), wasm ? undefined : "wasm");
      for (const extra of ["native", "other", "default"]) {
        assert.equal(productProvider([...row, extra], wasm), undefined);
        assert.equal(productProvider([...row, extra, "wasm"], wasm), undefined);
      }
    }
  }
});

test("a local dispatch refusal requires the exact library, guard and provider-free mdoc row", () => {
  const root = "/staged/identity";
  const dir = root + "/crates/dispatch";
  const name = "reallyme-identity-dispatch";
  const message = name + " requires the native or wasm provider feature";
  const error = diagnostic("reallyme_identity_dispatch", "path+file://" + dir + "#" + name + "@0.1.0",
    dir + "/src/lib.rs", 10, message, ['compile_error!("' + message + '");']);
  error.manifest_path = dir + "/Cargo.toml";
  error.target.kind = ["lib"];
  error.message.spans[0].file_name = "crates/dispatch/src/lib.rs";
  function check(identity, events) {
    const errors = configurationErrors(root, { identity });
    for (const event of events) errors.observe(event);
    errors.observe({ reason: "build-finished", success: false });
    return errors.rejection();
  }
  const rejection = check("dispatch", [error]);
  assert.equal(rejection, "dispatch");
  for (const events of [[error, error], [error, jose()], [codec()], [wasm()]]) {
    assert.equal(check("dispatch", events), undefined);
  }
  for (const other of [undefined, "jose", "provider", "wasm"]) assert.equal(check(other, [error]), undefined);
  for (const mutate of [
    e => e.package_id += "0", e => e.manifest_path += ".bak", e => e.target.kind.push("bin"),
    e => e.target.src_path += ".old", e => e.target.name += "_test", e => e.message.message += ".",
    e => e.message.spans[0].file_name = e.target.src_path, e => e.message.spans[0].line_start++,
    e => e.message.spans[0].text[0].text = "compile_error!();", e => e.message.spans[0].expansion = {},
  ]) {
    const copy = structuredClone(error);
    mutate(copy);
    assert.equal(check("dispatch", [copy]), undefined);
  }
  const features = ["default", "mdoc", "native", "wasm"];
  for (const target of [false, true]) {
    assert.equal(productProvider(["mdoc"], target, true), "dispatch");
    assert.equal(productProvider([], target, true), "jose");
    assert.equal(productProvider(["mdoc", "wasm"], target, true), undefined);
    assert.equal(productProvider(["wasm"], target, true), target ? undefined : "wasm");
    const classify = (row, output = summary(name), names = features) =>
      runtimeDisposition(rejection, 101, names, row, target, output);
    assert.deepEqual(classify(["mdoc"]), { unsupportedProvider: true });
    for (const row of [[], ["native"], ["mdoc", "native"], ["mdoc", "wasm"], ["mdoc", "other"]]) {
      assert.deepEqual(classify(row), {});
    }
    assert.deepEqual(classify(["mdoc"], summary("reallyme-jose")), {});
    assert.deepEqual(classify(["mdoc"], summary(name), features.slice(1)), {});
  }
});
