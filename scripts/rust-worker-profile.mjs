// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/** @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {Record<string, unknown>} Entry
 * @typedef {Readonly<{manifest:string, crateName:string, edition:string, extra:readonly string[], profiles:boolean}>} Worker
 */

// Bind the protected checkouts to the reviewed commit and path selections.
// Absolute checkout paths are machine-specific and are never release inputs.
const repositoriesDigest = "90f62ff5f59c773184b511765df7224146d86017c9d24dfe730959bf0b35b682";
const inputsDigest = "b5ff1bb484f2584d3287ca10720fcb959fac9d10cb0dd5055b0f7e1a7fa50aa5";
const lockDigest = "2b42033f5a7486df019fefc7ff9c9b9ec70f8213b5d3f60b2719e1844678bb60";
const inventory = "contract/src/generated/transport/worker.native-api.json";
const exportGenerator = "scripts/worker_exports.py";
const exportTable = "contract/src/generated/transport/worker_exports.tsv";
const exportSchema = "contract/proto/reallyme/auth/native/v1/worker_exports.proto";
const servers = "servers/crates/workers/";
const profiles = "integrations/passkey/test/worker-profiles/";
const adapter = "apps/apps/device-integrity/adapters/cloudflare/build.rs";
const profileBuild = "authn/integrations/workers/profile_build.rs";
export const workerOwner = "../" + servers + "authn";

/** @param {unknown} value @returns {value is Entry} */
function object(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** @param {string | Uint8Array} data */
function digest(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** @param {unknown} value */
function checkout(value) {
  if (!object(value) || typeof value.commit !== "string" || !Array.isArray(value.paths)) return;
  if (!value.paths.every((/** @type {unknown} */ path) => typeof path === "string")) return;
  return [value.commit, [...value.paths].sort()];
}

/** @param {unknown} input @param {string | undefined} lock */
export function reviewedWorkers(input, lock) {
  if (lock !== lockDigest || !object(input) || input.consumer !== "authn" || !object(input.repositories)) return false;
  const repos = input.repositories;
  const selection = [];
  for (const key of Object.keys(repos).sort()) {
    const spec = checkout(repos[key]);
    if (!spec) return false;
    selection.push([key, ...spec]);
  }
  return digest(JSON.stringify(selection)) === repositoriesDigest;
}

/** @type {Map<string, Worker>} */
const workers = new Map();
/** @param {string} name @param {string[]} extra @param {boolean} [usesProfiles] */
function register(name, extra, usesProfiles = false) {
  const crate = name.includes("/") ? name.replace("/", "-worker-") : name + "-worker";
  workers.set("integrations/workers/" + name + "/src/lib.rs", {
    manifest: "../" + servers + name + "/Cargo.toml", edition: "2024", crateName: "reallyme-" + crate,
    extra: extra.map(path => "integrations/" + path + ".rs"), profiles: usesProfiles,
  });
}
const shared = ["workers/unary", "workers/receiver"];
const challenge = ["passkey/challenge_object", "passkey/challenge_client"];
register("auth-device", [...challenge, ...shared]);
register("auth-gateway", []);
register("auth-oauth", ["workers/compiled_profile", "passkey/session_client", ...shared], true);
register("auth-webauthn", ["passkey/entrypoint"], true);
register("auth-webauthn/app-adapter", [
  "workers/compiled_profile", ...shared, ...challenge, "passkey/webauthn_challenges",
  "passkey/worker_service", "passkey/challenge_record_store",
], true);

/** @param {Sources} sources @returns {ReadonlyMap<string,Worker> | undefined} */
export function workerTargets(sources) {
  // The export table still identifies the Worker deployments after Rust
  // adapters move out of the schema. It grants no ownership of Rust APIs.
  if (sources.generated?.has(inventory)) return workers;
  return sources.generated?.has(exportTable) && sources.generatorInputs?.has(exportGenerator) &&
    sources.trackedFiles.has(exportGenerator) &&
    sources.trackedFiles.has(exportTable) && sources.trackedFiles.has(exportSchema) ? workers : undefined;
}

/** @param {string} manifest */
export function workerManifest(manifest) {
  return [...workers.values()].some(worker => worker.manifest === manifest);
}

/** @param {Worker | undefined} worker @param {string} dir */
export function workerProfiles(worker, dir) {
  return worker?.profiles ? [undefined, join(dir, profiles, "without-signup"), join(dir, profiles, "with-signup")] : [undefined];
}

const certificates = [
  "apps/device-integrity/resources/certs/android_attestation_roots.pem",
  "apps/device-integrity/resources/certs/apple_app_attest_root_ca.pem",
];
/** @param {string} path */
export function workerCertificate(path) {
  return certificates.includes(path);
}

const configurations = new Set([
  "integrations/workers/auth-oauth/src/config.rs",
  "integrations/workers/compiled_profile.rs",
  "integrations/workers/auth-webauthn/app-adapter/src/deployment.rs",
  "integrations/workers/auth-webauthn/app-adapter/src/adapters/signup_bindings.rs",
]);

const documents = ["authn-oauth-clients.binpb", "authn-policy.binpb", "identity-issuer.binpb", "identity.binpb"];
const resources = [
  ...documents.flatMap(file => [profiles + "with-signup/" + file, profiles + "without-signup/" + file]),
  profiles + "with-signup/signup.jsonc",
  "resources/certs/android-deployment-certs/README.md",
  "resources/certs/android-deployment-certs/deployment_cert_google.der",
];

// Sample the original snapshot before compiler probes rewrite declarations.
// Build scripts, manifests, embedded files and all three project modes must
// match as one set before Cargo is allowed to execute either local builder.
/** @param {string} dir @param {Sources} sources @param {(file:string, data:Uint8Array)=>boolean} copy */
export function stageWorkerInputs(dir, sources, copy) {
  if (!sources.readBytes) return false;
  for (const path of resources) {
    if (!sources.trackedFiles.has(path) || !copy(path, sources.readBytes(path))) return false;
  }
  const paths = [
    adapter, profileBuild, ...certificates.map(path => "apps/" + path),
    ...[...resources, ...configurations].map(path => "authn/" + path),
    ...["authn-oauth-clients.binpb", "authn-policy.binpb", "signup.jsonc"].map(file => "servers/configs/" + file),
    ...[...workers.values()].map(worker => worker.manifest.slice(3)),
    servers + "auth-device/app-integrity-adapter/Cargo.toml", servers + "authn/Cargo.toml", servers + "authn/Cargo.lock",
  ];
  const rows = paths.sort().map(path => [path, digest(readFileSync(join(dirname(dir), path)))]);
  return digest(JSON.stringify(rows)) === inputsDigest;
}

// The normalization affects only the static cfg analysis. The compiler
// receives the complete source, including every conditional and include.
/** @param {string} path @param {string} text */
export function workerConfiguration(path, text) {
  if (!configurations.has(path)) return text;
  return text.replaceAll(/#\[cfg\((?:authn_project|not\(authn_project\)|all\(authn_project, (?:authn_signup_profile|not\(authn_signup_profile\))\))\)\]/gu, "")
    .replaceAll(/include_(bytes|str)!\(\s*concat!\(\s*env!\("AUTHN_PROJECT_ROOT"\),\s*"\/(?:signup\.jsonc|[a-z-]+\.binpb)"\s*\)\s*\)/gu, "reviewed_data")
    .replaceAll(/include_(bytes|str)!\(\s*"(?:\.\.\/)+servers\/configs\/(?:signup\.jsonc|authn-policy.binpb|authn-oauth-clients.binpb)"\s*\)/gu, "reviewed_data");
}

/** @param {string} owner @param {Entry} target @param {string} base */
export function workerBuilder(owner, target, base) {
  if (typeof target.src_path !== "string" || !Array.isArray(target.kind) || target.kind.length !== 1 || target.kind[0] !== "custom-build" ||
      !Array.isArray(target.crate_types) || target.crate_types.length !== 1 || target.crate_types[0] !== "bin") return false;
  const file = relative(base, target.src_path);
  const manifest = relative(base, owner);
  if (file === adapter) return manifest === servers + "auth-device/app-integrity-adapter/Cargo.toml";
  return file === profileBuild && [servers + "auth-oauth/Cargo.toml", servers + "auth-webauthn/app-adapter/Cargo.toml"].includes(manifest);
}

/** @param {Worker} worker @param {Entry} graph @param {Entry} pkg @param {string} source */
export function workerPackage(worker, graph, pkg, source) {
  if (pkg.name !== worker.crateName || pkg.edition !== worker.edition || !Array.isArray(graph.workspace_members) ||
      !graph.workspace_members.includes(pkg.id) || !Array.isArray(pkg.targets)) return false;
  const libs = pkg.targets.filter((/** @type {unknown} */ target) => object(target) && Array.isArray(target.kind) &&
    (target.kind.includes("lib") || target.kind.includes("cdylib")));
  const [lib] = libs;
  return libs.length === 1 && object(lib) && typeof lib.src_path === "string" && resolve(lib.src_path) === source;
}

/** @param {string} path @param {string} hash */
export function workerLock(path, hash) {
  return path === workerOwner + "/Cargo.lock" && hash === lockDigest;
}
