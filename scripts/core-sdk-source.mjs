// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { assertValidIsoExpiry } from "./core-versions.mjs";
import {
  scrubJavaScriptCommentsAndStrings,
  scrubSlashCommentsAndStrings,
} from "./core-scrub.mjs";
import { spawnSync } from "node:child_process";
import { dirname, relative, resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { createHash } from "node:crypto";

// A helper need not declare tests itself. SwiftPM must assign it only to
// test targets, including in enclosing packages that share a source tree.
// Missing or ambiguous evidence leaves the ordinary source checks in force.
function swiftTargetSources(directory) {
  const result = spawnSync("swift", ["package", "--package-path", directory, "describe", "--type", "json"], {
    encoding: "utf8", timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0 || result.error) return;
  const description = JSON.parse(result.stdout);
  if (description?.path !== directory || !Array.isArray(description.targets)) return;
  const roles = new Map();
  for (const target of description.targets) {
    if (typeof target.type !== "string" || typeof target.path !== "string" || !Array.isArray(target.sources)) return;
    for (const source of target.sources) {
      if (typeof source !== "string") return;
      const file = realpathSync(resolve(directory, target.path, source));
      roles.set(file, target.type === "test" && roles.get(file) !== false);
    }
  }
  return roles;
}

function swiftTestHelpers(root, tracked, assertRegularFile, configuration) {
  let helpers;
  return path => {
    if (helpers) return helpers.has(path);
    const files = new Map();
    helpers = new Set();
    try {
      for (const manifest of tracked) {
        if (!/(?:^|\/)Package\.swift$/u.test(manifest)) continue;
        if (!configuration.files.some(entry => entry.path === manifest)) return false;
        const targets = swiftTargetSources(dirname(assertRegularFile(manifest)));
        if (!targets) return false;
        for (const [file, test] of targets) {
          const name = relative(root, file).split(sep).join("/");
          files.set(name, test && files.get(name) !== false);
        }
      }
      for (const [file, test] of files) if (test && tracked.has(file)) helpers.add(file);
    } catch {
      return false;
    }
    return helpers.has(path);
  };
}

export function createSdkSource({
  root,
  assertRegularFile,
  fail,
  assertBooleanPolicyOptions,
  readText,
  assertLanguageConfigurationPolicy,
  createSourcePolicyState,
  assertLanguageVerificationPolicy,
  reportPolicy,
  requireTracked,
  assertContains,
  snapshotDirectory,
  loadTrackedFiles,
  pathIsInside,
  fingerprintFile,
}) {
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
    const inlineTest =
      /(?:^|[^A-Za-z0-9_$.])(?:describe|it|test)(?:\.(?:describe|only|skip|todo|each|concurrent|sequential|beforeEach|afterEach|beforeAll|afterAll|use|step|fixme|fail|slow|extend|serial|parallel))?[ \t\n]*\(/u;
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
      const { isFacade, isTest } = state.assertFileLimits(path, text, inlineTest.test(source));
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
    const testHelper = swiftTestHelpers(root, loadTrackedFiles(), assertRegularFile, configuration);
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
    const inlineTest =
      /\bXCTestCase\b|@[A-Za-z0-9_.]*(?:Test|Suite)\b|#(?:expect|require)[ \t]*\(|\bXCTAssert[A-Za-z0-9_]*[ \t]*\(|\bfunc[ \t]+test[A-Z_]/u;
    const genericError = /\bthrow[ \t\n]+NSError[ \t\n]*\(|\bResult[ \t\n]*<[^>]+,[ \t\n]*(?:any[ \t\n]+)?Error[ \t\n]*>/u;
    const untypedThrows = /\bthrows\b(?![ \t\n]*\()/u;
    // Passing a SwiftProtobuf computed property (such as a oneof case or
    // _storage-backed Data field) as an inout argument to a memory-wiping
    // helper invokes get/set, triggering Foundation Data COW copies and
    // leaving decoded buffers unwiped in place.
    const swiftInoutPropertyWipe =
      /\b(?:clearOwned|clearSensitiveFields|clearBytes|wipeBytes|zeroize)[ \t]*\([ \t]*(?:[A-Za-z_][A-Za-z0-9_]*[ \t]*:[ \t]*)?&[ \t]*(?!self\.)[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*/u;
    const checkSwiftErrors = (path, source) => {
      if (forbidGenericErrors && genericError.test(source)) {
        fail(`${path} contains a forbidden generic Swift error surface`);
      }
      // Only the test runner consumes an internal helper's thrown error.
      // Retain the safety, concurrency and exported API checks independently.
      if (requireTypedThrows && untypedThrows.test(source) &&
          !(isSwiftTest(path) && !/\b(?:public|open|package|_cdecl|_silgen_name)\b/u.test(source) && testHelper(path))) {
        fail(`${path} must use typed throws or a typed Result`);
      }
    };
    const substantiveFacade = /(?:^|\n)[ \t]*(?:(?:public|package|internal|private|fileprivate|open|final|indirect|nonisolated|isolated|distributed|static|class|mutating|nonmutating|override|required|convenience)[ \t]+)*(?:func|class|struct|enum|actor|protocol|extension|let|var)\b/mu;
    for (const path of state.sourceFiles) {
      const text = readText(path);
      const source = scrubSlashCommentsAndStrings(text);
      const directiveSource = scrubSlashCommentsAndStrings(text, {
        preserveComments: true,
      });
      const { isFacade, isTest } = state.assertFileLimits(path, text, inlineTest.test(source));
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
      if (!isTest) checkSwiftErrors(path, source);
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

  return { assertTypeScriptSourcePolicy, assertSwiftSourcePolicy };
}
