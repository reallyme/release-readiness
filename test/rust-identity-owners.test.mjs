// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { reasonPair } from "../scripts/rust-reason-access.mjs";
import { aliasConsumers, identityOwners, ownerProbes } from "../scripts/rust-identity-owners.mjs";

const root = "crates/proto-codec/src/lib.rs";
const source = "crates/proto-codec/src/operation/own_proto.rs";
const operation = "crates/proto/src/generated/buffa/reallyme.identity.v1.identity.rs";
const messages = [
  "IdentityOperationRequest", "IdentityOperationResponse", "CredentialEnvelope",
  "SubjectPrivateBundle", "CredentialStatus", "QeaaCompliance", "StatusList",
];
const text = messages.map(name => `
pub struct Sensitive${name} { inner: pb::${name} }
impl Sensitive${name} {
  pub fn from_proto(inner: pb::${name}) -> Self { Self { inner } }
  pub fn as_proto(&self) -> &pb::${name} { &self.inner }
}`).join("\n");

test("each sensitive owner requires a separate typed adoption, borrow and wipe probe", () => {
  const probes = ownerProbes(text);
  assert.equal(probes.length, 3 * messages.length);
  assert.equal(new Set(probes.map(item => item.site.index)).size, probes.length);
  for (const [index, name] of messages.entries()) {
    const group = probes.slice(index * 3, index * 3 + 3);
    assert.deepEqual(group.map(item => item.site.name), ["Sensitive" + name, "from_proto", "as_proto"]);
    for (const item of group) {
      assert.equal(item.root, root);
      assert.equal(item.path, source);
      assert.equal(item.retired, true);
      assert.equal(item.schema, "");
      assert.ok(item.probe.includes("::zeroize::ZeroizeOnDrop"));
      assert.ok(item.probe.includes("::zeroize::Zeroize::zeroize(&mut owned)"));
      assert.ok(item.probe.includes("fn(&'a crate::Sensitive" + name + ") -> &'a ::"));
      assert.ok(item.probe.includes("::" + name + ") -> crate::Sensitive" + name));
    }
  }
});

test("altered owner surfaces cannot borrow the examined probe positions", () => {
  for (const altered of [
    text.replace("pub fn", "pub unsafe fn"), text.replace("pub fn as_proto", "fn as_proto"),
    text.replace("SensitiveIdentityOperationRequest", "SensitiveOther"),
    text.replace("from_proto", "from_json"), text + "\npub fn encode() {}",
    text + text, text.replace("pub struct", "struct"),
  ]) assert.deepEqual(ownerProbes(altered), []);
});

test("matching names and a generated marker cannot replace the verified cleanup and caller sources", () => {
  const trackedFiles = new Set([root, source, operation]);
  const authored = new Set([source, root]);
  const roots = new Map([[root, {}]]);
  for (const generated of [new Set(), new Set([operation]), new Set([operation, source])]) {
    const candidate = { readText: () => text, trackedFiles, generated };
    assert.deepEqual(identityOwners(candidate, authored, roots), []);
  }
});

test("message aliases require direct generated paths and the exact exported type", () => {
  const path = "reallyme_identity_proto::generated::proto::reallyme::identity::v1";
  const imported = "use " + path + " as pb;\n";
  const alias = "pub type PublicResult = pb::DidParseResult;";
  const [proof] = aliasConsumers(imported + alias, "dids");
  assert.equal(proof?.declaration, alias);
  assert.ok(proof?.probe.includes("message::<::" + path + "::DidParseResult>();"));
  assert.ok(proof?.probe.includes("PhantomData<crate::dids::PublicResult>"));
  const direct = alias.replace("pb::", path + "::");
  assert.equal(aliasConsumers(direct, "dids")[0]?.probe, proof.probe);
  for (const source of [alias, "// " + imported + alias, imported.repeat(2) + alias,
    imported.replace("v1", "v2") + alias, imported + alias.replace("pb", "super"),
    direct.replace("pub ", ""), direct.replace(" = ", "<T> = "), "mod nested {" + direct + "}",
    "#[cfg(test)] " + direct, direct.replace(" = ", " = &"), direct.replace(";", "<u32>;"),
    imported + alias.replace("pb::DidParseResult", "Option<pb::DidParseResult>")]) {
    assert.deepEqual(aliasConsumers(source, "dids"), []);
  }
});

test("native error methods must preserve the exact private, payload-free reason", () => {
  const source = `
    pub enum ServiceErrorReason { Offline, Denied, }
    pub struct ServiceError { reason: ServiceErrorReason, }
    impl ServiceError {
      #[must_use] pub const fn new(reason: ServiceErrorReason) -> Self { Self { reason } }
      #[must_use] pub const fn reason(self) -> ServiceErrorReason { self.reason }
    }
  `;
  const pair = reasonPair(source, "crate::");
  assert.deepEqual(pair.map(check => check.site.name), ["new", "reason"]);
  for (const check of pair) assert.match(check.probe, /ServiceError::reason\(crate::ServiceError::new\(value\)\)/u);
  for (const [from, to] of [
    ["Offline,", "Offline(Vec<u8>),"], ["Offline,", "Offline = 2,"],
    ["{ reason:", "{ pub reason:"], ["{ reason:", "{ detail: String, reason:"],
    ["impl ServiceError", "impl OtherError"], ["self.reason", "ServiceErrorReason::Offline"],
    ["Self { reason }", "Self { reason: other }"], ["fn new", "unsafe fn new"],
    ["fn reason", "fn status"], ["pub const fn new", "#[cfg(unix)] pub const fn new"],
  ]) {
    assert.ok(source.includes(from));
    assert.deepEqual(reasonPair(source.replace(from, to), "crate::"), []);
  }
  assert.deepEqual(reasonPair(source + source, "crate::"), []);
  assert.deepEqual(reasonPair(JSON.stringify(source), "crate::"), []);
});
