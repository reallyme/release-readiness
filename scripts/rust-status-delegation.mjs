// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { reviewedAliasSupplier, stagedAliasSupplier } from "./rust-cargo-siblings.mjs";
import { rustItems, rustTokenGroups, rustTokens } from "./rust-native-declarations.mjs";

/** @typedef {Readonly<Record<string,unknown>>} Entry
 * @typedef {Pick<import("./rust-targets.mjs").Sources,"readText"|"trackedFiles"|"generated">} Sources */

const host = "conformance/oidf-openid4vp-wallet-host/";
const verifier = "conformance/oidf-token-status-list/";
const root = host + "src/lib.rs";
const source = host + "src/select_inventory_status_verifier.rs";
const imports = rustTokens(`
  use reallyme_identity_oidf_token_status_list::{StatusListCertificateResolver, StatusListVerifier};
  use reallyme_sd_jwt::{SdJwtCredentialStatusVerifier, SdJwtEnvelopeError};
  use reallyme_ssi_proto::generated::json::JsonValue;
  use crate::credential_chain_trust::CredentialChainTrust;
`);
const resolver = rustTokens("impl StatusListCertificateResolver for CredentialChainTrust {");
const declaration = "pub(super) struct WalletStatusVerifier(pub(super) StatusListVerifier<CredentialChainTrust>);";
const forward = rustTokens(declaration + `
  impl SdJwtCredentialStatusVerifier for WalletStatusVerifier {
    fn verify_status(&self, status: &JsonValue, now_unix: u64) -> Result<(), SdJwtEnvelopeError> {
      self.0.verify_status(status, now_unix)
    }
  }`);

// Bind the constructor and both trait signatures to external crate paths.
// The compiler marker on the owner must be observed by this very probe.
const probe = `fn verify(value: &WalletStatusVerifier,
    status: &::reallyme_ssi_proto::generated::json::JsonValue, now: u64)
    -> ::core::result::Result<(), ::reallyme_sd_jwt::SdJwtEnvelopeError> {
  type Inner = ::reallyme_identity_oidf_token_status_list::StatusListVerifier<
      crate::credential_chain_trust::CredentialChainTrust>;
  let _: &Inner = &value.0;
  let _: fn(&Inner, &::reallyme_ssi_proto::generated::json::JsonValue, u64)
      -> ::core::result::Result<(), ::reallyme_sd_jwt::SdJwtEnvelopeError> =
      <Inner as ::reallyme_sd_jwt::SdJwtCredentialStatusVerifier>::verify_status;
  <WalletStatusVerifier as ::reallyme_sd_jwt::SdJwtCredentialStatusVerifier>::verify_status(value, status, now)
}
let _ = verify;`;

/** @param {string} text */
export function statusForwarding(text) {
  const tokens = rustTokens(text);
  const pairs = rustTokenGroups(tokens);
  if (!pairs || !imports.every((token, i) => token.value === tokens[i]?.value)) return;
  const items = [...rustItems(tokens, pairs, 0, tokens.length)];
  const index = items[5]?.start;
  if (items.length !== 8 || items[4]?.start !== imports.length || !resolver.every((t, i) => t.value === tokens[imports.length + i]?.value) ||
      index === undefined || !forward.every((token, i) => token.value === tokens[index + i]?.value) ||
      items[7]?.start !== index + forward.length || tokens[items[7].start]?.value !== "pub" ||
      tokens[items[7].start + 1]?.value !== "trait") return;
  const offset = tokens[index]?.offset;
  const status = [];
  for (const [i, token] of tokens.entries()) {
    if (token.value === "JsonValue") status.push(i);
    if (i >= imports.length && ["use", "extern", "macro_rules", "macro", "#", "!", "mod"].includes(token.value)) return;
  }
  if (offset === undefined || status.length !== 2 || items[7].end !== tokens.length) return;
  const site = { index, offset, name: "WalletStatusVerifier", kind: "struct" };
  return { site, status, probe, root, path: source, source, scope: source, guard: "", declaration, schema: "", retired: true };
}

/** @param {string[]} paths @param {(path:string)=>string|Buffer} read */
function digest(paths, read) {
  const hash = createHash("sha256");
  for (const path of paths) hash.update(path).update("\0").update(createHash("sha256").update(read(path)).digest());
  return hash.digest("hex");
}

// Method lookup could otherwise resolve an inherent method on the inner
// type. Cover its entire implementing crate, the host module route and the
// workspace dependency declarations. The adapter itself is matched above.
/** @param {Sources} sources @param {ReadonlySet<string>} authored @param {ReadonlyMap<string,unknown>} roots */
export function statusConsumers(sources, authored, roots) {
  if (!roots.has(root) || !authored.has(source) || !authored.has(root) || !reviewedAliasSupplier(sources)) return [];
  const paths = ["Cargo.toml", "Cargo.lock", ".cargo/config.toml", host + "Cargo.toml", root,
    host + "src/select_inventory_presentations.rs", host + "src/credential_chain_trust.rs", verifier + "Cargo.toml",
    ...[...sources.trackedFiles].filter(p => p.startsWith(verifier + "src/") && p.endsWith(".rs")).sort()];
  if (paths.some(p => !sources.trackedFiles.has(p) || sources.generated?.has(p))) return [];
  // The selector became host-private without changing the forwarding route.
  // Compare the complete inventory so files from the two reviews cannot mix.
  const route = digest(paths, sources.readText);
  if (route !== "7f75e0254e80954962848bd8fdb41d92d5da693ab260cd22b284c4f328ca14e2" &&
      route !== "536606a9f0b750bc01222872fe04c7ac92ac64bc34d628a6a84c5d8e3e8dc820") return [];
  const proof = statusForwarding(sources.readText(source));
  return proof ? [proof] : [];
}

/** @param {unknown} x @returns {x is Entry} */
function record(x) {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

/** @param {Entry} graph @param {string} parent @param {string} name @param {string} folder @param {string} version */
export function statusDependency(graph, parent, name, folder, version) {
  if (!record(graph.resolve) || !Array.isArray(graph.resolve.nodes) || !Array.isArray(graph.packages)) return;
  const nodes = graph.resolve.nodes.filter(n => record(n) && n.id === parent);
  if (nodes.length !== 1 || !Array.isArray(nodes[0].deps)) return;
  const alias = name.replaceAll("-", "_");
  const edges = nodes[0].deps.filter((/** @type {unknown} */ d) => record(d) && d.name === alias);
  const edge = edges[0];
  if (edges.length !== 1 || !record(edge) || typeof edge.pkg !== "string" || !Array.isArray(edge.dep_kinds) ||
      edge.dep_kinds.length !== 1 || !edge.dep_kinds.every(k => record(k) && k.kind === null && k.target === null)) return;
  return libraryTarget(graph.packages, edge.pkg, name, folder, version);
}

/** @param {unknown[]} packages @param {string} id @param {string} name @param {string} folder @param {string} version */
function libraryTarget(packages, id, name, folder, version) {
  const alias = name.replaceAll("-", "_");
  const matches = packages.filter(p => record(p) && p.id === id);
  const pkg = matches[0];
  if (matches.length !== 1 || !record(pkg) || pkg.name !== name || pkg.source !== null || pkg.version !== version ||
      pkg.manifest_path !== join(folder, "Cargo.toml") || !Array.isArray(pkg.targets)) return;
  const libs = pkg.targets.filter(t => record(t) && Array.isArray(t.kind) && t.kind.includes("lib"));
  if (libs.length === 1 && libs[0].name === alias && libs[0].src_path === join(folder, "src/lib.rs")) return id;
}

/** @param {Entry} graph @param {string} id @param {string} base @param {string} manifest @param {boolean} identity */
export function stagedStatus(graph, id, base, manifest, identity) {
  if (!identity || manifest !== host + "Cargo.toml" || !stagedAliasSupplier(graph, id, base)) return false;
  const inner = statusDependency(graph, id, "reallyme-identity-oidf-token-status-list", join(base, "identity", verifier), "0.1.0");
  const ssi = join(base, "ssi");
  const jwt = join(ssi, "crates/envelopes/sd_jwt");
  const sdk = statusDependency(graph, id, "reallyme-sd-jwt", jwt, "0.10.0");
  if (!inner || !sdk || statusDependency(graph, inner, "reallyme-sd-jwt", jwt, "0.10.0") !== sdk ||
      !stagedAliasSupplier(graph, inner, base) || !stagedAliasSupplier(graph, sdk, base)) return false;
  const paths = [...["lib.rs", "verify_receipt_policy.rs", "generated/verify_receipt_policy_providers_api.rs"]
    .map(p => "crates/envelopes/sd_jwt/src/" + p), ...["lib.rs", "generated.rs",
    "generated/buffa/identity.json.v1.mod.rs", "generated/buffa/identity.json.v1.value.rs"].map(p => "crates/proto/src/" + p)];
  return digest(paths, p => {
    const file = join(ssi, p);
    return realpathSync(file) === file ? readFileSync(file) : "";
  }) === "61ded959b24e200df7dec797eb4b2e791df1c6315bd765c1976e97978a13e5b4";
}
