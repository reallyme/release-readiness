// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { stagedStatus } from "./rust-status-delegation.mjs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { featureBuilds } from "./rust-feature-batches.mjs";
import { identityConfig, identityExecutable, nativeLibrary } from "./rust-identity-builds.mjs";
import { authorizedTrust, reviewedTrust, trustBuilder, trustEnvironment, trustEvidence } from "./rust-trust-build.mjs";
import { consumerDirectory, inheritedCargoConfig, metadataFailure, stagedAliasSupplier, workspaceLock } from "./rust-cargo-siblings.mjs";
import {
  stageWorkerInputs, workerBuilder, workerLock, workerOwner, workerPackage, workerProfiles, workerTargets,
} from "./rust-worker-profile.mjs";
import { configurationErrors, identityProvider, issuerProviderGuard, providerArguments, runtimeDisposition, walletProviderGuard } from "./rust-provider-guards.mjs";
import { cargoResource, embeddedFiles } from "./rust-configuration.mjs";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";

import { dispatchPartitions } from "./rust-feature-pool.mjs";
export { featureBuilds };

/** @param {Sources} sources */
export function identityPatches(sources) {
  return identityConfig(sources, approvedLock);
}

/** @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {import("./rust-worker-profile.mjs").Worker} Worker
 * @typedef {ReadonlyMap<string,string>} Files
 * @typedef {import("./rust-trust-build.mjs").Trust} Trust
 * @typedef {Record<string,unknown>} Entry
 * @typedef {{sites: Set<string>|null, reason: string|null, paired?:boolean}} Result
 * @typedef {(enabled: string[], probe: boolean, wasm: boolean) => {status: number, stderr: string, failure?: string, unsupportedProvider?:boolean, unsupportedJose?:boolean, requiresWasm?:boolean|"binding"}|null} Compile
 */
/** @param {unknown} input @returns {input is Entry} */
function record(input) {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}
/** @param {string} reason @returns {Result} */
function unavailable(reason) {
  return { sites: null, reason };
}

// Cargo must see a clean tree, never a consumer's build cache, wrappers,
// target configuration or ambient RUSTFLAGS. Metadata precedes compilation
// to reject local build scripts and procedural macros before execution.
/** @param {string} dir @param {string[]} args @param {string} [profile] @param {boolean} [worker] @param {number} [deadline] @param {string} [archive] @param {ReturnType<typeof trustEnvironment>} [tools] @param {boolean} [laneBuild] */
function cargo(dir, args, profile, worker = false, deadline = Infinity, archive, tools, laneBuild = false) {
  const timeout = Math.min(worker ? 1_200_000 : 900_000, Math.floor(deadline - performance.now()));
  if (timeout <= 0 || tools && args.some(arg => arg.startsWith("--target")) || inheritedCargoConfig(dir)) return null;
  const { PATH, HOME, RUSTUP_HOME, CARGO_HOME } = process.env;
  // Clang and native build scripts need a writable temporary directory
  // even when the host default is unavailable to a sandboxed compiler.
  const TMPDIR = mkdtempSync(join(dir, ".compiler-"));
  const result = spawnSync("cargo", args, {
    cwd: dir, encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024,
    env: { PATH, HOME, TMPDIR, ...tools?.env, ...(profile ? { AUTHN_PROFILE_DIR: profile } : {}),
      ...(archive ? { REALLYME_BARRETENBERG_LIB_DIR: archive } : {}),
      ...(laneBuild ? { CARGO_BUILD_JOBS: "1" } : {}), LC_ALL: "C", RUSTUP_HOME, CARGO_HOME, CARGO_NET_OFFLINE: "true", CARGO_INCREMENTAL: "0" },
  });
  return result.error || result.status === null ? null : { status: result.status, stdout: result.stdout, stderr: result.stderr };
}
/** @param {string} dir @param {Sources} sources @param {string | undefined} config */
function stage(dir, sources, config) {
  const { trackedFiles, readText, readBytes } = sources;
  let size = 0;
  /** @param {string} file @param {string | Uint8Array} source */
  function copy(file, source) {
    size += Buffer.byteLength(source);
    if (size > 64 * 1024 * 1024) return false;
    const target = join(dir, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source, { flag: "wx" });
    return true;
  }
  const resources = new Set();
  for (const file of trackedFiles) {
    if (file === ".cargo/config.toml") {
      // The Wasm shortcut never participates in metadata or rustc. Omit
      // the alias entirely and reject extra tables or compiler overrides.
      if (config) {
        if (!copy(file, config)) return false;
      } else if (!/^\[alias\]\ncheck-wasm = "check --workspace --target wasm32-unknown-unknown --no-default-features --features wasm"\n?$/u
        .test(readText(file))) return false;
      continue;
    }
    if (/(?:^|\/)\.cargo\/config(?:\.toml)?$/u.test(file)) return false;
    if (!/(?:^|\/)Cargo\.(?:toml|lock)$|\.rs$/u.test(file)) continue;
    if (!isSafeRepoPath(file)) return false;
    const source = readText(file);
    if (!copy(file, source)) return false;
    if (file.endsWith(".rs")) embeddedFiles(file, source, resources);
  }
  for (const target of resources) {
    if (!trackedFiles.has(target)) continue;
    if (!readBytes && (!cargoResource(target) || /\.(?:binpb|pb)$/u.test(target))) return false;
    if (!copy(target, readBytes ? readBytes(target) : readText(target))) return false;
  }
  return !workerTargets(sources) || stageWorkerInputs(dir, sources, copy);
}

// A digest for one workspace must never authorize another. The legacy
// single digest remains available when no keyed approvals are supplied.
/** @param {string} path @param {string} digest @param {NodeJS.ProcessEnv} env */
export function approvedLock(path, digest, env) {
  const raw = env.RELEASE_READINESS_CI_CARGO_LOCKS;
  if (!isSafeRepoPath(path) || !/^[0-9a-f]{64}$/u.test(digest)) return false;
  if (raw === undefined) return digest === env.RELEASE_READINESS_CI_CARGO_LOCK_SHA256;
  if (env.RELEASE_READINESS_CI_CARGO_LOCK_SHA256 !== undefined) return false;
  try {
    /** @type {unknown} */
    const pins = JSON.parse(raw);
    return record(pins) && Object.hasOwn(pins, path) && pins[path] === digest;
  } catch {
    return false;
  }
}

// Cargo's lock names a revision but the compiler consumes a checkout.
// Verify both and reject edits, untracked build inputs and non-cache paths.
/** @param {string} source @param {string} manifest @param {Map<string,boolean>} checked */
export function pinnedCheckout(source, manifest, checked) {
  const rev = /^git\+https:\/\/github\.com\/[\w.-]+\/[\w.-]+\?rev=([0-9a-f]{40})#\1$/u.exec(source)?.[1];
  if (!rev) return false;
  const cache = join(process.env.CARGO_HOME || join(homedir(), ".cargo"), "git/checkouts");
  const [repo, short] = relative(cache, manifest).split("/");
  if (!repo || repo === ".." || short !== rev.slice(0, 7)) return false;
  const root = join(cache, repo, short);
  const key = root + ":" + rev;
  if (checked.has(key)) return checked.get(key) === true;
  /** @param {string[]} args */
  function git(args) {
    const result = spawnSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
      cwd: root, encoding: "utf8", timeout: 30000,
      env: { PATH: process.env.PATH, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
    });
    return !result.error && result.status === 0 ? result.stdout : null;
  }
  const valid = realpathSync(manifest) === manifest &&
    git(["rev-parse", "--show-toplevel", "HEAD"]) === root + "\n" + rev + "\n" &&
    git(["status", "--porcelain", "--untracked-files=all", "--ignored"]) === "?? .cargo-ok\n";
  checked.set(key, valid);
  return valid;
}
/** @param {Entry} pkg @param {string} dir @param {boolean} locked @param {boolean} approved
 * @param {Map<string,boolean>} checked @param {boolean} worker @param {Entry|undefined} identity @param {Trust|undefined} trust */
function safePackage(pkg, dir, locked, approved, checked, worker, identity, trust) {
  if (typeof pkg.manifest_path !== "string" || !Array.isArray(pkg.targets)) return false;
  const manifest = pkg.manifest_path;
  const local = pkg.source === null;
  if (local && !isSafeRepoPath(relative(dir, pkg.manifest_path))) return false;
  if (!local) {
    if (!locked || typeof pkg.source !== "string") return false;
    if (pkg.source === "registry+https://github.com/rust-lang/crates.io-index") {
      if (approved) return true;
    } else if (!approved || !pinnedCheckout(pkg.source, pkg.manifest_path, checked)) return false;
  }
  return pkg.targets.every((/** @type {unknown} */ target) => record(target) &&
    typeof target.src_path === "string" && (!local || isSafeRepoPath(relative(dir, target.src_path))) &&
    Array.isArray(target.kind) && Array.isArray(target.crate_types) && (
      !target.kind.includes("proc-macro") && !target.crate_types.includes("proc-macro") &&
      (!target.kind.includes("custom-build") || worker && local && approved && workerBuilder(manifest, target, dir)) ||
      approved && !!identity && identityExecutable(identity, dir, pkg, target) ||
      approved && local && !!trust && trustBuilder(trust, pkg, target)
    ));
}

// Inspect the resolved closure of this target. Another workspace member's
// build.rs is irrelevant unless Cargo can load it through this package.
/** @param {Entry} graph @param {string} id */
function dependencies(graph, id) {
  if (!record(graph.resolve) || !Array.isArray(graph.resolve.nodes)) return;
  const nodes = new Map();
  for (const node of graph.resolve.nodes) {
    if (!record(node) || typeof node.id !== "string" || !Array.isArray(node.dependencies)) return;
    nodes.set(node.id, node.dependencies);
  }
  const needed = new Set([id]);
  for (const current of needed) {
    const edges = nodes.get(current);
    if (!edges) return;
    for (const edge of edges) {
      if (typeof edge !== "string") return;
      needed.add(edge);
    }
  }
  return needed;
}

// Return only a compiler error code. Dependency messages can contain
// private paths, source lines or configuration values.
/** @param {Entry} event */
function buildIssue(event) {
  if (event.reason !== "compiler-message" || !record(event.message)) return;
  const message = event.message;
  const code = record(message.code) ? message.code.code : undefined;
  if (code === "unexpected_cfgs") return code;
  if (message.level !== "error") return;
  if (typeof message.message === "string" && /^couldn't (?:find file|read) /u.test(message.message)) return "missing";
  if (typeof code === "string" && /^E[0-9]{4}$/u.test(code)) return code;
}
/** @param {string} output @param {string} root @param {string} id @param {string} workspace @param {string} snapshot @param {import("./rust-provider-guards.mjs").ProviderGuards} providers @param {ReturnType<typeof trustEnvironment>} trust */
function diagnostics(output, root, id, workspace, snapshot, providers, trust) {
  const native = trustEvidence(trust);
  const lines = [];
  let missingInput = false;
  let unexpectedCfg = false;
  let compilerCode;
  const guards = configurationErrors(workspace, providers);
  let artifact = false;
  let fresh = false;
  for (const line of output.trim().split("\n")) {
    /** @type {unknown} */
    const event = JSON.parse(line);
    if (!record(event)) return null;
    guards.observe(event);
    native.observe(event);
    const issue = buildIssue(event);
    if (issue === "missing") missingInput = true;
    else if (issue === "unexpected_cfgs") unexpectedCfg ||= event.package_id === id;
    else compilerCode ??= issue;
    if (event.package_id !== id || !record(event.target) || typeof event.target.src_path !== "string" ||
        !posix.isAbsolute(event.target.src_path) || resolve(event.target.src_path) !== root) continue;
    if (event.reason === "compiler-artifact") {
      artifact = true;
      fresh = event.fresh !== false;
    }
    if (event.reason !== "compiler-message") continue;
    const message = event.message;
    if (!record(message) || !Array.isArray(message.spans)) return null;
    for (const span of message.spans) {
      if (!record(span) || typeof span.file_name !== "string") return null;
      span.file_name = relative(snapshot, resolve(workspace, span.file_name));
    }
    lines.push(JSON.stringify(message));
  }
  if (!native.complete()) return null;
  const rejection = artifact ? undefined : guards.rejection();
  return { rejection, artifact, fresh, missingInput, unexpectedCfg, compilerCode, stderr: lines.join("\n") };
}

/** @param {string} stderr @param {string | undefined} code */
function compileFailure(stderr, code) {
  if (/libclang|llvm-config/iu.test(stderr)) return "Cargo dependency needs a working Clang installation";
  const failed = /^error: failed to run custom build command for .([a-zA-Z0-9_-]{1,64}) v[0-9]/mu.exec(stderr);
  if (failed) return "Cargo dependency build script failed for " + failed[1];
  if (/failed to run custom build command/u.test(stderr)) return "Cargo dependency build script failed";
  if (/could not find native static library|linking with/u.test(stderr)) return "Cargo native linking failed";
  return "offline Cargo library compilation failed" + (code ? " (" + code + ")" : "");
}

// Private means unreachable in every build. One failed or missing profile
// cannot contribute negative evidence to the remaining configurations.
/** @param {readonly (string | undefined)[]} profiles @param {(profile?:string)=>Result} verify */
export function intersectProfiles(profiles, verify) {
  let common;
  for (const profile of profiles) {
    const result = verify(profile);
    if (!result.sites) return result;
    if (!common) common = new Set(result.sites);
    else for (const key of common) if (!result.sites.has(key)) common.delete(key);
  }
  return common ? { sites: common, reason: null } : unavailable("no compiler configurations");
}

// Resolve the target graph from the very same workspace and feature set.
// Host-only dependencies need not be available on the WebAssembly target.
/** @param {string} cwd @param {string[]} args @param {string[]} enabled */
function wasmTree(cwd, args, enabled) {
  const tree = cargo(cwd, ["tree", ...args, "--target=wasm32-unknown-unknown", "--locked", "--no-default-features",
    "--edges", "normal,no-proc-macro", "--format", "{p}|{f}", "--prefix", "none",
    ...enabled.flatMap(name => ["--features", name])]);
  return tree?.status === 0 ? tree.stdout : undefined;
}

// A single disposable target directory lets Cargo reuse dependencies only
// within this verification. No artifact from a previous checkout is read.
/** @param {Sources} sources
 * @param {(dir:string, files:Files, features:string[][] | null, compile:Compile, failure:string, wasmManifest:string|undefined, wasmTree:(enabled:string[])=>string|undefined) => Result} verify
 * @param {(root:string)=>string[]} flags
 * @param {import("./rust-feature-pool.mjs").Observer} [observe]
 * @param {import("./rust-feature-pool.mjs").Lane} [lane] */
export function cargoVisibility(sources, verify, flags, observe, lane) {
  /** @type {string | undefined} */
  let dir;
  /** @type {string | undefined} */ let base;
  const targets = workerTargets(sources);
  const providers = { wallet: walletProviderGuard(sources), issuer: issuerProviderGuard(sources) };
  // A removed module, a local substitute manifest or a root with no visible
  // declarations must not silently drop a required deployment from the run.
  const pending = new Set(targets?.keys());
  let ready = false, identity = false, statusVerified = false;
  const library = nativeLibrary();
  return {
    get statusVerified() { return statusVerified; },
    /** @param {string} root @param {Files} files @param {string} manifest
     * @param {Set<string>} referenced @param {boolean} wasm @returns {Result} */
    inspect(root, files, manifest, referenced, wasm) {
      try {
        if (!base) {
          base = realpathSync(mkdtempSync(join(tmpdir(), "cargo-visibility-")));
          const config = identityPatches(sources);
          dir = consumerDirectory(base, !!targets, !!config, sources);
          ready = !!dir && stage(dir, sources, config);
          identity = ready && !!config;
        }
        if (!dir) return unavailable("invalid or unavailable approved Cargo sibling snapshot");
        if (!ready) return unavailable("unsupported Cargo configuration or staging limit");
        const worker = targets?.get(root);
        const inputs = resolvePackage(dir, sources, manifest, base, worker, root, identity);
        if ("reason" in inputs) return inputs;
        const { features, id, args, workspace } = inputs;
        const directory = library(base, inputs.backend);
        const tools = inputs.trust ? trustEnvironment(inputs.trust) ?? null : undefined;
        if (directory === null || tools === null) return unavailable("unverified native build input");
        // Generated text may quote another crate’s features. Only rustc can resolve these.
        const checkFeatures = [...referenced].some(name => !features.includes(name));
        const values = features.map(name => JSON.stringify(name)).join(",");
        const check = checkFeatures ? ["--force-warn=unexpected-cfgs", "--check-cfg=cfg(feature,values(" + values + "))"] : [];
        const cwd = dir;
        const member = identity && workspace === cwd && !worker
          ? identityProvider(sources, manifest, root) : undefined;
        let probeId = 0;
        const compiledTargets = new Set();
        /** @param {boolean} probe @param {number} code @param {boolean} target */
        function observed(probe, code, target) {
          if (!probe && code === 0) compiledTargets.add(target);
        }
        const matrix = featureBuilds(features, inputs.definitions);
        /** @param {string[][]} matrix @param {import("./rust-feature-batches.mjs").Batch} [batch] */
        const run = (matrix, batch) => intersectProfiles(workerProfiles(worker, cwd), profile =>
          verify(cwd, files, matrix, (enabled, probe, wasmTarget) => {
            if (lane?.ready() === false) return null;
            const guard = !probe && member?.(enabled, wasmTarget);
            const output = cargo(cwd, ["rustc", ...providerArguments(guard), ...args, ...(wasmTarget ? ["--target=wasm32-unknown-unknown"] : []), "--locked", "--profile", "check", "--lib",
              "--message-format=json", "--color=never", "--no-default-features", ...enabled.flatMap(name => ["--features", name]),
              // An inactive module is absent from Cargo's dep-info. Give each
              // probe a distinct compiler invocation even in that configuration.
              "--", ...(probe ? ["-Cmetadata=visibility_probe_" + ++probeId] : []),
              ...check, ...flags(root), "--force-warn=unreachable-pub", "--force-warn=unnameable-types", "--allow=dead-code"], profile, !!worker, batch?.deadline, directory, tools, !!lane);
            if (!output) return null;
            const report = diagnostics(output.stdout, join(cwd, root), id, workspace, cwd,
              guard ? { identity: guard } : workspace === cwd ? providers : {}, tools);
            // An inactive-item probe must have actually recompiled the changed file.
            if (!report || output.status === 0 && (!report.artifact || probe && report.fresh)) return null;
            if (!probe) batch?.observe(enabled, wasmTarget);
            observed(probe, output.status, wasmTarget);
            if (checkFeatures && report.unexpectedCfg) {
              return { status: 1, stderr: "", failure: "source references a configuration missing from the Cargo package" };
            }
            return {
              status: output.status, stderr: report.stderr,
              ...(!probe && !worker && !report.missingInput ? runtimeDisposition(report.rejection, output.status, features, enabled, wasmTarget, output.stderr) : {}),
              failure: compileFailure(output.stderr, report.compilerCode),
              ...(report.missingInput ? { failure: "Cargo compilation requires a file missing from the tracked snapshot" } : {}),
            };
          }, "offline Cargo library compilation failed", worker || wasm || batch ? manifest : undefined, enabled => wasmTree(cwd, args, enabled)));
        const result = matrix ? run(matrix) : dispatchPartitions({
          manifest, sources, root, referenced, wasm, files, flags: flags(root), observe, lane,
          definitions: inputs.definitions, authorized: inputs.allowBatches, run,
        });
        if (result.sites) { pending.delete(root); statusVerified ||= inputs.status; }
        return !matrix && result.sites && compiledTargets.size === 2 ? { ...result, paired: true } : result;
      } catch {
        return unavailable("offline Cargo verification failed");
      }
    },
    /** @param {Map<string,string>} failures */
    reportIncompleteWorkers(failures) {
      for (const path of pending) failures.set(path, "missing complete compiler evidence for a required Worker target");
    },
    close() {
      if (base) rmSync(base, { recursive: true, force: true });
    },
  };
}

/** @param {unknown} pkg @returns {pkg is Entry & {id:string,features:Entry}} */
function validPackage(pkg) {
  return record(pkg) && typeof pkg.id === "string" && record(pkg.features);
}

/** @param {unknown[]} packages @param {string} manifest @param {Entry} graph @param {string} base @param {boolean} identity */
function uniquePackage(packages, manifest, graph, base, identity) {
  const selected = packages.filter(entry => record(entry) && entry.manifest_path === manifest);
  if (selected.length !== 1) return;
  const pkg = selected[0];
  if (!validPackage(pkg)) return;
  if (identity && manifest === join(base, "identity/crates/identity/Cargo.toml") && !stagedAliasSupplier(graph, pkg.id, base)) return;
  return pkg;
}

/** @param {string} dir @param {Sources} sources @param {string} manifest @param {string} base
 * @param {Worker | undefined} worker @param {string} root @param {boolean} identity */
function resolvePackage(dir, sources, manifest, base, worker, root, identity) {
  if (inheritedCargoConfig(dir)) return unavailable("inherited Cargo configuration above the staged workspace");
  if (worker && worker.manifest !== manifest) return unavailable("unexpected Worker manifest");
  const args = ["--offline", "--manifest-path", manifest];
  const { owner, lock, locked } = worker
    ? { owner: workerOwner, lock: workerOwner + "/Cargo.lock", locked: true }
    : workspaceLock(sources, manifest);
  const data = cargo(dir, ["metadata", "--format-version=1", "--all-features", ...args, ...(locked ? ["--locked"] : [])]);
  if (!data || data.status !== 0) return unavailable(metadataFailure(data?.stderr));
  /** @type {unknown} */
  const graph = JSON.parse(data.stdout);
  if (!record(graph) || typeof graph.workspace_root !== "string" || !Array.isArray(graph.packages) ||
      locked && graph.workspace_root !== join(dir, owner)) return unavailable("invalid Cargo workspace metadata");
  const pkg = uniquePackage(graph.packages, join(dir, manifest), graph, base, identity);
  if (!pkg) return unavailable("missing or unverified Cargo package");
  if (worker && !workerPackage(worker, graph, pkg, join(dir, root))) return unavailable("invalid Worker target");
  const trust = reviewedTrust(graph, base, pkg.id, lock, manifest, root, identity);
  if (trust === null) return unavailable("unverified trust harness");
  const verified = verifyDependencies(graph, graph.packages, pkg.id, base, locked, join(dir, lock), lock, identity && owner === ".", trust);
  if ("reason" in verified) return verified;
  if (typeof pkg.name !== "string") return unavailable("missing Cargo package name");
  args.push("--package", pkg.name);
  return { args, status: stagedStatus(graph, pkg.id, base, manifest, identity), definitions: pkg.features, features: Object.keys(pkg.features), id: pkg.id,
    workspace: graph.workspace_root, trust, backend: verified.backend, allowBatches: verified.allowBatches };
}

/** @param {Entry} graph @param {unknown[]} packages @param {string} id
 * @param {string} dir @param {boolean} locked @param {string} lock @param {string} path @param {boolean} identity @param {Trust|undefined} trust */
function verifyDependencies(graph, packages, id, dir, locked, lock, path, identity, trust) {
  const needed = dependencies(graph, id);
  if (!needed) return unavailable("missing Cargo dependency graph");
  // Only an operator's reviewed lock digest can authorize executable
  // registry dependencies. Worker builders additionally require their
  // separately verified snapshot and exact manifest-to-builder mapping.
  const hash = locked ? createHash("sha256").update(readFileSync(lock)).digest("hex") : "";
  const worker = workerLock(path, hash);
  const approved = worker || approvedLock(path, hash, process.env);
  if (!authorizedTrust(trust, approved, worker, needed)) return unavailable("unapproved trust harness");
  const checked = new Map();
  let backend = false;
  for (const entry of packages) {
    if (!record(entry) || typeof entry.id !== "string") return unavailable("invalid Cargo package");
    if (!needed.delete(entry.id)) continue;
    if (!safePackage(entry, dir, locked, approved, checked, worker, identity ? graph : undefined, trust)) {
      return unavailable("Cargo dependency graph requires trusted build evidence");
    }
    if (identity && entry.manifest_path === join(dir, "zk/crates/backend-bb/Cargo.toml")) backend = true;
  }
  if (needed.size) return unavailable("incomplete Cargo dependency graph");
  // Larger matrices require the same reviewed root lock as the dependency
  // check. Never inherit a Worker exception or a partial target selection.
  return { backend, allowBatches: approved && !worker && locked && path === "Cargo.lock" &&
    process.env.RELEASE_READINESS_CI_WASM_NATIVE === undefined };
}

/** @param {string} dir @param {ReturnType<Sources["cargo"]>} manifests */
function libraryEdition(dir, manifests) {
  const pkg = manifests.get(dir)?.package;
  if (!record(pkg)) return null;
  /** @type {unknown} */
  let edition = pkg.edition ?? "2015";
  if (record(edition) && edition.workspace === true) {
    for (;;) {
      const workspace = manifests.get(dir)?.workspace;
      if (record(workspace)) {
        if (!record(workspace.package)) return null;
        edition = workspace.package.edition;
        break;
      }
      if (dir === ".") return null;
      dir = posix.dirname(dir);
    }
  }
  return typeof edition === "string" && ["2015", "2018", "2021", "2024"].includes(edition) ? edition : null;
}

/** @param {Sources} sources */
export function libraryRoots(sources) {
  const { trackedFiles, cargo } = sources;
  /** @type {Map<string, {edition: string | null, crateName: string, manifest?: string}>} */
  const roots = new Map();
  const manifests = cargo();
  for (const path of trackedFiles) {
    if (!/(?:^|\/)src\/lib\.rs$/u.test(path)) continue;
    const dir = posix.dirname(posix.dirname(path));
    if (manifests.has(dir)) continue;
    const edition = trackedFiles.has(posix.join(dir, "Cargo.toml")) ? null : "2024";
    roots.set(path, { edition, crateName: path });
  }
  for (const [dir, manifest] of manifests) {
    const path = record(manifest.lib) ? manifest.lib.path ?? "src/lib.rs" : "src/lib.rs";
    if (!isSafeRepoPath(path)) continue;
    const root = posix.join(dir, path);
    if (!trackedFiles.has(root)) continue;
    const name = record(manifest.package) ? manifest.package.name : null;
    const crateName = typeof name === "string" && /^[A-Za-z0-9_-]+$/u.test(name) ? name : root;
    roots.set(root, { edition: libraryEdition(dir, manifests), crateName, manifest: posix.join(dir, "Cargo.toml") });
  }
  for (const [path, model] of workerTargets(sources) ?? []) {
    if (roots.has(path) && !roots.get(path)?.manifest) roots.set(path, model);
  }
  return roots;
}
