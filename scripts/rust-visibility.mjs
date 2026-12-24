// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { cargoResource, cargoVisibility, featureBuilds, libraryRoots } from "./rust-cargo-visibility.mjs";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";
import { tokenize, MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { commandOptions, stagedInputs } from "./rust-fixtures.mjs";
import { metadataDepth, testModule } from "./rust-targets.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {ReadonlyMap<string,string>} Files
 * @typedef {import("./rust-cargo-visibility.mjs").Compile} Compile
 * @typedef {Readonly<Record<string,unknown>>} RecordValue
 * @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {Map<string,Set<number>>} Sites
 * @typedef {Readonly<{crateRoot: string, crateName: string, reason: string, unresolved?: string, detached?: boolean, staging?: string}>} UnknownVisibility
 * @typedef {import("./protobuf-package-surface.mjs").PythonAnalysis["scopes"]} PythonScopes
 */

const MAX_CRATE_BYTES = 32 * 1024 * 1024;

/** @param {unknown} value @returns {value is RecordValue} */
function record(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Only resolve parent segments when the literal is relative to a known
// invocation site and the normalized target is part of the staged crate.
/** @param {string | undefined} literal @param {string} path @param {ReadonlySet<string>} files @param {boolean} direct */
function stagedPath(literal, path, files, direct, data = false) {
  if (!literal) return false;
  if (!data && cargoResource(literal)) return false;
  if (isSafeRepoPath(literal)) return true;
  if (!direct || posix.isAbsolute(literal) || /[\\:\x00-\x1f\x7f]/u.test(literal)) return false;
  const target = posix.join(posix.dirname(path), literal);
  return isSafeRepoPath(target) && (files.has(target) || data && cargoResource(target));
}

/** @param {Tokens} tokens @param {number} i @param {string} path @param {ReadonlySet<string>} files
 * @param {number} depth @param {number} braces */
function supportedPath(tokens, i, path, files, depth, braces) {
  if (tokens[i]?.value === "path") {
    // Inline modules change the base directory. A macro can relocate its
    // input. Only a direct, file-scope attribute has this known anchor.
    const direct = depth === 1 && !braces && tokens[i - 2]?.value === "#" &&
      tokens[i - 1]?.value === "[" && tokens[i + 3]?.value === "]";
    return stagedPath(tokens[i + 2]?.literal, path, files, direct);
  }
  return tokens[i + 2]?.value === "(" && tokens[i + 4]?.value === ")" &&
    stagedPath(tokens[i + 3]?.literal, path, files, depth === 0, tokens[i]?.value !== "include");
}

// A cfg(test) module is absent from every production build. Keep its tokens
// for the independent contract and codec checks. A macro can consume a
// module as data and re-emit its contents without the guard.
/** @param {Tokens} tokens @param {string} [file] @param {ReadonlySet<string>} [tests] */
function testIndices(tokens, file, tests) {
  const indices = new Set();
  let depth = 0;
  let braces = 0;
  let test = false;
  for (const [i, token] of tokens.entries()) {
    depth = metadataDepth(tokens, i, depth);
    const guarded = !depth && !braces && testModule(tokens, i);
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

// A successful host build cannot certify privacy under an unexamined
// conditional compilation branch or through an unresolved inclusion.
/** @param {Tokens} tokens @param {Set<string>} features @param {string} path @param {ReadonlySet<string>} files
 * @param {ReadonlySet<number>} tests */
function unsupportedInput(tokens, features, path, files, tests) {
  let depth = 0;
  let braces = 0;
  for (const [i, token] of tokens.entries()) {
    if (token.value === "{") braces++;
    if (token.value === "}") braces--;
    if (tests.has(i)) continue;
    depth = metadataDepth(tokens, i, depth);
    const next = tokens[i + 1]?.value;
    const include = ["include", "include_bytes", "include_str"].includes(token.value) && next === "!";
    const assignment = depth > 0 && next === "=" && tokens[i + 2]?.value !== "=";
    if ((include || token.value === "path" && assignment) && !supportedPath(tokens, i, path, files, depth, braces)) {
      return "unresolved Rust include or module path";
    }
    if (token.value === "feature" && assignment) {
      const name = tokens[i + 2]?.literal;
      if (!name || !/^[A-Za-z0-9_+.-]+$/u.test(name)) return "invalid Rust feature name";
      features.add(name);
    }
    if (depth && ["cfg", "cfg_attr"].includes(token.value) && next === "(" && !knownConfiguration(tokens, i + 1)) {
      return "unverified conditional compilation target (cfg)";
    }
  }
}

/** @param {Tokens} tokens @param {number} start */
function knownConfiguration(tokens, start) {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const value = tokens[i]?.value;
    if (value === "(") depth++;
    else if (value === ")") {
      if (!--depth) return true;
    } else if (depth === 1 && value === "," && tokens[start - 1]?.value === "cfg_attr") return true;
    else if (!["test", "feature", "all", "any", "not", ",", "=", "<literal>"].includes(value ?? "")) return false;
  }
  return false;
}

/** @param {RecordValue} span @param {Files} files */
function singleExpansion(span, files) {
  if (span.expansion == null) return true;
  const expansion = span.expansion;
  if (!record(expansion) || !record(expansion.span) || expansion.span.expansion != null ||
      typeof expansion.macro_decl_name !== "string") return false;
  const name = expansion.macro_decl_name.slice(0, -1);
  let calls = 0;
  for (const source of files.values()) {
    if (source.includes("macro_export")) return false;
    const tokens = tokenize(source, "rs", () => {});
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

/** @param {string} dir @param {string} root @param {Files} files @param {string[]} features @param {string} edition */
function compileConfigurations(dir, root, files, features, edition) {
  return verifyConfigurations(dir, files, featureBuilds(features), (enabled) => {
    const cfg = enabled.flatMap(name => ["--cfg", `feature="${name}"`]);
    const result = runCompiler(dir, [
      "--edition=" + edition, "--crate-name=visibility_check", "--crate-type=lib", "--emit=metadata",
      "--error-format=json", "--force-warn=unreachable-pub", "--force-warn=unnameable-types",
      "--allow=dead-code", ...cfg, root,
    ]);
    return result.error || result.status === null ? null : { status: result.status, stderr: result.stderr };
  }, "standalone rustc could not compile the crate");
}

/** @param {string} dir @param {Files} files @param {string[][] | null} features
 * @param {Compile} compile @param {string} failure */
function verifyConfigurations(dir, files, features, compile, failure) {
  const builds = [];
  /** @type {Set<string>} */
  const privateSites = new Set();
  if (!features) return { sites: null, reason: "distinct feature configurations exceed the verification budget" };
  const deadline = performance.now() + 300_000;
  for (const enabled of features) {
    if (performance.now() > deadline) return { sites: null, reason: "feature build time budget exhausted" };
    const result = compile(enabled, false);
    if (!result) return { sites: null, reason: "rustc unavailable or resource limit reached" };
    const configuration = enabled.length ? "features " + JSON.stringify(enabled) : "no default features";
    if (result.status !== 0) return { sites: null, reason: (result.failure ?? failure) + " with " + configuration };
    const sites = unreachableSites(result.stderr, files);
    if (!sites) return { sites: null, reason: "rustc reported errors or malformed diagnostics" };
    builds.push({ configuration, probe: () => compile(enabled, true), sites });
    for (const site of sites) privateSites.add(site);
  }
  for (const { probe, sites, configuration } of builds) {
    const missing = new Set([...privateSites].filter(site => !sites.has(site)));
    // Compilers can truncate diagnostics. Only a successful build proves
    // the remaining sites inactive. Retry after removing proven exports.
    while (missing.size) {
      if (performance.now() > deadline) return { sites: null, reason: "conditional probe time budget exhausted" };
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
 * @param {ReadonlySet<string>} tests
 * @param {ReadonlySet<string> | undefined} generated */
function inspectCrate(root, files, edition, cargo, manifest, tests, generated) {
  const dir = mkdtempSync(join(tmpdir(), "rust-visibility-"));
  try {
    const features = new Set();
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
      let valid = true;
      const tokens = tokenize(source, "rs", () => { valid = false; });
      const reason = valid ? unsupportedInput(tokens, features, path, staged, testIndices(tokens, path, tests)) : "invalid Rust source";
      if (reason) return { sites: null, reason: reason + " in " + JSON.stringify(path) };
      if (manifest) continue;
      mkdirSync(join(dir, posix.dirname(path)), { recursive: true });
      writeFileSync(join(dir, path), source, { flag: "wx" });
    }
    // Standalone rustc cannot establish the dependency or build configuration
    // of a package, even when it happens to compile without its dependencies.
    if (manifest) return cargo.inspect(root, files, manifest, features);
    return compileConfigurations(dir, root, files, [...features], edition);
  } catch {
    return { sites: null, reason: "Rust compiler inspection failed" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Rustc reports UTF-8 byte offsets. Resolve each pub token once, even if
// several declarations share a line or a comment contains non-ASCII text.
/** @param {string} path @param {string} source @param {ReadonlySet<string>} sites */
function privateIndices(path, source, sites) {
  const tokens = tokenize(source, "rs", () => {});
  const result = testIndices(tokens);
  let previous = 0;
  let bytes = 0;
  for (const [index, token] of tokens.entries()) {
    if (token.value !== "pub" || token.offset === undefined) continue;
    bytes += Buffer.byteLength(source.slice(previous, token.offset));
    previous = token.offset;
    if (sites.has(path + ":" + bytes)) result.add(index);
  }
  return result;
}

/** @param {string} root @param {ReadonlyArray<string>} prefixes @param {Sources} sources @param {ReadonlySet<string>} tests */
function crateSourceFiles(root, prefixes, { trackedFiles, readText }, tests) {
  const prefix = posix.dirname(root) === "." ? "" : posix.dirname(root) + "/";
  const nested = prefixes.filter(other => other !== prefix && other.startsWith(prefix));
  const files = new Map();
  for (const path of trackedFiles) {
    // A test-only module cannot supply production evidence. If rustc still
    // needs it, compilation fails closed instead of granting privacy.
    if (!path.endsWith(".rs") || !path.startsWith(prefix) || tests.has(path)) continue;
    if (nested.some(other => path.startsWith(other))) continue;
    files.set(path, readText(path));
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
  const { shared, tests, reachable, unverified } = graph;
  /** @type {Sites} */
  const internal = new Map();
  /** @type {Map<string, UnknownVisibility>} */
  const unknown = new Map();
  const roots = libraryRoots(sources);
  // An unresolved inclusion may add a route into any crate. It invalidates
  // a negative visibility proof without establishing a second inclusion.
  const unresolved = unverified &&
    "unresolved Rust module or inclusion at " + JSON.stringify(unverified.file) + ":" + unverified.line;
  const prefixes = [...roots.keys()].map(root => posix.dirname(root) === "." ? "" : posix.dirname(root) + "/");
  const cargoProof = cargoVisibility(sources, verifyConfigurations);
  try {
    for (const [root, { edition, crateName, manifest }] of roots) {
      const files = crateSourceFiles(root, prefixes, sources, tests);
      if (!/\bmod\b/u.test(sources.readText(root)) ||
          ![...files].some(([path, text]) => authored.has(path) && /\bpub\b/u.test(text))) continue;
      const { sites, reason } = edition ? inspectCrate(root, files, edition, cargoProof, manifest, tests, sources.generated)
        : { sites: null, reason: "missing or invalid edition in Cargo.toml" };
      for (const [path, source] of files) {
        if (!authored.has(path)) continue;
        if (!sites || shared.has(path) || unresolved) {
          internal.delete(path);
          const detail = shared.has(path) ? "shared across multiple module inclusions" :
            (reason ?? unresolved ?? "Rust compiler could not verify crate");
          unknown.set(path, { crateRoot: root, crateName, reason: detail, unresolved });
          continue;
        }
        if (unknown.has(path)) continue;
        const next = privateIndices(path, source, sites);
        const existing = internal.get(path);
        if (!existing) internal.set(path, next);
        else for (const index of existing) if (!next.has(index)) existing.delete(index);
      }
    }
  } finally {
    cargoProof.close();
  }
  if (reachable?.size && !unverified && sources.cargo().size) {
    addMissingTargets(unknown, authored, roots, reachable, tests);
    locateStaging(unknown, scopes);
  }
  const staged = stagedInputs(sources, graph, scopes, builds, unknown);
  const options = commandOptions(graph, builds);
  return { internal, unknown, roots, staged, options };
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
