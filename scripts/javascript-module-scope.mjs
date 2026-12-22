// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";

/** @param {unknown} value @returns {value is Readonly<Record<string, unknown>>} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} target @param {(target: string) => boolean} accepts @param {number} depth @returns {boolean} */
function staticTargets(target, accepts, depth = 0) {
  if (typeof target === "string") return accepts(target);
  return depth < 8 && record(target) && Object.keys(target).length > 0 &&
    Object.values(target).every(value => staticTargets(value, accepts, depth + 1));
}

/** @param {string} target */
function localFile(target) {
  return /^\.\/(?:[\w-]+\/)*[\w.-]+\.[cm]?[jt]sx?$/u.test(target);
}

// Package import conditions can select local implementations without opening a
// package to consumers. Every branch must stay within the same tracked package.
/** @param {unknown} imports @param {string} directory @param {ReadonlySet<string>} files
 * @param {(file:string) => boolean} [allowed] */
export function privateLocalImports(imports, directory, files, allowed = () => true) {
  if (!record(imports) || !directory || posix.normalize(directory) !== directory) return false;
  return Object.entries(imports).every(([key, value]) => /^#[\w-]+$/u.test(key) &&
    staticTargets(value, target => {
      const path = posix.join(directory, target);
      if (!localFile(target) || !files.has(path) || !allowed(path)) return false;
      for (let parent = posix.dirname(path); parent !== directory; parent = posix.dirname(parent)) {
        if (parent === posix.dirname(parent) || files.has(posix.join(parent, "package.json"))) return false;
      }
      return true;
    }));
}

/** @param {unknown} exports @param {string} directory @param {ReadonlySet<string>} generated */
export function generatedPackageExports(exports, directory, generated) {
  return record(exports) && Object.entries(exports).every(([key, value]) =>
    /^(?:\.|\.\/(?:[\w-]+\/)*[\w-]+)$/u.test(key) &&
    staticTargets(value, target => localFile(target) && generated.has(posix.join(directory, target))));
}

/** @param {string} base @param {unknown} pattern */
function aliasTarget(base, pattern) {
  if (typeof pattern !== "string" || !/^(?:\.{1,2}\/)*[\w.*\/-]+$/u.test(pattern) ||
      pattern.split("*").length > 2 || pattern.includes("//")) return;
  const relative = pattern.replace(/^(?:\.{1,2}\/)+/u, "");
  if (relative !== "." && relative.split("/").some(part => part === "." || part === "..")) return;
  const normalized = posix.normalize(posix.join(base, pattern));
  if (normalized === ".." || normalized.startsWith("../")) return;
  return normalized;
}

/** @param {string} file @param {string} pattern */
function potentialAlias(file, pattern) {
  // TS can substitute the implementation extension for an import spelled .js.
  const target = pattern.replace(/\.[cm]?[jt]sx?$/u, "");
  const name = file.replace(/\.[cm]?[jt]sx?$/u, "");
  const wildcard = target.indexOf("*");
  if (wildcard < 0) return name === target || name === target + "/index";
  const prefix = target.slice(0, wildcard);
  const suffix = target.slice(wildcard + 1);
  /** @param {string} candidate */
  const matches = candidate => candidate.length >= prefix.length + suffix.length &&
    candidate.startsWith(prefix) && candidate.endsWith(suffix);
  return matches(name) || (posix.basename(name) === "index" && matches(posix.dirname(name)));
}

// Alias targets are ambiguous only within their resolved local paths. Treat
// every matching target as exposed even if the alias is unused. Language
// service plugins do not select the compiler's import targets.
/** @param {string} config @param {string} source @param {ReadonlySet<string>} candidates */
export function aliasExposures(config, source, candidates) {
  try {
    const parsed = JSON.parse(source);
    const options = parsed?.compilerOptions;
    if (!record(parsed) || parsed.extends !== undefined || !record(options)) return candidates;
    const directory = posix.dirname(config);
    const hasBase = Object.hasOwn(options, "baseUrl");
    const base = hasBase ? aliasTarget(directory, options.baseUrl) : directory;
    if (base === undefined || base.includes("*")) return candidates;
    if (hasBase && base === ".") return candidates;
    const result = new Set([...candidates].filter(file => hasBase && file.startsWith(base + "/")));
    if (!Object.hasOwn(options, "paths")) return result;
    if (!record(options.paths)) return candidates;
    for (const targets of Object.values(options.paths)) {
      if (!Array.isArray(targets) || !targets.length) return candidates;
      for (const target of targets) {
        const normalized = aliasTarget(base, target);
        if (normalized === undefined) return candidates;
        for (const file of candidates) {
          if (potentialAlias(file, normalized)) result.add(file);
        }
      }
    }
    return result;
  } catch {
    return candidates;
  }
}
