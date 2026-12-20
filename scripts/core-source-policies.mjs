// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { extname, posix, relative, resolve } from "node:path";
import {
  assertValidIsoExpiry,
  caretIncludes,
  escapeRegExpLiteral,
  scrubCommentsForAssertion,
  scrubJavaScriptCommentsAndStrings,
  scrubRustCommentsAndStrings,
  scrubSlashCommentsAndStrings,
  scrubSlashCommentsPreservingStrings,
} from "./core-scrub.mjs";
import {
  checkSourceComplexityLimits,
  checkVerbBasedFilename,
  validateComplexityOptions,
  validateVerbNamingOptions,
} from "./source-complexity.mjs";

const MAX_PRODUCTION_SOURCE_LINES = 500;
const MAX_SEPARATE_TEST_SOURCE_LINES = 800;
const KOTLIN_STYLE_SECTION = [
  "[*.{kt,kts}]",
  "charset = utf-8",
  "end_of_line = lf",
  "indent_style = space",
  "indent_size = 4",
  "insert_final_newline = true",
  "trim_trailing_whitespace = true",
  "max_line_length = 120",
  "ktlint_code_style = ktlint_official",
  "ij_kotlin_allow_trailing_comma = true",
  "ij_kotlin_allow_trailing_comma_on_call_site = true",
  "ij_kotlin_packages_to_use_import_on_demand = unset",
  "ij_kotlin_name_count_to_use_star_import = 9999",
  "ij_kotlin_name_count_to_use_star_import_for_members = 9999",
  "ktlint_standard_filename = disabled",
  "ktlint_standard_function-naming = disabled",
  "ktlint_standard_property-naming = disabled",
  "ktlint_function_signature_rule_force_multiline_when_parameter_count_greater_or_equal_than = unset",
  "ktlint_class_signature_rule_force_multiline_when_parameter_count_greater_or_equal_than = unset",
  "ktlint_standard_when-entry-bracing = disabled",
  "ktlint_standard_blank-line-between-when-conditions = disabled",
].join("\n");
const KTLINT_GRADLE_PLUGIN_RANGE = "^15.0.1";
const KTLINT_VERSION = "2.0.0";
const KOTLIN_SUPPRESS_ANNOTATION =
  /@\s*(?:[A-Za-z]+\s*:\s*)?(?:\[\s*)?(?:kotlin\s*\.\s*)?Suppress\s*\(/u;

export function createSourcePolicies({
  root,
  fail,
  reportPolicy,
  requireTrackedFiles,
  requireTracked,
  resolveRepositoryPath,
  assertRegularFile,
  assertRepositoryDirectory,
  readText,
  readJson,
  fingerprintFile,
  listFiles,
  loadTrackedFiles,
  loadUntrackedFiles,
  assertContains,
  assertTextPolicy,
  run,
  snapshotDirectory,
  pathIsInside,
}) {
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
    for (const prefix of normalizedGeneratedPrefixes) {
      if (!/(?:^|\/)(?:gen|generated)(?:[./_-]|\/|$)/iu.test(prefix)) {
        fail(`Rust generated source prefix ${prefix} must identify a gen or generated path`);
      }
      if (!trackedRustFiles.some((path) => pathIsInside(path, prefix))) {
        fail(`Rust generated source prefix ${prefix} does not match a tracked Rust source file`);
      }
    }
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

    const wildcardImport = /^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?use\b[^;]*\*[^;]*;/mu;
    const externalTestModule = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*(?:#\s*\[[^\]]+\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z_][A-Za-z0-9_]*\s*;/gu;
    const testConfiguration = /#\s*\[\s*cfg\s*\([^\]]*\btest\b[^\]]*\)\s*\]/u;
    const testAttribute = /#\s*\[\s*(?:[A-Za-z_][A-Za-z0-9_]*::)*test(?:\s*\([^\]]*\))?\s*\]/u;
    const substantiveFacade = /(?:^|\n)[ \t]*(?:(?:pub(?:\([^)]*\))?|async|unsafe|const|extern(?:[ \t]+"[^"]*")?)[ \t]+)*(?:fn|struct|enum|union|trait|impl|static|const)[ \t]+|(?:^|\n)[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?mod[ \t]+[A-Za-z_][A-Za-z0-9_]*[ \t]*\{|(?:^|\n)[ \t]*macro_rules[ \t]*!/mu;
    const panickingProductionPatterns = [
      ["unwrap", /\.unwrap[ \t\n]*\(/u],
      ["expect", /\.expect[ \t\n]*\(/u],
      ["panic macro", /\bpanic[ \t\n]*!/u],
      ["todo macro", /\btodo[ \t\n]*!/u],
      ["unimplemented macro", /\bunimplemented[ \t\n]*!/u],
      ["unreachable macro", /\bunreachable[ \t\n]*!/u],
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
    const lineCount = (text) => {
      if (text.length === 0) {
        return 0;
      }
      const lines = text.split("\n").length;
      return text.endsWith("\n") ? lines - 1 : lines;
    };
    for (const path of [...sourceFiles].sort()) {
      const text = readText(path);
      const executableSource = scrubRustCommentsAndStrings(text);
      if (forbidWildcardImports && wildcardImport.test(executableSource)) {
        fail(`${path} must not use a wildcard import or re-export`);
      }
      const lines = lineCount(text);
      const fileName = path.slice(path.lastIndexOf("/") + 1);
      const isFacade = fileName === "lib.rs" || fileName === "mod.rs";
      const isTest =
        path.includes("/tests/") ||
        fileName === "test.rs" ||
        fileName === "tests.rs" ||
        fileName.endsWith("_test.rs") ||
        fileName.endsWith("_tests.rs");
      if (validatedVerbNaming !== null) {
        const namingIssue = checkVerbBasedFilename(path, { isTest, isFacade, ...validatedVerbNaming });
        if (namingIssue !== null) fail(`[${namingIssue.rule}] ${namingIssue.message}`);
      }
      if (!isTest && validatedComplexity !== null) {
        const { diagnostics: complexityIssues } = checkSourceComplexityLimits(path, executableSource, "rust", validatedComplexity);
        if (complexityIssues.length > 0) fail(`[${complexityIssues[0].rule}] ${complexityIssues[0].message}`);
      }
      if (!isTest && forbidInlineTests) {
        const withoutExternalTestModules = executableSource.replace(externalTestModule, "");
        if (
          testConfiguration.test(withoutExternalTestModules) ||
          testAttribute.test(withoutExternalTestModules)
        ) {
          fail(`${path} must keep test implementations in a separate test file`);
        }
      }
      if (
        !isTest &&
        forbidSubstantiveFacades &&
        (fileName === "lib.rs" || fileName === "mod.rs") &&
        substantiveFacade.test(executableSource)
      ) {
        fail(`${path} must remain a declaration-and-re-export-only facade`);
      }
      if (!isTest && forbidPanickingProductionCode) {
        for (const [description, pattern] of panickingProductionPatterns) {
          if (pattern.test(executableSource)) {
            fail(`${path} contains forbidden production ${description}`);
          }
        }
      }
      if (!isTest && forbidDynamicErrorSurfaces) {
        assertTypedErrorDefinitions(path, executableSource);
        for (const [description, pattern] of dynamicErrorPatterns) {
          if (pattern.test(executableSource)) {
            fail(`${path} contains forbidden ${description}`);
          }
        }
      }
      if (
        !isTest &&
        (fileName === "lib.rs" || fileName === "mod.rs") &&
        lines > moduleHardLines
      ) {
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
    }
    reportPolicy("rust");
  };

  const assertLanguageVerificationPolicy = (language, verification, requiredRoles, assertCommand) => {
    if (!Array.isArray(verification) || verification.length === 0) {
      fail(`${language} verification policy requires at least one command`);
    }
    const allowedRoles = new Set(requiredRoles);
    const observedRoles = new Set();
    for (const [index, entry] of verification.entries()) {
      const { roles, command, args, options = {} } = entry ?? {};
      if (
        !Array.isArray(roles) ||
        roles.length === 0 ||
        roles.some((role) => typeof role !== "string" || !allowedRoles.has(role))
      ) {
        fail(`${language} verification command ${index} has invalid roles`);
      }
      if (new Set(roles).size !== roles.length) {
        fail(`${language} verification command ${index} has duplicate roles`);
      }
      for (const role of roles) {
        if (observedRoles.has(role)) {
          fail(`${language} verification role ${role} is configured more than once`);
        }
        observedRoles.add(role);
      }
      if (typeof command !== "string" || command.length === 0) {
        fail(`${language} verification command ${index} requires a command`);
      }
      if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
        fail(`${language} verification command ${index} arguments must be strings`);
      }
      if (options === null || typeof options !== "object" || Array.isArray(options)) {
        fail(`${language} verification command ${index} options must be an object`);
      }
      assertCommand?.({ command, args, roles, options });
    }
    for (const role of requiredRoles) {
      if (!observedRoles.has(role)) {
        fail(`${language} verification policy is missing the ${role} role`);
      }
    }
    for (const entry of verification) {
      run(entry.command, entry.args, entry.options ?? {});
    }
  };

  const createSourcePolicyState = ({
    language,
    policy,
    extensions,
    isTestPath,
    inferredFacadePath = () => false,
    isSourcePath = () => true,
  }) => {
    const {
      roots = ["."],
      generatedPrefixes = [],
      facadeFiles = [],
      baselinePath = null,
      productionTargetLines = 500,
      productionHardLines = 500,
      testTargetLines = 800,
      testHardLines = 800,
      facadeHardLines = 100,
    } = policy;
    for (const [name, values, allowEmpty] of [
      ["roots", roots, false],
      ["generatedPrefixes", generatedPrefixes, true],
      ["facadeFiles", facadeFiles, true],
    ]) {
      if (
        !Array.isArray(values) ||
        (!allowEmpty && values.length === 0) ||
        values.some((value) => typeof value !== "string" || value.length === 0)
      ) {
        fail(`${language} source ${name} policy must be an array of non-empty strings`);
      }
      if (new Set(values).size !== values.length) {
        fail(`${language} source ${name} policy must not contain duplicates`);
      }
    }
    if (baselinePath !== null && (typeof baselinePath !== "string" || baselinePath.length === 0)) {
      fail(`${language} source baselinePath policy must be null or a non-empty string`);
    }
    const limits = {
      productionTargetLines,
      productionHardLines,
      testTargetLines,
      testHardLines,
      facadeHardLines,
    };
    const validatedVerbNaming = (() => {
      try { return validateVerbNamingOptions(policy.verbBasedNaming, language); }
      catch (err) { fail(err.message); }
    })();
    const validatedComplexity = (() => {
      try { return validateComplexityOptions(policy.complexity, language); }
      catch (err) { fail(err.message); }
    })();
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        fail(`${language} source ${name} policy must be a positive safe integer`);
      }
    }
    if (
      productionTargetLines > productionHardLines ||
      testTargetLines > testHardLines ||
      facadeHardLines > productionHardLines
    ) {
      fail(`${language} source line limits are inconsistent`);
    }
    if (productionHardLines > MAX_PRODUCTION_SOURCE_LINES) {
      fail(
        `${language} production hard limit cannot exceed ${MAX_PRODUCTION_SOURCE_LINES} lines`,
      );
    }
    if (testHardLines > MAX_SEPARATE_TEST_SOURCE_LINES) {
      fail(
        `${language} separate-test hard limit cannot exceed ${MAX_SEPARATE_TEST_SOURCE_LINES} lines`,
      );
    }

    const normalizePath = (path, description, allowRepositoryRoot = false) => {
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
    const normalizedRoots = roots.map((path) =>
      normalizePath(path, `${language} source root`, true),
    );
    const normalizedGeneratedPrefixes = generatedPrefixes.map((path) =>
      normalizePath(path, `${language} generated source prefix`),
    );
    for (const sourceRoot of normalizedRoots) {
      assertRepositoryDirectory(sourceRoot, `${language} source root`);
    }
    const trackedLanguageFiles = [...loadTrackedFiles()]
      .map((path) => path.replaceAll("\\", "/"))
      .filter(
        (path) =>
          extensions.some((extension) => path.endsWith(extension)) && isSourcePath(path),
      );
    for (const prefix of normalizedGeneratedPrefixes) {
      if (!/(?:^|\/)(?:gen|generated)(?:[./_-]|\/|$)/iu.test(prefix)) {
        fail(
          `${language} generated source prefix ${prefix} must identify a gen or generated path`,
        );
      }
      if (!trackedLanguageFiles.some((path) => pathIsInside(path, prefix))) {
        fail(
          `${language} generated source prefix ${prefix} does not match a tracked source file`,
        );
      }
    }
    const uncoveredLanguageFiles = trackedLanguageFiles.filter(
      (path) =>
        !normalizedRoots.some(
          (sourceRoot) => sourceRoot === "." || pathIsInside(path, sourceRoot),
        ) &&
        !normalizedGeneratedPrefixes.some((prefix) => pathIsInside(path, prefix)),
    );
    if (uncoveredLanguageFiles.length !== 0) {
      fail(
        `${language} source roots do not govern tracked source ${uncoveredLanguageFiles[0]}`,
      );
    }
    const sourceFiles = trackedLanguageFiles
      .filter(
        (path) =>
          normalizedRoots.some(
            (sourceRoot) => sourceRoot === "." || pathIsInside(path, sourceRoot),
          ) &&
          !normalizedGeneratedPrefixes.some((prefix) => pathIsInside(path, prefix)),
      )
      .sort();
    if (sourceFiles.length === 0) {
      fail(`${language} source policy found no governed source files`);
    }
    const sourceFileSet = new Set(sourceFiles);
    const normalizedFacadeFiles = new Set(
      facadeFiles.map((path) => normalizePath(path, `${language} facade file`)),
    );
    for (const path of normalizedFacadeFiles) {
      if (!sourceFileSet.has(path)) {
        fail(`${language} facade file ${path} is not a governed source file`);
      }
    }

    const baseline = new Map();
    if (baselinePath !== null) {
      const normalizedBaselinePath = normalizePath(
        baselinePath,
        `${language} source baseline path`,
      );
      for (const [index, line] of readText(normalizedBaselinePath).split("\n").entries()) {
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#")) {
          continue;
        }
        const fields = line.split("\t");
        if (fields.length !== 2 || !/^[1-9][0-9]*$/u.test(fields[1])) {
          fail(`${language} source baseline line ${index + 1} must be path<TAB>positive-lines`);
        }
        const path = normalizePath(
          fields[0],
          `${language} source baseline line ${index + 1} path`,
        );
        const allowedLines = Number(fields[1]);
        if (!Number.isSafeInteger(allowedLines)) {
          fail(`${language} source baseline line ${index + 1} exceeds the safe integer range`);
        }
        if (baseline.has(path)) {
          fail(`${language} source baseline path ${path} is duplicated`);
        }
        if (!sourceFileSet.has(path)) {
          fail(`${language} source baseline path ${path} is not a governed source file`);
        }
        baseline.set(path, allowedLines);
      }
    }

    const lineCount = (text) => {
      if (text.length === 0) {
        return 0;
      }
      const lines = text.split("\n").length;
      return text.endsWith("\n") ? lines - 1 : lines;
    };
    const assertFileLimits = (path, text) => {
      const isTest = isTestPath(path);
      const lines = lineCount(text);
      const isFacade = normalizedFacadeFiles.has(path) || inferredFacadePath(path);
      if (!isTest && isFacade && lines > facadeHardLines) {
        fail(`${path} has ${lines} lines, exceeding the facade hard limit ${facadeHardLines}`);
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
      return { isFacade, isTest };
    };
    const assertStyleAndComplexity = (path, scrubbedSource, { isFacade, isTest }) => {
      if (validatedVerbNaming !== null) {
        const namingIssue = checkVerbBasedFilename(path, { isTest, isFacade, ...validatedVerbNaming });
        if (namingIssue !== null) fail(`[${namingIssue.rule}] ${namingIssue.message}`);
      }
      if (!isTest && validatedComplexity !== null) {
        const { diagnostics: complexityIssues } = checkSourceComplexityLimits(
          path,
          scrubbedSource,
          language.toLowerCase(),
          validatedComplexity,
        );
        if (complexityIssues.length > 0) fail(`[${complexityIssues[0].rule}] ${complexityIssues[0].message}`);
      }
    };
    return { assertFileLimits, assertStyleAndComplexity, sourceFiles };
  };

  const assertBooleanPolicyOptions = (language, options) => {
    for (const [name, value] of Object.entries(options)) {
      if (typeof value !== "boolean") {
        fail(`${language} source ${name} policy must be a boolean`);
      }
      if (!value) {
        fail(`${language} source ${name} policy is mandatory and cannot be disabled`);
      }
    }
  };

  const assertLanguageConfigurationPolicy = (language, configuration) => {
    if (
      configuration === null ||
      typeof configuration !== "object" ||
      Array.isArray(configuration)
    ) {
      fail(`${language} source policy requires a configuration text policy`);
    }
    const files = configuration.files;
    if (
      !Array.isArray(files) ||
      files.length === 0 ||
      files.some((entry) => {
        const requiredCount = Array.isArray(entry?.required) ? entry.required.length : 0;
        const requiredMatchCount = Array.isArray(entry?.requiredMatches)
          ? entry.requiredMatches.length
          : 0;
        return requiredCount + requiredMatchCount === 0;
      })
    ) {
      fail(`${language} configuration policy must require evidence from every file`);
    }
    assertTextPolicy(configuration);
  };

  const assertTypeScriptSourcePolicy = (policy = {}) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("TypeScript source policy must be an object");
    }
    const {
      tsconfigPaths = ["tsconfig.json"],
      staticAnalysis,
      verification,
      forbidAny = true,
      forbidSuppressions = true,
      forbidUnsafeAssertions = true,
      forbidInlineTests = true,
      forbidWildcardSurfaces = true,
      forbidGenericErrors = true,
      forbidSubstantiveFacades = true,
    } = policy;
    assertBooleanPolicyOptions("TypeScript", {
      forbidAny,
      forbidSuppressions,
      forbidUnsafeAssertions,
      forbidInlineTests,
      forbidWildcardSurfaces,
      forbidGenericErrors,
      forbidSubstantiveFacades,
    });
    if (
      !Array.isArray(tsconfigPaths) ||
      tsconfigPaths.length === 0 ||
      tsconfigPaths.some((path) => typeof path !== "string" || path.length === 0) ||
      new Set(tsconfigPaths).size !== tsconfigPaths.length
    ) {
      fail("TypeScript tsconfigPaths policy must be a non-empty array of unique paths");
    }
    const requiredCompilerOptions = [
      "strict",
      "noImplicitAny",
      "noUncheckedIndexedAccess",
      "exactOptionalPropertyTypes",
      "useUnknownInCatchVariables",
      "noImplicitOverride",
      "noFallthroughCasesInSwitch",
    ];
    for (const path of tsconfigPaths) {
      let configuration;
      try {
        const withoutComments = scrubJavaScriptCommentsAndStrings(readText(path), {
          preserveStrings: true,
        });
        configuration = JSON.parse(withoutComments.replace(/,\s*([}\]])/gu, "$1"));
      } catch {
        fail(`${path} is not valid JSON-with-comments`);
      }
      if (
        configuration === null ||
        typeof configuration !== "object" ||
        Array.isArray(configuration) ||
        configuration.compilerOptions === null ||
        typeof configuration.compilerOptions !== "object" ||
        Array.isArray(configuration.compilerOptions)
      ) {
        fail(`${path} must define compilerOptions`);
      }
      for (const option of requiredCompilerOptions) {
        if (configuration.compilerOptions[option] !== true) {
          fail(`${path} compilerOptions.${option} must be explicitly true`);
        }
      }
    }
    assertLanguageConfigurationPolicy("TypeScript static analysis", staticAnalysis);
    const isTypeScriptTest = (path) =>
      /(?:^|\/)(?:test|tests|__tests__)\//u.test(path) ||
      /(?:\.(?:test|spec)|_(?:test|tests))\.(?:cts|mts|tsx?|ts)$/u.test(path);
    const isTypeScriptFacade = (path) => /(?:^|\/)index\.(?:cts|mts|tsx?|ts)$/u.test(path);
    const state = createSourcePolicyState({
      language: "TypeScript",
      policy,
      extensions: [".ts", ".tsx", ".mts", ".cts"],
      isTestPath: isTypeScriptTest,
      inferredFacadePath: isTypeScriptFacade,
    });
    const wildcardSurface = /(?:^|\n)[ \t]*(?:export[ \t]+\*(?:[ \t]+from)?|import[ \t]+\*[ \t]+as\b)/mu;
    const inlineTest = /(?:^|[^A-Za-z0-9_$.])(?:describe|it|test)[ \t\n]*\(/u;
    const substantiveFacade = /(?:^|\n)[ \t]*(?:export[ \t]+)?(?:async[ \t]+)?(?:function|class|enum|namespace|const|let|var)\b/mu;
    const nonNullAssertion = /[A-Za-z0-9_)\]}][ \t]*!(?!=)/u;
    const unsafeAssertion = /\bas[ \t\n]+(?:any|unknown|never)\b/u;
    const genericError = /\bthrow[ \t\n]+new[ \t\n]+Error[ \t\n]*\(|\bPromise\.reject[ \t\n]*\([ \t\n]*new[ \t\n]+Error[ \t\n]*\(/u;
    const stringFailure = /\bthrow[ \t\n]*["'`]|\bPromise\.reject[ \t\n]*\([ \t\n]*["'`]/u;
    for (const path of state.sourceFiles) {
      const text = readText(path);
      const source = scrubJavaScriptCommentsAndStrings(text);
      const commentFreeSource = scrubJavaScriptCommentsAndStrings(text, {
        preserveStrings: true,
      });
      const directiveSource = scrubJavaScriptCommentsAndStrings(text, {
        preserveComments: true,
      });
      const { isFacade, isTest } = state.assertFileLimits(path, text);
      state.assertStyleAndComplexity(path, source, { isFacade, isTest });
      const hasForbiddenSuppression =
        /\/\/[^\n]*(?:@ts-ignore\b|eslint-(?:disable|disable-line|disable-next-line)\b)/u.test(directiveSource) ||
        /\/\*[\s\S]*?(?:@ts-ignore\b|eslint-(?:disable|disable-line|disable-next-line)\b)[\s\S]*?\*\//u.test(directiveSource);
      if (forbidSuppressions && hasForbiddenSuppression) {
        fail(`${path} contains a forbidden TypeScript or ESLint suppression`);
      }
      for (const line of directiveSource.split("\n")) {
        const directive = /^[ \t]*\/\/[ \t]*@ts-expect-error\b(.*)$/u.exec(line);
        if (directive === null) {
          continue;
        }
        if (!isTest) {
          fail(`${path} may use @ts-expect-error only in a separate test file`);
        }
        if (!/^[ \t]*(?::|--)[ \t]+\S/u.test(directive[1])) {
          fail(`${path} @ts-expect-error requires an explanation`);
        }
      }
      if (forbidAny && /\bany\b/u.test(source)) {
        fail(`${path} contains forbidden TypeScript any`);
      }
      if (forbidWildcardSurfaces && wildcardSurface.test(source)) {
        fail(`${path} contains a wildcard import or export`);
      }
      if (!isTest && forbidInlineTests && inlineTest.test(source)) {
        fail(`${path} must keep test implementations in a separate test file`);
      }
      if (!isTest && forbidUnsafeAssertions && (unsafeAssertion.test(source) || nonNullAssertion.test(source))) {
        fail(`${path} contains a forbidden unsafe TypeScript assertion`);
      }
      if (!isTest && forbidGenericErrors && (genericError.test(source) || stringFailure.test(commentFreeSource))) {
        fail(`${path} contains a forbidden untyped TypeScript failure`);
      }
      if (!isTest && isFacade && forbidSubstantiveFacades && substantiveFacade.test(source)) {
        fail(`${path} must remain an explicit import, export, and type-only facade`);
      }
    }
    assertLanguageVerificationPolicy(
      "TypeScript",
      verification,
      ["typecheck", "lint", "test"],
    );
    reportPolicy("typescript");
  };

  const assertSwiftSourcePolicy = (policy = {}) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("Swift source policy must be an object");
    }
    const {
      configuration,
      verification,
      forbidSuppressions = true,
      forbidUnsafeOperations = true,
      forbidInlineTests = true,
      forbidGenericErrors = true,
      forbidSubstantiveFacades = true,
      requireTypedThrows = true,
      forbidConcurrencyEscapeHatches = true,
      vendoredSources = [],
      auditedConcurrencyBridges = [],
    } = policy;
    assertBooleanPolicyOptions("Swift", {
      forbidSuppressions,
      forbidUnsafeOperations,
      forbidInlineTests,
      forbidGenericErrors,
      forbidSubstantiveFacades,
      requireTypedThrows,
      forbidConcurrencyEscapeHatches,
    });
    assertLanguageConfigurationPolicy("Swift", configuration);
    if (!Array.isArray(vendoredSources) || !Array.isArray(auditedConcurrencyBridges)) {
      fail("Swift vendored sources and audited concurrency bridges must be arrays");
    }
    const verifiedExternalPrefixes = [];
    for (const entry of vendoredSources) {
      const { path, digest, noticePath } = entry ?? {};
      if (
        typeof path !== "string" ||
        !/(?:^|\/)Vendor\/[A-Za-z0-9_.-]+$/u.test(path) ||
        typeof digest !== "string" ||
        !/^[0-9a-f]{64}$/u.test(digest) ||
        typeof noticePath !== "string" ||
        verifiedExternalPrefixes.includes(path)
      ) {
        fail("Swift vendored source declaration must name a unique Vendor directory and SHA-256 digest");
      }
      requireTracked(noticePath);
      assertContains(noticePath, path.slice(path.lastIndexOf("/") + 1));
      const snapshot = [...snapshotDirectory(path)].sort(([left], [right]) =>
        left.localeCompare(right),
      );
      if (
        snapshot.length === 0 ||
        ![...loadTrackedFiles()].some(
          (file) => file.endsWith(".swift") && pathIsInside(file, path),
        )
      ) {
        fail(`Swift vendored source ${path} must contain tracked Swift source`);
      }
      const observed = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      if (observed !== digest) {
        fail(`Swift vendored source ${path} differs from its reviewed tree digest`);
      }
      verifiedExternalPrefixes.push(path);
    }
    const auditedBridges = new Map();
    const allowedBridgeTokens = new Set([
      "@unchecked Sendable",
      "@preconcurrency import NetworkExtension",
    ]);
    for (const entry of auditedConcurrencyBridges) {
      const { path, digest, reason, tokens } = entry ?? {};
      if (
        typeof path !== "string" ||
        typeof digest !== "string" ||
        !/^[0-9a-f]{64}$/u.test(digest) ||
        typeof reason !== "string" ||
        reason.length < 40 ||
        !Array.isArray(tokens) ||
        tokens.length === 0 ||
        tokens.some((token) => !allowedBridgeTokens.has(token)) ||
        new Set(tokens).size !== tokens.length ||
        auditedBridges.has(path) ||
        /(?:^|\/)(?:Tests|[A-Za-z0-9_-]+Tests)\//u.test(path) ||
        verifiedExternalPrefixes.some((prefix) => pathIsInside(path, prefix))
      ) {
        fail("Swift audited concurrency bridge must name a unique file, exact tokens, and review reason");
      }
      requireTracked(path);
      if (fingerprintFile(path) !== digest) {
        fail(`Swift audited concurrency bridge ${path} differs from its reviewed file digest`);
      }
      if (entry.expires !== undefined) {
        assertValidIsoExpiry(fail, entry.expires, `Swift audited concurrency bridge ${path}`);
      }
      auditedBridges.set(path, tokens);
    }
    const isSwiftTest = (path) =>
      /(?:^|\/)(?:Tests|[A-Za-z0-9_-]+Tests)\//u.test(path);
    const state = createSourcePolicyState({
      language: "Swift",
      policy,
      extensions: [".swift"],
      isTestPath: isSwiftTest,
      // Package.swift is a build manifest validated through configuration
      // policy, not an implementation module subject to source layout rules.
      isSourcePath: (path) =>
        !/(?:^|\/)Package\.swift$/u.test(path) &&
        !verifiedExternalPrefixes.some((prefix) => pathIsInside(path, prefix)),
    });
    // Swift's prefix negation may follow `if`, `guard`, or `while`. A postfix
    // force unwrap is adjacent to its operand; checking adjacency preserves
    // the unsafe-operation gate without rejecting ordinary Boolean conditions.
    const unsafeOperation = /\b(?:try|as)[ \t]*!|[A-Za-z0-9_)\]}]!(?!=)/u;
    const crashOperation = /\b(?:fatalError|preconditionFailure|assertionFailure)[ \t\n]*\(/u;
    const inlineTest = /\bXCTestCase\b|@[A-Za-z0-9_.]*Test\b|\bfunc[ \t]+test[A-Z_]/u;
    const genericError = /\bthrow[ \t\n]+NSError[ \t\n]*\(|\bResult[ \t\n]*<[^>]+,[ \t\n]*(?:any[ \t\n]+)?Error[ \t\n]*>/u;
    const untypedThrows = /\bthrows\b(?![ \t\n]*\()/u;
    // Passing a SwiftProtobuf computed property (such as a oneof case or
    // _storage-backed Data field) as an inout argument to a memory-wiping
    // helper invokes get/set, triggering Foundation Data COW copies and
    // leaving decoded buffers unwiped in place.
    const swiftInoutPropertyWipe =
      /\b(?:clearOwned|clearSensitiveFields|clearBytes|wipeBytes|zeroize)[ \t]*\([ \t]*(?:[A-Za-z_][A-Za-z0-9_]*[ \t]*:[ \t]*)?&[ \t]*(?!self\.)[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*/u;
    const substantiveFacade = /(?:^|\n)[ \t]*(?:(?:public|package|internal|private|fileprivate|open|final|indirect|nonisolated|isolated|distributed|static|class|mutating|nonmutating|override|required|convenience)[ \t]+)*(?:func|class|struct|enum|actor|protocol|extension|let|var)\b/mu;
    for (const path of state.sourceFiles) {
      const text = readText(path);
      const source = scrubSlashCommentsAndStrings(text);
      const directiveSource = scrubSlashCommentsAndStrings(text, {
        preserveComments: true,
      });
      const { isFacade, isTest } = state.assertFileLimits(path, text);
      state.assertStyleAndComplexity(path, source, { isFacade, isTest });
      const hasSwiftLintSuppression =
        /\/\/[^\n]*swiftlint[ \t]*:[ \t]*disable\b/u.test(directiveSource) ||
        /\/\*[\s\S]*?swiftlint[ \t]*:[ \t]*disable\b[\s\S]*?\*\//u.test(directiveSource);
      if (forbidSuppressions && hasSwiftLintSuppression) {
        fail(`${path} contains a forbidden SwiftLint suppression`);
      }
      if (!isTest && forbidInlineTests && inlineTest.test(source)) {
        fail(`${path} must keep test implementations in a separate test file`);
      }
      if (!isTest && forbidUnsafeOperations && (unsafeOperation.test(source) || crashOperation.test(source))) {
        fail(`${path} contains a forbidden unsafe or terminating Swift operation`);
      }
      if (!isTest && forbidGenericErrors && genericError.test(source)) {
        fail(`${path} contains a forbidden generic Swift error surface`);
      }
      if (!isTest && requireTypedThrows && untypedThrows.test(source)) {
        fail(`${path} must use typed throws or a typed Result`);
      }
      if (!isTest && swiftInoutPropertyWipe.test(source)) {
        fail(`${path} passes a property as inout to a Swift memory-wiping helper, which can trigger Foundation Data COW copies instead of wiping buffers in place`);
      }
      if (!isTest && forbidConcurrencyEscapeHatches) {
        const observed = [...source.matchAll(/@unchecked[ \t]+Sendable\b|@preconcurrency[ \t]+import[ \t]+NetworkExtension\b|@preconcurrency\b/gu)]
          .map(([token]) => token.replace(/[ \t]+/gu, " "));
        const allowed = auditedBridges.get(path) ?? [];
        if (observed.length !== allowed.length ||
          observed.some((token) => !allowed.includes(token))) {
          fail(`${path} contains a forbidden Swift concurrency escape hatch`);
        }
      }
      if (!isTest && isFacade && forbidSubstantiveFacades && substantiveFacade.test(source)) {
        fail(`${path} must remain a declaration-and-re-export-only Swift facade`);
      }
    }
    for (const path of auditedBridges.keys()) {
      if (!state.sourceFiles.includes(path)) {
        fail(`Swift audited concurrency bridge ${path} is not governed source`);
      }
    }
    assertLanguageVerificationPolicy(
      "Swift",
      verification,
      ["format", "lint", "build", "test"],
    );
    reportPolicy("swift");
  };

  const assertKotlinHouseStyle = (houseStyle, sourceFiles) => {
    const gradleBuildFiles = houseStyle?.gradleBuildFiles;
    const trackedPaths = loadTrackedFiles();
    if (
      !Array.isArray(gradleBuildFiles) ||
      gradleBuildFiles.length === 0 ||
      gradleBuildFiles.some(
        (path) => typeof path !== "string" ||
          !/(?:^|\/)build\.gradle\.kts$/u.test(path) ||
          !trackedPaths.has(path),
      ) ||
      new Set(gradleBuildFiles).size !== gradleBuildFiles.length
    ) {
      fail("Kotlin house style requires distinct tracked Gradle Kotlin build files");
    }

    const editorConfig = readText(".editorconfig")
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && !line.startsWith(";"))
      .join("\n");
    const styleStart = editorConfig.length - KOTLIN_STYLE_SECTION.length;
    const earlierSettings = editorConfig.slice("root = true\n".length, styleStart);
    // EditorConfig applies matching sections in order. Keep the Kotlin section
    // last so broader settings for other languages cannot override its keys.
    if (
      !editorConfig.startsWith("root = true\n") ||
      !editorConfig.endsWith(`\n${KOTLIN_STYLE_SECTION}`) ||
      /^(?:root\s*=|ktlint_|ij_kotlin_)/imu.test(earlierSettings)
    ) {
      fail(".editorconfig must end with the ReallyMe Kotlin style section");
    }

    const lintProjects = new Set(gradleBuildFiles.map((path) => posix.dirname(path)));
    const gradleProjects = new Set([...trackedPaths]
      .filter((path) => /(?:^|\/)(?:build|settings)\.gradle(?:\.kts)?$/u.test(path))
      .map((path) => posix.dirname(path)));
    for (const sourcePath of sourceFiles) {
      // A nested Gradle module or independent build owns its sources even
      // when an ancestor already has ktlint configured.
      let project = posix.dirname(sourcePath);
      while (project !== "." && !gradleProjects.has(project)) {
        project = posix.dirname(project);
      }
      if (!lintProjects.has(project)) {
        fail(`${sourcePath} is outside the declared Kotlin house-style Gradle projects`);
      }
    }

    const kotlinScripts = [...trackedPaths].filter((path) => path.endsWith(".kts"));
    const kotlinPaths = [
      ...sourceFiles,
      ...kotlinScripts,
    ];
    for (const path of trackedPaths) {
      if (!path.endsWith("/.editorconfig")) continue;
      const directory = path.slice(0, -"/.editorconfig".length);
      if (kotlinPaths.some((sourcePath) => pathIsInside(sourcePath, directory))) {
        fail(`${path} can override ReallyMe Kotlin house style`);
      }
    }

    const engineVersion = escapeRegExpLiteral(KTLINT_VERSION);
    const pinnedEngine = new RegExp(
      `(?:^|\\n)[ \\t]*ktlint[ \\t]*\\{\\s*version\\.set\\("${engineVersion}"\\)`,
      "u",
    );
    for (const path of gradleBuildFiles) {
      const build = scrubCommentsForAssertion(path, readText(path));
      // Capture the resolved pin. Only the shared policy may specify a range.
      const plugin = /^[ \t]*id\("org\.jlleitschuh\.gradle\.ktlint"\) version "([^"\r\n]+)"[ \t]*$/mu.exec(build);
      if (!plugin || !caretIncludes(KTLINT_GRADLE_PLUGIN_RANGE, plugin[1]) || !pinnedEngine.test(build)) {
        fail(`${path} must apply the ReallyMe ktlint plugin and engine pins (exact plugin version satisfying ${KTLINT_GRADLE_PLUGIN_RANGE}, engine ${KTLINT_VERSION})`);
      }
      if (/\b(?:ignoreFailures|baseline|additionalEditorconfig(?:File|Properties)?)\s*[.=({]/u.test(build)) {
        fail(`${path} must not configure a ktlint bypass or EditorConfig override`);
      }
    }

    const ktlintSuppression = new RegExp(
      `${KOTLIN_SUPPRESS_ANNOTATION.source}[^)]*"ktlint(?::[^"\n]*)?"`,
      "iu",
    );
    for (const path of kotlinScripts) {
      if (ktlintSuppression.test(scrubCommentsForAssertion(path, readText(path)))) {
        fail(`${path} contains a forbidden ktlint suppression`);
      }
    }
  };

  const assertKotlinGradleVerification = ({ command, args, roles, options }) => {
    const executable = command.replaceAll("\\", "/");
    if (!/(?:^|\/)gradlew?(?:\.bat)?$/iu.test(executable)) {
      // Repository adapters can verify platform-specific workflow jobs.
      return;
    }
    if (
      !executable.includes("/") ||
      !/\/gradlew(?:\.bat)?$/iu.test(executable) ||
      /^(?:\/|[A-Za-z]:\/)/u.test(executable)
    ) {
      fail("Kotlin verification must invoke the repository's Gradle wrapper");
    }
    const cwd = options.cwd === undefined
      ? root
      : assertRepositoryDirectory(options.cwd, "Kotlin Gradle verification working directory");
    const wrapper = relative(root, resolve(cwd, executable)).replaceAll("\\", "/");
    assertRegularFile(wrapper);
    if (!loadTrackedFiles().has(wrapper)) {
      fail(`${wrapper} must be tracked for Kotlin Gradle verification`);
    }
    if (args.some((arg) =>
      /^--(?:dry-run|task-graph|exclude-task)(?:=|$)|^-x|^-[qdisvw]*m[qdisvw]*$/u.test(arg),
    )) {
      fail("Kotlin Gradle verification must execute its tasks without exclusions");
    }
    if (args.some((arg) => /(?:^|:)ktlint\w*Format$/u.test(arg))) {
      fail("Kotlin Gradle verification must leave Kotlin sources untouched");
    }
    const verifiesTests = roles.includes("test");
    if (verifiesTests && args.some((arg) => /^--tests(?:=|$)/u.test(arg))) {
      fail("Kotlin Gradle verification must run the complete test suite");
    }
    const requiredTask = verifiesTests ? /^check$/u : /^(?:check|ktlintCheck)$/u;
    const optionsWithValues = new Set([
      "-p", "-g", "-I", "-c", "-b", "--project-dir", "--gradle-user-home",
      "--init-script", "--settings-file", "--build-file", "--include-build",
      "--project-cache-dir", "--max-workers", "--priority", "--console",
      "--warning-mode", "--dependency-verification", "--tests",
    ]);
    if (
      (verifiesTests || roles.includes("format")) &&
      !args.some((arg, index) =>
        /^:?(?:[\w.-]+:)*[\w.-]+$/u.test(arg) &&
        requiredTask.test(arg.split(":").at(-1)) &&
        !optionsWithValues.has(args[index - 1]),
      )
    ) {
      fail(verifiesTests
        ? "Kotlin Gradle test verification must run check"
        : "Kotlin Gradle formatting verification must run check or ktlintCheck");
    }
  };

  const assertKotlinSourcePolicy = (policy = {}) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("Kotlin source policy must be an object");
    }
    const {
      configuration,
      verification,
      houseStyle,
      forbidSuppressions = true,
      forbidUnsafeOperations = true,
      forbidInlineTests = true,
      forbidWildcardImports = true,
      forbidGenericErrors = true,
      forbidSubstantiveFacades = true,
      forbidLateinit = true,
    } = policy;
    assertBooleanPolicyOptions("Kotlin", {
      forbidSuppressions,
      forbidUnsafeOperations,
      forbidInlineTests,
      forbidWildcardImports,
      forbidGenericErrors,
      forbidSubstantiveFacades,
      forbidLateinit,
    });
    assertLanguageConfigurationPolicy("Kotlin", configuration);
    const isKotlinTest = (path) =>
      /(?:^|\/)src\/(?:test|androidTest|commonTest|[A-Za-z0-9_]+Test)\//u.test(path);
    const state = createSourcePolicyState({
      language: "Kotlin",
      policy,
      // Gradle Kotlin scripts are build configuration and are validated by the
      // configuration policy. Authored Kotlin implementation uses .kt files.
      extensions: [".kt"],
      isTestPath: isKotlinTest,
    });
    if (houseStyle !== undefined) {
      assertKotlinHouseStyle(houseStyle, state.sourceFiles);
    }
    const wildcardImport = /(?:^|\n)[ \t]*import[ \t]+[^\n;]*\.\*[ \t]*(?:;|$)/mu;
    const inlineTest = /@(Test|ParameterizedTest|RepeatedTest|TestFactory)\b|\b(?:kotlin\.test|org\.junit)\b/u;
    const unsafeOperation = /!!/u;
    const suppressionAnnotation = houseStyle === undefined
      ? /@Suppress[ \t\n]*\(/u
      : KOTLIN_SUPPRESS_ANNOTATION;
    const terminatingOperation = /\b(?:error|TODO|check|checkNotNull|require|requireNotNull)[ \t\n]*\(/u;
    const genericError = /\b(?:Exception|RuntimeException|IllegalArgumentException|IllegalStateException)[ \t\n]*\(/u;
    const substantiveFacade = /(?:^|\n)[ \t]*(?:(?:public|internal|private|protected|expect|actual|final|open|abstract|sealed|data|value|inline|suspend|operator|infix|tailrec|external|const|lateinit)[ \t]+)*(?:fun|class|interface|object|enum[ \t]+class|typealias|val|var)\b/mu;
    for (const path of state.sourceFiles) {
      const text = readText(path);
      const source = scrubSlashCommentsAndStrings(text);
      const { isFacade, isTest } = state.assertFileLimits(path, text);
      state.assertStyleAndComplexity(path, source, { isFacade, isTest });
      if (forbidSuppressions && suppressionAnnotation.test(source)) {
        fail(`${path} contains a forbidden Kotlin suppression`);
      }
      if (forbidWildcardImports && wildcardImport.test(source)) {
        fail(`${path} contains a wildcard Kotlin import`);
      }
      if (!isTest && forbidInlineTests && inlineTest.test(source)) {
        fail(`${path} must keep test implementations in a separate test file`);
      }
      if (!isTest && forbidUnsafeOperations) {
        if (unsafeOperation.test(source) || terminatingOperation.test(source)) {
          fail(`${path} contains a forbidden unsafe or terminating Kotlin operation`);
        }
        for (const line of source.split("\n")) {
          if (!/^[ \t]*import\b/u.test(line) && /\bas[ \t]+(?!\?)/u.test(line)) {
            fail(`${path} contains a forbidden unsafe Kotlin cast`);
          }
        }
      }
      // A typed domain exception may inherit the platform exception base.
      // Only its no-argument superclass constructor is exempt; direct generic
      // exception construction remains forbidden and compilation checks syntax.
      const sourceWithoutExceptionBases = source.replaceAll(
        /:[ \t]*(?:Exception|RuntimeException)[ \t]*\([ \t]*\)/gu,
        ": TypedExceptionBase()",
      );
      if (!isTest && forbidGenericErrors && genericError.test(sourceWithoutExceptionBases)) {
        fail(`${path} contains a forbidden generic Kotlin error`);
      }
      if (!isTest && forbidLateinit && /\blateinit\b/u.test(source)) {
        fail(`${path} contains forbidden Kotlin lateinit state`);
      }
      if (!isTest && isFacade && forbidSubstantiveFacades && substantiveFacade.test(source)) {
        fail(`${path} must remain a declaration-and-re-export-only Kotlin facade`);
      }
    }
    assertLanguageVerificationPolicy(
      "Kotlin",
      verification,
      ["format", "static-analysis", "compile", "test"],
      houseStyle === undefined ? undefined : assertKotlinGradleVerification,
    );
    reportPolicy("kotlin");
  };


  return {
    assertRustSourcePolicy,
    assertTypeScriptSourcePolicy,
    assertSwiftSourcePolicy,
    assertKotlinSourcePolicy,
  };
}
