// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";
import { tokenize, MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { commandOptions, stagedInputs } from "./rust-fixtures.mjs";
import { metadataDepth, testModuleBody } from "./rust-targets.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {ReadonlyMap<string,string>} Files
 * @typedef {Readonly<Record<string,unknown>>} RecordValue
 * @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {Map<string,Set<number>>} Sites
 * @typedef {Readonly<{crateRoot: string, crateName: string, reason: string, unresolved?: string, detached?: boolean, staging?: string}>} UnknownVisibility
 * @typedef {import("./protobuf-package-surface.mjs").PythonAnalysis["scopes"]} PythonScopes
 */

const MAX_FEATURES = 5;
const MAX_CRATE_BYTES = 32 * 1024 * 1024;
const MAX_VISIBILITY_PROBES = 32;

/** @param {unknown} value @returns {value is RecordValue} */
function record(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Only resolve parent segments when the literal is relative to a known
// invocation site and the normalized target is part of the staged crate.
/** @param {string | undefined} literal @param {string} path @param {Files} files @param {boolean} direct */
function stagedPath(literal, path, files, direct) {
  if (!literal) return false;
  if (isSafeRepoPath(literal)) return true;
  if (!direct || posix.isAbsolute(literal) || /[\\:\x00-\x1f\x7f]/u.test(literal)) return false;
  const target = posix.join(posix.dirname(path), literal);
  return isSafeRepoPath(target) && files.has(target);
}

/** @param {Tokens} tokens @param {number} i @param {string} path @param {Files} files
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
    stagedPath(tokens[i + 3]?.literal, path, files, depth === 0);
}

// A cfg(test) module is absent from every production build. Keep its tokens
// for the independent contract and codec checks. A macro can consume a
// module as data and re-emit its contents without the guard.
/** @param {Tokens} tokens */
function inlineTests(tokens) {
  const indices = new Set();
  let depth = 0;
  let braces = 0;
  let test = false;
  for (const [i, token] of tokens.entries()) {
    depth = metadataDepth(tokens, i, depth);
    if (!depth && !braces && testModuleBody(tokens, i)) test = true;
    if (token.value === "{") braces++;
    if (token.value === "}") {
      braces--;
      if (!braces) test = false;
    }
    if (test) indices.add(i);
  }
  return indices;
}

// No Cargo execution, build scripts, proc-macro dependencies or arbitrary
// filesystem inputs. Incomplete compilations cannot certify private items.
/** @param {Tokens} tokens @param {Set<string>} features @param {string} path @param {Files} files
 * @param {ReadonlySet<number>} tests */
function supported(tokens, features, path, files, tests) {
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
    if ((include || token.value === "path" && assignment) && !supportedPath(tokens, i, path, files, depth, braces)) return false;
    if (token.value === "feature" && assignment) {
      const name = tokens[i + 2]?.literal;
      if (!name || !/^[A-Za-z0-9_+.-]+$/u.test(name)) return false;
      features.add(name);
    }
    if (depth && ["cfg", "cfg_attr"].includes(token.value) && next === "(" && !knownConfiguration(tokens, i + 1)) {
      return false;
    }
  }
  return features.size <= MAX_FEATURES;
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

/** @param {string} source @param {number} offset */
function directVisibility(source, offset) {
  const bytes = Buffer.from(source);
  if (bytes.toString("utf8", offset, offset + 3) !== "pub") return false;
  const position = bytes.toString("utf8", 0, offset).length;
  const tokens = tokenize(source, "rs", () => {});
  let depth = 0;
  for (const [i, token] of tokens.entries()) {
    if (token.value === "pub" && token.offset === position) return depth === 0;
    depth = metadataDepth(tokens, i, depth);
  }
  return false;
}

/** @param {string} dir @param {string[]} args */
function runCompiler(dir, args) {
  return spawnSync("rustc", args, {
    cwd: dir, timeout: 10_000, maxBuffer: MAX_SOURCE_BYTES, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, RUSTUP_HOME: process.env.RUSTUP_HOME },
  });
}

// An unrelated compilation failure is never evidence that the item exists.
/** @param {string} output @param {string} path @param {number} start */
function reportsInvalidRestriction(output, path, start) {
  for (const line of output.trim().split("\n")) {
    if (!line) continue;
    /** @type {unknown} */
    const diagnostic = JSON.parse(line);
    if (!record(diagnostic) || diagnostic.level !== "error" ||
        !record(diagnostic.code) || diagnostic.code.code !== "E0433" ||
        !Array.isArray(diagnostic.spans)) continue;
    for (const span of diagnostic.spans) {
      if (record(span) && span.is_primary === true && typeof span.file_name === "string" &&
          posix.normalize(span.file_name) === path && span.byte_start === start &&
          span.byte_end === start + "super".length) return true;
    }
  }
  return false;
}

// A missing unreachable_pub warning can mean either an exported item or an
// item compiled out of this build. Ask rustc to distinguish them on a staged
// copy. The restriction parses as a visibility, but `super` cannot resolve
// after `crate::`. An inactive item is removed before name resolution.
/** @param {string} dir @param {string[]} args @param {Files} files @param {string} site */
function activeInBuild(dir, args, files, site) {
  const split = site.lastIndexOf(":");
  const path = site.slice(0, split);
  const offset = Number(site.slice(split + 1));
  const source = files.get(path);
  if (!source || !Number.isSafeInteger(offset) || offset < 0) return null;
  // A visibility captured by a macro could select a different match arm.
  if (!directVisibility(source, offset)) return null;
  const bytes = Buffer.from(source);
  const prefix = "pub(in crate::";
  const changed = Buffer.concat([bytes.subarray(0, offset), Buffer.from(prefix + "super)"), bytes.subarray(offset + 3)]);
  const staged = join(dir, path);
  try {
    writeFileSync(staged, changed);
    const result = runCompiler(dir, args);
    if (result.error || result.status === null) return null;
    if (result.status === 0) return unreachableSites(result.stderr, files) === null ? null : false;
    return reportsInvalidRestriction(result.stderr, path, offset + prefix.length) ? true : null;
  } finally {
    writeFileSync(staged, bytes);
  }
}

/** @param {string} dir @param {string} root @param {Files} files @param {string[]} features @param {string} edition */
function compileConfigurations(dir, root, files, features, edition) {
  const builds = [];
  /** @type {Set<string>} */
  const privateSites = new Set();
  for (let bits = 0; bits < 2 ** features.length; bits++) {
    const cfg = features.flatMap((name, index) => bits & (1 << index) ? ["--cfg", `feature="${name}"`] : []);
    const args = [
      "--edition=" + edition, "--crate-name=visibility_check", "--crate-type=lib", "--emit=metadata",
      "--error-format=json", "--force-warn=unreachable-pub", "--force-warn=unnameable-types",
      "--allow=dead-code", ...cfg, root,
    ];
    const result = runCompiler(dir, args);
    if (result.error) return { sites: null, reason: "rustc unavailable or resource limit reached" };
    if (result.status !== 0) {
      return { sites: null, reason: "standalone rustc could not compile the crate" };
    }
    const sites = unreachableSites(result.stderr, files);
    if (!sites) return { sites: null, reason: "rustc reported errors or malformed diagnostics" };
    builds.push({ args, sites });
    for (const site of sites) privateSites.add(site);
  }
  let remaining = MAX_VISIBILITY_PROBES;
  for (const site of privateSites) {
    for (const { args, sites } of builds) {
      if (sites.has(site)) continue;
      if (!remaining) return { sites: null, reason: "conditional visibility verification limit reached" };
      remaining--;
      const active = activeInBuild(dir, args, files, site);
      if (active === null) return { sites: null, reason: "rustc could not verify conditional item visibility" };
      if (active) {
        privateSites.delete(site);
        break;
      }
    }
  }
  return { sites: privateSites, reason: null };
}

/** @param {string} root @param {Files} files @param {string} edition */
function inspectCrate(root, files, edition) {
  const dir = mkdtempSync(join(tmpdir(), "rust-visibility-"));
  try {
    const features = new Set();
    let total = 0;
    for (const [path, source] of files) {
      const size = Buffer.byteLength(source);
      total += size;
      if (!isSafeRepoPath(path) || size > MAX_SOURCE_BYTES || total > MAX_CRATE_BYTES) {
        return { sites: null, reason: "crate source exceeds verification size limit" };
      }
      let valid = true;
      const tokens = tokenize(source, "rs", () => { valid = false; });
      if (!valid || !supported(tokens, features, path, files, inlineTests(tokens))) {
        return { sites: null, reason: "unsupported cfg, macro, or external include" };
      }
      mkdirSync(join(dir, posix.dirname(path)), { recursive: true });
      writeFileSync(join(dir, path), source, { flag: "wx" });
    }
    return compileConfigurations(dir, root, files, [...features], edition);
  } catch {
    return { sites: null, reason: "standalone rustc inspection failed" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Rustc reports UTF-8 byte offsets. Resolve each pub token once, even if
// several declarations share a line or a comment contains non-ASCII text.
/** @param {string} path @param {string} source @param {ReadonlySet<string>} sites */
function privateIndices(path, source, sites) {
  const tokens = tokenize(source, "rs", () => {});
  const result = inlineTests(tokens);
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
function libraryRoots({ trackedFiles, cargo }) {
  /** @type {Map<string, {edition: string | null, crateName: string}>} */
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
    roots.set(root, { edition: libraryEdition(dir, manifests), crateName });
  }
  return roots;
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
  for (const [root, { edition, crateName }] of roots) {
    const files = crateSourceFiles(root, prefixes, sources, tests);
    if (!/\bmod\b/u.test(sources.readText(root)) ||
        ![...files].some(([path, text]) => authored.has(path) && /\bpub\b/u.test(text))) continue;
    // A diagnostic from one Cargo invocation cannot prove privacy across
    // feature combinations or source revisions. Use only our fresh builds.
    const { sites, reason } = edition ? inspectCrate(root, files, edition)
      : { sites: null, reason: "missing or invalid edition in Cargo.toml" };
    for (const [path, source] of files) {
      if (!authored.has(path)) continue;
      if (!sites || shared.has(path) || unresolved) {
        internal.delete(path);
        const detail = shared.has(path) ? "shared across multiple module inclusions" :
          (reason ?? unresolved ?? "standalone rustc could not verify crate");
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
