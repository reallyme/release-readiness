// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { detectDependencyCycles } from "./architecture-graph.mjs";
import { scrubJavaScriptCommentsAndStrings } from "./core-scrub.mjs";
import { createDiagnosticCollector } from "./diagnostics.mjs";
import { inspectJavaScript } from "./typescript-api.mjs";
import { validateComplexityOptions } from "./source-complexity.mjs";
import { MAX_PRODUCTION_SOURCE_LINES, MAX_SEPARATE_TEST_SOURCE_LINES } from "./core-source-limits.mjs";

export { createDiagnosticCollector };

// Applies equivalent architectural, size (500 production / 800 test),
// dependency-direction, cycle-freedom, and error-surface discipline to
// @reallyme/release-readiness itself.

export const SELF_PRODUCTION_HARD_LINES = MAX_PRODUCTION_SOURCE_LINES;
export const SELF_TEST_HARD_LINES = MAX_SEPARATE_TEST_SOURCE_LINES;

// Leaf foundation modules that must not import higher-level orchestrators.
const FOUNDATION_MODULES = new Set([
  "scripts/diagnostics.mjs",
  "scripts/core-scrub.mjs",
]);

/** @typedef {Readonly<Record<string, unknown>>} Details
 * @typedef {(rule: string, details: Details) => void} Report
 * @typedef {NonNullable<ReturnType<typeof validateComplexityOptions>>} Limits
 * @typedef {ReturnType<typeof inspectJavaScript>} Inspection
 */

/** @param {string} text */
function countLines(text) {
  if (text.length === 0) return 0;
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

// A legacy function may retain its current measured complexity. The record
// expires as soon as it changes, including when the function shrinks. File
// sizes, module direction and error handling never consult this inventory.
/** @param {string} file @param {string} name @param {number} branches @param {number} nesting */
function complexityKey(file, name, branches, nesting) {
  return [file, name, branches, nesting].join("\t");
}

/** @param {string} text @param {(message: string) => void} fail */
function parseComplexityBaseline(text, fail) {
  /** @type {Map<string, number>} */
  const baseline = new Map();
  for (const [index, raw] of text.split(/\r?\n/u).entries()) {
    if (!raw || raw.startsWith("#")) continue;
    const fields = raw.split("\t");
    if (fields.length !== 4 || !fields[0]?.endsWith(".mjs") || !fields[1] ||
        fields.slice(2).some(field => !/^\d+$/u.test(field) || !Number.isSafeInteger(Number(field)))) {
      fail("invalid complexity baseline entry on line " + (index + 1));
      continue;
    }
    baseline.set(raw, (baseline.get(raw) ?? 0) + 1);
  }
  return baseline;
}

/** @param {string} path @param {Inspection} inventory @param {Map<string, number>} baseline
 * @param {Limits} limits @param {Report} add
 */
function checkStructure(path, inventory, baseline, limits, add) {
  const { imports, functions, publicSymbols, responsibilities } = inventory;
  if (limits.maxImports !== undefined && imports.length > limits.maxImports) {
    add("SOURCE-005", { file: path, message: path + " exceeds the dependency fan-out limit" });
  }
  if (limits.maxPublicSymbols !== undefined && publicSymbols > limits.maxPublicSymbols) {
    add("SOURCE-006", { file: path, message: path + " exceeds the public symbol limit" });
  }
  if (limits.maxResponsibilities !== undefined && responsibilities > limits.maxResponsibilities) {
    add("SOURCE-006", { file: path, message: path + " exceeds the top-level type limit" });
  }
  for (const { name, complexity, nesting, lines } of functions) {
    if (limits.maxFunctionLines !== undefined && lines > limits.maxFunctionLines) {
      add("SOURCE-003", { file: path, symbol: name, message: path + " function " + name + " spans " + lines + " lines" });
    }
    const tooComplex = complexity > (limits.maxFunctionComplexity ?? Infinity);
    if (!tooComplex && nesting <= (limits.maxNestingDepth ?? Infinity)) continue;
    const key = complexityKey(path, name, complexity, nesting);
    const count = baseline.get(key);
    if (count) {
      if (count === 1) baseline.delete(key);
      else baseline.set(key, count - 1);
    } else {
      add(tooComplex ? "SOURCE-003" : "SOURCE-004", {
        file: path,
        symbol: name,
        message: path + " function " + name + " has complexity " + complexity + " and nesting depth " + nesting,
      });
    }
  }
  return imports.filter(specifier => specifier.startsWith("."))
    .map(specifier => posix.join(posix.dirname(path), specifier));
}

/** @param {string} filePath @param {string} text @param {Inspection} inventory @param {Report} add */
function checkImplementation(filePath, text, inventory, add) {
  const directives = scrubJavaScriptCommentsAndStrings(text, { preserveComments: true });
  if (/\/\/[^\n]*(?:@ts-ignore|@ts-nocheck|eslint-disable)/u.test(directives) ||
      /\/\*[\s\S]*?(?:@ts-ignore|@ts-nocheck|eslint-disable)[\s\S]*?\*\//u.test(directives)) {
    add("SOURCE-003", { file: filePath, message: filePath + " contains a forbidden suppression directive" });
  }
  if (inventory.wildcard) {
    add("ARCH-005", { file: filePath, message: filePath + " must not use wildcard re-exports" });
  }
  if (inventory.throwsGenericError) {
    add("SAFETY-001", { file: filePath, message: filePath + " must throw a domain-specific error" });
  }
}

/** @param {Readonly<{trackedFiles: ReadonlySet<string>, readText: (file: string) => string,
 * baselinePath?: string | null, complexity?: unknown, collector?: {add: (entry: Details) => unknown} | null}>} input
 */
export function verifySelfCompliance({
  trackedFiles,
  readText,
  baselinePath = null,
  complexity = null,
  collector = null,
}) {
  const limits = validateComplexityOptions(complexity, "JavaScript") ?? {};
  /** @type {Details[]} */
  const diagnostics = [];
  /** @type {Report} */
  const add = (rule, details) => {
    const entry = { rule, ...details };
    diagnostics.push(entry);
    collector?.add(entry);
  };

  /** @type {Map<string, number>} */
  let baseline = new Map();
  if (baselinePath !== null) {
    let baselineText;
    try {
      baselineText = readText(baselinePath);
    } catch {
      add("SOURCE-001", { file: baselinePath, message: `self-compliance baseline ${baselinePath} is missing or unreadable` });
      baselineText = null;
    }
    if (baselineText !== null) {
      baseline = parseComplexityBaseline(baselineText, (message) => {
        add("SOURCE-001", { file: baselinePath, message });
      });
    }
  }

  const mjsFiles = [...trackedFiles]
    .filter((path) => /\.(?:[cm]?js|[cm]?ts|py)$/u.test(path))
    .sort();
  /** @type {Map<string, Set<string>>} */
  const adjacency = new Map();

  for (const filePath of mjsFiles) {
    const isTest = filePath.startsWith("test/");
    const text = readText(filePath);
    const lines = countLines(text);
    const hardLimit = isTest ? SELF_TEST_HARD_LINES : SELF_PRODUCTION_HARD_LINES;
    if (lines > hardLimit) {
      add("SOURCE-001", {
        file: filePath,
        message: filePath + " has " + lines + " lines, exceeding the " + hardLimit + "-line hard ceiling",
      });
    }

    if (!isTest && !filePath.endsWith(".py")) {
      const inventory = inspectJavaScript(filePath, text);
      checkImplementation(filePath, text, inventory, add);
      const deps = checkStructure(filePath, inventory, baseline, limits, add);
      adjacency.set(filePath, new Set(deps));

      if (FOUNDATION_MODULES.has(filePath) && deps.length > 0) {
        add("ARCH-001", {
          file: filePath,
          message: `foundation module ${filePath} must not import other internal modules (${deps.join(", ")})`,
        });
      }
      if (filePath.startsWith("scripts/") && filePath !== "scripts/run-consumer-check.mjs" &&
          filePath !== "scripts/check_release_readiness.mjs" && deps.includes("core.mjs")) {
        add("ARCH-001", {
          file: filePath,
          message: `policy module ${filePath} must not depend upward on core.mjs`,
        });
      }
    }
  }

  for (const key of baseline.keys()) {
    add("SOURCE-003", { file: baselinePath, message: "stale complexity baseline for " + key });
  }
  for (const cycle of detectDependencyCycles(adjacency)) {
    add("ARCH-002", {
      file: cycle[0],
      message: `circular internal module import detected: ${cycle.join(" -> ")}`,
    });
  }

  return { ok: diagnostics.length === 0, diagnostics };
}
