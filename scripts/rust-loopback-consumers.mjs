// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { reviewedSdkConfig, trackedLockDigest } from "./rust-cargo-siblings.mjs";
import { rustItems, rustTokenGroups, rustTokens } from "./rust-native-declarations.mjs";

/** @typedef {Pick<import("./rust-targets.mjs").Sources, "trackedFiles"|"generated"|"readText"|"readBytes">} Sources
 * @typedef {import("./rust-native-declarations.mjs").Site} Site
 */

const directory = "crates/loopback/";
const root = directory + "src/lib.rs";
const host = "crates/reallyme-cloud-server";
const priorManifest = "f46d3fb3f7118c308e14079fea910e6eb8cc3cda124fa577f9437b378d7993bb";
const hostTrees = new Map([
  ["6b878d7e5ff4fab9c0ff397d64932e64a7ddaaee", {
    manifest: priorManifest,
    tree: "aa7f4a1fb38599a2ea091644f0ca5d3ee1275fe39722106feb9411b55f70410c",
  }],
  ["07622fcef9e4abbaf5e5bf93831ff0548b472d19", {
    manifest: priorManifest,
    tree: "a5b1e2a1b205949637cef0370882e55b4b2ae718de2a88f6488dac21a369ce5a",
  }],
  ["47f4ca0512d5f64e1b4b5aa08aab39dae1743c4c", {
    manifest: "7a56ecd91bae3d6a4b688c7315191dfd6bf81496b346d70e6940662b0efbc1f5",
    tree: "cb2e7a6d9b20ae3f27670b11cb86b566cef007926f272a8536aa4ff0b93558d6",
  }],
]);

/** @param {string | Buffer} bytes */
function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The protected plan names a private, unpublished executable. Bind its
// entire tree, including the manifest, lock, feature forwarding and actual
// callers. A local edit, replacement ref or sibling with the same name
// cannot supply a new caller. Never execute any part of that checkout.
/** @param {Sources} sources */
function reviewedHost(sources) {
  const input = process.env.RELEASE_READINESS_CI_CARGO_SIBLINGS;
  if (!input) return false;
  try {
    /** @type {unknown} */
    const plan = JSON.parse(input);
    if (!record(plan) || plan.consumer !== "cloud" || !record(plan.repositories) ||
        !reviewedSdkConfig(plan, process.env, trackedLockDigest(sources))) return false;
    const server = plan.repositories.servers;
    if (!record(server) || typeof server.root !== "string" || typeof server.commit !== "string") return false;
    const review = hostTrees.get(server.commit);
    if (!review || !sources.trackedFiles.has("Cargo.toml") ||
        digest(sources.readText("Cargo.toml")) !== review.manifest) return false;
    const result = spawnSync("git", ["--literal-pathspecs", "--no-optional-locks", "--no-replace-objects",
      "ls-tree", "-rz", "--full-tree", server.commit, "--", host + "/"], {
      cwd: server.root, timeout: 30_000, maxBuffer: 128 * 1024,
      env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "file" },
    });
    return !result.error && result.status === 0 && digest(result.stdout) === review.tree;
  } catch {
    return false;
  }
}

// Only the reviewed projections may be generated. In particular, the
// provisioning module and its handwritten host have the same basename.
// The package digest below binds both the projections and their callers.
const projections = new Set([
  directory + "src/verification_sessions/binding_projection.rs",
  directory + "src/provision/authority.rs",
  directory + "src/provision/issuer_trust.rs",
  directory + "src/provision/mcp_oauth.rs",
  directory + "src/provision/presentation_claims.rs",
  directory + "src/provision/public_pin.rs",
  directory + "src/provision/publication_custody.rs",
  directory + "src/provision/registrar_host.rs",
  directory + "src/provision/status_source_host.rs",
]);

/** @param {Pick<Sources, "trackedFiles"|"generated">} sources */
export function reviewedLoopbackProjections({ trackedFiles, generated }) {
  if (!generated) return false;
  for (const path of projections) {
    if (!trackedFiles.has(path) || !generated.has(path)) return false;
  }
  for (const path of generated) {
    if (path.startsWith(directory) && !projections.has(path)) return false;
  }
  return true;
}

// A runtime handle is not evidence about a protocol. Close the complete
// implementation and module graph at 5ffee95, including private storage,
// imports, derives and impl blocks, independently of the prior signatures.
/** @param {Sources} sources */
function privatePackage(sources) {
  const paths = [...sources.trackedFiles].filter(p => p.startsWith(directory) &&
    p !== directory + "tests/fixtures/legacy-verification-binding.bin").sort();
  if (paths.length !== 55 || !reviewedLoopbackProjections(sources)) return false;
  const files = [];
  for (const path of paths) {
    const text = sources.readText(path);
    if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return false;
    files.push([path, digest(text)]);
  }
  return digest(JSON.stringify(files)) === "5b3f9725dbda4ad4793fff3293bf27d6baf28ce6f5b914688d9c4852e746fac8";
}

const mount = `
fn verify() -> Result<(), crate::ConfigurationError> {
    let crate::CloudMount { app, routes, publisher } = crate::configured_mount()?;
    let _: reallyme_server_kit::runtime::RuntimeApp = app;
    let _: axum::Router = routes;
    let _: Option<reallyme_server_kit::runtime::RuntimeBackgroundTask> = publisher;
    Ok(())
}
`;
const registrar = `
fn verify(
    path: &std::path::Path,
    clock: std::sync::Arc<dyn reallyme_trust_app::registrar_status::RegistrarStatusClock>,
    open: impl Fn(
        std::net::SocketAddr,
        &std::path::Path,
    ) -> Result<
        std::sync::Arc<dyn reallyme_trust_app::registrar_status::RegistrarJournalReader>,
        crate::registrar_host::ConfigurationError,
    >,
) -> Result<reallyme_server_kit::runtime::HttpServerSpec, crate::registrar_host::ConfigurationError> {
    let _ = crate::registrar_host::ConfigurationError::Journal;
    crate::registrar_host::configured_listener(path, clock, open)
}
`;

// CloudMount exposes the three handles used by the executable. Each field
// needs its own compiled use, independently of the enclosing type.
/** @param {ReturnType<typeof rustTokens>} tokens @param {number} start @param {number} end
 * @param {string} kind @param {string} name */
function declarationSites(tokens, start, end, kind, name) {
  const sites = [];
  for (let index = start; index < end; index++) {
    const token = tokens[index];
    if (token?.value !== "pub") continue;
    const offset = token.offset;
    if (offset === undefined) return;
    const field = index !== start;
    const member = field ? tokens[index + 1]?.value : name;
    if (!member || field && name !== "CloudMount") return;
    /** @type {Site} */
    const site = { index, offset, kind: field ? "field" : kind, name: member };
    if (kind === "fn") site.fn = index + 1;
    sites.push(site);
  }
  return sites;
}

// Compare the complete types, three public fields, attributes and callable
// signatures with 2c69480 before asking rustc to identify each concrete
// use. The two ConfigurationError types belong to different modules.
/** @param {Sources} sources @param {ReadonlySet<string>} authored @param {ReadonlyMap<string,unknown>} roots */
export function loopbackConsumers(sources, authored, roots) {
  if (!roots.has(root) || !authored.has(root) || sources.generated?.has(root) ||
      !privatePackage(sources) || !reviewedHost(sources)) return [];
  return mountDeclarations(sources, authored);
}

/** @param {Sources} sources @param {ReadonlySet<string>} authored */
export function mountDeclarations(sources, authored) {
  const identities = [];
  const checks = [];
  for (const file of ["configure.rs", "registrar_host.rs"]) {
    const source = directory + "src/" + file;
    if (!authored.has(source) || sources.generated?.has(source)) return [];
    const text = sources.readText(source);
    if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return [];
    const tokens = rustTokens(text);
    const pairs = rustTokenGroups(tokens);
    if (!pairs) return [];
    const gated = file === "registrar_host.rs";
    const guard = gated ? '#[cfg(feature = "private-registrar")]' : "";
    const probe = gated ? registrar : mount;
    for (const item of rustItems(tokens, pairs, 0, tokens.length)) {
      if (tokens[item.item]?.value !== "pub") continue;
      const kind = tokens[item.item + 1]?.value;
      const name = tokens[item.item + 2]?.value;
      if (!kind || !name) return [];
      const end = kind === "fn" ? item.body : item.end;
      if (end === undefined) return [];
      const signature = tokens.slice(item.start, end).map(t => t.literal === undefined ? t.value : [t.quote, t.literal]);
      identities.push([file, kind, name, signature]);
      const sites = declarationSites(tokens, item.item, end, kind, name);
      if (!sites) return [];
      for (const site of sites) {
        checks.push({ root, source, path: root, site, scope: root, probe, guard,
          declaration: JSON.stringify(signature), retired: true, schema: "" });
      }
    }
  }
  return checks.length === 8 && digest(JSON.stringify(identities)) ===
    "049c277dc27efc71369dc43ee0e520d65b4a1edb86c0b00d4aed070285344e56" ? checks : [];
}
