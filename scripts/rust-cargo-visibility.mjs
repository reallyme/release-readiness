// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { tokenize } from "./protobuf-lex.mjs";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";

/** @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {ReadonlyMap<string,string>} Files
 * @typedef {Record<string,unknown>} Entry
 * @typedef {{sites: Set<string>|null, reason: string|null}} Result
 * @typedef {(enabled: string[], probe: boolean, wasm: boolean) => {status: number, stderr: string, failure?: string}|null} Compile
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
  // Clang and native build scripts need a writable temporary directory
  // even when the host default is unavailable to a sandboxed compiler.
  const TMPDIR = mkdtempSync(join(dir, ".compiler-"));
  const result = spawnSync("cargo", args, {
    cwd: dir, encoding: "utf8", timeout: 180_000, maxBuffer: 32 * 1024 * 1024,
    env: { PATH, HOME, TMPDIR, LC_ALL: "C", RUSTUP_HOME, CARGO_HOME, CARGO_NET_OFFLINE: "true", CARGO_INCREMENTAL: "0" },
  });
  return result.error || result.status === null ? null : { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// Stage only literal embedded resources referenced from tracked Rust. A
// binary protobuf must reach rustc byte-for-byte, without UTF-8 conversion.
/** @param {string} file @param {string} source @param {Set<string>} resources */
function embeddedFiles(file, source, resources) {
  if (!/include_(?:bytes|str)/u.test(source)) return;
  const tokens = tokenize(source, "rs", () => {});
  for (const [i, { value }] of tokens.entries()) {
    if (value !== "include_bytes" && value !== "include_str") continue;
    const literal = tokens[i + 3]?.literal;
    if (!literal || tokens[i + 1]?.value !== "!" || tokens[i + 2]?.value !== "(" ||
        tokens[i + 4]?.value !== ")" || posix.isAbsolute(literal)) continue;
    const target = posix.join(posix.dirname(file), literal);
    if (isSafeRepoPath(target) && cargoResource(target)) resources.add(target);
  }
}

/** @param {string} path */
export function cargoResource(path) {
  return /\.(?:jsonc?|sql|tsv|binpb|pb|css|js)$/u.test(path);
}

/** @param {string} dir @param {Sources} sources */
function stage(dir, { trackedFiles, readText, readBytes }) {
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
    if (/(?:^|\/)\.cargo\/config(?:\.toml)?$/u.test(file)) return false;
    if (!/(?:^|\/)Cargo\.(?:toml|lock)$|\.rs$/u.test(file)) continue;
    if (!isSafeRepoPath(file)) return false;
    const source = readText(file);
    if (!copy(file, source)) return false;
    if (file.endsWith(".rs")) embeddedFiles(file, source, resources);
  }
  for (const target of resources) {
    if (!trackedFiles.has(target)) continue;
    if (!readBytes && /\.(?:binpb|pb)$/u.test(target)) return false;
    if (!copy(target, readBytes ? readBytes(target) : readText(target))) return false;
  }
  return true;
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
 * @param {Map<string,boolean>} checked */
function safePackage(pkg, dir, locked, approved, checked) {
  if (typeof pkg.manifest_path !== "string" || !Array.isArray(pkg.targets)) return false;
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

/** @param {string} output @param {string} root @param {string} id @param {string} workspace @param {string} snapshot */
function diagnostics(output, root, id, workspace, snapshot) {
  const lines = [];
  let missingInput = false;
  let unexpectedCfg = false;
  let compilerCode;
  let artifact = false;
  let fresh = false;
  for (const line of output.trim().split("\n")) {
    /** @type {unknown} */
    const event = JSON.parse(line);
    if (!record(event)) return null;
    const issue = buildIssue(event);
    if (issue === "missing") missingInput = true;
    else if (issue === "unexpected_cfgs") unexpectedCfg ||= event.package_id === id;
    else compilerCode ??= issue;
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
  return { artifact, fresh, missingInput, unexpectedCfg, compilerCode, stderr: lines.join("\n") };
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

// Never let a path dependency pick a checkout from the host. A protected
// launcher selects the repository, immutable commit and subtrees. Read
// objects directly so local edits, filters and untracked build scripts
// cannot contribute to the staged compiler inputs.
/** @param {string} dir @param {unknown} input */
function stageSibling(dir, input) {
  if (!record(input) || typeof input.root !== "string" || !posix.isAbsolute(input.root) ||
      typeof input.commit !== "string" || !/^[0-9a-f]{40}$/u.test(input.commit) ||
      !Array.isArray(input.paths) || !input.paths.length || !input.paths.every(isSafeRepoPath)) return false;
  const options = {
    cwd: input.root, env: { PATH: process.env.PATH, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
    timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
  };
  const git = ["--literal-pathspecs"];
  const listing = spawnSync("git", [...git, "ls-tree", "-rz", "--full-tree", input.commit, "--", ...input.paths],
    { ...options, encoding: "utf8" });
  if (listing.status !== 0 || listing.error) return false;
  const files = siblingFiles(listing.stdout);
  if (!files?.size || !input.paths.every(path => [...files.keys()].some(f => f === path || f.startsWith(path + "/")))) return false;
  const batch = spawnSync("git", ["cat-file", "--batch"], { ...options, input: [...files.values()].join("\n") + "\n" });
  return batch.status === 0 && !batch.error && writeBlobs(dir, files, batch.stdout);
}

/** @param {string} listing */
function siblingFiles(listing) {
  /** @type {Map<string,string>} */
  const files = new Map();
  for (const line of listing.split("\0")) {
    if (!line) continue;
    const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/u.exec(line);
    const file = match?.[2];
    if (!match?.[1] || !file || file.includes("\uFFFD") || !isSafeRepoPath(file) || file.split("/").includes(".cargo")) return;
    if (/(?:^|\/)Cargo\.(?:toml|lock)$|\.rs$/u.test(file) || cargoResource(file)) files.set(file, match[1]);
  }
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

/** @param {string} base */
function consumerDirectory(base) {
  const raw = process.env.RELEASE_READINESS_CI_CARGO_SIBLINGS;
  if (raw === undefined) return base;
  /** @type {unknown} */
  const input = JSON.parse(raw);
  const name = /^[a-zA-Z0-9][\w.-]*$/u;
  if (!record(input) || typeof input.consumer !== "string" || !name.test(input.consumer) ||
      !record(input.repositories) || !Object.keys(input.repositories).length) return;
  const dir = join(base, input.consumer);
  mkdirSync(dir);
  for (const [key, spec] of Object.entries(input.repositories)) {
    if (!name.test(key) || key === input.consumer || !stageSibling(join(base, key), spec)) return;
  }
  return dir;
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

// A single disposable target directory lets Cargo reuse dependencies only
// within this verification. No artifact from a previous checkout is read.
/** @param {Sources} sources
 * @param {(dir:string, files:Files, features:string[][] | null, compile:Compile, failure:string, wasmManifest?:string) => Result} verify
 * @param {(root:string)=>string[]} flags */
export function cargoVisibility(sources, verify, flags) {
  /** @type {string | undefined} */
  let dir;
  /** @type {string | undefined} */
  let base;
  let ready = false;
  return {
    /** @param {string} root @param {Files} files @param {string} manifest
     * @param {Set<string>} referenced @param {boolean} wasm @returns {Result} */
    inspect(root, files, manifest, referenced, wasm) {
      try {
        if (!base) {
          base = realpathSync(mkdtempSync(join(tmpdir(), "cargo-visibility-")));
          dir = consumerDirectory(base);
          ready = !!dir && stage(dir, sources);
        }
        if (!dir) return unavailable("invalid or unavailable approved Cargo sibling snapshot");
        if (!ready) return unavailable("unsupported Cargo configuration or staging limit");
        const inputs = resolvePackage(dir, sources, manifest, base);
        if ("reason" in inputs) return inputs;
        const { features, id, args, workspace } = inputs;
        // Quoted generator output can contain features of a different crate.
        // Let rustc decide which attributes actually configure this target.
        const checkFeatures = [...referenced].some(name => !features.includes(name));
        const values = features.map(name => JSON.stringify(name)).join(",");
        const check = checkFeatures ? ["--force-warn=unexpected-cfgs", "--check-cfg=cfg(feature,values(" + values + "))"] : [];
        const cwd = dir;
        let probeId = 0;
        return verify(dir, files, featureBuilds(features, inputs.definitions), (enabled, probe, worker) => {
          const output = cargo(cwd, ["rustc", ...args, ...(worker ? ["--target=wasm32-unknown-unknown"] : []), "--locked", "--profile", "check", "--lib",
            "--message-format=json", "--no-default-features", ...enabled.flatMap(name => ["--features", name]),
            // An inactive module is absent from Cargo's dep-info. Give each
            // probe a distinct compiler invocation even in that configuration.
            "--", ...(probe ? ["-Cmetadata=visibility_probe_" + ++probeId] : []),
            ...check, ...flags(root), "--force-warn=unreachable-pub", "--force-warn=unnameable-types", "--allow=dead-code"]);
          if (!output) return null;
          const report = diagnostics(output.stdout, join(cwd, root), id, workspace, cwd);
          // An inactive-item probe must have actually recompiled the changed file.
          if (!report || output.status === 0 && (!report.artifact || probe && report.fresh)) return null;
          if (checkFeatures && report.unexpectedCfg) {
            return { status: 1, stderr: "", failure: "source references a configuration missing from the Cargo package" };
          }
          return {
            status: output.status, stderr: report.stderr,
            failure: compileFailure(output.stderr, report.compilerCode),
            ...(report.missingInput ? { failure: "Cargo compilation requires a file missing from the tracked snapshot" } : {}),
          };
        }, "offline Cargo library compilation failed", wasm ? manifest : undefined);
      } catch {
        return unavailable("offline Cargo verification failed");
      }
    },
    close() {
      if (base) rmSync(base, { recursive: true, force: true });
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

/** @param {string} dir @param {Sources} sources @param {string} manifest @param {string} base */
function resolvePackage(dir, sources, manifest, base) {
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
  const rejection = verifyDependencies(graph, graph.packages, pkg.id, base, locked, join(dir, lock), lock);
  if (rejection) return rejection;
  if (typeof pkg.name !== "string") return unavailable("missing Cargo package name");
  args.push("--package", pkg.name);
  return { args, definitions: pkg.features, features: Object.keys(pkg.features), id: pkg.id, workspace: graph.workspace_root };
}

/** @param {Entry} graph @param {unknown[]} packages @param {string} id
 * @param {string} dir @param {boolean} locked @param {string} lock @param {string} path */
function verifyDependencies(graph, packages, id, dir, locked, lock, path) {
  const needed = dependencies(graph, id);
  if (!needed) return unavailable("missing Cargo dependency graph");
  // Only an operator's reviewed lock digest can authorize executable
  // registry dependencies. It never authorizes local build code or results.
  const approved = locked && approvedLock(path, createHash("sha256").update(readFileSync(lock)).digest("hex"), process.env);
  const checked = new Map();
  for (const entry of packages) {
    if (!record(entry) || typeof entry.id !== "string") return unavailable("invalid Cargo package");
    if (needed.delete(entry.id) && !safePackage(entry, dir, locked, approved, checked)) {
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
