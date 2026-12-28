// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { identityDelegates } from "./rust-identity-delegates.mjs";
import { declarationIndex } from "./rust-native-declarations.mjs";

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
