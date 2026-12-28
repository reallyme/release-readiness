// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/** @typedef {Record<string,unknown>} Entry */

/** @param {unknown} value @returns {value is Entry} */
function record(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const backend = "zk/crates/backend-bb";
const revision = "275d3ab1a5c916c6ea73e8d6b943f685f574500c";
const noir = "git+https://github.com/noir-lang/noir?rev=" + revision;

// The manifest and caller are insufficient. A path patch can change which
// code runs inside rustc or a build script without changing its source.
// Walk the build edges at the script root, then all non-dev dependencies.
// Preserve aliases, targets and resolved features, including build-only ones.
/** @param {Entry} graph @param {string} base @param {string} root @param {boolean} script */
export function executableGraph(graph, base, root, script) {
  if (!record(graph.resolve) || !Array.isArray(graph.resolve.nodes)) return;
  /** @type {Map<string,Entry>} */
  const nodes = new Map();
  for (const node of graph.resolve.nodes) {
    if (!record(node) || typeof node.id !== "string" || nodes.has(node.id)) return;
    nodes.set(node.id, node);
  }
  const prefix = "path+" + pathToFileURL(base).href + "/";
  /** @param {string} id */
  const normalize = id => id.startsWith(prefix) ? "path:" + id.slice(prefix.length) : id;
  const queue = new Set([root]);
  const rows = [];
  for (const id of queue) {
    const node = nodes.get(id);
    if (!node || !Array.isArray(node.deps) || !Array.isArray(node.dependencies) || !Array.isArray(node.features) ||
        !node.features.every((/** @type {unknown} */ f) => typeof f === "string")) return;
    const edges = dependencyEdges(node.deps, script && id === root, normalize, queue);
    if (!edges) return;
    // Package verification walks Cargo's ID list, while the fingerprint uses
    // named edges. Neither view can omit a package present in the other.
    const packages = new Set(node.deps.map(dep => dep.pkg));
    if (packages.size !== node.dependencies.length || !node.dependencies.every(id => packages.delete(id))) return;
    rows.push(JSON.stringify([normalize(id), [...node.features].sort(), edges.sort()]));
  }
  return createHash("sha256").update(JSON.stringify(rows.sort())).digest("hex");
}

/** @param {unknown[]} deps @param {boolean} buildOnly @param {(id:string)=>string} normalize
 * @param {Set<string>} queue */
function dependencyEdges(deps, buildOnly, normalize, queue) {
  const edges = [];
  for (const dep of deps) {
    if (!record(dep) || typeof dep.pkg !== "string" || typeof dep.name !== "string" ||
        !Array.isArray(dep.dep_kinds) || !dep.dep_kinds.length) return;
    for (const use of dep.dep_kinds) {
      if (!record(use) || !(use.target === null || typeof use.target === "string") ||
          !(use.kind === null || use.kind === "dev" || use.kind === "build")) return;
      if (use.kind === "dev" || buildOnly && use.kind !== "build") continue;
      edges.push(JSON.stringify([dep.name, normalize(dep.pkg), use.kind, use.target]));
      queue.add(dep.pkg);
    }
  }
  return edges;
}

/** @param {string} file @param {string} digest */
function exact(file, digest) {
  return realpathSync(file) === file && createHash("sha256").update(readFileSync(file)).digest("hex") === digest;
}

// Called only after authenticating the complete sibling set, workspace
// configuration and operator lock. Git cache verification is independent.
/** @param {Entry} graph @param {string} base @param {Entry} pkg @param {Entry} target */
export function identityExecutable(graph, base, pkg, target) {
  if (typeof pkg.manifest_path !== "string" || typeof pkg.id !== "string" ||
      !Array.isArray(target.kind) || target.kind.length !== 1 ||
      !Array.isArray(target.crate_types) || target.crate_types.length !== 1) return false;
  const dir = dirname(pkg.manifest_path);
  if (target.kind[0] === "custom-build") {
    if (!builderTarget(base, pkg, target)) return false;
    return executableGraph(graph, base, pkg.id, true) === "29f6772f6ee5b457a6a3e75011e598448691fa1aff516010b20fc1fe6bc74e31" &&
      exact(pkg.manifest_path, "7f4ea3953a2e95744297654c9060aeab5587ed20baf0a3b577a11d417e020fdd") &&
      exact(join(dir, "build.rs"), "b227683045fb4fa2888452e7c92655b1dab96fb9a204f41f470b9208d9d256df") &&
      exact(join(dir, "toolchain-lock.json"), "c6ee02b8a072268c7b049930d6fc47e5c80bc861c4d2a5b79e95f73d808fba11");
  }
  if (!macroTarget(pkg, target, dir)) return false;
  return executableGraph(graph, base, pkg.id, false) === "9c2a19c67db0d2c2c4a38a68304870754bd8250508d224aac8bdec574b6a3bc2" &&
    exact(pkg.manifest_path, "d0b764becc6b0dd1ee2f4de24394350619c8140998dbc7e6f56772dee17c484e") &&
    exact(join(dir, "src/lib.rs"), "b700aab9a6271cd344a2b448f197aea2e1cbe9468f5a226891278400aa6485fa");
}

/** @param {string} base @param {Entry} pkg @param {Entry} target */
function builderTarget(base, pkg, target) {
  return pkg.name === "reallyme-zk-backend-bb" && pkg.version === "0.4.3" && pkg.source === null &&
    pkg.manifest_path === join(base, backend, "Cargo.toml") && target.src_path === join(base, backend, "build.rs") &&
    Array.isArray(target.crate_types) && target.crate_types[0] === "bin" &&
    target.name === "build-script-build" && target.edition === "2021";
}

/** @param {Entry} pkg @param {Entry} target @param {string} dir */
function macroTarget(pkg, target, dir) {
  return Array.isArray(target.kind) && target.kind[0] === "proc-macro" &&
    Array.isArray(target.crate_types) && target.crate_types[0] === "proc-macro" &&
    pkg.source === noir + "#" + revision && pkg.name === "msgpack_tagged_derive" && pkg.version === "1.0.0" &&
    target.name === pkg.name && target.edition === "2024" && target.src_path === join(dir, "src/lib.rs") &&
    typeof pkg.manifest_path === "string" && pkg.manifest_path.endsWith("/275d3ab/acvm-repo/msgpack_tagged_derive/Cargo.toml");
}

// Only the final linkable archives in the reviewed catalog are eligible.
// The build script independently selects and checks the actual Rust target.
const library = "libbb-external.a";
const archives = new Map([
  [77959864, "ac562b913f9e7f94ea7b28fd5b79958e5f00b40c2f0c9254ec3d19689573af7f"],
  [119520984, "cbdf71072fae76590c3d8b2ed705733307545739a2254f7e3380b60579ebf067"],
  [139581090, "bae67bfc20558313be49f1e1be89c8105991d17ca5a14507b0c0cda263a46c31"],
]);

// Do not forward a host path to the compiler. Copy the verified bytes
// once into the isolated tree, even when several crates need the backend.
/** @param {string} base @param {string} source */
export function stageArchive(base, source) {
  if (!source || realpathSync(source) !== source) return;
  const file = join(source, library);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    const digest = archives.get(info.size);
    if (!info.isFile() || !digest) return;
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) return;
      offset += count;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null) ||
        createHash("sha256").update(bytes).digest("hex") !== digest) return;
    const destination = join(base, "linkable");
    mkdirSync(destination);
    writeFileSync(join(destination, library), bytes, { flag: "wx", mode: 0o400 });
    return destination;
  } finally {
    closeSync(fd);
  }
}

// These four crates each build without the facade. Their Wasm entropy
// edges must move together with the lock, including the optional OpenID
// integration in mdoc, which needs both versions of getrandom.
export const standaloneLock = "13553ccbaa8a1941228072bcae5d246b8c7ca914914e359be3dd8ea80b59a65b";
// The client now depends directly on the existing SSI message reader.
// Its own manifest, dispatch guards and the workspace lock move together.
export const clientLock = "969ad80f037a94ce8e255eee829a36f6184dd7b414e110d8939a7ee87f4d83ac";
export const optionalLock = "018162b17b92ab61e9004fb09b61aae0d1d8d3b2ed1b699e5958b0d961b6ae7f";
export const clientManifest = "cb6cabac23ee9cc8040883a6457f599bce9494a3492b1ebf7e66b9b44a21879c";
const standaloneLocks = new Set([standaloneLock, clientLock, optionalLock]);
// Resolve the DID and Trust implementation dependencies only in the
// selected provider lanes. Verify the complete guarded source, including
// the moved exports, before recognizing any no-provider diagnostics.
const optionalMembers = new Map([
  ["dispatch", "d9799b62eb8070adc28aa1b7ea4845e3fd6972fdd816fe4aae7ce485a65c0688"],
  ["provider", "44693dac93e671c92ef2d7b169a5975d553afd29ac47df14825ddbd8a8bb968c"],
  ["mdoc", "c8933b0b3def4dcc40829000f215cfa5f41270059d7644c43a57937a8b776e0e"],
  ["crates/provider/src/lib.rs", "371dbd21a247b6f30361af7b32fb616188513dffde60657c9a61e68a16d8374c"],
  ["crates/provider/src/provider_exports.rs", "d3795e0d84a7f1d269982dcf6b6788f01e232a30a2e6332046da817da5f8825e"],
]);
const standaloneMembers = new Map([
  ["dispatch", "3c4b02df98444ea413c81f37abd53014dc531abaab74c8a548882e3c0b2b1379"],
  ["provider", "fdafff57855e036bf8889651b2b28a07c463052873c4f50f9dfacbbc02096606"],
  ["mdoc", "c8933b0b3def4dcc40829000f215cfa5f41270059d7644c43a57937a8b776e0e"],
]);

// Both revisions resolve the same crate versions. Keep the target selectors
// paired so a provider refusal cannot migrate to a different manifest.
const originalProduct = "bf45fea089af5cbf79929db6985ccfabeb4516bca2981a15c5785427904b2412";
const nativeHarness = "02e6e5e5a84ec71694c466bb28f2368caa4123cf3213fb6cb28ee3e88edda010";
export const forwardedProduct = "501512245cd0901ff70eb7127b6060d2fa532389d35cb7a3bdead2a146376a40";
const productHarnesses = new Map([
  [originalProduct,
    "a5192df2499e6bdc37e3571a343a8cc3599b8ec929d24d28ae8e9ae6d7f6b662"],
  [forwardedProduct, nativeHarness],
]);

// The local failure is authoritative only with the complementary cfg
// around the complete original dispatch surface, including its exports.
/** @param {(path:string)=>string|undefined} hash */
export function dispatchSource(hash) {
  return hash("crates/dispatch/src/lib.rs") === "28d07da5a6f598b09ffe49be1238bdf4e60a4c4a1dfe0f138c175799df51d56b" &&
    hash("crates/dispatch/src/dispatch_exports.rs") === "67b58a7c056ced4959101ca812e404744f591b9dd9919352c648edfd0fc9c257";
}

/** @param {Pick<import("./rust-targets.mjs").Sources, "trackedFiles" | "readText">} sources */
export function guardedProduct(sources) {
  const digest = memberDigest(sources);
  return digest("openid4vp-product") === originalProduct && digest("oidf-wallet-harness") === nativeHarness &&
    dispatchSource(digest);
}

/** @param {Pick<import("./rust-targets.mjs").Sources, "trackedFiles" | "readText">} sources */
function memberDigest(sources) {
  /** @param {string} name */
  return name => {
    const parent = name === "oidf-wallet-harness" ? "conformance" : "crates";
    const path = name.endsWith(".rs") ? name : parent + "/" + name + "/Cargo.toml";
    if (sources.trackedFiles.has(path)) return createHash("sha256").update(sources.readText(path)).digest("hex");
  };
}

// Earlier lockfiles do not include all the Wasm entropy edges. Do not
// transfer the reviewed target selection to a different dependency graph.
/** @param {import("./rust-targets.mjs").Sources} sources */
export function standaloneBackends(sources) {
  if (!sources.trackedFiles.has("Cargo.lock")) return false;
  const lock = createHash("sha256").update(sources.readText("Cargo.lock")).digest("hex");
  const digest = memberDigest(sources);
  return standaloneLocks.has(lock) && reviewedRuntime(lock, digest("runtime") ?? "", digest);
}

/** @param {import("./rust-targets.mjs").Sources} sources @param {string} name @param {string|undefined} previous */
export function providerManifest(sources, name, previous) {
  if (!sources.trackedFiles.has("Cargo.lock")) return;
  const lock = createHash("sha256").update(sources.readText("Cargo.lock")).digest("hex");
  const digest = memberDigest(sources);
  if (!reviewedRuntime(lock, digest("runtime") ?? "", digest)) return;
  if (standaloneLocks.has(lock) && name === "openid4vp-product") return digest(name);
  if (standaloneLocks.has(lock) && standaloneMembers.has(name)) {
    return (lock === optionalLock ? optionalMembers : standaloneMembers).get(name);
  }
  return previous;
}

// The additional dependency selects the workspace JS entropy backend only
// on wasm32-unknown-unknown. Do not combine either lock with the other
// manifest, even though their feature definitions are identical.
export const runtimeManifests = Object.freeze({
  optional: "320a39576aacb2ca8c92f8fd5749e283ed40a7bc898196237a92a1789a4c6722",
  original: "f8439a0743e2fdbdd280086ee3c885b6daa4e0216569f168ce7d09b5ca2d4f20",
  wasmEntropy: "6449cfbd5ff3720e5f8043d399d88c003c76da0860f2e85cd8b63618b3f17fc3",
});

/** @param {string} lock @param {string} manifest @param {(name:string)=>string|undefined} [digest] */
export function reviewedRuntime(lock, manifest, digest) {
  if (lock === "5c7418e45d05615c9b7e0569e59769cc3c18c1698e5a62124229d19ae30b4bd4") {
    return manifest === runtimeManifests.original;
  }
  if (lock === optionalLock) return manifest === runtimeManifests.optional && !!digest && optionalProviders(digest);
  if (standaloneLocks.has(lock)) {
    if (!digest || manifest !== runtimeManifests.wasmEntropy) return false;
    for (const [name, expected] of standaloneMembers) if (digest(name) !== expected) return false;
    const product = digest("openid4vp-product");
    const guarded = product === originalProduct && digest("oidf-wallet-harness") === nativeHarness;
    if (lock === clientLock) return guarded && digest("client") === clientManifest && dispatchSource(digest);
    if (digest("client") === clientManifest) return false;
    if (guarded) return dispatchSource(digest);
    const harness = productHarnesses.get(product ?? "");
    return harness !== undefined && digest("oidf-wallet-harness") === harness;
  }
  return lock === "32f5d52c8526a06be57e0c1d5204ddbd9ade41b746ca01ac908a27587abd3ff5" &&
    manifest === runtimeManifests.wasmEntropy;
}

/** @param {(name:string)=>string|undefined} digest */
function optionalProviders(digest) {
  if (digest("client") !== clientManifest) return false;
  for (const [name, expected] of optionalMembers) if (digest(name) !== expected) return false;
  return digest("openid4vp-product") === originalProduct && digest("oidf-wallet-harness") === nativeHarness &&
    dispatchSource(digest);
}

// Authorize exactly the reviewed getrandom backend and path patches. The
// generator and builder checks remain independent, including each nested lock.
/** @param {import("./rust-targets.mjs").Sources} sources
 * @param {(path:string, digest:string, env:NodeJS.ProcessEnv)=>boolean} approvedLock */
export function identityConfig({ trackedFiles, readText }, approvedLock) {
  if (!trackedFiles.has(".cargo/config.toml") || !trackedFiles.has("Cargo.lock") ||
      process.env.RELEASE_READINESS_CI_CARGO_LOCKS === undefined) return;
  const lock = createHash("sha256").update(readText("Cargo.lock")).digest("hex");
  const digest = memberDigest({ trackedFiles, readText });
  if (!approvedLock("Cargo.lock", lock, process.env) || !reviewedRuntime(lock, digest("runtime") ?? "", digest)) return;
  const config = readText(".cargo/config.toml");
  if (createHash("sha256").update(config).digest("hex") ===
      "d8f96a54f5eef3b260ce635a946222828afede75b94975138f4541d0368b060a") return config;
}

// A missing library need not block a portable build. The authenticated
// script requires it when the native feature is active.
export function nativeLibrary() {
  /** @type {string | undefined} */
  let archived;
  /** @param {string} base @param {boolean} required */
  return (base, required) => {
    const source = process.env.REALLYME_BARRETENBERG_LIB_DIR;
    if (!required || !source) return;
    archived ??= stageArchive(base, source);
    return archived ?? null;
  };
}
