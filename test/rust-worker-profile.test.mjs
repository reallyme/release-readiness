// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { approvedLock, cargoVisibility, intersectProfiles, libraryRoots } from "../scripts/rust-cargo-visibility.mjs";
import { authnConsumers, registryConsumer } from "../scripts/rust-authn-consumers.mjs";
import { nativeEvidence } from "../scripts/rust-native-evidence.mjs";
import { wasmConfigurations } from "../scripts/rust-configuration.mjs";
import {
  reviewedWorkers, stageWorkerInputs, workerBuilder, workerCertificate, workerConfiguration, workerLock,
  workerManifest, workerOwner, workerPackage, workerProfiles, workerTargets,
} from "../scripts/rust-worker-profile.mjs";

const inventory = "contract/src/generated/transport/worker.native-api.json";
const consumer = "/snapshot/authn";
const base = "/snapshot";
const lock = "2b42033f5a7486df019fefc7ff9c9b9ec70f8213b5d3f60b2719e1844678bb60";
const roots = ["auth-device", "auth-gateway", "auth-oauth", "auth-webauthn", "auth-webauthn/app-adapter"];
const root = name => "integrations/workers/" + name + "/src/lib.rs";
const manifest = name => "../servers/crates/workers/" + name + "/Cargo.toml";
const trackedFiles = new Set([...roots.map(root), inventory]);
const sources = { trackedFiles, generated: new Set([inventory]), cargo: () => new Map() };

test("only the regenerated Worker inventory selects the exact external library roots", () => {
  const missing = { ...sources, generated: new Set() };
  assert.equal(workerTargets(missing), undefined);
  assert.equal(libraryRoots(missing).get(root("auth-device")).manifest, undefined);
  const targets = libraryRoots(sources);
  assert.equal(targets.size, 5);
  for (const name of roots) {
    assert.equal(targets.get(root(name)).manifest, manifest(name));
    assert.equal(targets.get(root(name)).edition, "2024");
    assert.equal(workerManifest(manifest(name)), true);
  }
  assert.equal(workerManifest(manifest("auth-device/app-integrity-adapter")), false);
  assert.equal(workerManifest(manifest("auth-device/../auth-oauth")), false);
});

test("the regenerated Worker export table identifies deployments only with its tracked source schema", () => {
  const generator = "scripts/worker_exports.py";
  const table = "contract/src/generated/transport/worker_exports.tsv";
  const schema = "contract/proto/reallyme/auth/native/v1/worker_exports.proto";
  const migrated = {
    ...sources, trackedFiles: new Set([...roots.map(root), table, schema, generator]),
    generated: new Set([table]), generatorInputs: new Set([generator]),
  };
  assert.deepEqual([...workerTargets(migrated).keys()], roots.map(root));
  for (const name of roots) assert.equal(libraryRoots(migrated).get(root(name)).manifest, manifest(name));
  for (const changes of [
    { trackedFiles: new Set([table, generator]) }, { trackedFiles: new Set([schema, generator]) },
    { trackedFiles: new Set([table, schema]) },
    { generated: new Set() }, { generated: new Set([table + ".bak"]) },
    { generatorInputs: undefined }, { generatorInputs: new Set([generator + ".bak"]) },
  ]) assert.equal(workerTargets({ ...migrated, ...changes }), undefined);
});

test("a Worker deployment identifies a build, never the application's Rust or JSON surface", () => {
  const generator = "scripts/worker_exports.py";
  const prefix = "contract/src/generated/transport/";
  const table = prefix + "worker_exports.tsv";
  const schema = "contract/proto/reallyme/auth/native/v1/worker_exports.proto";
  const header = prefix + "header_names.rs";
  const decoder = prefix + "operator_registry.rs";
  const source = "crates/authn-oidc/oauth/src/sso/register_clients.rs";
  const caller = "crates/authn-oidc/oauth/tests/sso_api.rs";
  const deployed = {
    ...sources, trackedFiles: new Set([...roots.map(root), table, schema, generator, header, source, decoder, caller]),
    generated: new Set([table, header, decoder]), generatorInputs: new Set([generator]),
    readText: file => file === caller ? "fn _from_json() {\n}" : "pub fn from_json() {}",
  };
  assert.deepEqual(authnConsumers(sources), []);
  assert.deepEqual(authnConsumers({ ...deployed, generatorInputs: undefined }), []);
  for (const checkoutRoot of [undefined, "", "relative", "/unverified"]) {
    const trial = { ...deployed, checkoutRoot };
    assert(workerTargets(trial));
    assert.equal(authnConsumers(trial), undefined);
    assert.equal(registryConsumer(trial), undefined);
    const proof = nativeEvidence(trial, new Set([source]), libraryRoots(trial));
    const result = proof.finish(new Map([[source, new Set()]]), new Map());
    assert.match(result.failures.get("Cargo.toml"), /missing reviewed authentication consumers/u);
    assert.equal(result.bindings.size, 0);
    assert.equal(result.delegates.size, 0);
  }
});

test("the external lock cannot authorize local workspaces or substitute for protected sibling commits", () => {
  const path = workerOwner + "/Cargo.lock";
  assert(workerLock(path, lock));
  assert(!workerLock("Cargo.lock", lock));
  assert(!workerLock(path, "0".repeat(64)));
  assert(!approvedLock(path, lock, { RELEASE_READINESS_CI_CARGO_LOCK_SHA256: lock }));
  const spec = { paths: ["src"], commit: "0".repeat(40), root: base };
  for (const repositories of [null, [], {}, { apps: null }, { apps: spec },
    { apps: { ...spec, paths: [null] } }, { apps: { ...spec, paths: ["../servers"] } },
    Object.fromEntries(["apps", "identity", "authz", "vault", "servers", "ssi"].map(k => [k, spec]))]) {
    assert.equal(reviewedWorkers({ consumer: "authn", repositories }, lock), false);
  }
  assert(!reviewedWorkers({ consumer: "authn", repositories: {} }, undefined));
  assert(!reviewedWorkers({ consumer: "authz", repositories: {} }, lock));
});

test("the Worker closure requires the reviewed Crypto crates, revision and matching external lock", () => {
  const repositories = {
    apps: { commit: "cb57562ce9a64b5d2481ff21e0b9cdf9a7e62972", paths: [
      "Cargo.toml", "apps/device-integrity/adapters/cloudflare", "apps/device-integrity/core",
      "apps/device-integrity/resources/certs", "apps/rm-number", "apps/signup",
    ] },
    authz: { commit: "48d67f3414b97dca7589b1b03df11c4a451b5711", paths: [
      "Cargo.lock", "Cargo.toml", "contract", "src",
    ] },
    crypto: { commit: "50bada90f44da6dad7779a38281eaf15a90e8bba", paths: [
      "Cargo.toml", "crates/crypto/core", "crates/proto", "crates/x448",
    ] },
    identity: { commit: "886dba66f43eb3cc1b8977d551ccd749413a97f2", paths: [
      "Cargo.toml", "crates/proto",
    ] },
    servers: { commit: "98f8608206363c6d0762d2faad15d7330b64ad66", paths: [
      "Cargo.toml", "configs/authn-oauth-clients.binpb", "configs/authn-policy.binpb", "configs/signup.jsonc",
      "crates/workers/auth-device/Cargo.toml", "crates/workers/auth-device/app-integrity-adapter/Cargo.toml",
      "crates/workers/auth-gateway/Cargo.toml", "crates/workers/auth-oauth/Cargo.toml",
      "crates/workers/auth-webauthn/Cargo.toml", "crates/workers/auth-webauthn/app-adapter/Cargo.toml",
      "crates/workers/authn", "vendor/worker",
    ] },
    ssi: { commit: "75be0cd361fe6764dcd07d1b344680d01b890dea", paths: [
      "Cargo.toml", "crates/did/core", "crates/did/methods/me", "crates/envelopes/data_integrity",
      "crates/proto",
    ] },
    vault: { commit: "a3816b8bd860863f69ce36a9a852fe734ef8a6b0", paths: [
      "Cargo.toml", "crates/core", "crates/proto", "crates/types",
    ] },
  };
  const spec = { consumer: "authn", repositories };
  assert(reviewedWorkers(spec, lock));
  assert(!reviewedWorkers(spec, "e2274909220a7d8474ae9ce3feaae929a8816994bcf70a17bed249d3bf566b4e"));
  const { crypto, ...other } = repositories;
  assert(!reviewedWorkers({ ...spec, repositories: other }, lock));
  for (const substitute of [
    { ...crypto, commit: "0".repeat(40) },
    { ...crypto, paths: crypto.paths.slice(1) },
    { ...crypto, paths: [...crypto.paths, "crates/ffi"] },
  ]) {
    assert(!reviewedWorkers({ ...spec, repositories: { ...other, crypto: substitute } }, lock));
  }
});

test("missing, untracked and oversized compiler fixtures cannot reach Cargo", () => {
  const unexpected = () => assert.fail("must not read untracked input");
  assert(!stageWorkerInputs(consumer, sources, unexpected));
  assert(!stageWorkerInputs(consumer, { ...sources, readBytes: unexpected }, unexpected));
  const file = "integrations/passkey/test/worker-profiles/with-signup/authn-oauth-clients.binpb";
  const limited = { trackedFiles: new Set([file]), readBytes: () => Buffer.from([255]) };
  assert(!stageWorkerInputs(consumer, limited, (key, data) => {
    assert.equal(key, file);
    assert.equal(data[0], 255);
    return false;
  }));
  const cert = "apps/device-integrity/resources/certs/android_attestation_roots.pem";
  assert(workerCertificate(cert));
  assert(!workerCertificate("../" + cert));
  assert(!workerCertificate(cert + ".bak"));
});

test("a build script belongs to a specific package, target kind and crate type", () => {
  const target = {
    kind: ["custom-build"], crate_types: ["bin"],
    src_path: join(consumer, "integrations/workers/profile_build.rs"),
  };
  const oauth = join(consumer, manifest("auth-oauth"));
  const adapter = join(consumer, manifest("auth-device/app-integrity-adapter"));
  assert(workerBuilder(oauth, target, base));
  assert(workerBuilder(join(consumer, manifest("auth-webauthn/app-adapter")), target, base));
  assert(!workerBuilder(join(consumer, manifest("auth-gateway")), target, base));
  assert(!workerBuilder(adapter, target, base));
  const certs = { ...target, src_path: join(base, "apps/apps/device-integrity/adapters/cloudflare/build.rs") };
  assert(workerBuilder(adapter, certs, base));
  assert(!workerBuilder(oauth, certs, base));
  for (const override of [
    { kind: ["bin"] }, { kind: ["custom-build", "lib"] }, { crate_types: ["proc-macro"] },
    { crate_types: ["bin", "lib"] }, { src_path: "/outside/profile_build.rs" }, { src_path: undefined },
  ]) assert(!workerBuilder(oauth, { ...target, ...override }, base));
});

test("the selected Worker must be the only library of the expected workspace member", () => {
  const worker = workerTargets(sources).get(root("auth-webauthn"));
  const graph = { workspace_members: ["host"] };
  const file = join(consumer, root("auth-webauthn"));
  const target = { kind: ["cdylib", "rlib"], src_path: file };
  const pkg = { name: "reallyme-auth-webauthn-worker", edition: "2024", id: "host", targets: [target] };
  assert(workerPackage(worker, graph, pkg, file));
  for (const override of [
    { id: "dependency" }, { name: "other" }, { edition: "2021" }, { targets: [] },
    { targets: [target, target] }, { targets: [{ ...target, src_path: file + ".old" }] },
  ]) assert(!workerPackage(worker, graph, { ...pkg, ...override }, file));
});

test("deployment checks cover native and Wasm with default and both project modes", () => {
  const features = [[], ["worker"]];
  for (const name of roots) {
    const target = workerTargets(sources).get(root(name));
    const modes = workerProfiles(target, consumer);
    const native = JSON.stringify({ [target.manifest]: "worker" });
    assert.deepEqual(wasmConfigurations(features, target.manifest, native), features);
    assert.equal(modes[0], undefined);
    if (["auth-device", "auth-gateway"].includes(name)) assert.equal(modes.length, 1);
    else assert.deepEqual(modes.slice(1), ["without-signup", "with-signup"].map(mode =>
      join(consumer, "integrations/passkey/test/worker-profiles", mode)));
  }
  assert.deepEqual(workerProfiles(undefined, consumer), [undefined]);
});

test("no profile can grant privacy to a site exported by another build", () => {
  const modes = [undefined, "one", "two"];
  const result = intersectProfiles(modes, profile => ({ sites: new Set(["all", profile]), reason: null }));
  assert.deepEqual([...result.sites], ["all"]);
  for (const missing of modes) {
    const partial = intersectProfiles(modes, profile => profile === missing
      ? { sites: null, reason: "failed" } : { sites: new Set(["all"]), reason: null });
    assert.deepEqual(partial, { sites: null, reason: "failed" });
  }
  assert.equal(intersectProfiles([], () => assert.fail()).sites, null);
});

test("static profile recognition preserves compiler markers and unknown selectors", () => {
  const path = "integrations/workers/auth-webauthn/app-adapter/src/deployment.rs";
  const item = '#[deprecated(note="binding")] pub fn operation() {}';
  const profile = "#[cfg(authn_project)]" + item;
  assert.equal(workerConfiguration(path, profile), item);
  assert.equal(workerConfiguration("src/deployment.rs", profile), profile);
  for (const input of [
    "#[cfg(authn_unknown)]", "#[cfg(any(authn_project, test))]",
    'include_str!(concat!(env!("OTHER"), "/signup.jsonc"))',
    'include_bytes!("../../servers/configs/other.binpb")',
  ]) assert.equal(workerConfiguration(path, input), input);
});

test("an omitted or locally redefined target never counts as a completed Worker build", () => {
  const task = cargoVisibility(sources, () => assert.fail(), () => []);
  try {
    const failures = new Map();
    task.reportIncompleteWorkers(failures);
    assert.deepEqual([...failures.keys()].sort(), roots.map(root).sort());
    assert.match(failures.get(root("auth-oauth")), /missing complete compiler evidence/u);
  } finally {
    task.close();
  }
});
