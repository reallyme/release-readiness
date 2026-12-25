// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import {
  checkSourceComplexityLimits,
  checkVerbBasedFilename,
  validateComplexityOptions,
  validateVerbNamingOptions,
} from "./source-complexity.mjs";
import {
  lineCount, MAX_FACADE_LINES, MAX_PRODUCTION_SOURCE_LINES, MAX_SEPARATE_TEST_SOURCE_LINES, verifySourceExclusions,
} from "./core-source-limits.mjs";
import { cargoManifestReader } from "./cargo-manifests.mjs";
import { rustSourceRoles } from "./rust-targets.mjs";
import { pythonScopes } from "./protobuf-package-surface.mjs";
import { stagedTestBuilds, compiledRoles } from "./rust-build-evidence.mjs";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { scrubRustCommentsAndStrings } from "./core-scrub.mjs";

export function createRustSource({
  assertRegularFile,
  fail,
  resolveRepositoryPath,
  root,
  assertRepositoryDirectory,
  loadTrackedFiles,
  generatedPaths,
  pathIsInside,
  readText,
  reportPolicy,
}) {
  const verifiedSourceRoles = (generated) => {
    const trackedFiles = loadTrackedFiles();
    const cargo = cargoManifestReader(trackedFiles, readText);
    // An unreadable Cargo manifest can hide a second production entry point.
    if (!cargo().size && [...trackedFiles].some(path => /(?:^|\/)Cargo\.toml$/u.test(path))) {
      fail("[EVIDENCE-004] cannot establish Rust source roles without verified Cargo targets");
    }
    const builds = stagedTestBuilds({ root, trackedFiles });
    const staged = compiledRoles({ trackedFiles, readBytes: path => readFileSync(assertRegularFile(path)) }, builds);
    const scopes = staged.length ? pythonScopes({ trackedFiles, readText }, new Set(), new Set()).scopes : undefined;
    return rustSourceRoles({ trackedFiles, readText, cargo, generated, staged, scopes },
      (path, reason) => fail(`[EVIDENCE-004] ${path}: ${reason}`));
  };

  const loadBaseline = (baselinePath, sourceFiles, normalizePolicyPath) => {
    const baseline = new Map();
    if (baselinePath !== null) {
      const normalizedBaselinePath = normalizePolicyPath(
        baselinePath,
        "Rust source baseline path",
      );
      for (const [index, line] of readText(normalizedBaselinePath).split("\n").entries()) {
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#")) {
          continue;
        }
        const fields = line.split("\t");
        if (fields.length !== 2 || !/^[1-9][0-9]*$/u.test(fields[1])) {
          fail(`Rust source baseline line ${index + 1} must be path<TAB>positive-lines`);
        }
        const path = normalizePolicyPath(fields[0], `Rust source baseline line ${index + 1} path`);
        const allowedLines = Number(fields[1]);
        if (!Number.isSafeInteger(allowedLines)) {
          fail(`Rust source baseline line ${index + 1} exceeds the safe integer range`);
        }
        if (baseline.has(path)) {
          fail(`Rust source baseline path ${path} is duplicated`);
        }
        if (!sourceFiles.has(path)) {
          fail(`Rust source baseline path ${path} is not a governed Rust source file`);
        }
        baseline.set(path, allowedLines);
      }
    }
    return baseline;
  };

  const checkLineLimits = (limits) => {
    const { productionTargetLines, productionHardLines, testTargetLines, testHardLines, moduleHardLines } = limits;
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        fail(`Rust source ${name} policy must be a positive safe integer`);
      }
    }
    if (
      productionTargetLines > productionHardLines ||
      testTargetLines > testHardLines ||
      moduleHardLines > productionHardLines
    ) {
      fail("Rust source line limits are inconsistent");
    }
    if (moduleHardLines > MAX_FACADE_LINES) {
      fail(`moduleHardLines cannot exceed ${MAX_FACADE_LINES} lines`);
    }
    if (productionHardLines > MAX_PRODUCTION_SOURCE_LINES) {
      fail(
        `Rust production hard limit cannot exceed ${MAX_PRODUCTION_SOURCE_LINES} lines`,
      );
    }
    if (testHardLines > MAX_SEPARATE_TEST_SOURCE_LINES) {
      fail(
        `Rust separate-test hard limit cannot exceed ${MAX_SEPARATE_TEST_SOURCE_LINES} lines`,
      );
    }
  };

  const checkPaths = (roots, generatedPrefixes, baselinePath) => {
    if (
      !Array.isArray(roots) ||
      roots.length === 0 ||
      roots.some((value) => typeof value !== "string" || value.length === 0)
    ) {
      fail("Rust source roots policy must be a non-empty array of non-empty strings");
    }
    if (
      !Array.isArray(generatedPrefixes) ||
      generatedPrefixes.some((value) => typeof value !== "string" || value.length === 0)
    ) {
      fail("Rust source generatedPrefixes policy must be an array of non-empty strings");
    }
    if (new Set(roots).size !== roots.length) {
      fail("Rust source roots policy must not contain duplicates");
    }
    if (new Set(generatedPrefixes).size !== generatedPrefixes.length) {
      fail("Rust source generatedPrefixes policy must not contain duplicates");
    }
    if (baselinePath !== null && (typeof baselinePath !== "string" || baselinePath.length === 0)) {
      fail("Rust source baselinePath policy must be null or a non-empty string");
    }
  };

  const normalizePolicyPath = (path, description, allowRepositoryRoot = false) => {
    const absolute = resolveRepositoryPath(path, description);
    const normalized = relative(root, absolute).replaceAll("\\", "/").replace(/\/+$/u, "");
    if (normalized.length === 0) {
      if (allowRepositoryRoot) {
        return ".";
      }
      fail(`${description} must not be the repository root`);
    }
    return normalized;
  };
  const governedSources = (roots, generatedPrefixes, generated) => {
    const normalizedRoots = roots.map((path) =>
      normalizePolicyPath(path, "Rust source root", true),
    );
    const normalizedGeneratedPrefixes = generatedPrefixes.map((path) =>
      normalizePolicyPath(path, "Rust generated source prefix"),
    );
    for (const sourceRoot of normalizedRoots) {
      assertRepositoryDirectory(sourceRoot, "Rust source root");
    }
    const trackedRustFiles = [...loadTrackedFiles()]
      .map((path) => path.replaceAll("\\", "/"))
      .filter((path) => path.endsWith(".rs"));
    verifySourceExclusions(normalizedGeneratedPrefixes, trackedRustFiles, () => generated, pathIsInside, fail);
    const uncoveredRustFiles = trackedRustFiles.filter(
      (path) =>
        !normalizedRoots.some(
          (sourceRoot) => sourceRoot === "." || pathIsInside(path, sourceRoot),
        ) &&
        !normalizedGeneratedPrefixes.some((prefix) => pathIsInside(path, prefix)),
    );
    if (uncoveredRustFiles.length !== 0) {
      fail(`Rust source roots do not govern tracked source ${uncoveredRustFiles[0]}`);
    }
    const sourceFiles = new Set(
      trackedRustFiles.filter(
        (path) =>
          normalizedRoots.some(
            (sourceRoot) => sourceRoot === "." || pathIsInside(path, sourceRoot),
          ) &&
          !normalizedGeneratedPrefixes.some((prefix) => pathIsInside(path, prefix)),
      ),
    );
    if (sourceFiles.size === 0) {
      fail("Rust source policy found no Rust source files");
    }
    return sourceFiles;
  };

  const assertRustSourcePolicy = (policy = {}) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("Rust source policy must be an object");
    }
    const {
      roots = ["."],
      generatedPrefixes = [],
      baselinePath = null,
      productionTargetLines = 500,
      productionHardLines = 500,
      testTargetLines = 800,
      testHardLines = 800,
      moduleHardLines = 100,
      forbidWildcardImports = true,
      forbidInlineTests = true,
      forbidSubstantiveFacades = true,
      forbidPanickingProductionCode = true,
      forbidDynamicErrorSurfaces = true,
      verbBasedNaming = null,
      complexity = null,
    } = policy;
    checkPaths(roots, generatedPrefixes, baselinePath);

    for (const [name, value] of Object.entries({
      forbidWildcardImports,
      forbidInlineTests,
      forbidSubstantiveFacades,
      forbidPanickingProductionCode,
      forbidDynamicErrorSurfaces,
    })) {
      if (typeof value !== "boolean") {
        fail(`Rust source ${name} policy must be a boolean`);
      }
      if (!value) {
        fail(`Rust source ${name} policy is mandatory and cannot be disabled`);
      }
    }
    const limits = {
      productionTargetLines,
      productionHardLines,
      testTargetLines,
      testHardLines,
      moduleHardLines,
    };
    const validatedVerbNaming = (() => {
      try { return validateVerbNamingOptions(verbBasedNaming, "Rust"); }
      catch (err) { fail(err.message); }
    })();
    const validatedComplexity = (() => {
      try { return validateComplexityOptions(complexity, "Rust"); }
      catch (err) { fail(err.message); }
    })();
    checkLineLimits(limits);

    // The same verified inventory authorizes exclusions and bounded token
    // streaming. Generated code can still introduce production module edges.
    const generated = generatedPrefixes.length ? generatedPaths() : new Set();
    const sourceFiles = governedSources(roots, generatedPrefixes, generated);
    const baseline = loadBaseline(baselinePath, sourceFiles, normalizePolicyPath);

    const wildcardImport = /^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?use\b[^;]*\*[^;]*;/mu;
    const externalTestModule = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*(?:#\s*\[[^\]]+\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z_][A-Za-z0-9_]*\s*;/gu;
    const testConfiguration = /#\s*\[\s*cfg\s*\([^\]]*\btest\b[^\]]*\)\s*\]/u;
    const testAttribute = /#\s*\[\s*(?:[A-Za-z_][A-Za-z0-9_]*::)*test(?:\s*\([^\]]*\))?\s*\]/u;
    const substantiveFacade = /(?:^|\n)[ \t]*(?:(?:pub(?:\([^)]*\))?|async|unsafe|const|extern(?:[ \t]+"[^"]*")?)[ \t]+)*(?:fn|struct|enum|union|trait|impl|static|const)[ \t]+|(?:^|\n)[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?mod[ \t]+[A-Za-z_][A-Za-z0-9_]*[ \t]*\{|(?:^|\n)[ \t]*macro_rules[ \t]*!/mu;
    const incompletePatterns = [
      ["todo macro", /\btodo[ \t\n]*!/u],
      ["unimplemented macro", /\bunimplemented[ \t\n]*!/u],
      ["unreachable macro", /\bunreachable[ \t\n]*!/u],
    ];
    const panickingPatterns = [
      ...incompletePatterns,
      ["unwrap", /\.unwrap[ \t\n]*\(/u],
      ["expect", /\.expect[ \t\n]*\(/u],
      ["panic macro", /\bpanic[ \t\n]*!/u],
    ];
    const panickingProductionPatterns = [
      ...panickingPatterns,
      ["assert macro", /\b(?:debug_)?assert(?:_eq|_ne)?[ \t\n]*!/u],
    ];
    const dynamicErrorPatterns = [
      ["anyhow error", /\banyhow(?:::|[ \t\n]*!)/u],
      [
        "boxed dynamic error",
        /\bBox[ \t\n]*<[ \t\n]*dyn[ \t\n]+(?:(?:std|core)::error::)?Error\b/u,
      ],
      [
        "string Result error",
        /\bResult[ \t\n]*<[^;={}]*,[ \t\n]*(?:String|&[ \t]*(?:\x27static[ \t]+)?str)[ \t\n]*>/u,
      ],
      [
        "string error alias",
        /\btype[ \t]+(?:[A-Za-z_][A-Za-z0-9_]*)?Error(?:Reason)?[ \t]*=[ \t]*(?:String|&[ \t]*(?:\x27static[ \t]+)?str)\b/u,
      ],
    ];
    const forbiddenErrorField = /\bString\b|&[ \t]*(?:\x27static[ \t]+)?str\b|\bBox[ \t\n]*<[ \t\n]*dyn[ \t\n]+(?:(?:std|core)::error::)?Error\b/u;
    const assertTypedErrorDefinitions = (path, source) => {
      const declaration = /\b(?:enum|struct)[ \t]+((?:[A-Za-z_][A-Za-z0-9_]*)?Error(?:Reason)?)\b[^;{]*\{/gu;
      let match = declaration.exec(source);
      while (match !== null) {
        let depth = 1;
        let cursor = declaration.lastIndex;
        while (cursor < source.length && depth > 0) {
          if (source[cursor] === "{") {
            depth += 1;
          } else if (source[cursor] === "}") {
            depth -= 1;
          }
          cursor += 1;
        }
        if (depth !== 0) {
          fail(`${path} error definition ${match[1]} has unbalanced braces`);
        }
        const body = source.slice(declaration.lastIndex, cursor - 1);
        if (forbiddenErrorField.test(body)) {
          fail(`${path} error definition ${match[1]} contains a dynamic or string field`);
        }
        declaration.lastIndex = cursor;
        match = declaration.exec(source);
      }
      const tupleDeclaration = /\bstruct[ \t]+((?:[A-Za-z_][A-Za-z0-9_]*)?Error(?:Reason)?)[ \t]*\(([^;]*)\)[ \t]*;/gu;
      for (const tupleMatch of source.matchAll(tupleDeclaration)) {
        if (forbiddenErrorField.test(tupleMatch[2])) {
          fail(`${path} error definition ${tupleMatch[1]} contains a dynamic or string field`);
        }
      }
    };
    const checkProduction = (path, executableSource, isFacade, isHarness) => {
      const withoutExternalTestModules = executableSource.replace(externalTestModule, "");
      if (!testHarnesses.has(path) && (testConfiguration.test(withoutExternalTestModules) || testAttribute.test(withoutExternalTestModules))) {
        fail(`${path} must keep test implementations in a separate test file`);
      }
      if (isFacade && substantiveFacade.test(executableSource)) {
        fail(`${path} must remain a declaration-and-re-export-only facade`);
      }
      // Harness assertions are verification obligations. Keep the typed
      // error, facade, import and independent contract policies in force.
      // Shared fuzz models may assert invariants. This does not grant the
      // proof harness allowance for panic shortcuts or its larger size budget.
      const production = !isFacade && assertionFiles.has(path) ? panickingPatterns : panickingProductionPatterns;
      const forbidden = isHarness ? incompletePatterns : production;
      for (const [description, pattern] of forbidden) {
        if (pattern.test(executableSource)) {
          fail(`${path} contains forbidden ${isHarness ? "harness" : "production"} ${description}`);
        }
      }
      assertTypedErrorDefinitions(path, executableSource);
      for (const [description, pattern] of dynamicErrorPatterns) {
        if (pattern.test(executableSource)) fail(`${path} contains forbidden ${description}`);
      }
    };
    const checkSize = (path, lines, isTest, isFacade) => {
      if (isFacade && lines > moduleHardLines) {
        fail(`${path} has ${lines} lines, exceeding the module hard limit ${moduleHardLines}`);
      }
      const target = isTest ? testTargetLines : productionTargetLines;
      const hardLimit = isTest ? testHardLines : productionHardLines;
      if (lines > hardLimit) {
        fail(`${path} has ${lines} lines, exceeding its hard limit ${hardLimit}`);
      }
      const allowedLines = baseline.get(path);
      if (lines > target && allowedLines === undefined) {
        fail(`${path} has ${lines} lines and requires a shrinking-only baseline above ${target}`);
      }
      if (allowedLines !== undefined && allowedLines <= target) {
        fail(`${path} baseline ${allowedLines} is stale because it is not above target ${target}`);
      }
      if (allowedLines !== undefined && lines > allowedLines) {
        fail(`${path} grew from its baseline ${allowedLines} to ${lines} lines`);
      }
      if (allowedLines !== undefined && lines <= target) {
        fail(`${path} baseline is stale because the file is now within target ${target}`);
      }
    };
    const { tests, harnesses, testHarnesses, assertionFiles } = verifiedSourceRoles(generated);
    for (const path of [...sourceFiles].sort()) {
      const text = readText(path);
      const executableSource = scrubRustCommentsAndStrings(text);
      if (wildcardImport.test(executableSource)) {
        fail(`${path} must not use a wildcard import or re-export`);
      }
      const lines = lineCount(text);
      const fileName = path.slice(path.lastIndexOf("/") + 1);
      const isFacade = fileName === "lib.rs" || fileName === "mod.rs";
      const isTest = !isFacade && tests.has(path);
      if (validatedVerbNaming !== null) {
        const namingIssue = checkVerbBasedFilename(path, { isTest, isFacade, ...validatedVerbNaming });
        if (namingIssue !== null) fail(`[${namingIssue.rule}] ${namingIssue.message}`);
      }
      if (!isTest && validatedComplexity !== null) {
        const { diagnostics: complexityIssues } = checkSourceComplexityLimits(path, executableSource, "rust", validatedComplexity);
        if (complexityIssues.length > 0) fail(`[${complexityIssues[0].rule}] ${complexityIssues[0].message}`);
      }
      const isHarness = !isFacade && harnesses.has(path);
      if (!isTest) checkProduction(path, executableSource, isFacade, isHarness);
      checkSize(path, lines, isTest || isHarness, isFacade);
    }
    reportPolicy("rust");
  };

  return { assertRustSourcePolicy };
}
