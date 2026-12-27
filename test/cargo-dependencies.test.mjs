// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { cargoGraph, cargoUpdates, classifyCargoDependency, readCargoLock, readCargoOutdated, requirementAccepts } from "../scripts/cargo-dependencies.mjs";
import { checkReallyMeCargoCarets, dependencyCommand, DEPENDENCY_POLICY, reviewDependencyVersions } from "../scripts/dependency-maintenance.mjs";
import { DependencyMaintenanceError } from "../scripts/dependency-versions.mjs";

const registry = "registry+https://github.com/rust-lang/crates.io-index";
const errorCode = (code) => (error) => error instanceof DependencyMaintenanceError && error.code === code;
const pkg = (name, version = "1.0.0", source = registry) => ({ id: `${name}@${version}`, name, version, source, dependencies: [] });
const locked = [pkg("digest", "0.10.7"), pkg("digest", "0.11.3")];
const updateOutput = (lines, count = 1) => ({ stdout: "", stderr: `Locking ${count} packages to highest Rust 1.100 compatible versions\n${lines}\nwarning: not updating lockfile due to dry run\n` });

test("Cargo requirements accept the newest release without demanding an artificial lower-bound bump", () => {
  for (const [requirement, accepted, rejected] of [
    ["^1.0.0", "1.9.0", "2.0.0"], ["^0.10", "0.10.9", "0.11.0"], ["^0.0.3", "0.0.3", "0.0.4"],
    ["^0.0", "0.0.9", "0.1.0"], ["^0", "0.99.0", "1.0.0"], ["~1.2.3", "1.2.9", "1.3.0"],
    ["~1", "1.9.0", "2.0.0"], ["=1.2.3", "1.2.3", "1.2.4"], ["=1.2", "1.2.9", "1.3.0"],
    ["1.*", "1.9.0", "2.0.0"], ["1.2.*", "1.2.9", "1.3.0"], [">=1.2, <2", "1.9.0", "2.0.0"],
    ["<=1.2", "1.2.9", "1.3.0"], [">1.2", "1.3.0", "1.2.9"], [">=1.2.3", "1.2.3", "1.2.2"],
    ["<1.2.3", "1.2.2", "1.2.3"], ["^1.2.3+release-build", "1.2.3", "2.0.0"],
  ]) {
    assert.equal(requirementAccepts(requirement, accepted), true, `${requirement}: ${accepted}`);
    assert.equal(requirementAccepts(requirement, rejected), false, `${requirement}: ${rejected}`);
  }
  assert.equal(requirementAccepts("*", "99.0.0"), true);
  for (const requirement of ["1 || 2", "^1.*", "1.*.2", ">=1.0.0\n", "not-a-version"]) {
    assert.throws(() => requirementAccepts(requirement, "2.0.0"), errorCode("INVALID_CARGO_REQUIREMENT"));
  }
});

test("only Cargo's selected registry upgrades become actionable lockfile updates", () => {
  const updates = cargoUpdates(updateOutput(" Updating digest v0.10.7 -> v0.10.8 (available: v0.11.3)"), locked);
  assert.deepEqual([...updates.updates], [["digest@0.10.7", "0.10.8"]]);
  assert.equal(cargoUpdates(updateOutput(" Unchanged digest v0.10.7 (available: v0.11.3)", 0), locked).updates.size, 0);
  assert.equal(cargoUpdates(updateOutput(" Removing digest v0.10.7", 0), locked).updates.size, 0);
  assert.equal(cargoUpdates(updateOutput(" Removing digest v0.10.7\n Adding digest v0.12.0"), locked).updates.size, 0);
  assert.deepEqual([...cargoUpdates(updateOutput(" Updating digest v0.10.7 -> v0.10.8\n Updating digest v0.11.3 -> v0.11.4", 2), locked).updates],
    [["digest@0.10.7", "0.10.8"], ["digest@0.11.3", "0.11.4"]]);
  assert.throws(() => cargoUpdates(updateOutput(" Downgrading digest v0.10.7 -> v0.10.6"), locked), errorCode("CARGO_RESOLUTION_DOWNGRADE"));
  for (const output of [
    { stdout: "", stderr: "" }, updateOutput(" Updating digest v0.10.7 -> INVALID"),
    updateOutput(" Updating digest v0.10.7 -> v0.10.8", 0), updateOutput("", 1),
    updateOutput(" Updating digest v0.10.7 -> v0.10.8\n Updating digest v0.10.7 -> v0.10.9", 2),
  ]) assert.throws(() => cargoUpdates(output, locked), errorCode("INVALID_CARGO_UPDATE_OUTPUT"));
  const mixed = [...locked, { name: "digest", version: "0.10.7", source: `git+https://github.com/example/digest#${"a".repeat(40)}` }];
  const result = cargoUpdates(updateOutput("Updating digest v0.10.7 -> v0.10.8\nUpdating digest v0.10.7 (https://github.com/example/digest#aaaaaaaa) -> #bbbbbbbb", 2), mixed);
  assert.equal(result.updates.get("digest@0.10.7"), "0.10.8");
});

function graphFixture() {
  const root = pkg("root", "1.0.0", null);
  const runtime = pkg("runtime");
  const test = pkg("testing");
  const target = pkg("target");
  const shared = pkg("shared");
  const inactive = pkg("inactive");
  const metadata = { packages: [root, runtime, test, target, shared, inactive], workspace_members: [root.id],
    resolve: { nodes: [root, runtime, test, target, shared].map(({ id }) => ({ id, deps: [] })) } };
  const edge = (from, to, kind = null, target = null, rename = null) => {
    from.dependencies.push({ name: to.name, req: "^1.0", source: to.source, rename, kind, target });
    metadata.resolve.nodes.find(({ id }) => id === from.id).deps.push({ name: rename ?? to.name, pkg: to.id, dep_kinds: [{ kind, target }] });
  };
  edge(root, runtime); edge(root, test, "dev"); edge(root, target, null, "cfg(windows)");
  edge(runtime, shared); edge(test, shared, "build");
  return { metadata, root, runtime, test, target, shared, inactive, edge };
}

test("lockfile and ownership checks reject contradictory dependency inventories", () => {
  const { metadata, runtime, test: testing, target } = graphFixture();
  const [root, ...others] = metadata.resolve.nodes;
  assert.ok(root);
  const check = (/** @type {unknown} */ node) => cargoGraph({
    ...metadata, resolve: { nodes: [node, ...others] },
  }, metadata.packages);
  assert.doesNotThrow(() => check({ ...root, dependencies: [runtime.id, testing.id, target.id] }));
  assert.throws(() => check({ ...root, dependencies: [runtime.id] }), errorCode("INVALID_CARGO_METADATA"));
  const malformed = { name: runtime.name, pkg: runtime.id, dep_kinds: [{ kind: null, target: null }, null] };
  assert.throws(() => check({ ...root, deps: [malformed] }), errorCode("INVALID_CARGO_METADATA"));
});

test("graph classification retains parents, dependency kinds and cross-target scope", () => {
  const { metadata } = graphFixture();
  const graph = cargoGraph(metadata, metadata.packages);
  const get = (name) => graph.get(JSON.stringify([name, "1.0.0", registry]));
  assert.equal(get("runtime").scope, "active");
  assert.equal(get("testing").scope, "test-only");
  assert.equal(get("target").scope, "target-specific");
  assert.equal(get("target").parents[0].target, "cfg(windows)");
  assert.equal(get("inactive").scope, "inactive");
  assert.equal(get("shared").scope, "active");
  assert.deepEqual(get("shared").parents.map(({ requirement, kind }) => [requirement, kind]), [["^1.0", "normal"], ["^1.0", "build"]]);
});

test("renamed libraries and patched dependencies use Cargo's resolved identities", () => {
  const { metadata, root, runtime, edge } = graphFixture();
  runtime.source = "git+https://github.com/example/runtime#" + "a".repeat(40);
  runtime.targets = [{ name: "runtime_lib" }];
  root.dependencies[0].source = registry;
  metadata.resolve.nodes[0].deps[0].name = "runtime_lib";
  edge(runtime, root, null, null, "local_root");
  assert.doesNotThrow(() => cargoGraph(metadata, metadata.packages));
  metadata.resolve.nodes[0].deps[0].pkg = "unknown";
  assert.throws(() => cargoGraph(metadata, metadata.packages), errorCode("INVALID_CARGO_METADATA"));
});

test("lockfile TOML includes inactive entries and cannot be confused by embedded package headers", () => {
  const run = dependencyCommand(process.cwd());
  const text = `version = 4\n[[package]]\nname = "digest"\nversion = "0.10.7"\nsource = "${registry}"\n[metadata]\nnote = '''\n[[package]]\nname = "fake"\nversion = "9.0.0"\n'''\n`;
  assert.equal(readCargoLock(text, run).length, 1);
  for (const invalid of [text.replace(registry, "registry+https://example.com/index"), text.replace('version = "0.10.7"', 'version = "bad"')]) {
    assert.throws(() => readCargoLock(invalid, run), (error) => error instanceof DependencyMaintenanceError);
  }
  assert.throws(() => readCargoLock(text, () => ({ stdout: "{}" })), errorCode("INVALID_CARGO_LOCKFILE"));
});

function checkCargoCarets(manifests, exceptions = []) {
  const context = {
    readText: (path) => manifests[path],
    readJson: () => ({ schema: 1, exceptions: [], cargoCaretExceptions: exceptions }),
  };
  const tracked = new Set([...Object.keys(manifests), DEPENDENCY_POLICY]);
  return checkReallyMeCargoCarets(context, tracked, dependencyCommand(process.cwd()), "2026-12-04");
}

test("explicit carets govern real Cargo declarations and resolve tracked workspace aliases", () => {
  const manifests = {
    "Cargo.toml": `[workspace]
members = ["crates/app"]
[workspace.dependencies]
crypto = { package = "reallyme-crypto", version = "^0.5.2" }
\"reallyme-codec\" = '^0.4.7'
[workspace.metadata]
description = '''
[dependencies]
reallyme-example = "=9.9.9"
'''
`,
    "crates/app/Cargo.toml": `[package]
name = "fixture"
version = "1.0.0"
workspace = "../.."
[dependencies]
crypto.workspace = true
reallyme-codec = { workspace = true, default-features = false }
reallyme-ssi = "0.8.2"
third-party = "=1.0.0"
[target.'cfg(target_arch = "wasm32")'.dev-dependencies.status]
package = "reallyme-credential-status"
version = "=0.8.2"
`,
    "fuzz/Cargo.toml": `[dependencies]
reallyme-tool = { path = "../tools/local", version = "^0.1.0" }
[build-dependencies]
reallyme-crypto = { version = "^0.5.2, <0.5.5" }
renamed = { package = "reallyme-openid4vp", path = ".." }
`,
  };
  const { violations } = checkCargoCarets(manifests);
  assert.deepEqual(violations.map(({ dependency, package: name, table, requirement }) => [dependency, name, table, requirement]), [
    ["reallyme-ssi", "reallyme-ssi", ["dependencies"], "0.8.2"],
    ["third-party", "third-party", ["dependencies"], "=1.0.0"],
    ["status", "reallyme-credential-status", ["target", 'cfg(target_arch = "wasm32")', "dev-dependencies"], "=0.8.2"],
    ["reallyme-crypto", "reallyme-crypto", ["build-dependencies"], "^0.5.2, <0.5.5"],
    ["renamed", "reallyme-openid4vp", ["build-dependencies"], null],
  ]);
  for (const broken of [
    manifests["crates/app/Cargo.toml"].replace('workspace = "../.."', 'workspace = "../../.."'),
    manifests["crates/app/Cargo.toml"].replace("crypto.workspace = true", 'crypto = { workspace = true, version = "^0.5.2" }'),
  ]) {
    assert.throws(() => checkCargoCarets({ ...manifests, "crates/app/Cargo.toml": broken }),
      errorCode("UNRESOLVED_CARGO_WORKSPACE_DEPENDENCY"));
  }
});

test("Buffa requires the shared runtime range in inherited, aliased and standalone declarations", () => {
  const path = "tools/Cargo.toml";
  const manifest = version => ({
    "Cargo.toml": '[workspace]\nmembers = ["client"]\n[workspace.dependencies]\nreallyme-buffa = "' + version + '"',
    "client/Cargo.toml": '[package]\nname = "client"\n[dependencies]\nreallyme-buffa.workspace = true',
    [path]: '[build-dependencies]\nwire = { package = "reallyme-buffa", version = "' + version + '" }',
  });
  assert.deepEqual(checkCargoCarets(manifest("^0.1.7")).violations, []);
  const mixed = { ...manifest("^0.1.8"), [path]: manifest("^0.1.7")[path] };
  assert.deepEqual(checkCargoCarets(mixed).violations, []);
  for (const version of ["^0.1.3", "^0.1.5", "^0.1.6", "^0.1", "0.1.6", "=0.1.6", "^0.2.0",
    "0.1.7", "=0.1.7", "^0.1.7-rc.1", "^0.1.7+local", "^0.1.7, <0.2", "^0.1.07"]) {
    const result = checkCargoCarets(manifest(version));
    assert.deepEqual(result.violations.map(v => v.path).sort(), ["Cargo.toml", path]);
    assert.ok(result.violations.every(v => v.required === "^0.1.7"));
  }
  const exception = {
    path, table: ["build-dependencies"], dependency: "wire", package: "reallyme-buffa", requirement: "=0.1.3",
    reason: "A legacy tool still requests an obsolete runtime version.", expires: "2026-12-05",
  };
  const result = checkCargoCarets({ [path]: manifest("=0.1.3")[path] }, [exception]);
  assert.equal(result.violations.length, 1);
  assert.deepEqual(result.accepted, []);
});

test("an up-to-date direct runtime cannot mask a stale transitive or fuzz lock", () => {
  const entry = version => '[[package]]\nname = "reallyme-buffa"\nversion = "' + version + '"\n';
  const files = {
    "Cargo.toml": '[dependencies]\nreallyme-buffa = "^0.1.7"',
    "Cargo.lock": "version = 4\n" + entry("0.1.7") + entry("0.1.6"),
    "fuzz/Cargo.lock": "version = 4\n" + entry("0.1.3"),
    "tools/Cargo.lock": "version = 4\n" + entry("0.1.8"),
  };
  const { violations } = checkCargoCarets(files);
  assert.deepEqual(violations.map(v => [v.path, v.locked]), [["Cargo.lock", "0.1.6"], ["fuzz/Cargo.lock", "0.1.3"]]);
  assert.ok(violations.every(v => v.required === "^0.1.7"));
  assert.throws(() => checkCargoCarets({ "Cargo.lock": "package = [1]" }), errorCode("INVALID_CARGO_LOCKFILE"));
  for (const version of ["0.1.7-rc.1", "0.1.7+other", "0.2.0"]) {
    assert.equal(checkCargoCarets({ "Cargo.lock": entry(version) }).violations.length, 1);
  }
});

test("caret exceptions are exact, explicit, and expire", () => {
  const path = "tools/Cargo.toml";
  const manifests = { [path]: '[build-dependencies]\nhelper = { package = "reallyme-helper", version = "=0.1.3" }\n' };
  const exception = {
    path, table: ["build-dependencies"], dependency: "helper", package: "reallyme-helper", requirement: "=0.1.3",
    reason: "The build couples this runtime to the reviewed generator release.", expires: "2026-12-05",
  };
  assert.deepEqual(checkCargoCarets(manifests, [exception]), { violations: [], accepted: [exception] });
  for (const change of [
    { requirement: "=0.1.4" }, { dependency: "other" }, { table: ["dependencies"] }, { package: "reallyme-other" },
  ]) {
    assert.equal(checkCargoCarets(manifests, [{ ...exception, ...change }]).violations.length, 1);
  }
  assert.throws(() => checkCargoCarets(manifests, [exception, exception]), errorCode("DUPLICATE_CARGO_CARET_EXCEPTION"));
  assert.throws(() => checkCargoCarets(manifests, [{ ...exception, expires: "2026-12-03" }]), errorCode("EXPIRED_CARGO_CARET_EXCEPTION"));
  assert.throws(() => checkCargoCarets(manifests, [{ ...exception, reason: "empty" }]), errorCode("INVALID_CARGO_CARET_EXCEPTION"));
  assert.throws(() => checkCargoCarets({ [path]: manifests[path].replace("=0.1.3", "^0.1.3") }, [exception]),
    errorCode("UNUSED_CARGO_CARET_EXCEPTION"));
});

test("outdated workspace JSON streams are validated without using their deduplicated rows as resolver evidence", () => {
  const row = { name: "digest", project: "0.10.7", compat: "---", latest: "0.11.3", kind: "Normal", platform: null };
  const first = JSON.stringify({ crate_name: "first", dependencies: [row] });
  const second = JSON.stringify({ crate_name: "second", dependencies: [], workspace_dependencies: [row] });
  assert.doesNotThrow(() => readCargoOutdated({ stdout: `${first}\n${second}\n` }, new Set(["first", "second"])));
  for (const stdout of ["{}", first, `${first}\n${first}`, `${first}\nINVALID`, first.replace('"Normal"', '"Other"')]) {
    assert.throws(() => readCargoOutdated({ stdout }, new Set(["first", "second"])), errorCode("INVALID_CARGO_OUTDATED_OUTPUT"));
  }
});

test("constrained and lockfile-only versions need no hold, while feasible updates use the resolver target", () => {
  const dependency = { kind: "crate", path: "Cargo.lock", name: "digest", current: "0.10.7", scope: "active", parents: [] };
  const latest = new Map([["crate:digest", { version: "0.11.3" }]]);
  assert.deepEqual(reviewDependencyVersions([dependency], latest, []).updates, []);
  const report = reviewDependencyVersions([{ ...dependency, resolvable: "0.10.8" }], latest, []);
  assert.equal(report.updates[0].latest, "0.10.8");
  assert.equal(report.updates[0].registryLatest, "0.11.3");
  for (const scope of ["inactive", "lockfile-only"]) {
    assert.equal(reviewDependencyVersions([{ ...dependency, scope, resolvable: "0.10.8" }], latest, []).updates.length, 0);
    assert.throws(() => reviewDependencyVersions([{ ...dependency, scope }],
      new Map([["crate:digest", { version: "0.11.3", yanked: ["0.10.7"] }]]), []), errorCode("YANKED_CARGO_DEPENDENCY"));
    assert.equal(reviewDependencyVersions([{ ...dependency, scope, current: "0.12.0-rc.1" }], latest, []).updates[0].classification, "prerelease-review");
  }
  assert.equal(classifyCargoDependency({ kind: "requirement", current: "^1.0", scope: "active" }, "1.9.0").blocking, false);
  assert.throws(() => classifyCargoDependency({ ...dependency, resolvable: "0.11.0-rc.1" }, "0.11.3"), errorCode("UNREVIEWED_CARGO_RESOLUTION_PRERELEASE"));
});

test("real Cargo metadata preserves dev, target and renamed library edges without a build", (t) => {
  const root = mkdtempSync(join(tmpdir(), "reallyme-cargo-graph-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["app", "normal", "testing", "target"]) {
    mkdirSync(join(root, name, "src"), { recursive: true });
    writeFileSync(join(root, name, "src/lib.rs"), "");
    writeFileSync(join(root, name, "Cargo.toml"), `[package]\nname = "${name}"\nversion = "1.0.0"\nedition = "2021"\n` +
      (name === "normal" ? '[lib]\nname = "custom_library"\n' : ""));
  }
  writeFileSync(join(root, "Cargo.toml"), '[workspace]\nresolver = "3"\nmembers = ["app"]\nexclude = ["normal", "testing", "target"]\n');
  writeFileSync(join(root, "app/Cargo.toml"), readFileSync(join(root, "app/Cargo.toml"), "utf8") +
    '[dependencies]\nnormal = { path = "../normal" }\n[dev-dependencies]\ntesting = { path = "../testing" }\n' +
    '[target.\'cfg(windows)\'.dependencies]\ntarget = { path = "../target" }\n');
  const run = dependencyCommand(root);
  run("cargo", ["generate-lockfile", "--offline"]);
  const metadata = JSON.parse(run("cargo", ["metadata", "--all-features", "--locked", "--offline", "--format-version", "1"]).stdout);
  const before = readFileSync(join(root, "Cargo.lock"), "utf8");
  const lock = readCargoLock(before, run);
  const graph = cargoGraph(metadata, lock);
  assert.equal(graph.get(JSON.stringify(["normal", "1.0.0", null])).scope, "active");
  assert.equal(graph.get(JSON.stringify(["testing", "1.0.0", null])).scope, "test-only");
  assert.equal(graph.get(JSON.stringify(["target", "1.0.0", null])).scope, "target-specific");
  assert.equal(cargoUpdates(run("cargo", ["update", "--offline", "--dry-run", "--verbose", "--color", "never"]), lock).updates.size, 0);
  assert.equal(readFileSync(join(root, "Cargo.lock"), "utf8"), before);
});
