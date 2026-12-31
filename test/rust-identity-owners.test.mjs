// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { executorSetters, resourcePair } from "../scripts/rust-identity-resources.mjs";
import { sameMessageAlias } from "../scripts/rust-native-evidence.mjs";
import { rustTokens } from "../scripts/rust-native-declarations.mjs";
import { nameKey } from "../scripts/protobuf-lex.mjs";
import { directReasonPair, reasonPair } from "../scripts/rust-reason-access.mjs";
import { aliasConsumers, identityOwners, ownerProbes, unownedMessageAlias, cleanupOwner, ownsGeneratedOperation } from "../scripts/rust-identity-owners.mjs";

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

test("a contract suffix on a direct alias requires an unclaimed name and the exact compiler probe", () => {
  const sdk = "crates/identity/src/";
  const schema = "crates/proto/proto/reallyme/identity/v1/identity.proto";
  const files = new Map([
    [schema, "package reallyme.identity.v1;\nmessage StatusQuery {\n}"],
    [operation, "pub struct StatusQuery {}"],
  ]);
  const digest = path => createHash("sha256").update(files.get(path)).digest("hex");
  const receipt = { inputs: { [schema]: digest(schema) }, outputs: { [operation]: digest(operation) }, fragments: {} };
  const pb = "use reallyme_identity_proto::generated::proto::reallyme::identity::v1 as pb;\n";
  const did = "reallyme_ssi_proto::generated::proto::meid::did::v1::";
  for (const [namespace, code] of [
    ["credentials", pb + "pub type SelectedRequest = pb::StatusQuery;"],
    ["dids", "pub type SelectedPolicy = " + did + "UpdatePolicy;"],
    ["dids", "pub type AnotherService = " + did + "Service;"],
  ]) {
    const source = sdk + namespace + "/types.rs";
    files.set(source, code);
    const sources = { trackedFiles: new Set(files.keys()), readText: name => files.get(name) };
    const [probe] = aliasConsumers(code, namespace);
    const alias = { ...probe, source };
    const tokens = rustTokens(code);
    const index = probe.site.index + 1;
    const names = new Map();
    const accepts = (candidate, input, sites, owners, verified) =>
      unownedMessageAlias(candidate, sites, index, owners, input, verified);
    assert.ok(accepts(alias, sources, tokens, names, receipt));
    for (const kind of ["message", "enum", "service"]) {
      const conflict = new Map([[nameKey(probe.site.name), [{ kind }]]]);
      assert.equal(accepts(alias, sources, tokens, conflict, receipt), false);
    }
    for (const result of [undefined, { ...receipt, inputs: {} }, { ...receipt, outputs: {} }]) {
      assert.equal(accepts(alias, sources, tokens, names, result), false);
    }
    for (const other of [{ ...alias, source: "outside.rs" }, { ...alias, probe: "" },
      { ...alias, aliasTarget: "::unrelated" }, { ...alias, declaration: code + " " },
      { ...alias, site: { ...alias.site, offset: 1 } }, { ...alias, messageAlias: true }]) {
      assert.equal(accepts(other, sources, tokens, names, receipt), false);
    }
    for (const changed of [code + "\n" + code, code.replace(" = ", " = &"), code.replace("pub type", "pub struct"),
      code.replace("::v1", "::v2"), code.replace("pub type", "#[cfg(test)] pub type")]) {
      const input = { ...sources, readText: path => path === source ? changed : files.get(path) };
      assert.equal(accepts(alias, input, tokens, names, receipt), false);
    }
    assert.equal(accepts(alias, sources, rustTokens(code.replace(" = ", " = &")), names, receipt), false);
    for (const path of [source, operation, schema]) {
      sources.trackedFiles.delete(path);
      assert.equal(accepts(alias, sources, tokens, names, receipt), false);
      sources.trackedFiles.add(path);
    }
  }
});

function operationOwner(direction) {
  const type = "IdentityOperation" + direction;
  const owner = "Sensitive" + type;
  return `pub struct ${owner} { inner: pb::${type}, }
    impl ${owner} {
      #[must_use] pub fn from_proto(inner: pb::${type}) -> Self { Self { inner } }
      #[must_use] pub fn as_proto(&self) -> &pb::${type} { &self.inner }
    }
    impl fmt::Debug for ${owner} {
      fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("${owner}(<redacted>)")
      }
    }
    impl Zeroize for ${owner} {
      fn zeroize(&mut self) { zeroize_${direction.toLowerCase()}(&mut self.inner); }
    }
    impl Drop for ${owner} {
      fn drop(&mut self) { self.zeroize(); }
    }
    impl ZeroizeOnDrop for ${owner} {}`;
}

test("a sole generated operation owner requires all three compiler observations and cleanup provenance", () => {
  for (const direction of ["Request", "Response"]) {
    const body = operationOwner(direction);
    const tokens = rustTokens(body);
    const sites = new Set(tokens.flatMap((token, i) => token.value === "pub" ? [i] : []));
    assert.equal(sites.size, 3);
    assert.equal(cleanupOwner(tokens, 1, sites), true);
    assert.equal(cleanupOwner(tokens, 0, sites), false);
    for (const site of sites) {
      const missing = new Set(sites);
      missing.delete(site);
      assert.equal(cleanupOwner(tokens, 1, missing), false);
    }
    const sources = { trackedFiles: new Set([source, operation]), generated: new Set([operation]), readText: () => body };
    assert.equal(ownsGeneratedOperation(sources, source, tokens, 1, sites, undefined), false);
    assert.equal(ownsGeneratedOperation(sources, source, tokens, 1, sites, { inputs: {}, outputs: {} }), false);
  }
});

test("the cleanup role cannot cover new fields, mutable access, data disclosure or incomplete wiping", () => {
  for (const direction of ["Request", "Response"]) {
    const body = operationOwner(direction);
    for (const [from, to] of [
      ["inner:", "pub inner:"], ["inner:", "id: u64, inner:"], ["pb::", "other::"],
      ["Self { inner }", "Self { inner: replacement() }"], ["&self.inner", "&self.other"],
      ["&self.inner", "&mut self.inner"], ["as_proto", "take"], ["<redacted>", "unexpected"],
      ["impl fmt::Debug", "impl Alternate"], ["&mut self.inner", "&mut self.copy"],
      ["self.zeroize();", ""], ["impl Drop", "impl Other"], ["ZeroizeOnDrop", "Clone"],
      ["impl Zeroize", "#[cfg(test)] impl Zeroize"], ["zeroize_", "discard_"],
      ["pub struct", "#[derive(Serialize)] pub struct"],
    ]) {
      const changed = body.replace(from, to);
      assert.notEqual(body, changed);
      const tokens = rustTokens(changed);
      const sites = new Set(tokens.flatMap((token, i) => token.value === "pub" ? [i] : []));
      assert.equal(cleanupOwner(tokens, 1, sites), false, to);
    }
  }
});

test("reason probes require the private module and both unrenamed types in its direct export", () => {
  const source = `
    pub struct ProviderError { reason: ProviderReason, }
    impl ProviderError {
      #[must_use] pub const fn new(reason: ProviderReason) -> Self { Self { reason } }
      #[must_use] pub const fn reason(self) -> ProviderReason { self.reason }
    }
    pub enum ProviderReason { Missing, Refused, }
  `;
  const direct = "mod transport; pub use transport::{Provider, ProviderError, ProviderReason,};";
  const checks = directReasonPair(direct, "transport", source);
  assert.deepEqual(checks.map(check => check.site.name), ["new", "reason"]);
  for (const check of checks) {
    assert.match(check.probe, /crate::ProviderError::reason\(crate::ProviderError::new\(value\)\)/u);
  }
  for (const entry of [
    direct + "pub use transport::*;", direct + "pub use transport::ProviderError as Other;",
    direct + direct, "pub " + direct, "#[cfg(test)] " + direct,
    direct.replace("pub use", "#[cfg(test)] pub use"), direct.replace("use transport", "use other"),
    direct.replace("mod transport;", "mod transport {}"), direct.replace("ProviderError,", ""),
    direct.replace("ProviderReason,", ""), direct.replace("Provider,", "ProviderReason,"),
    direct.replace("ProviderError,", "ProviderError as Alias,"), direct.replace("Provider,", "*,"),
    direct.replace("ProviderError,", "inner::{ProviderError},"), direct.slice(0, -1),
    "mod nested { " + direct + " }", "/* " + direct + " */",
  ]) assert.deepEqual(directReasonPair(entry, "transport", source), []);
  for (const changed of [
    source.replace("Missing,", "Missing(Vec<u8>),"),
    source.replace("self.reason", "ProviderReason::Refused"),
    source.replace("Self { reason }", "Self { reason: ProviderReason::Missing }"),
    source.replace("{ reason:", "{ pub reason:"),
    source.replace("fn reason(self)", "fn reason(&self)"),
  ]) assert.deepEqual(directReasonPair(direct, "transport", changed), []);
});
