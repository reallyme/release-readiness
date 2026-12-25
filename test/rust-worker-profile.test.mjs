// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { approvedLock, cargoVisibility, intersectProfiles, libraryRoots } from "../scripts/rust-cargo-visibility.mjs";
import { wasmConfigurations } from "../scripts/rust-configuration.mjs";
import {
  reviewedWorkers, stageWorkerInputs, workerBuilder, workerCertificate, workerConfiguration, workerLock,
  workerManifest, workerOwner, workerPackage, workerProfiles, workerTargets,
} from "../scripts/rust-worker-profile.mjs";

const inventory = "contract/src/generated/transport/worker.native-api.json";
const consumer = "/snapshot/authn";
const base = "/snapshot";
const lock = "e2274909220a7d8474ae9ce3feaae929a8816994bcf70a17bed249d3bf566b4e";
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
