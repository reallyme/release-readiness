// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { CONTRACT_SUFFIX, nameKey } from "./protobuf-lex.mjs";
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
    checks.push({ declaration, site: { index, offset: token.offset, name, kind: "type" }, probe, messageAlias, aliasTarget: type });
  }
  return checks;
}

// The suffix of a Rust alias does not create a new wire message. Only the
// reviewed identityAliases inventory can supply a live compiler witness.
// A collision, including a service, still requires separate ownership proof.
/** @param {{site:import("./rust-native-declarations.mjs").Site, source:string, declaration:string,
 * probe:string, aliasTarget?:string, messageAlias?:boolean}} alias
 * @param {import("./protobuf-lex.mjs").Tokens} tokens @param {number} index
 * @param {ReadonlyMap<string,unknown>} names
 * @param {Pick<Sources,"readText"|"trackedFiles">} sources
 * @param {import("./regeneration-inventory.mjs").Receipt | undefined} receipt */
export function unownedMessageAlias(alias, tokens, index, names, sources, receipt) {
  const { source, site, aliasTarget } = alias;
  if (!receipt || !aliasTarget || alias.messageAlias !== false || site.kind !== "type" ||
      !CONTRACT_SUFFIX.test(site.name) || names.has(nameKey(site.name)) || !source.startsWith(sdk) || !sources.trackedFiles.has(source)) return false;
  if (!matchesAlias(alias, tokens, index, sources.readText(source))) return false;
  const schema = "crates/proto/proto/reallyme/identity/v1/identity.proto";
  if (!sources.trackedFiles.has(schema) || !sources.trackedFiles.has(operation)) return false;
  const text = sources.readText(schema);
  if (receipt.inputs[schema] !== createHash("sha256").update(text).digest("hex") ||
      receipt.outputs[operation] !== createHash("sha256").update(sources.readText(operation)).digest("hex")) return false;
  // SSI's generated module chain is authenticated twice, in the operator
  // checkout and at the unique dependency actually selected by Cargo.
  return aliasTarget.startsWith("::reallyme_ssi_proto::") || aliasTarget.startsWith(identity) &&
    text.split("\n").includes("message " + aliasTarget.slice(identity.length) + " {");
}

/** @param {Parameters<typeof unownedMessageAlias>[0]} alias
 * @param {import("./protobuf-lex.mjs").Tokens} tokens @param {number} index @param {string} code */
function matchesAlias(alias, tokens, index, code) {
  const { source, site, declaration, aliasTarget } = alias;
  if (index !== site.index + 1 || tokens[index - 1]?.offset !== site.offset ||
      tokens[index - 1]?.value !== "pub" || tokens[index]?.value !== "type" ||
      tokens[index + 1]?.value !== site.name) return false;
  const namespace = source.slice(sdk.length).split("/")[0];
  if (namespace !== "credentials" && namespace !== "dids") return false;
  const matches = aliasConsumers(code, namespace).filter(item => item.site.name === site.name);
  const found = matches[0];
  if (!found || matches.length !== 1 || found.site.index !== site.index || found.site.offset !== site.offset ||
      found.aliasTarget !== aliasTarget || found.probe !== alias.probe || found.declaration !== declaration) return false;
  const expected = rustTokens(declaration);
  return expected.length > 0 && expected.every((token, offset) => token.value === tokens[index - 1 + offset]?.value);
}

// A cleanup owner can coincide with a contract suffix without defining
// another payload. Match every item, including Debug, and bind all three
// declarations to independently observed compiler sites. The caller also
// verifies the pinned cleanup sources, schema and freshly generated output.
/** @param {import("./protobuf-lex.mjs").Tokens} tokens @param {number} index
 * @param {ReadonlySet<number>} sites */
export function cleanupOwner(tokens, index, sites) {
  const owner = tokens[index + 1]?.value;
  const qualified = messages.find(candidate => candidate.startsWith(identity) &&
    "Sensitive" + candidate.slice(identity.length) === owner);
  if (!qualified) return false;
  const message = qualified.slice(identity.length);
  const role = /(Request|Response)$/u.exec(message)?.[1];
  if (!role) return false;
  const wipe = "zeroize_" + role.toLowerCase();
  const expected = rustTokens(`
    pub struct ${owner} { inner: pb::${message}, }
    impl ${owner} {
      #[must_use] pub fn from_proto(inner: pb::${message}) -> Self { Self { inner } }
      #[must_use] pub fn as_proto(&self) -> &pb::${message} { &self.inner }
    }
    impl fmt::Debug for ${owner} {
      fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("${owner}(<redacted>)")
      }
    }
    impl Zeroize for ${owner} {
      fn zeroize(&mut self) { ${wipe}(&mut self.inner); }
    }
    impl Drop for ${owner} {
      fn drop(&mut self) { self.zeroize(); }
    }
    impl ZeroizeOnDrop for ${owner} {}
  `);
  if (index < 1 || !expected.length) return false;
  return expected.every((t, n) => {
    const position = index - 1 + n, actual = tokens[position];
    return actual?.value === t.value && actual.literal === t.literal &&
      (t.value !== "pub" || sites.has(position));
  });
}

/** @param {Sources} sources @param {string} path
 * @param {import("./protobuf-lex.mjs").Tokens} tokens @param {number} index
 * @param {ReadonlySet<number> | undefined} sites
 * @param {import("./regeneration-inventory.mjs").Receipt | undefined} receipt */
export function ownsGeneratedOperation(sources, path, tokens, index, sites, receipt) {
  const schema = "crates/proto/proto/reallyme/identity/v1/identity.proto";
  if (path !== source || !sites || !receipt || !sources.trackedFiles.has(schema) ||
      receipt.inputs[schema] !== "6dde6904ac599ef5b9e24d6ce6e36c1dae03467d96cb376283a6ed48b4a1ba03" ||
      receipt.outputs[operation] !== "b2f4db7df4f33409bf489c88b346b1876d582a27321eade08e90b241c0504013" ||
      !cleanupOwner(tokens, index, sites)) return false;
  const text = reviewedSource(sources);
  if (!text || createHash("sha256").update(sources.readText(schema)).digest("hex") !== receipt.inputs[schema]) return false;
  // Use the very same adoption and borrow registrations as the public API
  // probes. A native declaration from a different inventory cannot substitute.
  const probes = ownerProbes(text);
  const start = probes.findIndex(p => p.site.kind === "struct" && p.site.index === index - 1);
  if (start < 0 || start + 3 > probes.length ||
      !probes.slice(start, start + 3).every(p => sites.has(p.site.index))) return false;
  const actual = rustTokens(text);
  return actual.length === tokens.length && actual.every((t, i) =>
    t.value === tokens[i]?.value && t.literal === tokens[i]?.literal && t.offset === tokens[i]?.offset);
}
