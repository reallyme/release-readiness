// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { detectDependencyCycles } from "./architecture-graph.mjs";
import { scrubJavaScriptCommentsAndStrings } from "./core-scrub.mjs";
import { checkSourceComplexityLimits } from "./source-complexity.mjs";

// Applies equivalent architectural, size (500 production / 800 test),
// dependency-direction, cycle-freedom, and error-surface discipline to
// @reallyme/release-readiness itself.

export const SELF_PRODUCTION_HARD_LINES = 500;
export const SELF_TEST_HARD_LINES = 800;

// Leaf foundation modules that must not import higher-level orchestrators.
const FOUNDATION_MODULES = new Set([
  "scripts/diagnostics.mjs",
  "scripts/core-scrub.mjs",
]);

function countLines(text) {
  if (text.length === 0) return 0;
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

function extractRelativeImports(filePath, scrubbedSource) {
  const imports = [];
  const dir = posix.dirname(filePath);
  const pattern = /\b(?:import|export)\b[^;\n]*?\bfrom\s+["'](\.[^"']+)["']/gu;
  for (const match of scrubbedSource.matchAll(pattern)) {
    imports.push(posix.normalize(posix.join(dir, match[1])));
  }
  return imports;
}

export function parseShrinkingBaseline(tsvText, fail) {
  const baseline = new Map();
  for (const [index, raw] of tsvText.split(/\r?\n/u).entries()) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const fields = raw.split("\t");
    if (fields.length !== 2 || !/^[1-9][0-9]*$/u.test(fields[1])) {
      fail(`self-compliance baseline line ${index + 1} must be path<TAB>positive-lines`);
    }
    const [path, countStr] = fields;
    if (baseline.has(path)) fail(`self-compliance baseline duplicates ${path}`);
    baseline.set(path, Number(countStr));
  }
  return baseline;
}

export function verifySelfCompliance({
  trackedFiles,
  readText,
  baselinePath = null,
  complexity = null,
  legacyComplexityFiles = [],
  collector = null,
}) {
  const legacyComplexitySet = new Set(legacyComplexityFiles);
  const diagnostics = [];
  const add = (rule, details) => {
    const entry = { rule, ...details };
    diagnostics.push(entry);
    collector?.add(entry);
  };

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
      baseline = parseShrinkingBaseline(baselineText, (message) => {
        add("SOURCE-001", { file: baselinePath, message });
      });
    }
  }

  const mjsFiles = [...trackedFiles]
    .filter((path) => path.endsWith(".mjs") && !path.startsWith("templates/"))
    .sort();
  const adjacency = new Map();

  for (const filePath of mjsFiles) {
    const isTest = filePath.startsWith("test/");
    const text = readText(filePath);
    const lines = countLines(text);
    const hardLimit = isTest ? SELF_TEST_HARD_LINES : SELF_PRODUCTION_HARD_LINES;
    const allowedLegacy = baseline.get(filePath);

    if (lines > hardLimit) {
      if (allowedLegacy === undefined) {
        add("SOURCE-001", {
          file: filePath,
          message: `${filePath} has ${lines} lines, exceeding the ${hardLimit}-line hard ceiling`,
        });
      } else if (lines > allowedLegacy) {
        add("SOURCE-001", {
          file: filePath,
          message: `${filePath} grew from its shrinking-only baseline ${allowedLegacy} to ${lines} lines`,
        });
      }
    } else if (allowedLegacy !== undefined) {
      add("SOURCE-001", {
        file: filePath,
        message: `${filePath} baseline (${allowedLegacy}) is stale because the file is now within ${hardLimit} lines (${lines})`,
      });
    }

    const commentFree = scrubJavaScriptCommentsAndStrings(text, { preserveStrings: true });
    const scrubbed = scrubJavaScriptCommentsAndStrings(text);
    const directives = scrubJavaScriptCommentsAndStrings(text, { preserveComments: true });

    if (!isTest) {
      if (/\/\/[^\n]*(?:@ts-ignore|eslint-disable)/u.test(directives) ||
          /\/\*[\s\S]*?(?:@ts-ignore|eslint-disable)[\s\S]*?\*\//u.test(directives)) {
        add("SOURCE-003", {
          file: filePath,
          message: `${filePath} contains a forbidden lint or type suppression directive`,
        });
      }
      if (/^[ \t]*export[ \t]+\*[ \t]+from\b/mu.test(scrubbed)) {
        add("ARCH-005", {
          file: filePath,
          message: `${filePath} must not use wildcard export * re-exports`,
        });
      }
      if (/\bthrow[ \t]+["'`]/u.test(commentFree)) {
        add("SAFETY-001", {
          file: filePath,
          message: `${filePath} must not throw raw string literals`,
        });
      }
      if (allowedLegacy === undefined &&
          /\bthrow[ \t]+new[ \t]+(?:Error|TypeError|RangeError)\s*\(/u.test(scrubbed)) {
        add("SAFETY-001", {
          file: filePath,
          message: `${filePath} must throw domain-specific PolicyError instead of generic Error/TypeError/RangeError`,
        });
      }
      if (allowedLegacy === undefined && !legacyComplexitySet.has(filePath) &&
          complexity !== null && typeof complexity === "object") {
        const { diagnostics: complexityIssues } = checkSourceComplexityLimits(
          filePath,
          scrubbed,
          "javascript",
          complexity,
        );
        for (const issue of complexityIssues) {
          add(issue.rule, { file: filePath, symbol: issue.symbol ?? null, message: issue.message });
        }
      }

      const deps = extractRelativeImports(filePath, commentFree);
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

  for (const cycle of detectDependencyCycles(adjacency)) {
    add("ARCH-002", {
      file: cycle[0],
      message: `circular internal module import detected: ${cycle.join(" -> ")}`,
    });
  }

  return { ok: diagnostics.length === 0, diagnostics };
}
