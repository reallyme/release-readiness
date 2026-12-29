// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { loopbackConsumers, mountDeclarations, reviewedLoopbackProjections } from "../scripts/rust-loopback-consumers.mjs";

const root = "crates/loopback/src/lib.rs";
const config = "crates/loopback/src/configure.rs";
const listener = "crates/loopback/src/registrar_host.rs";
const mount = `#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
#[error("Cloud configuration failed ({reason:?})")]
pub struct ConfigurationError {
    reason: ErrorReason,
}
pub struct CloudMount {
    pub app: RuntimeApp,
    pub routes: Router,
    pub publisher: Option<RuntimeBackgroundTask>,
}
pub fn configured_mount() -> Result<CloudMount, ConfigurationError> {}`;
const registrar = `pub fn configured_listener(
    config_path: &FilePath,
    clock: Arc<dyn RegistrarStatusClock>,
    open: impl Fn(SocketAddr, &FilePath) -> Result<Arc<dyn RegistrarJournalReader>, ConfigurationError>,
) -> Result<HttpServerSpec, ConfigurationError> {}
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ConfigurationError {
    #[error("registrar provisioning failed")]
    Provision,
    #[error("registrar journal configuration failed")]
    Journal,
    #[error("registrar store configuration failed")]
    Store,
    #[error("registrar listener configuration failed")]
    Listener,
}`;

function input(configure = mount, register = registrar) {
  const files = new Map([[config, configure], [listener, register], [root, "mod configure; mod registrar_host;"]]);
  return {
    trackedFiles: new Set(files.keys()), generated: new Set(),
    readText(path) {
      assert.ok(files.has(path));
      return files.get(path);
    },
  };
}

test("the private Cloud consumer checks each mount field and both distinct configuration errors", () => {
  const sources = input();
  const checks = mountDeclarations(sources, sources.trackedFiles);
  assert.deepEqual(checks.map(c => c.site.name), [
    "ConfigurationError", "CloudMount", "app", "routes", "publisher", "configured_mount",
    "configured_listener", "ConfigurationError",
  ]);
  assert.ok(checks.slice(0, 6).every(c => !c.guard && c.probe.includes("crate::configured_mount()?")));
  assert.ok(checks.slice(6).every(c => c.guard === '#[cfg(feature = "private-registrar")]' &&
    c.probe.includes("crate::registrar_host::configured_listener(")));
  // A signature match in an unreviewed package cannot authorize any site.
  assert.deepEqual(loopbackConsumers(sources, sources.trackedFiles, new Map([[root, {}]])), []);
});

test("changed Rust ownership, visibility, ABI, serialization or unsupported declarations fail closed", () => {
  for (const [before, after] of [
    ["reason: ErrorReason", "pub reason: ErrorReason"],
    ["Debug, Clone", "Serialize, Debug, Clone"],
    ["pub fn configured_mount", 'pub extern "C" fn configured_mount'],
    ["app: RuntimeApp", "app: AnotherApp"],
    ["Option<RuntimeBackgroundTask>", "Vec<RuntimeBackgroundTask>"],
    ["pub enum ConfigurationError", "#[repr(i32)] pub enum ConfigurationError"],
    ["Arc<dyn RegistrarStatusClock>", "&dyn RegistrarStatusClock"],
    ["Journal,", "Journal, Unchecked,"],
  ]) {
    const sources = input(mount.replace(before, after), registrar.replace(before, after));
    assert.deepEqual(mountDeclarations(sources, sources.trackedFiles), [], before);
  }
  for (const source of [input(mount + "pub struct Public;"), input(mount, registrar + "{")]) {
    assert.deepEqual(mountDeclarations(source, source.trackedFiles), []);
  }
  for (const path of [config, listener]) {
    const sources = input();
    const authored = new Set(sources.trackedFiles);
    authored.delete(path);
    assert.deepEqual(mountDeclarations(sources, authored), []);
    sources.generated.add(path);
    assert.deepEqual(mountDeclarations(sources, sources.trackedFiles), []);
  }
});

test("Cloud requires all nine tracked projections and keeps every host declaration handwritten", () => {
  const outputs = [
    "crates/loopback/src/verification_sessions/binding_projection.rs",
    ...["authority", "issuer_trust", "mcp_oauth", "presentation_claims", "public_pin",
      "publication_custody", "registrar_host", "status_source_host"].map(name =>
      `crates/loopback/src/provision/${name}.rs`),
  ];
  const other = "crates/application/src/generated.rs";
  const trackedFiles = new Set([...outputs, root, config, listener, other]);
  const check = generated => reviewedLoopbackProjections({ trackedFiles, generated });
  assert.equal(check(new Set(outputs)), true);
  assert.equal(check(new Set([...outputs, other])), true);
  assert.equal(check(undefined), false);
  assert.equal(check(new Set()), false);
  for (const path of outputs) {
    const generated = new Set(outputs);
    generated.delete(path);
    assert.equal(check(generated), false, path);
    generated.add(listener);
    assert.equal(check(generated), false, path);
    trackedFiles.delete(path);
    assert.equal(check(new Set(outputs)), false, path);
    trackedFiles.add(path);
  }
  for (const path of [root, config, listener, "crates/loopback/src/unreviewed.rs"]) {
    assert.equal(check(new Set([...outputs, path])), false, path);
  }
});
