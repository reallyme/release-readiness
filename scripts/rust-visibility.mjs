// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";
import { tokenize, MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {ReadonlyMap<string,string>} Files
 * @typedef {Readonly<Record<string,unknown>>} RecordValue
 * @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {Map<string,Set<number>>} Sites
 */

const MAX_FEATURES = 5;
const MAX_CRATE_BYTES = 32 * 1024 * 1024;

/** @param {unknown} value @returns {value is RecordValue} */
function record(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// No Cargo execution, build scripts, proc-macro dependencies or arbitrary
// filesystem inputs. Incomplete compilations cannot certify private items.
/** @param {Tokens} tokens @param {Set<string>} features */
function supported(tokens, features) {
  for (const [i, token] of tokens.entries()) {
    const next = tokens[i + 1]?.value;
    if (["include", "include_bytes", "include_str"].includes(token.value) && next === "!") {
      if (!isSafeRepoPath(tokens[i + 3]?.literal) || tokens[i + 4]?.value !== ")") return false;
    }
    if (token.value === "path" && next === "=" && !isSafeRepoPath(tokens[i + 2]?.literal)) return false;
    if (token.value === "feature" && next === "=") {
      const name = tokens[i + 2]?.literal;
      if (!name || !/^[A-Za-z0-9_+.-]+$/u.test(name)) return false;
      features.add(name);
    }
    if (["cfg", "cfg_attr"].includes(token.value) && next === "(" && !knownConfiguration(tokens, i + 1)) return false;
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
          typeof span.byte_start !== "number" || !files.has(span.file_name)) continue;
      if (singleExpansion(span, files)) sites.add(span.file_name + ":" + span.byte_start);
    }
  }
  return sites;
}

/** @param {string} dir @param {string} root @param {Files} files @param {string[]} features @param {string} edition */
function compileConfigurations(dir, root, files, features, edition) {
  /** @type {Set<string> | null} */
  let privateSites = null;
  for (let bits = 0; bits < 2 ** features.length; bits++) {
    const cfg = features.flatMap((name, index) => bits & (1 << index) ? ["--cfg", `feature="${name}"`] : []);
    const result = spawnSync("rustc", [
      "--edition=" + edition, "--crate-name=visibility_check", "--crate-type=lib", "--emit=metadata",
      "--error-format=json", "--force-warn=unreachable-pub", "--force-warn=unnameable-types",
      "--allow=dead-code", ...cfg, root,
    ], {
      cwd: dir, timeout: 10_000, maxBuffer: MAX_SOURCE_BYTES, encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: process.env.HOME, RUSTUP_HOME: process.env.RUSTUP_HOME },
    });
    if (result.status !== 0 || result.error) return null;
    const sites = unreachableSites(result.stderr, files);
    if (!sites) return null;
    if (privateSites === null) privateSites = sites;
    else for (const site of privateSites) if (!sites.has(site)) privateSites.delete(site);
    if (!privateSites.size) break;
  }
  return privateSites;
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
      if (!isSafeRepoPath(path) || size > MAX_SOURCE_BYTES || total > MAX_CRATE_BYTES) return null;
      let valid = true;
      const tokens = tokenize(source, "rs", () => { valid = false; });
      if (!valid || !supported(tokens, features)) return null;
      mkdirSync(join(dir, posix.dirname(path)), { recursive: true });
      writeFileSync(join(dir, path), source, { flag: "wx" });
    }
    return compileConfigurations(dir, root, files, [...features], edition);
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Rustc reports UTF-8 byte offsets. Resolve each pub token once, even if
// several declarations share a line or a comment contains non-ASCII text.
/** @param {string} path @param {string} source @param {ReadonlySet<string>} sites */
function privateIndices(path, source, sites) {
  const result = new Set();
  let previous = 0;
  let bytes = 0;
  for (const [index, token] of tokenize(source, "rs", () => {}).entries()) {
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
  /** @type {Map<string, string | null>} */
  const roots = new Map();
  const manifests = cargo();
  for (const path of trackedFiles) {
    if (!/(?:^|\/)src\/lib\.rs$/u.test(path)) continue;
    const dir = posix.dirname(posix.dirname(path));
    if (!trackedFiles.has(posix.join(dir, "Cargo.toml"))) roots.set(path, "2024");
    else if (!manifests.has(dir)) roots.set(path, null);
  }
  for (const [dir, manifest] of manifests) {
    const path = record(manifest.lib) ? manifest.lib.path ?? "src/lib.rs" : "src/lib.rs";
    if (!isSafeRepoPath(path)) continue;
    const root = posix.join(dir, path);
    if (trackedFiles.has(root)) roots.set(root, libraryEdition(dir, manifests));
  }
  return roots;
}

/** @param {string} root @param {ReadonlyArray<string>} prefixes @param {Sources} sources */
function crateSourceFiles(root, prefixes, { trackedFiles, readText }) {
  const prefix = posix.dirname(root) === "." ? "" : posix.dirname(root) + "/";
  const nested = prefixes.filter(other => other !== prefix && other.startsWith(prefix));
  const files = new Map();
  for (const path of trackedFiles) {
    if (!path.endsWith(".rs") || !path.startsWith(prefix)) continue;
    if (nested.some(other => path.startsWith(other))) continue;
    files.set(path, readText(path));
  }
  return files;
}

/** @param {Sources} sources @param {ReadonlySet<string>} authored @param {ReadonlySet<string>} shared */
export function rustVisibility(sources, authored, shared) {
  /** @type {Sites} */
  const internal = new Map();
  /** @type {Set<string>} */
  const unknown = new Set();
  const roots = libraryRoots(sources);
  const prefixes = [...roots.keys()].map(root => posix.dirname(root) === "." ? "" : posix.dirname(root) + "/");
  for (const [root, edition] of roots) {
    const files = crateSourceFiles(root, prefixes, sources);
    if (!/\bmod\b/u.test(sources.readText(root)) ||
        ![...files.keys()].some(path => authored.has(path) && /\bpub\b/u.test(files.get(path)))) continue;
    const sites = edition ? inspectCrate(root, files, edition) : null;
    for (const [path, source] of files) {
      if (!authored.has(path)) continue;
      if (!sites || shared.has(path)) {
        internal.delete(path);
        unknown.add(path);
        continue;
      }
      if (unknown.has(path)) continue;
      const next = privateIndices(path, source, sites);
      const existing = internal.get(path);
      if (!existing) internal.set(path, next);
      else for (const index of existing) if (!next.has(index)) existing.delete(index);
    }
  }
  return { internal, unknown };
}
