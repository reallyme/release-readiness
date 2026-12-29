// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { identityDelegates } from "./rust-identity-delegates.mjs";
import { reviewedAliasSupplier } from "./rust-cargo-siblings.mjs";
import { declarationIndex, rustItems, rustTokenGroups, rustTokens } from "./rust-native-declarations.mjs";

/** @typedef {Pick<import("./rust-targets.mjs").Sources,"readText"|"trackedFiles"|"generated">} Sources */
const base = "crates/proto-codec/src/";
const root = base + "lib.rs";
const source = base + "operation/own_proto.rs";
const operation = "crates/proto/src/generated/buffa/reallyme.identity.v1.identity.rs";

// These types own a single generated message. The reviewed implementation
// moves it unchanged, borrows it immutably, redacts Debug and wipes it on
// drop. Include the cleanup implementations and constructor callers, not
// just the declarations. SSI types are supplied by authenticated siblings.
const files = [
  ".cargo/config.toml", "Cargo.toml", "crates/proto/Cargo.toml", "crates/proto/src/lib.rs",
  "crates/proto-codec/Cargo.toml", root, operation, source,
  ...["mod", "codec", "zeroize_did", "zeroize_eudi", "zeroize_presentation",
    "zeroize_request", "zeroize_response", "zeroize_validation"].map(name => base + "operation/" + name + ".rs"),
];
const identity = "::reallyme_identity_proto::generated::proto::reallyme::identity::v1::";
const ssi = "::reallyme_ssi_proto::generated::proto::identity::";
const credential = ssi + "credential::v1::";
const messages = [
  identity + "IdentityOperationRequest", identity + "IdentityOperationResponse",
  credential + "CredentialEnvelope", credential + "SubjectPrivateBundle", credential + "CredentialStatus",
  ssi + "audit::v1::QeaaCompliance", ssi + "status::v1::StatusList",
];

/** @param {Sources} sources */
function reviewedSource(sources) {
  let body;
  if (!sources.generated?.has(operation)) return;
  const hash = createHash("sha256");
  for (const path of files) {
    if (!sources.trackedFiles.has(path) || (path !== operation && sources.generated.has(path))) return;
    const text = sources.readText(path);
    if (path === source) body = text;
    hash.update(path).update("\0").update(createHash("sha256").update(text).digest());
  }
  if (hash.digest("hex") === "991ed644c3adfd2aef46737665625ac12241996f087a67c89766248099966db5") return body;
}

// Type-check both public operations at the library root. This exercises
// the exported owner rather than a same-named type inside its module.
/** @param {string} message @param {string} owner */
function consumer(message, owner) {
  return `fn verify(value: ${message}) {
    fn require<T: ::zeroize::Zeroize + ::zeroize::ZeroizeOnDrop + ::core::fmt::Debug>() {}
    require::<crate::${owner}>();
    let adopt: fn(${message}) -> crate::${owner} = crate::${owner}::from_proto;
    let borrow: for<'a> fn(&'a crate::${owner}) -> &'a ${message} = crate::${owner}::as_proto;
    let mut owned = adopt(value);
    let _: &${message} = borrow(&owned);
    ::zeroize::Zeroize::zeroize(&mut owned);
}`;
}

/** @param {Sources} sources @param {ReadonlySet<string>} authored @param {ReadonlyMap<string,unknown>} roots */
export function identityOwners(sources, authored, roots) {
  if (!roots.has(root) || !authored.has(root) || !authored.has(source)) return [];
  const text = reviewedSource(sources);
  if (!text) return [];
  const checks = ownerProbes(text);
  if (checks.length && authored.has(base + "operation/codec.rs")) checks.push(...identityDelegates(sources, text));
  return checks;
}

// These probes supply no authorization by themselves. Each declaration
// must be active and referenced in the corresponding rustc invocation.
/** @param {string} text */
export function ownerProbes(text) {
  const entries = [...declarationIndex(text)];
  const checks = [];
  let position = 0;
  for (const message of messages) {
    const owner = "Sensitive" + message.slice(message.lastIndexOf(":") + 1);
    for (const name of [owner, "from_proto", "as_proto"]) {
      const [declaration, site] = entries[position++] ?? [];
      if (!site || !declaration || site.name !== name || site.unsafe ||
          site.kind !== (name === owner ? "struct" : "fn")) return [];
      checks.push({ root, source, scope: root, site, declaration, path: source,
        probe: consumer(message, owner), guard: "", retired: true, schema: "" });
    }
  }
  return entries.length === checks.length ? checks : [];
}

// A Rust alias has neither storage nor its own codec. Only direct names
// resolving to an authenticated message qualify. The consumer checks exact
// type identity (no coercions) and rustc witnesses the re-exported item.
const sdk = "crates/identity/src/";
const modules = ["credentials/mod", "credentials/claim_schema", "credentials/responses", "credentials/verifier",
  "dids/mod", "dids/domains", "dids/services", "dids/types", "dids/update_draft", "dids/verification_methods"];

/** @param {Sources} sources @param {ReadonlySet<string>} authored @param {ReadonlyMap<string,unknown>} roots */
export function identityAliases(sources, authored, roots) {
  const scope = sdk + "lib.rs";
  if (!roots.has(scope) || !sources.generated?.has(operation)) return [];
  const inputs = [".cargo/config.toml", "Cargo.toml", "crates/proto/Cargo.toml", "crates/proto/src/lib.rs",
    operation, "crates/identity/Cargo.toml", scope, ...modules.map(name => sdk + name + ".rs")];
  const hash = createHash("sha256");
  const checks = [];
  for (const path of inputs) {
    if (!sources.trackedFiles.has(path) || (path !== operation && sources.generated.has(path))) return [];
    const text = sources.readText(path);
    hash.update(path).update("\0").update(createHash("sha256").update(text).digest());
    if (!path.startsWith(sdk)) continue;
    if (!authored.has(path)) return [];
    const namespace = path.slice(sdk.length).split("/")[0];
    if (namespace !== "credentials" && namespace !== "dids") continue;
    for (const alias of aliasConsumers(text, namespace)) {
      checks.push({ ...alias, root: scope, scope, path, source: path, guard: "", retired: true, schema: "" });
    }
  }
  return checks.length === 13 && reviewedAliasSupplier(sources) && hash.digest("hex") ===
    "78f261e216c56e7a0ed75dffdefcf131edd70a6e68fa6b1de9f71951f2dedd95" ? checks : [];
}

/** @param {string} text @param {"credentials" | "dids"} namespace */
export function aliasConsumers(text, namespace) {
  const tokens = rustTokens(text);
  const checks = [];
  const paths = [identity, credential, ssi + "did::v1::", "::reallyme_ssi_proto::generated::proto::meid::did::v1::"];
  const groups = rustTokenGroups(tokens);
  if (!groups) return [];
  const items = [...rustItems(tokens, groups, 0, tokens.length)];
  const imports = [];
  for (const { start, item, end } of items) {
    if (start !== item || tokens[item]?.value !== "use") continue;
    const values = tokens.slice(item, end).map(token => token.value);
    if (values.slice(-3).join(" ") !== "as pb ;") continue;
    imports.push("::" + values.slice(1, -3).join("") + "::");
  }
  for (const { start, item: index } of items) {
    const token = tokens[index];
    if (start !== index || token?.offset === undefined || token.value !== "pub" ||
        tokens[index + 1]?.value !== "type") continue;
    const end = text.indexOf(";", token.offset);
    if (end < 0) return [];
    const declaration = text.slice(token.offset, end + 1);
    const match = /^pub type (\w+) =\s*((?:\w+::)+)([A-Z]\w*);$/u.exec(declaration);
    if (!match?.[1] || !match[2]) continue;
    const [, name, qualifier, message] = match;
    const prefix = qualifier === "pb::" && imports.length === 1 ? imports[0] : "::" + qualifier;
    if (!prefix || !paths.includes(prefix)) continue;
    const type = prefix + message;
    const probe = `fn verify() {
      fn message<T: ::buffa::Message>() {}
      message::<${type}>();
      let _: ::core::marker::PhantomData<crate::${namespace}::${name}> = ::core::marker::PhantomData::<${type}>;
    }
    let _ = verify;`;
    const messageAlias = prefix === identity && name === message;
    checks.push({ declaration, site: { index, offset: token.offset, name, kind: "type" }, probe, messageAlias });
  }
  return checks;
}
