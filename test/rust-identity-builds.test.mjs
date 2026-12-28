// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executableGraph, identityExecutable, reviewedRuntime, stageArchive } from "../scripts/rust-identity-builds.mjs";
import { ambiguousSites } from "../scripts/rust-runtime-matrix.mjs";
import { rustSourceGraph } from "../scripts/rust-targets.mjs";

const edge = (pkg, name, kind = null) => ({ name, pkg, dep_kinds: [{ kind, target: null }] });
function closure(base) {
  const host = "path+file://" + base + "/owner#driver@1.0.0";
  const helper = "path+file://" + base + "/lib#helper@1.0.0";
  return { resolve: { nodes: [
    { id: host, features: ["b", "a"], dependencies: [helper], deps: [edge(helper, "runtime"), edge(helper, "helper", "build")] },
    { id: helper, features: [], dependencies: ["dev", "codec"], deps: [edge("codec", "codec"), edge("dev", "dev", "dev")] },
    { id: "codec", features: ["json"], dependencies: [], deps: [] },
    { id: "dev", features: [], dependencies: [], deps: [] },
  ] } };
}

function fingerprint(graph, script = true) {
  return executableGraph(graph, "/work", "path+file:///work/owner#driver@1.0.0", script);
}

test("build graph binds every compile edge and feature independently of registry order and staging location", () => {
  const graph = closure("/work");
  const digest = fingerprint(graph);
  assert.match(digest, /^[a-f0-9]{64}$/u);
  const moved = closure("/tmp/isolated");
  const root = moved.resolve.nodes[0];
  moved.resolve.nodes.reverse();
  root.features.reverse();
  root.deps.reverse();
  assert.equal(executableGraph(moved, "/tmp/isolated", root.id, true), digest);
  for (const change of [
    rows => { rows[0].deps[1].pkg = "codec"; },
    rows => { rows[0].deps[1].name = "other"; },
    rows => { rows[0].deps[1].dep_kinds[0].kind = null; },
    rows => { rows[1].deps[0].dep_kinds[0].target = "cfg(unix)"; },
    rows => { rows[1].deps[1].dep_kinds[0].kind = "build"; },
    rows => { rows[1].deps.push(edge("other", "new")); },
    rows => { rows[1].deps.length = 0; },
    rows => { rows[2].features.push("alternate"); },
  ]) {
    const candidate = structuredClone(graph);
    change(candidate.resolve.nodes);
    assert.notEqual(fingerprint(candidate), digest);
  }
});

test("procedural macros compile ordinary dependencies, unlike a build script's root", () => {
  const graph = closure("/work");
  const script = fingerprint(graph);
  const macro = fingerprint(graph, false);
  assert.notEqual(macro, script);
  graph.resolve.nodes[0].deps[0].pkg = "codec";
  graph.resolve.nodes[0].dependencies.push("codec");
  assert.equal(fingerprint(graph), script);
  assert.notEqual(fingerprint(graph, false), macro);
});

test("missing, malformed, repeated or ambiguous resolution rows fail closed", () => {
  for (const change of [
    rows => rows.push(rows[0]),
    rows => rows[0].dependencies.pop(),
    rows => rows[0].dependencies.push("other"),
    rows => { rows[1].dependencies = ["codec", "codec"]; },
    rows => rows.splice(1, 1),
    rows => { rows[1].features = [false]; },
    rows => { rows[1].deps = null; },
    rows => { rows[0].deps[0].dep_kinds = []; },
    rows => { rows[1].deps[0].dep_kinds = [{ kind: 1, target: null }]; },
    rows => { rows[1].deps[0].dep_kinds = [{ kind: null }]; },
    rows => { rows[0].deps[1].pkg = {}; },
    rows => { rows[0].deps[1].name = undefined; },
  ]) {
    const graph = closure("/work");
    change(graph.resolve.nodes);
    assert.equal(fingerprint(graph), undefined);
  }
  assert.equal(fingerprint({ resolve: null }), undefined);
});

test("an executable name or manifest never authorizes a substitute build or macro", () => {
  const graph = closure("/work");
  const backend = "/work/zk/crates/backend-bb";
  const pkg = { name: "reallyme-zk-backend-bb", id: graph.resolve.nodes[0].id, version: "0.4.3",
    source: null, manifest_path: backend + "/Cargo.toml" };
  const builder = { name: "build-script-build", edition: "2021", kind: ["custom-build"],
    crate_types: ["bin"], src_path: backend + "/build.rs" };
  for (const change of [{}, { kind: ["proc-macro"] }, { kind: ["custom-build", "bin"] },
    { src_path: "/work/identity/build.rs" }, { crate_types: ["bin", "proc-macro"] }]) {
    assert.equal(identityExecutable(graph, "/work", pkg, { ...builder, ...change }), false);
  }
  const derive = "msgpack_tagged_derive";
  const entry = { ...pkg, name: derive, version: "1.0.0", manifest_path: "/work/" + derive + "/Cargo.toml" };
  const target = { name: derive, kind: ["proc-macro"], crate_types: ["proc-macro"], edition: "2024",
    src_path: "/work/" + derive + "/src/lib.rs" };
  for (const source of [null, "git+https://invalid.test/checkout", "registry+local"]) {
    assert.equal(identityExecutable(graph, "/work", { ...entry, source }, target), false);
  }
});

test("native input staging refuses unreviewed lengths, redirected directories and symbolic links", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "archive-review-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = join(root, "input");
  mkdirSync(src);
  const file = join(src, "libbb-external.a");
  writeFileSync(file, "not an archive");
  assert.equal(stageArchive(root, src), undefined);
  symlinkSync(src, join(root, "alias"));
  assert.equal(stageArchive(root, join(root, "alias")), undefined);
  rmSync(file);
  symlinkSync("missing", file);
  assert.throws(() => stageArchive(root, src), { code: "ELOOP" });
  assert.equal(existsSync(join(root, "linkable")), false);
});

const complete = { sites: new Set(), reason: null, paired: true };
const lib = "src/lib.rs";
const common = "src/shared.rs";
const host = '#[cfg(all(not(target_arch = "wasm32"), feature = "local"))]';
const wasm = '#[cfg(all(feature = "browser", target_arch = "wasm32"))]';
const branch = '#[path="shared.rs"] mod session;';
function moduleRoutes(left = host, right = wasm, extra = {}) {
  const sources = new Map(Object.entries({
    [lib]: left + " mod native;\n" + right + " mod browser;",
    "src/native.rs": branch,
    "src/browser.rs": branch,
    [common]: "pub struct Shared;",
    ...extra,
  }));
  return rustSourceGraph({
    trackedFiles: new Set(sources.keys()), readText: file => sources.get(file), cargo: () => new Map(),
  }, assert.fail);
}

test("opposite target routes still need the full compiler intersection and retain production reachability", () => {
  const graph = moduleRoutes();
  assert.ok(graph.shared.has(common));
  for (const incomplete of [{ paired: false }, { paired: undefined }, { reason: "missing" }, { sites: null }]) {
    assert.ok(ambiguousSites(graph, lib, { ...complete, ...incomplete }).has(common));
  }
  assert.ok(!ambiguousSites(graph, lib, complete).has(common));
  assert.ok(graph.shared.has(common));
  assert.ok(graph.reachable.has(common));
  assert.ok(!graph.tests.has(common));
  assert.ok(ambiguousSites(graph, "other/src/lib.rs", complete).has(common));
  assert.ok(ambiguousSites({ ...graph, unverified: { file: lib, line: 1 } }, lib, complete).has(common));
});

test("a shared path cannot inherit an ambiguous, indirect or synthetic target guard", () => {
  for (const candidate of [
    "", host, wasm.replace("all", "any"), wasm.replace("wasm32", "arm"),
    wasm.replace("target_arch", "target_os"), wasm.replace("cfg", "cfg_attr"),
    wasm.replace("all(", "all(any(").replace("))]", ")))]"),
    '#[allow(unused)] ' + wasm, wasm + ' #[allow(unused)]',
  ]) assert.ok(ambiguousSites(moduleRoutes(host, candidate), lib, complete).has(common), candidate);
  for (const mutation of [
    { [lib]: host + " mod native; " + wasm + " mod browser; mod shared;" },
    { "src/native.rs": branch + ' #[path="shared.rs"] mod second;' },
    { "src/native.rs": 'include!("shared.rs");' },
    { "src/browser/mod.rs": "" },
    { [lib]: host + " mod native; macro_rules! modules { () => { " + wasm + " mod browser; } }" },
  ]) assert.ok(ambiguousSites(moduleRoutes(host, wasm, mutation), lib, complete).has(common));
});

test("the JS entropy backend requires the matching reviewed manifest and lock together", () => {
  const original = "5c7418e45d05615c9b7e0569e59769cc3c18c1698e5a62124229d19ae30b4bd4";
  const revised = "32f5d52c8526a06be57e0c1d5204ddbd9ade41b746ca01ac908a27587abd3ff5";
  const oldManifest = "f8439a0743e2fdbdd280086ee3c885b6daa4e0216569f168ce7d09b5ca2d4f20";
  const newManifest = "6449cfbd5ff3720e5f8043d399d88c003c76da0860f2e85cd8b63618b3f17fc3";
  for (const [lock, manifest] of [[original, oldManifest], [revised, newManifest]]) {
    assert.ok(reviewedRuntime(lock, manifest));
    assert.ok(!reviewedRuntime(lock.slice(1), manifest));
    assert.ok(!reviewedRuntime(lock, manifest.slice(1)));
  }
  assert.ok(!reviewedRuntime(revised, oldManifest));
  assert.ok(!reviewedRuntime(original, newManifest));
});
