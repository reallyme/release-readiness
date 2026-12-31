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

test("standalone Wasm support authenticates the runtime and each affected package together", () => {
  const lock = "13553ccbaa8a1941228072bcae5d246b8c7ca914914e359be3dd8ea80b59a65b";
  const runtime = "6449cfbd5ff3720e5f8043d399d88c003c76da0860f2e85cd8b63618b3f17fc3";
  const approved = new Map([
    ["dispatch", "3c4b02df98444ea413c81f37abd53014dc531abaab74c8a548882e3c0b2b1379"],
    ["provider", "fdafff57855e036bf8889651b2b28a07c463052873c4f50f9dfacbbc02096606"],
    ["mdoc", "c8933b0b3def4dcc40829000f215cfa5f41270059d7644c43a57937a8b776e0e"],
    ["openid4vp-product", "bf45fea089af5cbf79929db6985ccfabeb4516bca2981a15c5785427904b2412"],
    ["oidf-wallet-harness", "a5192df2499e6bdc37e3571a343a8cc3599b8ec929d24d28ae8e9ae6d7f6b662"],
  ]);
  const digest = name => approved.get(name);
  assert.equal(reviewedRuntime(lock, runtime, digest), true);
  assert.equal(reviewedRuntime(lock, runtime), false);
  assert.equal(reviewedRuntime(lock.slice(1), runtime, digest), false);
  assert.equal(reviewedRuntime(lock, runtime.slice(1), digest), false);
  const updated = new Map(approved);
  updated.set("openid4vp-product", "501512245cd0901ff70eb7127b6060d2fa532389d35cb7a3bdead2a146376a40");
  updated.set("oidf-wallet-harness", "02e6e5e5a84ec71694c466bb28f2368caa4123cf3213fb6cb28ee3e88edda010");
  assert.equal(reviewedRuntime(lock, runtime, key => updated.get(key)), true);
  for (const name of ["openid4vp-product", "oidf-wallet-harness"]) {
    assert.equal(reviewedRuntime(lock, runtime, key => key === name ? digest(key) : updated.get(key)), false);
    assert.equal(reviewedRuntime(lock, runtime, key => key === name ? undefined : updated.get(key)), false);
  }
  const guarded = new Map(approved);
  guarded.set("oidf-wallet-harness", updated.get("oidf-wallet-harness"));
  guarded.set("crates/dispatch/src/lib.rs", "28d07da5a6f598b09ffe49be1238bdf4e60a4c4a1dfe0f138c175799df51d56b");
  guarded.set("crates/dispatch/src/dispatch_exports.rs", "67b58a7c056ced4959101ca812e404744f591b9dd9919352c648edfd0fc9c257");
  assert.equal(reviewedRuntime(lock, runtime, key => guarded.get(key)), true);
  const client = new Map(guarded);
  const revised = "969ad80f037a94ce8e255eee829a36f6184dd7b414e110d8939a7ee87f4d83ac";
  client.set("client", "cb6cabac23ee9cc8040883a6457f599bce9494a3492b1ebf7e66b9b44a21879c");
  assert.ok(reviewedRuntime(revised, runtime, key => client.get(key)));
  assert.ok(!reviewedRuntime(lock, runtime, key => client.get(key)));
  for (const older of [guarded, approved, updated]) {
    assert.ok(!reviewedRuntime(revised, runtime, key => older.get(key)));
    assert.ok(!reviewedRuntime(revised, runtime, key => key === "client" ? client.get(key) :
      key === "oidf-wallet-harness" ? approved.get(key) : older.get(key)));
  }
  for (const name of client.keys()) {
    for (const changed of [undefined, "0".repeat(64)]) {
      assert.ok(!reviewedRuntime(revised, runtime, key => key === name ? changed : client.get(key)));
    }
  }
  for (const name of guarded.keys()) {
    for (const changed of [undefined, "0".repeat(64)]) {
      assert.equal(reviewedRuntime(lock, runtime, key => key === name ? changed : guarded.get(key)), false);
    }
  }
  for (const name of approved.keys()) {
    for (const altered of [undefined, "", "0".repeat(64), ...approved.values()]) {
      if (digest(name) === altered) continue;
      assert.equal(reviewedRuntime(lock, runtime, key => key === name ? altered : digest(key)), false);
    }
  }
});

test("optional providers cannot mix dependency lanes, export bodies or client locks", () => {
  const lock = "018162b17b92ab61e9004fb09b61aae0d1d8d3b2ed1b699e5958b0d961b6ae7f";
  const runtime = "320a39576aacb2ca8c92f8fd5749e283ed40a7bc898196237a92a1789a4c6722";
  const members = new Map([
    ["client", "cb6cabac23ee9cc8040883a6457f599bce9494a3492b1ebf7e66b9b44a21879c"],
    ["dispatch", "d9799b62eb8070adc28aa1b7ea4845e3fd6972fdd816fe4aae7ce485a65c0688"],
    ["provider", "44693dac93e671c92ef2d7b169a5975d553afd29ac47df14825ddbd8a8bb968c"],
    ["mdoc", "c8933b0b3def4dcc40829000f215cfa5f41270059d7644c43a57937a8b776e0e"],
    ["openid4vp-product", "bf45fea089af5cbf79929db6985ccfabeb4516bca2981a15c5785427904b2412"],
    ["oidf-wallet-harness", "02e6e5e5a84ec71694c466bb28f2368caa4123cf3213fb6cb28ee3e88edda010"],
    ["crates/provider/src/lib.rs", "371dbd21a247b6f30361af7b32fb616188513dffde60657c9a61e68a16d8374c"],
    ["crates/provider/src/provider_exports.rs", "d3795e0d84a7f1d269982dcf6b6788f01e232a30a2e6332046da817da5f8825e"],
    ["crates/dispatch/src/lib.rs", "28d07da5a6f598b09ffe49be1238bdf4e60a4c4a1dfe0f138c175799df51d56b"],
    ["crates/dispatch/src/dispatch_exports.rs", "67b58a7c056ced4959101ca812e404744f591b9dd9919352c648edfd0fc9c257"],
  ]);
  const read = key => members.get(key);
  assert.ok(reviewedRuntime(lock, runtime, read));
  assert.ok(!reviewedRuntime(lock, runtime));
  assert.ok(!reviewedRuntime("969ad80f037a94ce8e255eee829a36f6184dd7b414e110d8939a7ee87f4d83ac", runtime, read));
  assert.ok(!reviewedRuntime(lock, "6449cfbd5ff3720e5f8043d399d88c003c76da0860f2e85cd8b63618b3f17fc3", read));
  for (const path of members.keys()) {
    for (const changed of [undefined, "0".repeat(64)])
      assert.ok(!reviewedRuntime(lock, runtime, key => key === path ? changed : read(key)));
  }
});

test("paired routes propagate only down unique explicit sibling paths", () => {
  const step = "src/step.rs", leaf = "src/leaf.rs";
  const first = '#[path="step.rs"] mod step;';
  const second = '#[path="leaf.rs"] mod leaf;';
  const modules = { [common]: first, [step]: second, [leaf]: "pub struct Value;" };
  const graph = moduleRoutes(host, wasm, modules);
  const unresolved = ambiguousSites(graph, lib, complete);
  for (const path of [common, step, leaf]) {
    assert.ok(graph.shared.has(path) && graph.reachable.has(path) && !graph.tests.has(path));
    assert.ok(!unresolved.has(path));
    for (const failure of [{ paired: false }, { sites: null }, { reason: "incomplete" }]) {
      assert.ok(ambiguousSites(graph, lib, { ...complete, ...failure }).has(path));
    }
  }
  for (const mutation of [
    { [common]: first + ' #[cfg(test)] #[path="step.rs"] mod again;' },
    { [common]: 'include!("step.rs");' },
    { [common]: "mod inline { #[path=\"../../step.rs\"] mod step; }" },
    { [step]: second + ' #[path="step.rs"] mod again;' },
    { [leaf]: ' #[path="step.rs"] mod cycle;' },
    { "src/browser.rs": branch + first },
    { "src/native.rs": branch + ' #[path="shared.rs"] mod another;' },
  ]) {
    const changed = moduleRoutes(host, wasm, { ...modules, ...mutation });
    assert.ok(changed.shared.has(leaf), JSON.stringify(mutation));
    assert.ok(ambiguousSites(changed, lib, complete).has(leaf), JSON.stringify(mutation));
  }
  assert.ok(ambiguousSites(moduleRoutes(host, host, modules), lib, complete).has(leaf));
  assert.ok(ambiguousSites({ ...graph, unverified: { file: step, line: 1 } }, lib, complete).has(leaf));
});
