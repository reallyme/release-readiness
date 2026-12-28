// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { identityOwners, ownerProbes } from "../scripts/rust-identity-owners.mjs";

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
