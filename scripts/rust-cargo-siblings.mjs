// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";
import { clientLock, clientManifest, dispatchSource, optionalLock } from "./rust-identity-builds.mjs";
import { cargoResource } from "./rust-configuration.mjs";
import { reviewedWorkers, workerCertificate } from "./rust-worker-profile.mjs";

/** @param {unknown} input @returns {input is Record<string,unknown>} */
function record(input) {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

// Cargo merges configuration above the working directory even for locked
// offline builds. Only the staged root may carry reviewed project settings.
/** @param {string} dir Canonical working directory of the Cargo process. */
export function inheritedCargoConfig(dir) {
  let parent = dirname(dir);
  while (true) {
    for (const file of ["config", "config.toml"]) {
      if (lstatSync(join(parent, ".cargo", file), { throwIfNoEntry: false })) return true;
    }
    const next = dirname(parent);
    if (next === parent) return false;
    parent = next;
  }
}

/** @param {import("./rust-targets.mjs").Sources} sources @param {string} manifest */
export function workspaceLock(sources, manifest) {
  let owner = posix.dirname(manifest);
  while (owner !== "." && !sources.trackedFiles.has(posix.join(owner, "Cargo.lock"))) owner = posix.dirname(owner);
  const lock = posix.join(owner, "Cargo.lock");
  const locked = sources.trackedFiles.has(lock);
  return { owner, lock, locked };
}

// Never include arbitrary dependency or checkout text in a finding.
/** @param {string | undefined} stderr */
export function metadataFailure(stderr = "") {
  if (/failed to (?:read|load manifest)|manifest path .* does not exist/u.test(stderr)) {
    return "Cargo manifest missing or invalid in the tracked workspace";
  }
  if (/--locked|lock file needs to be updated/u.test(stderr)) return "Cargo.lock does not resolve the tracked workspace";
  if (/--offline|offline mode/u.test(stderr)) return "required dependency unavailable in the offline Cargo cache";
  return "offline Cargo metadata unavailable";
}

// Never let a path dependency pick a checkout from the host. A protected
// launcher selects the repository, immutable commit and subtrees. Read
// objects directly so local edits, filters and untracked build scripts
// cannot contribute to the staged compiler inputs.
/** @param {string} dir @param {unknown} input @param {boolean} workers @param {string | undefined} identityRepo */
function stageSibling(dir, input, workers, identityRepo) {
  if (!record(input) || typeof input.root !== "string" || !posix.isAbsolute(input.root) ||
      typeof input.commit !== "string" || !/^[0-9a-f]{40}$/u.test(input.commit) ||
      !Array.isArray(input.paths) || !input.paths.length || !input.paths.every(isSafeRepoPath)) return false;
  const options = {
    cwd: input.root, env: { PATH: process.env.PATH, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
    timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
  };
  const git = ["--literal-pathspecs"];
  if (workers || identityRepo) {
    const object = spawnSync("git", [...git, "cat-file", "-t", input.commit], { ...options, encoding: "utf8" });
    if (object.error || object.status !== 0 || object.stdout !== "commit\n") return false;
  }
  const listing = spawnSync("git", [...git, "ls-tree", "-rz", "--full-tree", input.commit, "--", ...input.paths],
    { ...options, encoding: "utf8" });
  if (listing.status !== 0 || listing.error) return false;
  const files = siblingFiles(listing.stdout, workers, identityRepo);
  if (!files?.size || !input.paths.every(path => [...files.keys()].some(f => f === path || f.startsWith(path + "/")))) return false;
  const batch = spawnSync("git", ["cat-file", "--batch"], { ...options, input: [...files.values()].join("\n") + "\n" });
  return batch.status === 0 && !batch.error && writeBlobs(dir, files, batch.stdout);
}

// Identity dependencies embed documentation with include_str! and compile
// a native shim. Stage only their reviewed source blobs. Staging does not
// authorize a build script, an external library or an ambient include path.
const pinnedInputs = new Map([
  ["codec/crates/codec/README.md", "d67ecf39ca48fe8542dbc132b9a207c6c379c70e"],
  ["crypto/crates/crypto/README.md", "0dac1ff1d3fd1e354411ef621add1de7965282bb"],
  ["crypto/crates/crypto/dispatch/README.md", "512b9572c0893f2096fc7b7d860c54e03f3eda9a"],
  ["crypto/crates/ffi/README.md", "03d4144cab2ade5eb6f80f46964935887e93ea89"],
  ["crypto/crates/hpke/README.md", "dd252d74f58752e05feb3191f6ce808f147fdc38"],
  ["ssi/crates/trust/tsl-xmlsec-sys/src/wrapper.c.in", "129da16d8bb1e3f815c3fb68a37966902e7367b3"],
  ["ssi/crates/trust/tsl-xmlsec/schemas/19612_xsd.xsd", "0f020a370ec523da9a8716a327828ef9755ddfbd"],
  ["ssi/crates/trust/tsl-xmlsec/schemas/xml.xsd", "aea7d0db0a423b962247aa2b4d3d48fc73cda659"],
  ["ssi/crates/trust/tsl-xmlsec/schemas/xmldsig-core-schema.xsd", "df126b30e684091b32a748cd2e408f5fb9d651a9"],
  ["zk/crates/backend-bb/native/reallyme_bbapi_shim.cc", "83edff9c42100044bdee226c49389612ab1b57a5"],
  ["zk/crates/backend-bb/native/reallyme_bbapi_shim.h", "dd09de7e03552e5da1c07075d0ac3b99d127f1b5"],
]);

/** @param {string | undefined} identityRepo */
function requiredInputs(identityRepo) {
  /** @type {Map<string, string>} */
  const required = new Map();
  if (identityRepo) {
    for (const [path, blob] of pinnedInputs) {
      if (path.startsWith(identityRepo + "/")) required.set(path.slice(identityRepo.length + 1), blob);
    }
  }
  return required;
}

/** @param {string} listing @param {boolean} workers @param {string} [identityRepo] */
export function siblingFiles(listing, workers, identityRepo) {
  /** @type {Map<string,string>} */
  const files = new Map();
  const required = requiredInputs(workers ? undefined : identityRepo);
  for (const line of listing.split("\0")) {
    if (!line) continue;
    const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/u.exec(line);
    const file = match?.[2];
    if (!match?.[1] || !file || file.includes("\uFFFD") || !isSafeRepoPath(file) || file.split("/").includes(".cargo")) return;
    if (required.has(file)) {
      if (required.get(file) !== match[1] || files.has(file)) return;
      files.set(file, match[1]);
      continue;
    }
    if (/(?:^|\/)Cargo\.(?:toml|lock)$|\.rs$/u.test(file) || cargoResource(file) || workers && workerCertificate(file)) files.set(file, match[1]);
  }
  for (const path of required.keys()) if (!files.has(path)) return;
  return files;
}

/** @param {string} dir @param {ReadonlyMap<string,string>} files @param {Buffer} data */
function writeBlobs(dir, files, data) {
  let start = 0;
  for (const [file, id] of files) {
    const split = data.indexOf(10, start);
    if (split < start) return false;
    const [hash, kind, size] = data.toString("ascii", start, split).split(" ");
    if (hash !== id || kind !== "blob" || !size || !/^\d+$/u.test(size)) return false;
    const end = split + 1 + Number(size);
    if (end >= data.length || data[end] !== 10) return false;
    const bytes = data.subarray(split + 1, end);
    if (createHash("sha1").update("blob " + size + "\0").update(bytes).digest("hex") !== id) return false;
    const target = join(dir, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes, { flag: "wx" });
    start = end + 1;
  }
  return start === data.length;
}

const directoryLock = "conformance/native-directory-host/core/Cargo.lock";
const dualAddressLock = "be23cc317316da6686a6d88713478a5aed523dd77a9455b6171869c205054729";
// The linked tests have no library target. Cargo can accept the root lock
// while a change to provider forwarding invalidates their separate lock.
const compositionInputs = [
  "conformance/native-directory-host/Cargo.toml",
  "conformance/native-directory-host/core/Cargo.toml",
  "conformance/native-directory-host/transparency/Cargo.toml",
  "conformance/native-zk-linked-tests/Cargo.toml",
  "conformance/oidf-wallet-harness/Cargo.toml",
  "crates/openid4vp-product/Cargo.toml",
  "crates/mdoc/Cargo.toml",
  "scripts/conformance/native_composition.sh",
  "scripts/conformance/run_directory_core.sh",
  "scripts/conformance/run_directory_resolution.sh",
  "scripts/conformance/run_directory_transparency.sh",
];

// The library target does not compile the Issuer test dependency. Bind the
// launch script and test manifest to the composition that stages exactly
// the nine SQLite migrations from the reviewed Issuer revision.
/** @param {(string | undefined)[][]} inputs @param {(path:string)=>string|undefined} fileHash */
function issuerComposition(inputs, fileHash) {
  const paths = [
    "conformance/native-issuer-offer-management/Cargo.toml",
    "scripts/conformance/run_issuer_offer_management.sh",
  ];
  const launch = [...inputs, ...paths.map(path => [path, fileHash(path)])];
  return createHash("sha256").update(JSON.stringify(launch)).digest("hex") ===
    "8c73eb18ac2f438b275045d4dc0e0942666ec90da6394e6660770ef91b34d20a";
}

// A path dependency's Git revision is absent from Cargo.lock. Require the
// reviewed launch scripts and manifests as well as all operator-approved
// lock bytes, before staging any sibling or running Cargo.
/** @param {(path:string)=>string|undefined} fileHash @param {NodeJS.ProcessEnv} env */
function directoryComposition(fileHash, env) {
  const raw = env.RELEASE_READINESS_CI_CARGO_LOCKS;
  if (!raw || env.RELEASE_READINESS_CI_CARGO_LOCK_SHA256 !== undefined) return false;
  try {
    /** @type {unknown} */
    const pins = JSON.parse(raw);
    if (!record(pins) || pins[directoryLock] !== dualAddressLock) return false;
    const locks = Object.keys(pins).sort().map(path => [path, pins[path]]);
    const optional = pins["Cargo.lock"] === optionalLock;
    if (optional && fileHash("conformance/package/Cargo.toml") !==
        "d1b6e09f00e9c655fc51d92dd81c66803db51aa83e8a4c60e9e93c529b3a89e1") return false;
    const current = optional || pins["Cargo.lock"] === clientLock;
    const expected = optional ? "fd3682e1a35475e77ef5179f0cfa08b66ac9f2933b9b1f7f009ba813eaa84282" :
      current ? "94678da80c6348dd2b187824ea74315b215699838ec13455fe2cffc94a0cb52f" :
      "7bffb3106c1154709cc9c61947bf0c5c4db76cf62cced367df969e06c8b78499";
    if (createHash("sha256").update(JSON.stringify(locks)).digest("hex") !== expected) return false;
    const client = current ? clientManifest : "1f06839793d4aa03c6ee1761c7dbffa29cfdaf84b667a12304c6a8b376c2d1b3";
    if (fileHash("crates/client/Cargo.toml") !== client) return false;
    if (!Object.keys(pins).every(path => fileHash(path) === pins[path])) return false;
    const inputs = compositionInputs.map(path => [path, fileHash(path)]);
    const revision = createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
    if (!current && revision === "b9fc09970b8dccd409623d622799d1a14873ae90511a37a8a4eb8580ce0161c8") return true;
    if (revision === "ee9ab73d60ae870067d5faa1dfabd843db9a81eb767ccdcb1ffad58f583fc5ae") {
      return dispatchSource(fileHash);
    }
    return optional && issuerComposition(inputs, fileHash) && dispatchSource(fileHash);
  } catch {
    return false;
  }
}

// The installation directory is machine-specific. Only the approved Git
// commit and path set for each sibling may supply local Cargo patches.
/** @param {unknown} input @param {(path:string)=>string|undefined} [fileHash] @param {NodeJS.ProcessEnv} [env] */
export function reviewedIdentitySiblings(input, fileHash, env = process.env) {
  if (!record(input) || Object.keys(input).length !== 2 || input.consumer !== "identity" || !record(input.repositories)) return false;
  const plan = [];
  for (const name of Object.keys(input.repositories).sort()) {
    const entry = input.repositories[name];
    if (!record(entry) || Object.keys(entry).length !== 3 || typeof entry.root !== "string" ||
        !posix.isAbsolute(entry.root) || typeof entry.commit !== "string" || !Array.isArray(entry.paths) ||
        !entry.paths.every(isSafeRepoPath)) return false;
    plan.push([name, entry.commit, entry.paths]);
  }
  // The directory, issuer and trust harnesses also require their private
  // application crates and Platform kit. Both plans retain the same roots
  // for the SDK. Each nested workspace still needs a separate lock approval.
  const digest = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
  if (digest === "f9c66b1c5dffcf6a78f98c08ff5005e313d2920a041b21d363f237397760bf26") {
    return !!fileHash && directoryComposition(fileHash, env);
  }
  // Earlier Directory snapshots can resolve the same crate versions.
  // Never let one of them satisfy the dual-address consumer's lock.
  if (fileHash?.(directoryLock) === dualAddressLock ||
      fileHash?.("conformance/native-directory-host/core/Cargo.toml") ===
        "54a3ab97ea0124c076fdb44fbde047d3d6b0786eb7e6263c1a4be8e16dac2cc9") return false;
  return digest === "78083748310a7db089f0c6fc79562477e1f5ed1cd184ee81bfda9ea5ada1ad78" ||
    digest === "06a9b6cce88544dfc69823648298df4d25b744834db020716e61d0a203158e6c" ||
    digest === "2e9bd35b7f15e11856fdd9c911969041c1a909e1a2a58ddced844d0fa0c50ebb";
}

// Bind each offline SDK graph to its exact package-to-directory mapping,
// sibling commits and staged subtrees. Only checkout locations vary by host.
// Registry builds still require the separate, workspace-specific lock review.
const sdkPlans = new Map([
  ["rmdoc", "c3c03deb700a7f1a9ac83a1dce0c7a94e23dcc390dc4a30b71c7ad4de75c405e"],
  ["openid4vp", "de395d7db46274374bf7aaccd179a15fbbdf9e8d87b4b81c92161060635773d1"],
  ["openid4vci", "57810a26a750ee7067c4526cf4f63c380727233eb6ddd1d73e133c8e4124dcb9"],
  ["wallet", "11a55314b0bd82ac02908344c8f788109409143edf7cdd622f0f45dbab826d9e"],
]);

// The Wallet fixture has its own lock and does not use the Identity
// runtime. The main graph, however, must include the Wasm entropy edge
// exactly when the reviewed runtime requests it. Match the entire plan
// before staging any sibling. A binary-only fixture may have no library
// target, so the compiler sweep alone cannot authenticate its lock.
const catalogGraph = "a9c1105e53203126093473435a8d0d1bfd61067c4c4e5cf30325d845bc1fbc2d";
const cloudLocks = new Map([
  // The host, Identity manifests and entropy edges must be reviewed together.
  [catalogGraph,
    "0a174fe2cdae95f958758c1d8cefadb41110ada382fdbeb3717fda03ee851b4e"],
  ["4218c567ac7d44822d29366e5e778d169e74a6545547b031c2e4f4e2da76fb14",
    "05fac893ee47ff182c912f2aeb8888d44a5b9d50d37311b82b42a31891fc3c20"],
  ["92a7a903a0eb25bff582ef2149368dc35108a1764cba6822a59bff341f137e5b",
    "0dd5e5719b0cde617f5a63714a306fd1d935bff193ea9a13e8db105988da345c"],
  ["f651eb452c445ecbb48e7d4dd1d98fa378dbe9d4c8889d32b9f2673678296af3",
    "c494b90c56668149cfc2a91bf5de600e67300e5ab35fcacc2fd6eb0935437a6f"],
  ["2222f7299c22e375278e9c32dc18a55a2f0fca1b0ec0c50c92f60beec4afc38a",
    "0dd5e5719b0cde617f5a63714a306fd1d935bff193ea9a13e8db105988da345c"],
]);

/** @typedef {Pick<import("./rust-targets.mjs").Sources, "trackedFiles"|"readBytes">} LockSources
 * @typedef {(path:string)=>string|undefined} LockDigest */

// Hash the tracked bytes directly. Decoding text could normalize different
// byte sequences and would lose the distinction between missing and empty.
/** @param {LockSources} [sources] @returns {LockDigest} */
export function trackedLockDigest(sources) {
  return path => {
    if (!sources?.trackedFiles.has(path) || !sources.readBytes) return;
    const bytes = sources.readBytes(path);
    if (bytes instanceof Uint8Array) return createHash("sha256").update(bytes).digest("hex");
  };
}

/** @param {string} graph @param {NodeJS.ProcessEnv} env @param {LockDigest} [fileHash] */
function cloudPair(graph, env, fileHash) {
  const expected = cloudLocks.get(graph);
  const locks = env.RELEASE_READINESS_CI_CARGO_LOCKS;
  if (!expected || !locks || env.RELEASE_READINESS_CI_CARGO_LOCK_SHA256 !== undefined) return false;
  try {
    /** @type {unknown} */
    const pins = JSON.parse(locks);
    const fixture = "conformance/sd-jwt-wallet/Cargo.lock";
    const fixtureDigest = "512d55df69076cabe3ff8ce83834aeebfb70696836b275ead55217a1be24ffac";
    return record(pins) && Object.keys(pins).length === 2 &&
      Object.hasOwn(pins, "Cargo.lock") && pins["Cargo.lock"] === expected &&
      Object.hasOwn(pins, fixture) && pins[fixture] === fixtureDigest &&
      fileHash?.("Cargo.lock") === expected && fileHash(fixture) === fixtureDigest;
  } catch {
    return false;
  }
}

/** @param {Record<string, unknown>} entries */
function reviewedRepositories(entries) {
  const repositories = [];
  for (const name of Object.keys(entries).sort()) {
    const entry = entries[name];
    if (!record(entry) || Object.keys(entry).length !== 3 || typeof entry.root !== "string" ||
        !posix.isAbsolute(entry.root) || typeof entry.commit !== "string" ||
        !Array.isArray(entry.paths) || !entry.paths.every(isSafeRepoPath)) return;
    repositories.push([name, entry.commit, entry.paths]);
  }
  return repositories;
}

// A matching root lock alone cannot identify the descriptor supplier or the
// private host. The catalog is reviewed for one complete composition only.
/** @param {LockDigest} fileHash @param {NodeJS.ProcessEnv} [env] */
export function reviewedCloudCatalog(fileHash, env = process.env) {
  try {
    const raw = env.RELEASE_READINESS_CI_CARGO_SIBLINGS;
    if (!raw) return false;
    /** @type {unknown} */
    const input = JSON.parse(raw);
    return configForGraph(input, env, fileHash, catalogGraph) !== undefined;
  } catch {
    return false;
  }
}

/** @param {unknown} input @param {NodeJS.ProcessEnv} [env] @param {LockDigest} [fileHash] */
export function reviewedSdkConfig(input, env = process.env, fileHash) {
  return configForGraph(input, env, fileHash);
}

/** @param {unknown} input @param {NodeJS.ProcessEnv} env @param {LockDigest|undefined} fileHash
 * @param {string} [requiredGraph] */
function configForGraph(input, env, fileHash, requiredGraph) {
  if (!record(input) || Object.keys(input).length !== 3 || typeof input.consumer !== "string" ||
      (input.consumer !== "cloud" && !sdkPlans.has(input.consumer)) ||
      !record(input.repositories) || !record(input.patches)) return;
  const repositories = reviewedRepositories(input.repositories);
  if (!repositories) return;
  const packages = [];
  const config = ["[patch.crates-io]"];
  for (const name of Object.keys(input.patches).sort()) {
    const path = input.patches[name];
    if (!/^[a-z][a-z0-9-]*$/u.test(name) || typeof path !== "string" ||
        !/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)+$/u.test(path) || !isSafeRepoPath(path)) return;
    packages.push([name, path]);
    config.push(name + ' = { path = "../' + path + '" }');
  }
  const plan = JSON.stringify([input.consumer, repositories, packages]);
  const graph = createHash("sha256").update(plan).digest("hex");
  if (requiredGraph && graph !== requiredGraph) return;
  if (input.consumer === "cloud" ? !cloudPair(graph, env, fileHash) : graph !== sdkPlans.get(input.consumer)) return;
  return config.join("\n") + "\n";
}

/** @param {string} base @param {boolean} workers @param {boolean} [identity]
 * @param {import("./rust-targets.mjs").Sources} [sources] */
export function consumerDirectory(base, workers, identity = false, sources) {
  const raw = process.env.RELEASE_READINESS_CI_CARGO_SIBLINGS;
  if (raw === undefined) return workers || identity ? undefined : base;
  /** @type {unknown} */
  const input = JSON.parse(raw);
  /** @param {string} path */
  const fileHash = path => sources?.trackedFiles.has(path)
    ? createHash("sha256").update(sources.readBytes?.(path) ?? sources.readText(path)).digest("hex") : undefined;
  if (identity && (workers || !reviewedIdentitySiblings(input, fileHash))) return;
  if (workers && !reviewedWorkers(input, process.env.RELEASE_READINESS_CI_AUTHN_WORKER_LOCK_SHA256)) return;
  return stageConsumer(base, input, workers, identity, trackedLockDigest(sources));
}

/** @param {string} base @param {unknown} input @param {boolean} workers @param {boolean} identity
 * @param {LockDigest} fileHash */
function stageConsumer(base, input, workers, identity, fileHash) {
  const name = /^[a-zA-Z0-9][\w.-]*$/u;
  if (!record(input) || typeof input.consumer !== "string" || !name.test(input.consumer) ||
      !record(input.repositories) || !Object.keys(input.repositories).length) return;
  const patched = Object.hasOwn(input, "patches");
  if (input.consumer === "cloud" && !patched) return;
  const config = patched && !identity && !workers ? reviewedSdkConfig(input, process.env, fileHash) : undefined;
  if (patched && !config) return;
  const dir = join(base, input.consumer);
  mkdirSync(dir);
  for (const [key, spec] of Object.entries(input.repositories)) {
    if (!name.test(key) || key === input.consumer || !stageSibling(join(base, key), spec, workers, identity ? key : undefined)) return;
  }
  if (config) {
    const folder = join(dir, ".cargo");
    mkdirSync(folder);
    writeFileSync(join(folder, "config.toml"), config, { flag: "wx" });
  }
  return dir;
}

// Reaching a name inside a sibling does not establish that the item came
// from a generated module. Verify the committed include chain before adding
// any probes, and the same bytes again inside Cargo's resolved workspace.
const ssiProto = "crates/proto/";
const buffa = ssiProto + "src/generated/buffa/";
const messagePaths = [
  "Cargo.toml", ssiProto + "Cargo.toml", ssiProto + "src/lib.rs", ssiProto + "src/generated.rs",
  buffa + "mod.rs",
  ...["identity.credential.v1.claims", "identity.did.v1.did", "meid.did.v1.did"].flatMap(file =>
    [buffa + file.slice(0, file.lastIndexOf(".")) + ".mod.rs", buffa + file + ".rs"]),
];

/** @param {(path: string) => Buffer | undefined} read */
function exactModules(read) {
  const hash = createHash("sha256");
  for (const path of messagePaths) {
    const bytes = read(path);
    if (!bytes || !bytes.length || bytes.length > 8 * 1024 * 1024) return false;
    hash.update(path).update("\0").update(createHash("sha256").update(bytes).digest());
  }
  return hash.digest("hex") === "1e0ed49b574f9d918997f245a48bed8a49a5b52db1ca27359a315104a4d1afcb";
}

/** @param {Pick<import("./rust-targets.mjs").Sources,"trackedFiles"|"readText">} sources
 * @param {NodeJS.ProcessEnv} [env] */
export function reviewedAliasSupplier(sources, env = process.env) {
  try {
    const raw = env.RELEASE_READINESS_CI_CARGO_SIBLINGS;
    if (!raw) return false;
    /** @type {unknown} */
    const input = JSON.parse(raw);
    if (!record(input) || !record(input.repositories) || !record(input.repositories.ssi)) return false;
    const { root, commit } = input.repositories.ssi;
    if (typeof root !== "string" || commit !== "75be0cd361fe6764dcd07d1b344680d01b890dea" ||
        !reviewedIdentitySiblings(input, path => sources.trackedFiles.has(path)
          ? createHash("sha256").update(sources.readText(path)).digest("hex") : undefined, env)) return false;
    return exactModules(path => {
      const result = spawnSync("git", ["cat-file", "blob", commit + ":" + path], {
        cwd: root, timeout: 5000, maxBuffer: 8 * 1024 * 1024,
        env: { PATH: process.env.PATH, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
      });
      if (result.status === 0 && !result.error) return result.stdout;
    });
  } catch {
    return false;
  }
}

/** @param {unknown[]} rows @param {string} id */
function uniqueRow(rows, id) {
  const matches = rows.filter(row => record(row) && row.id === id);
  if (matches.length === 1 && record(matches[0])) return matches[0];
}

/** @param {Record<string,unknown>} graph @param {string} id @param {string} base */
export function stagedAliasSupplier(graph, id, base) {
  if (!record(graph.resolve) || !Array.isArray(graph.resolve.nodes) || !Array.isArray(graph.packages)) return false;
  const node = uniqueRow(graph.resolve.nodes, id);
  if (!Array.isArray(node?.deps)) return false;
  const edges = node.deps.filter(edge => record(edge) && edge.name === "reallyme_ssi_proto");
  const edge = edges[0];
  if (edges.length !== 1 || !record(edge) || typeof edge.pkg !== "string" ||
      !Array.isArray(edge.dep_kinds) || !edge.dep_kinds.some(kind =>
        record(kind) && kind.kind === null && kind.target === null)) return false;
  const pkg = uniqueRow(graph.packages, edge.pkg);
  const root = join(base, "ssi");
  if (pkg?.name !== "reallyme-ssi-proto" || pkg.version !== "0.10.0" || pkg.source !== null ||
      pkg.manifest_path !== join(root, ssiProto, "Cargo.toml") || !Array.isArray(pkg.targets)) return false;
  const libraries = pkg.targets.filter(target => record(target) && Array.isArray(target.kind) && target.kind.includes("lib"));
  if (libraries.length !== 1 || libraries[0].name !== "reallyme_ssi_proto" ||
      libraries[0].src_path !== join(root, ssiProto, "src/lib.rs")) return false;
  try {
    return exactModules(path => {
      const file = join(root, path);
      if (realpathSync(file) === file && statSync(file).isFile()) return readFileSync(file);
    });
  } catch {
    return false;
  }
}
