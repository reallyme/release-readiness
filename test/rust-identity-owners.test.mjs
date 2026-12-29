// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { executorSetters, resourcePair } from "../scripts/rust-identity-resources.mjs";
import { sameMessageAlias } from "../scripts/rust-native-evidence.mjs";
import { rustTokens } from "../scripts/rust-native-declarations.mjs";
import { nameKey } from "../scripts/protobuf-lex.mjs";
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
  assert.equal(proof.messageAlias, false);
  const identical = alias.replace("PublicResult", "DidParseResult");
  assert.equal(aliasConsumers(imported + identical, "dids")[0]?.messageAlias, true);
  const other = "reallyme_ssi_proto::generated::proto::meid::did::v1::";
  assert.equal(aliasConsumers(identical.replace("pb::", other), "dids")[0]?.messageAlias, false);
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

test("a namespace borrows the same executor without carrying data or dispatching", () => {
  const facade = `impl<E: OperationExecutor> Identity<E> {
    #[must_use] pub const fn items(&self) -> Items<'_, E> { Items::new(self) }
  }`;
  const make = `impl<'a, E> Items<'a, E> {
    pub(crate) const fn new(identity: &'a Identity<E>) -> Self { Self { identity } }
  }`;
  const storage = "pub struct Items<'a, E> { identity: &'a Identity<E>, }";
  const body = storage + make;
  const checks = resourcePair(facade, body, "items");
  assert.deepEqual(checks.map(c => c.site.name), ["items", "Items"]);
  for (const check of checks) {
    assert.ok(check.probe.includes("crate::items::Items<'a, E>"));
    assert.ok(check.probe.includes("crate::Identity::items(sdk)"));
  }
  for (const replacement of [
    "pub identity: &'a Identity<E>,", "identity: &'a Identity<E>, flags: u32,",
    "identity: &'static Identity<E>,", "identity: Identity<E>,",
  ]) assert.deepEqual(resourcePair(facade, body.replace("identity: &'a Identity<E>,", replacement), "items"), []);
  for (const replacement of [
    "Items::new(other)", "Items::new(self.clone())", "trace(); Items::new(self)",
    "return Items::new(self)", "Items::new(self).into()", "other::Items::new(self)",
  ]) assert.deepEqual(resourcePair(facade.replace("Items::new(self)", replacement), body, "items"), []);
  assert.deepEqual(resourcePair(facade, body.replace("Self { identity }", "Self { identity: other }"), "items"), []);
  assert.deepEqual(resourcePair(facade, body + make, "items"), []);
  assert.deepEqual(resourcePair(facade + facade, body, "items"), []);
});

test("only owned executor insertion through the original private slot is a configuration call", () => {
  const source = `pub struct Identity<E> {
    executor: E, wallet_open: Option<Box<dyn WalletOpenExecutor>>,
  }
  impl<E: OperationExecutor> Identity<E> {
    #[must_use]
    pub fn with_wallet_open_executor(mut self, executor: impl WalletOpenExecutor + 'static,) -> Self {
      self.wallet_open = Some(Box::new(executor));
      self
    }
    pub fn wallet(&self) -> Wallet<'_> {
      Wallet::new(self.wallet_open.as_deref())
    }
  }`;
  const calls = ["identity . with_wallet_open_executor ( provider )"];
  const [item] = executorSetters(source, calls);
  assert.equal(item?.site.name, "with_wallet_open_executor");
  assert.ok(item?.probe.includes("::reallyme_identity_executor::WalletOpenExecutor"));
  assert.ok(item?.probe.includes("crate::Identity::with_wallet_open_executor(sdk, value)"));
  for (const [before, after] of [
    ["wallet_open:", "pub wallet_open:"], ["wallet_open:", "pub(crate) wallet_open:"],
    ["dyn WalletOpenExecutor", "dyn Other"], ["impl WalletOpenExecutor", "impl Other"],
    ["Box<", "Arc<"], ["pub fn with", "pub(crate) fn with"],
    ["Some(Box::new(executor))", "None"], ["Box::new(executor)", "Box::new(other)"],
    ["self.wallet_open =", "self.other ="], ["mut self,", "&mut self,"],
    ["self.wallet_open =", "side_effect(); self.wallet_open ="],
    ["self.wallet_open.as_deref()", "None"], ["'static", "'a"],
  ]) {
    assert.ok(source.includes(before));
    assert.deepEqual(executorSetters(source.replace(before, after), calls), []);
  }
  assert.deepEqual(executorSetters(source, []), []);
  assert.deepEqual(executorSetters(source + source, calls), []);
  assert.deepEqual(executorSetters(JSON.stringify(source), calls), []);
});

test("a type alias needs a single matching message in the verified generator inputs", () => {
  const path = "crates/proto/proto/reallyme/identity/v1/identity.proto";
  const name = "DidParseResult";
  const code = "use reallyme_identity_proto::generated::proto::reallyme::identity::v1 as pb;\n" +
    "pub type DidParseResult = pb::DidParseResult;";
  const [proof] = aliasConsumers(code, "dids");
  assert.equal(proof.messageAlias, true);
  const alias = { ...proof, source: "types.rs" };
  const tokens = rustTokens(code);
  const owner = { path, kind: "message", name: nameKey(name), line: 1 };
  const sources = { trackedFiles: new Set([path, alias.source]), readText: () => assert.fail("unexpected read") };

  const receipt = {
    inputs: { [path]: "6dde6904ac599ef5b9e24d6ce6e36c1dae03467d96cb376283a6ed48b4a1ba03" },
    outputs: {
      "crates/proto/src/generated/buffa/reallyme.identity.v1.identity.rs":
        "b2f4db7df4f33409bf489c88b346b1876d582a27321eade08e90b241c0504013",
    },
    fragments: {},
  };
  const index = proof.site.index + 1;
  for (const stale of [undefined, { ...receipt, inputs: {} }, { ...receipt, outputs: {} }]) {
    assert.equal(sameMessageAlias(alias, tokens, index, [owner], sources, stale), false);
  }
  const check = (owners, input, position = index) =>
    sameMessageAlias(alias, tokens, position, owners, input, receipt);
  assert.equal(check([owner, owner], sources), false);
  assert.equal(check([{ ...owner, kind: "service" }], sources), false);
  assert.equal(check([owner], sources, proof.site.index), false);
  const changed = file => file === path ? "message DidParseResult {\n}" : code;
  assert.equal(check([owner], { ...sources, readText: changed }), false);
});
