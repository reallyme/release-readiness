// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { stagedStatus, statusDependency, statusForwarding, statusConsumers } from "../scripts/rust-status-delegation.mjs";
import { generatedJsonSymbols } from "../scripts/rust-generated-json.mjs";
import { rustSourceGraph } from "../scripts/rust-targets.mjs";
import { rustTokens } from "../scripts/rust-native-declarations.mjs";
import { checkUnverified } from "./source-fixtures.mjs";

const method = "self.0.verify_status(status, now_unix)";
const adapter = `
use reallyme_identity_oidf_token_status_list::{StatusListCertificateResolver, StatusListVerifier};
use reallyme_sd_jwt::{SdJwtCredentialStatusVerifier, SdJwtEnvelopeError};
use reallyme_ssi_proto::generated::json::JsonValue;
use crate::credential_chain_trust::CredentialChainTrust;
impl StatusListCertificateResolver for CredentialChainTrust {}
pub(super) struct WalletStatusVerifier(pub(super) StatusListVerifier<CredentialChainTrust>);
impl SdJwtCredentialStatusVerifier for WalletStatusVerifier {
    fn verify_status(&self, status: &JsonValue, now_unix: u64) -> Result<(), SdJwtEnvelopeError> {
        ${method}
    }
}
pub trait OtherBoundary { fn emit(&self); }
`;

test("a status delegation selects only the two borrowed type tokens and still needs the staged owner", () => {
  const proof = statusForwarding(adapter);
  assert.ok(proof);
  const tokens = rustTokens(adapter);
  assert.deepEqual(proof.status.map(i => tokens[i].value), ["JsonValue", "JsonValue"]);
  assert.equal(tokens[proof.site.index].value, "pub");
  assert.match(proof.probe, /<Inner as ::reallyme_sd_jwt::SdJwtCredentialStatusVerifier>::verify_status/u);
  assert.match(proof.probe, /<WalletStatusVerifier as ::reallyme_sd_jwt::SdJwtCredentialStatusVerifier>/u);
  const files = new Set([proof.root, proof.source]);
  const sources = { trackedFiles: files, readText: () => adapter };
  assert.deepEqual(statusConsumers(sources, files, new Map([[proof.root, {}]])), []);
  assert.throws(() => checkUnverified([[proof.source, adapter]]), /handwritten JSON/u);
});

test("status dispatch must preserve the receiver, loan, clock, result and imported names", () => {
  for (const [before, after] of [
    [method, "Ok(())"], [method, "self.0.verify_status(status, 0)"],
    [method, "self.0.verify_status(other, now_unix)"], [method, "self.1.verify_status(status, now_unix)"],
    [method, "let saved = status; " + method], [method, method + ".or(Ok(()))"],
    [method, "let _ = serde_json::to_vec(status); " + method],
    ["status: &JsonValue", "status: &mut JsonValue"], ["now_unix: u64", "stamp: u64"],
    ["struct WalletStatusVerifier", "struct Alternative"], ["pub(super)", "pub"],
    ["impl SdJwt", "#[cfg(feature = \"x\")] impl SdJwt"], ["impl SdJwt", "impl Other"],
    ["impl StatusListCertificateResolver", "impl FakeResolver"],
    ["StatusListVerifier<CredentialChainTrust>", "StatusListVerifier<Other>"],
    ["::json::JsonValue;", "::json::Other as JsonValue;"], ["::generated::", "::fallback::"],
    ["use crate", "use local::*; use crate"], ["use crate", "type JsonValue = (); use crate"],
    ["fn emit(&self)", "fn emit(&self, data: JsonValue)"],
    ["pub trait", "impl WalletStatusVerifier { fn verify_status(&self) {} } pub trait"],
    ["pub trait", "mod other; pub trait"], ["pub trait", "include!(\"other.rs\"); pub trait"],
  ]) {
    const changed = adapter.replace(before, after);
    assert.notEqual(changed, adapter);
    assert.equal(statusForwarding(changed), undefined, after);
  }
});

const name = "reallyme-sd-jwt";
const folder = "/staged/ssi/crates/envelopes/sd_jwt";
const version = "0.10.0";
function metadata() {
  const edge = { name: "reallyme_sd_jwt", pkg: "resolved", dep_kinds: [{ kind: null, target: null }] };
  const pkg = { id: edge.pkg, name, version, source: null, manifest_path: join(folder, "Cargo.toml"),
    targets: [{ name: edge.name, kind: ["lib"], src_path: join(folder, "src/lib.rs") }] };
  return { resolve: { nodes: [{ id: "consumer", deps: [edge] }] }, packages: [pkg] };
}

test("a prior valid dependency cannot authorize a changed, ambiguous or partial supplier graph", () => {
  const select = graph => statusDependency(graph, "consumer", name, folder, version);
  for (const mutate of [
    (g, n) => g.resolve.nodes.push(n), (g, n) => n.deps.push(n.deps[0]),
    (g, n, e) => { e.name = "alias"; }, (g, n, e) => { e.dep_kinds[0].kind = "dev"; },
    (g, n, e) => { e.dep_kinds[0].target = "cfg(test)"; },
    (g, n, e) => e.dep_kinds.push({ kind: "build", target: null }),
    (g, n, e, p) => g.packages.push(p), (g, n, e, p) => { p.version = "0.9.3"; },
    (g, n, e, p) => { p.source = "registry"; }, (g, n, e, p) => { p.manifest_path = "/other/Cargo.toml"; },
    (g, n, e, p) => { p.targets[0].src_path = "/other/lib.rs"; },
    (g, n, e, p) => { p.targets[0].name = "redirect"; },
    (g, n, e, p) => p.targets.push(p.targets[0]), (g, n, e, p) => { p.targets = []; },
  ]) {
    const graph = metadata();
    assert.equal(select(graph), "resolved");
    const node = graph.resolve.nodes[0];
    mutate(graph, node, node.deps[0], graph.packages[0]);
    assert.equal(select(graph), undefined);
  }
  const manifest = "conformance/oidf-openid4vp-wallet-host/Cargo.toml";
  for (const identity of [true, false]) {
    assert.equal(stagedStatus(metadata(), "consumer", "/staged", manifest, identity), false);
  }
});

test("source analysis without native visibility cannot certify a status borrow", () => {
  const proof = statusForwarding(adapter);
  assert.ok(proof);
  const path = proof.source;
  const sources = {
    trackedFiles: new Set([path]), readText: () => adapter,
    cargo: () => new Map(), generated: new Set(),
  };
  const graph = rustSourceGraph(sources, assert.fail);
  const scan = generatedJsonSymbols(sources, graph, () => false);
  const tokens = rustTokens(adapter);
  const references = { hasSerde: () => false, hasJsonRuntime: () => false, hasZeroize: () => false };
  const bindings = new Map();
  const borrowedStatus = new Map([[path, proof.status]]);
  assert.deepEqual(scan(path, tokens, { references }), []);
  assert.deepEqual(scan(path, tokens, { references, visibility: { native: { bindings } } }), []);
  const observed = scan(path, tokens, { references, visibility: { native: { bindings, borrowedStatus } } });
  assert.deepEqual(observed, proof.status.map(start => ({ start, end: start + 1 })));
  assert.equal(bindings.size, 0);
});
