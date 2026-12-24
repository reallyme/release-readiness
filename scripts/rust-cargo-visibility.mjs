// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";

/** @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {ReadonlyMap<string,string>} Files
 * @typedef {Record<string,unknown>} Entry
 * @typedef {{sites: Set<string>|null, reason: string|null}} Result
 * @typedef {(enabled: string[], probe: boolean) => {status: number, stderr: string, failure?: string}|null} Compile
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
/** @param {string} dir @param {string[]} args */
function cargo(dir, args) {
  const { PATH, HOME, RUSTUP_HOME, CARGO_HOME } = process.env;
  const result = spawnSync("cargo", args, {
    cwd: dir, encoding: "utf8", timeout: 180_000, maxBuffer: 32 * 1024 * 1024,
    env: { PATH, HOME, LC_ALL: "C", RUSTUP_HOME, CARGO_HOME, CARGO_NET_OFFLINE: "true", CARGO_INCREMENTAL: "0" },
  });
  return result.error || result.status === null ? null : { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** @param {string} dir @param {Sources} sources */
function stage(dir, { trackedFiles, readText }) {
  let size = 0;
  for (const file of trackedFiles) {
    if (/(?:^|\/)\.cargo\/config(?:\.toml)?$/u.test(file)) return false;
    if (!/(?:^|\/)Cargo\.(?:toml|lock)$|\.(?:rs|jsonc)$/u.test(file)) continue;
    if (!isSafeRepoPath(file)) return false;
    const source = readText(file);
    size += Buffer.byteLength(source);
    if (size > 64 * 1024 * 1024) return false;
    const target = join(dir, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source, { flag: "wx" });
  }
  return true;
}

/** @param {Entry} pkg @param {string} dir @param {boolean} locked @param {boolean} approved */
function safePackage(pkg, dir, locked, approved) {
  if (typeof pkg.manifest_path !== "string" || !Array.isArray(pkg.targets)) return false;
  const local = pkg.source === null;
  if (local ? !isSafeRepoPath(relative(dir, pkg.manifest_path)) :
      !locked || pkg.source !== "registry+https://github.com/rust-lang/crates.io-index") return false;
  if (!local && approved) return true;
  return pkg.targets.every((/** @type {unknown} */ target) => record(target) &&
    typeof target.src_path === "string" && (!local || isSafeRepoPath(relative(dir, target.src_path))) &&
    Array.isArray(target.kind) && !target.kind.includes("custom-build") && !target.kind.includes("proc-macro") &&
    Array.isArray(target.crate_types) && !target.crate_types.includes("proc-macro"));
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

/** @param {string} output @param {string} root @param {string} id @param {string} workspace @param {string} snapshot */
function diagnostics(output, root, id, workspace, snapshot) {
  const lines = [];
  let missingInput = false;
  let artifact = false;
  let fresh = false;
  for (const line of output.trim().split("\n")) {
    /** @type {unknown} */
    const event = JSON.parse(line);
    if (!record(event)) return null;
    if (event.reason === "compiler-message" && record(event.message) && event.message.level === "error" &&
        typeof event.message.message === "string" && /^couldn't (?:find file|read) /u.test(event.message.message)) {
      missingInput = true;
    }
    if (event.package_id !== id || !record(event.target) || event.target.src_path !== root) continue;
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
  return { artifact, fresh, missingInput, stderr: lines.join("\n") };
}

// Only exact, local Cargo feature implications merge configurations.
// Dependency features and weak activation stay in Cargo's own resolver.
/** @param {string[]} names @param {Entry} [definitions] @returns {string[][] | null} */
export function featureBuilds(names, definitions = {}) {
  const limit = 512;
  if (names.length >= limit) return null;
  const local = new Set(names);
  /** @type {Map<string, string[]>} */
  const builds = new Map([["[]", []]]);
  for (const name of names) {
    const enabled = new Set([name]);
    for (const feature of enabled) {
      const edges = definitions[feature];
      if (!Array.isArray(edges)) continue;
      for (const edge of edges) if (local.has(edge)) enabled.add(edge);
    }
    for (const previous of [...builds.values()]) {
      if (previous.includes(name)) continue;
      const next = [...new Set([...previous, ...enabled])].sort();
      builds.set(JSON.stringify(next), next);
      if (builds.size > limit) return null;
    }
  }
  return [...builds.values()];
}

// A single disposable target directory lets Cargo reuse dependencies only
// within this verification. No artifact from a previous checkout is read.
/** @param {Sources} sources
 * @param {(dir:string, files:Files, features:string[][] | null, compile:Compile, failure:string) => Result} verify */
export function cargoVisibility(sources, verify) {
  /** @type {string | undefined} */
  let dir;
  let ready = false;
  return {
    /** @param {string} root @param {Files} files @param {string} manifest
     * @param {Set<string>} referenced @returns {Result} */
    inspect(root, files, manifest, referenced) {
      try {
        if (!dir) {
          dir = realpathSync(mkdtempSync(join(tmpdir(), "cargo-visibility-")));
          ready = stage(dir, sources);
        }
        if (!ready) return unavailable("unsupported Cargo configuration or staging limit");
        const inputs = resolvePackage(dir, sources, manifest);
        if ("reason" in inputs) return inputs;
        const { features, id, args, workspace } = inputs;
        if ([...referenced].some(name => !features.includes(name))) {
          return unavailable("source references a feature missing from the Cargo package");
        }
        const cwd = dir;
        let probeId = 0;
        return verify(dir, files, featureBuilds(features, inputs.definitions), (enabled, probe) => {
          const output = cargo(cwd, ["rustc", ...args, "--locked", "--profile", "check", "--lib",
            "--message-format=json", "--no-default-features", ...enabled.flatMap(name => ["--features", name]),
            // An inactive module is absent from Cargo's dep-info. Give each
            // probe a distinct compiler invocation even in that configuration.
            "--", ...(probe ? ["-Cmetadata=visibility_probe_" + ++probeId] : []),
            "--force-warn=unreachable-pub", "--force-warn=unnameable-types", "--allow=dead-code"]);
          if (!output) return null;
          const report = diagnostics(output.stdout, join(cwd, root), id, workspace, cwd);
          // An inactive-item probe must have actually recompiled the changed file.
          if (!report || output.status === 0 && (!report.artifact || probe && report.fresh)) return null;
          return {
            status: output.status, stderr: report.stderr,
            ...(report.missingInput ? { failure: "Cargo compilation requires a file missing from the tracked snapshot" } : {}),
          };
        }, "offline Cargo library compilation failed");
      } catch {
        return unavailable("offline Cargo verification failed");
      }
    },
    close() {
      if (dir) rmSync(dir, { recursive: true, force: true });
    },
  };
}

// Never include arbitrary dependency or checkout text in a finding.
/** @param {string | undefined} stderr */
function metadataFailure(stderr = "") {
  if (/failed to (?:read|load manifest)|manifest path .* does not exist/u.test(stderr)) {
    return "Cargo manifest missing or invalid in the tracked workspace";
  }
  if (/--locked|lock file needs to be updated/u.test(stderr)) return "Cargo.lock does not resolve the tracked workspace";
  if (/--offline|offline mode/u.test(stderr)) return "required dependency unavailable in the offline Cargo cache";
  return "offline Cargo metadata unavailable";
}

/** @param {Sources} sources @param {string} manifest */
function workspaceLock(sources, manifest) {
  let owner = posix.dirname(manifest);
  while (owner !== "." && !sources.trackedFiles.has(posix.join(owner, "Cargo.lock"))) owner = posix.dirname(owner);
  const lock = posix.join(owner, "Cargo.lock");
  const locked = sources.trackedFiles.has(lock);
  return { owner, lock, locked };
}

/** @param {string} dir @param {Sources} sources @param {string} manifest */
function resolvePackage(dir, sources, manifest) {
  const args = ["--offline", "--manifest-path", manifest];
  const { owner, lock, locked } = workspaceLock(sources, manifest);
  const data = cargo(dir, ["metadata", "--format-version=1", "--all-features", ...args, ...(locked ? ["--locked"] : [])]);
  if (!data || data.status !== 0) return unavailable(metadataFailure(data?.stderr));
  /** @type {unknown} */
  const graph = JSON.parse(data.stdout);
  if (!record(graph) || typeof graph.workspace_root !== "string" || !Array.isArray(graph.packages) ||
      locked && graph.workspace_root !== join(dir, owner)) return unavailable("invalid Cargo workspace metadata");
  const pkg = graph.packages.find((/** @type {unknown} */ entry) =>
    record(entry) && entry.manifest_path === join(dir, manifest));
  if (!record(pkg) || typeof pkg.id !== "string" || !record(pkg.features)) return unavailable("missing Cargo package");
  const rejection = verifyDependencies(graph, graph.packages, pkg.id, dir, locked, lock);
  if (rejection) return rejection;
  if (typeof pkg.name !== "string") return unavailable("missing Cargo package name");
  args.push("--package", pkg.name);
  return { args, definitions: pkg.features, features: Object.keys(pkg.features), id: pkg.id, workspace: graph.workspace_root };
}

/** @param {Entry} graph @param {unknown[]} packages @param {string} id
 * @param {string} dir @param {boolean} locked @param {string} lock */
function verifyDependencies(graph, packages, id, dir, locked, lock) {
  const needed = dependencies(graph, id);
  if (!needed) return unavailable("missing Cargo dependency graph");
  // Only an operator's reviewed lock digest can authorize executable
  // registry dependencies. It never authorizes local build code or results.
  const approved = locked && createHash("sha256").update(readFileSync(join(dir, lock))).digest("hex") ===
    process.env.RELEASE_READINESS_CI_CARGO_LOCK_SHA256;
  for (const entry of packages) {
    if (!record(entry) || typeof entry.id !== "string") return unavailable("invalid Cargo package");
    if (needed.delete(entry.id) && !safePackage(entry, dir, locked, approved)) {
      return unavailable("Cargo dependency graph requires trusted build evidence");
    }
  }
  if (needed.size) return unavailable("incomplete Cargo dependency graph");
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
export function libraryRoots({ trackedFiles, cargo }) {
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
  return roots;
}
