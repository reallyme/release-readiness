// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { workerConfiguration, workerManifest, workerTargets } from "./rust-worker-profile.mjs";
import { reviewedExamples } from "./rust-example-consumers.mjs";
import { oracleSnapshot } from "./rust-fuzz-oracles.mjs";
import { nativeEvidence } from "./rust-native-evidence.mjs";
import { guardedExampleEdges, matrixBudgetMs, proofModule, unsupportedSource } from "./rust-configuration.mjs";
import { ambiguousSites, moduleRoot, runtimeMatrix, siblingModules } from "./rust-runtime-matrix.mjs";
import { cargoVisibility, featureBuilds, libraryRoots } from "./rust-cargo-visibility.mjs";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";
import { tokenize, MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { commandOptions, proofOperations, stagedInputs } from "./rust-fixtures.mjs";
import { documentedFixtures, metadataDepth, testModule } from "./rust-targets.mjs";
/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {ReadonlyMap<string,string>} Files
 * @typedef {import("./rust-cargo-visibility.mjs").Compile} Compile
 * @typedef {Readonly<Record<string,unknown>>} RecordValue
 * @typedef {import("./rust-targets.mjs").Sources & {pinProject?:(file:string)=>boolean, reviewRoots?: ReadonlySet<string>}} Sources
 * @typedef {ReturnType<typeof nativeEvidence>} Native
 * @typedef {Map<string,Set<number>>} Sites
 * @typedef {Readonly<{crateRoot: string, crateName: string, reason: string, unresolved?: string, detached?: boolean, staging?: string}>} UnknownVisibility
 * @typedef {import("./protobuf-package-surface.mjs").PythonAnalysis["scopes"]} PythonScopes
 */

const MAX_CRATE_BYTES = 32 * 1024 * 1024;
/** @param {unknown} value @returns {value is RecordValue} */
function record(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// A cfg(test) module is absent from every production build. Keep its tokens
// for the independent contract and codec checks. A macro can consume a
// module as data and re-emit its contents without the guard.
/** @param {Tokens} tokens @param {string} [file] @param {ReadonlySet<string>} [tests] @param {ReadonlySet<string>} [proofs] */
export function testIndices(tokens, file, tests, proofs) {
  const indices = new Set();
  let depth = 0;
  let braces = 0;
  let test = false;
  for (const [i, token] of tokens.entries()) {
    depth = metadataDepth(tokens, i, depth);
    const topLevel = !depth && !braces;
    if (topLevel && file && proofs && token.value === "mod") proofModule(tokens, i, file, proofs, indices);
    const guarded = topLevel && testModule(tokens, i);
    if (guarded && tokens[i + 2]?.value === "{") test = true;
    // A separate test file is absent from production inputs by design.
    // Require both the local guard and exclusive ownership in the graph.
    if (guarded && guarded.path && guarded.pathIndex !== undefined && file && tokens[i + 2]?.value === ";" &&
        tests?.has(posix.join(posix.dirname(file), guarded.path))) indices.add(guarded.pathIndex);
    if (token.value === "{") braces++;
    if (token.value === "}") {
      braces--;
      if (!braces) test = false;
    }
    if (test) indices.add(i);
  }
  return indices;
}
/** @param {RecordValue} span @param {Files} files */
export function singleExpansion(span, files) {
  if (span.expansion == null) return true;
  const expansion = span.expansion;
  if (!record(expansion) || !record(expansion.span) || expansion.span.expansion != null ||
      typeof expansion.macro_decl_name !== "string") return false;
  const name = expansion.macro_decl_name.slice(0, -1);
  let calls = 0;
  for (const source of files.values()) {
    if (source.includes("macro_export")) return false;
    // An incomplete scan cannot prove a unique macro invocation.
    let valid = true;
    const tokens = tokenize(source, "rs", () => { valid = false; });
    if (!valid) return false;
    for (const [i, token] of tokens.entries()) {
      if (token.value === name && tokens[i + 1]?.value === "!") calls++;
    }
  }
  return calls === 1;
}
/** @param {string} output @param {Files} files */
function unreachableSites(output, files) {
  const sites = new Set();
  for (const line of output.trim().split("\n")) {
    if (!line) continue;
    /** @type {unknown} */
    const entry = JSON.parse(line);
    if (!record(entry) || entry.level === "error") return null;
    if (!record(entry.code) || entry.code.code !== "unreachable_pub") continue;
    if (!Array.isArray(entry.spans)) return null;
    for (const span of entry.spans) {
      if (!record(span) || !span.is_primary || typeof span.file_name !== "string" ||
          typeof span.byte_start !== "number") continue;
      const path = posix.normalize(span.file_name);
      if (files.has(path) && singleExpansion(span, files)) sites.add(path + ":" + span.byte_start);
    }
  }
  return sites;
}
/** @param {string} dir @param {string[]} args */
function runCompiler(dir, args) {
  return spawnSync("rustc", args, {
    cwd: dir, timeout: 10_000, maxBuffer: MAX_SOURCE_BYTES, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, RUSTUP_HOME: process.env.RUSTUP_HOME },
  });
}

// Probe missing warnings together. A syntactically valid but unresolvable
// visibility fails only for active declarations. Map the adjusted byte spans
// back to their original locations, including multiple edits in one file.
const restriction = Buffer.from("pub(in crate::super)");
/** @param {string} source @param {string} path @param {Set<string>} missing
 * @param {Map<string,string>} expected */
function restrictedSource(source, path, missing, expected) {
  const bytes = Buffer.from(source);
  const parts = [];
  let cursor = 0;
  let shift = 0;
  let depth = 0;
  let previous = 0;
  let offset = 0;
  const tokens = tokenize(source, "rs", () => {});
  for (const [i, token] of tokens.entries()) {
    depth = metadataDepth(tokens, i, depth);
    if (depth || token.value !== "pub" || token.offset === undefined) continue;
    offset += Buffer.byteLength(source.slice(previous, token.offset));
    previous = token.offset;
    const site = path + ":" + offset;
    if (!missing.has(site)) continue;
    parts.push(bytes.subarray(cursor, offset), restriction);
    expected.set(path + ":" + (offset + shift + restriction.indexOf("super")), site);
    shift += restriction.length - 3;
    cursor = offset + 3;
  }
  return Buffer.concat([...parts, bytes.subarray(cursor)]);
}
/** @param {string} output @param {Map<string,string>} expected */
function activeRestrictions(output, expected) {
  const active = new Set();
  for (const line of output.trim().split("\n")) {
    if (!line) continue;
    /** @type {unknown} */
    const diagnostic = JSON.parse(line);
    if (!record(diagnostic) || diagnostic.level !== "error" ||
        !record(diagnostic.code) || diagnostic.code.code !== "E0433" ||
        !Array.isArray(diagnostic.spans)) continue;
    for (const span of diagnostic.spans) {
      if (!record(span) || span.is_primary !== true || typeof span.file_name !== "string" ||
          typeof span.byte_start !== "number" || span.byte_end !== span.byte_start + "super".length) continue;
      const site = expected.get(posix.normalize(span.file_name) + ":" + span.byte_start);
      if (site) active.add(site);
    }
  }
  return active.size ? active : null;
}
/** @param {string} dir @param {() => ReturnType<Compile>} probe @param {Files} files @param {Set<string>} missing */
function activeInBuild(dir, probe, files, missing) {
  const paths = new Set([...missing].map(site => site.slice(0, site.lastIndexOf(":"))));
  const originals = new Map();
  const expected = new Map();
  try {
    for (const path of paths) {
      const source = files.get(path);
      if (!source) return null;
      const staged = join(dir, path);
      originals.set(staged, source);
      writeFileSync(staged, restrictedSource(source, path, missing, expected));
    }
    // A macro may capture a visibility and select a different match arm.
    if (expected.size !== missing.size) return null;
    const result = probe();
    if (!result) return null;
    if (result.status !== 0) return activeRestrictions(result.stderr, expected);
    return unreachableSites(result.stderr, files) === null ? null : new Set();
  } finally {
    for (const [path, original] of originals) writeFileSync(path, original);
  }
}
/** @param {string} dir @param {string} root @param {Files} files @param {string[]} features @param {string} edition @param {Native} native */
function compileConfigurations(dir, root, files, features, edition, native) {
  return verifyConfigurations(dir, files, featureBuilds(features), (enabled) => {
    const cfg = enabled.flatMap(name => ["--cfg", `feature="${name}"`]);
    const result = runCompiler(dir, [
      "--edition=" + edition, "--crate-name=visibility_check", "--crate-type=lib", "--emit=metadata",
      "--error-format=json", "--force-warn=unreachable-pub", "--force-warn=unnameable-types",
      "--allow=dead-code", ...native.flags(root), ...cfg, root,
    ]);
    return result.error || result.status === null ? null : { status: result.status, stderr: result.stderr };
  }, "standalone rustc could not compile the crate", native);
}

export { matrixBudgetMs };

/** @param {string} dir @param {Files} files @param {string[][] | null} features
 * @param {Compile} compile @param {string} failure @param {Pick<Native,"observe">} native
 * @param {import("./rust-runtime-matrix.mjs").Runtime} [runtime] */
export function verifyConfigurations(dir, files, features, compile, failure, native, runtime) {
  const generated = runtime?.sources.generated;
  const builds = [];
  /** @type {Set<string>} */
  const privateSites = new Set();
  if (!features) return { sites: null, reason: "distinct feature configurations exceed the verification budget" };
  const plan = runtimeMatrix(dir, files, features, runtime);
  if (!plan) return { sites: null, reason: "invalid reviewed Wasm configuration" };
  const { matrix } = plan;
  // The first native and cross builds each start with a cold dependency
  // graph. Allow one bounded setup window, never a per-attempt extension.
  const allowance = matrixBudgetMs(matrix.length, runtime?.wasmManifest) + (generated?.size ? 1_500_000 : 0);
  const deadline = performance.now() + Math.min(3_600_000, allowance);
  for (const { enabled, wasm } of matrix) {
    if (performance.now() > deadline) {
      return { sites: null, reason: "feature build time budget exhausted after " + builds.length + " of " + matrix.length + " builds" };
    }
    if (wasm && plan.excluded(enabled)) continue;
    const result = compile(enabled, false, wasm);
    if (!result) return { sites: null, reason: "rustc unavailable or resource limit reached" };
    const configuration = (wasm ? "wasm32-unknown-unknown " : "") +
      (enabled.length ? "features " + JSON.stringify(enabled) : "no default features");
    if (plan.rejected(enabled, wasm, result)) continue;
    if (result.status !== 0) return { sites: null, reason: (result.failure ?? failure) + " with " + configuration };
    const sites = unreachableSites(result.stderr, files);
    if (!sites) return { sites: null, reason: "rustc reported errors or malformed diagnostics" };
    native.observe(files, result.stderr);
    builds.push({ configuration, probe: () => compile(enabled, true, wasm), sites });
    // Rewriting verified outputs can invalidate their macro expansions.
    // Only authored sites use these probes to establish privacy.
    for (const site of sites) {
      const file = site.slice(0, site.lastIndexOf(":"));
      if (!generated?.has(file)) privateSites.add(site);
    }
  }
  if (!builds.length) return { sites: null, reason: "no supported compiler configurations" };
  return inactiveSites(dir, files, builds, privateSites, deadline);
}
/** @param {string} dir @param {Files} files
 * @param {{configuration:string, probe:()=>ReturnType<Compile>, sites:Set<string>}[]} builds
 * @param {Set<string>} privateSites @param {number} deadline */
function inactiveSites(dir, files, builds, privateSites, deadline) {
  for (const { probe, sites, configuration } of builds) {
    const missing = new Set([...privateSites].filter(site => !sites.has(site)));
    // Compilers can truncate diagnostics. Only a successful build proves
    // the remaining sites inactive. Retry after removing proven exports.
    while (missing.size) {
      if (performance.now() > deadline) return { sites: null, reason: "conditional probe time budget exhausted with " + configuration };
      const active = activeInBuild(dir, probe, files, missing);
      if (!active) return { sites: null, reason: "rustc could not verify conditional item visibility with " + configuration };
      if (!active.size) break;
      for (const site of active) {
        privateSites.delete(site);
        missing.delete(site);
      }
    }
  }
  return { sites: privateSites, reason: null };
}
/** @param {string} root @param {Files} files @param {string} edition
 * @param {ReturnType<typeof cargoVisibility>} cargo @param {string | undefined} manifest
 * @param {ReadonlySet<string>} tests @param {ReadonlySet<string>} proofs @param {ReadonlySet<string>} tracked
 * @param {ReadonlySet<string> | undefined} generated @param {Native} native */
function inspectCrate(root, files, edition, cargo, manifest, tests, proofs, tracked, generated, native) {
  const dir = mkdtempSync(join(tmpdir(), "rust-visibility-"));
  try {
    const features = new Set();
    const targets = { wasm: false, tracked: manifest ? tracked : undefined };
    // Verified outputs can supply items across package boundaries. No
    // handwritten file outside the inspected crate inherits this role.
    const staged = new Set(files.keys());
    if (manifest) for (const file of generated ?? []) if (file.endsWith(".rs")) staged.add(file);
    let total = 0;
    for (const [path, source] of files) {
      const size = Buffer.byteLength(source);
      total += size;
      if (!isSafeRepoPath(path) || size > MAX_SOURCE_BYTES || total > MAX_CRATE_BYTES) {
        return { sites: null, reason: "crate source exceeds verification size limit" };
      }
      const input = manifest && workerManifest(manifest) ? workerConfiguration(path, source) : source;
      const reason = unsupportedSource(input, generated?.has(path) === true, features, path, staged,
        tokens => testIndices(tokens, path, tests, proofs), targets);
      if (reason) {
        // An isolated rustc invocation cannot inherit the owning workspace's
        // generated inputs, build script or features from a sibling checkout.
        const owner = !manifest && reason === "unresolved Rust include or module path"
          ? ". No tracked Cargo target owns this root. Verify the owning manifest, lock and build inputs"
          : "";
        return { sites: null, reason: reason + " in " + JSON.stringify(path) + owner };
      }
      if (manifest) continue;
      mkdirSync(join(dir, posix.dirname(path)), { recursive: true });
      writeFileSync(join(dir, path), source, { flag: "wx" });
    }
    // Standalone rustc cannot establish the dependency or build configuration
    // of a package, even when it happens to compile without its dependencies.
    if (manifest) return cargo.inspect(root, files, manifest, features, targets.wasm);
    if (targets.wasm) return { sites: null, reason: "Wasm target verification requires Cargo" };
    return compileConfigurations(dir, root, files, [...features], edition, native);
  } catch {
    return { sites: null, reason: "Rust compiler inspection failed" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Rustc reports UTF-8 byte offsets. Resolve each pub token once, even if
// several declarations share a line or a comment contains non-ASCII text.
/** @param {string} path @param {string} source @param {ReadonlySet<string>} sites @param {Native} native */
function privateIndices(path, source, sites, native) {
  const shifts = native.snapshot.shifts(path);
  let shift = 0;
  const tokens = tokenize(source, "rs", () => {});
  const result = testIndices(tokens);
  let previous = 0;
  let bytes = 0;
  for (const [index, token] of tokens.entries()) {
    if (token.value !== "pub" || token.offset === undefined) continue;
    bytes += Buffer.byteLength(source.slice(previous, token.offset));
    previous = token.offset;
    while (shift < shifts.length && (shifts[shift] ?? Infinity) <= previous) shift++;
    if (sites.has(path + ":" + (bytes + shift * native.snapshot.width))) result.add(index);
  }
  return result;
}
/** @param {string} root @param {ReadonlyArray<string>} prefixes @param {Sources} sources @param {ReadonlySet<string>} tests @param {ReadonlySet<string>} siblings */
function crateSourceFiles(root, prefixes, sources, tests, siblings) {
  const { trackedFiles, readText } = sources;
  const prefix = posix.dirname(root) === "." ? "" : posix.dirname(root) + "/";
  const nested = prefixes.filter(other => other !== prefix && other.startsWith(prefix));
  const files = new Map();
  for (const path of trackedFiles) {
    // Missing test-only code must fail compilation before it can grant privacy.
    if (!path.endsWith(".rs") || !path.startsWith(prefix) || tests.has(path)) continue;
    if (nested.some(other => path.startsWith(other))) continue;
    files.set(path, readText(path));
  }
  for (const file of siblings) if (!files.has(file)) files.set(file, readText(file));
  for (const file of workerTargets(sources)?.get(root)?.extra ?? []) {
    if (trackedFiles.has(file) && !tests.has(file)) files.set(file, readText(file));
  }
  return files;
}

// A build script may stage a file in a different crate. Keep every public
// declaration blocking until its target is known. A missing route never
// grants test privileges or replaces an existing compiler diagnostic.
/** @param {Map<string, UnknownVisibility>} unknown @param {ReadonlySet<string>} authored
 * @param {ReadonlyMap<string, unknown>} roots @param {ReadonlySet<string>} reachable
 * @param {ReadonlySet<string>} tests */
function addMissingTargets(unknown, authored, roots, reachable, tests) {
  for (const path of authored) {
    if (!path.endsWith(".rs") || reachable.has(path) || tests.has(path) || roots.has(path) || unknown.has(path)) continue;
    unknown.set(path, { crateRoot: path, crateName: JSON.stringify(path), detached: true,
      reason: "no tracked Cargo target or module route reaches this file" });
  }
}

// A staging script locates a missing build edge. Its destination may be a
// library even when the enclosing command runs tests. Never infer visibility.
/** @param {Map<string, UnknownVisibility>} unknown @param {PythonScopes} scopes */
function locateStaging(unknown, scopes) {
  for (const [driver, scope] of [...scopes].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    for (const [line, files] of scope.copies) {
      for (const path of files) {
        const info = unknown.get(path);
        if (!info?.detached || info.staging) continue;
        const staging = "verify the destination Cargo target and all consumers of the copy at " +
          JSON.stringify(driver) + ":" + line;
        unknown.set(path, { ...info, staging });
      }
    }
  }
}
/** @param {Sources} sources @param {ReadonlySet<string>} authored
 * @param {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} graph @param {PythonScopes} scopes
 * @param {ReturnType<typeof import("./rust-build-evidence.mjs").compiledRoles>} [builds] */
export function rustVisibility(sources, authored, graph, scopes, builds = []) {
  const { tests, reachable, unverified } = graph;
  const proofs = guardedExampleEdges(graph, new Set([...(graph.proofs ?? [])].filter(file => {
    if (unverified || tests.has(file) || !graph.inclusions.get(file)?.some(edge => edge.proof)) return false;
    let valid = true;
    const proof = tokenize(sources.readText(file), "rs", () => { valid = false; });
    return valid && proofOperations(proof);
  })), sources);
  /** @type {Sites} */
  const internal = new Map();
  /** @type {Map<string, UnknownVisibility>} */
  const unknown = new Map();
  const roots = libraryRoots(sources);
  const native = nativeEvidence(sources, authored, roots);
  const snapshot = oracleSnapshot(sources, graph, native.snapshot);
  // An unresolved inclusion may add a route into any crate. It invalidates
  // a negative visibility proof without establishing a second inclusion.
  const unresolved = unverified && "unresolved Rust module or inclusion at " + JSON.stringify(unverified.file) + ":" + unverified.line;
  const prefixes = [...roots.keys()].map(root => posix.dirname(root) === "." ? "" : posix.dirname(root) + "/");
  const cargoProof = cargoVisibility(sources, (dir, files, matrix, compile, failure, wasmManifest, tree) => {
    // Instrumenting dependencies could trip deny(warnings) or alter caller diagnostics.
    const originals = new Map();
    try {
      for (const [path, staged] of files) {
        if (!snapshot.changed(path)) continue;
        const target = join(dir, path);
        originals.set(target, sources.readText(path));
        writeFileSync(target, staged);
      }
      return verifyConfigurations(dir, files, matrix, compile, failure, native, { sources, wasmManifest, tree });
    } finally {
      for (const [target, original] of originals) writeFileSync(target, original);
    }
  }, native.flags, native.observe);
  try {
    for (const [root, { edition, crateName, manifest }] of roots) {
      const siblings = siblingModules(graph, root, manifest, sources.trackedFiles);
      const files = crateSourceFiles(root, prefixes, snapshot, tests, siblings);
      if (!native.required(root) && !moduleRoot(graph, root, files) ||
          ![...files].some(([path, text]) => authored.has(path) && /\bpub\b/u.test(text))) continue;
      const result = edition ? inspectCrate(root, files, edition, cargoProof, manifest, tests, proofs, sources.trackedFiles, sources.generated, native)
        : { sites: null, reason: "missing or invalid edition in Cargo.toml" };
      const { sites, reason } = result;
      const shared = ambiguousSites(graph, root, result);
      for (const path of files.keys()) {
        if (!authored.has(path)) continue;
        if (!sites || shared.has(path) || unresolved) {
          internal.delete(path);
          const detail = shared.has(path) ? "shared across multiple module inclusions" :
            (reason ?? unresolved ?? "Rust compiler could not verify crate");
          unknown.set(path, { crateRoot: root, crateName, reason: detail, unresolved });
          continue;
        }
        if (unknown.has(path)) continue;
        const next = privateIndices(path, sources.readText(path), sites, native);
        const existing = internal.get(path);
        if (!existing) internal.set(path, next);
        else for (const index of existing) if (!next.has(index)) existing.delete(index);
      }
    }
  } finally {
    cargoProof.close();
  }
  if (reachable?.size && !unverified && sources.cargo().size) {
    addMissingTargets(unknown, authored, roots, reachable, documentedFixtures(sources, graph, internal));
    locateStaging(unknown, scopes);
  }
  const staged = stagedInputs(sources, graph, scopes, builds, unknown);
  const options = commandOptions(graph, builds);
  const evidence = native.finish(internal, unknown, cargoProof.statusVerified);
  cargoProof.reportIncompleteWorkers(evidence.failures);
  reviewedExamples(sources, graph, internal, unknown, evidence.failures);
  return { internal, unknown, roots, staged, options, native: evidence, oracles: snapshot.oracleSites(internal) };
}
/** @param {ReadonlyMap<string, UnknownVisibility>} unknown @param {ReadonlySet<string>} pending */
export function createUnknownVisibilityTracker(unknown, pending) {
  /** @type {Map<string, {crateName: string, reasons: Set<string>, files: Set<string>,
   * sites: import("./diagnostics.mjs").FindingLocation[]}>} */
  const groups = new Map();
  return {
    /** @param {string} path @param {import("./protobuf-lex.mjs").Token} token */
    record(path, token) {
      // The blocking regeneration prerequisite already owns this uncertainty.
      if (pending.has(path)) return;
      const meta = unknown.get(path);
      if (!meta) return;
      let group = groups.get(meta.crateRoot);
      if (!group) {
        group = { crateName: meta.crateName, reasons: new Set(), files: new Set(), sites: [] };
        groups.set(meta.crateRoot, group);
      }
      group.reasons.add(meta.reason);
      if (meta.staging) group.reasons.add(meta.staging);
      if (meta.unresolved) group.reasons.add(meta.unresolved);
      group.files.add(path);
      group.sites.push({ file: path, line: token.line, column: token.column ?? 1 });
    },
    /** @param {ReturnType<typeof import("./diagnostics.mjs").createDiagnosticCollector> | null} collector
     * @param {(file: string, line: number, message: string) => void} report
     */
    flush(collector, report) {
      for (const crateRoot of [...groups.keys()].sort()) {
        const info = groups.get(crateRoot);
        if (!info) continue;
        const sites = info.sites.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 :
          a.line - b.line || a.column - b.column);
        const preview = sites.slice(0, 10).map(site => site.file + ":" + site.line + ":" + site.column);
        const more = sites.length > preview.length ? " (+" + (sites.length - preview.length) + " more)" : "";
        const declarations = sites.length === 1 ? "1 declaration" : sites.length + " declarations";
        const files = info.files.size === 1 ? "1 file" : info.files.size + " files";
        const message = "insufficient compiler evidence to exclude handwritten public APIs in " + info.crateName +
          " (" + [...info.reasons].sort().join(", ") + "). Verify " + declarations + " across " + files +
          " in all supported builds, including " + preview.join(", ") + more;
        collector?.add({
          rule: "EVIDENCE-004", file: crateRoot, line: 1, authoritativeSource: crateRoot,
          relatedFindings: sites.length, relatedLocations: sites, classification: "insufficient-verification-evidence",
          remediation: "verify-rust-visibility-across-supported-builds", message,
        });
        report(crateRoot, 1, message);
      }
    },
  };
}
