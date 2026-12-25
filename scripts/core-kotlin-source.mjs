// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { kotlinTestEvidence, packagedJarTest, nativeAssertions } from "./protobuf-kotlin-tests.mjs";
import { workflowCommands } from "./core-workflow-steps.mjs";
import { caretIncludes } from "./core-versions.mjs";
import { posix, relative, resolve } from "node:path";
import {
  escapeRegExpLiteral,
  scrubCommentsForAssertion,
  scrubSlashCommentsAndStrings,
} from "./core-scrub.mjs";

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

/** @param {string} source @param {boolean} assertions */
function forbiddenTermination(source, assertions) {
  const terminatingOperation = /\b(?:error|TODO|check|checkNotNull|require|requireNotNull)[ \t\n]*\(/u;
  return !assertions && terminatingOperation.test(source);
}

export function createKotlinSource({
  loadTrackedFiles,
  fail,
  readText,
  pathIsInside,
  root,
  assertRepositoryDirectory,
  assertRegularFile,
  assertBooleanPolicyOptions,
  assertLanguageConfigurationPolicy,
  createSourcePolicyState,
  assertLanguageVerificationPolicy,
  reportPolicy,
}) {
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
    const files = loadTrackedFiles();
    const testEvidence = kotlinTestEvidence(files, readText);
    const assertions = nativeAssertions(files, readText, () => workflowCommands(files, readText));
    const isKotlinTest = (path) =>
      /(?:^|\/)src\/(?:test|androidTest|commonTest|[A-Za-z0-9_]+Test)\//u.test(path);
    const state = createSourcePolicyState({
      language: "Kotlin",
      policy,
      // Gradle Kotlin scripts are build configuration and are validated by the
      // configuration policy. Authored Kotlin implementation uses .kt files.
      extensions: [".kt"],
      isTestPath: isKotlinTest,
      verifiedTest: path => testEvidence.has(path) || packagedJarTest({ files, read: readText }, path),
    });
    if (houseStyle !== undefined) {
      assertKotlinHouseStyle(houseStyle, state.sourceFiles);
    }
    const wildcardImport = /(?:^|\n)[ \t]*import[ \t]+[^\n;]*\.\*[ \t]*(?:;|$)/mu;
    const inlineTest = /@(Test|ParameterizedTest|RepeatedTest|TestFactory)\b|\b(?:kotlin\.test|org\.junit)\b/u;
    const suppressionAnnotation = houseStyle === undefined
      ? /@Suppress[ \t\n]*\(/u
      : KOTLIN_SUPPRESS_ANNOTATION;
    const genericError = /\b(?:Exception|RuntimeException|IllegalArgumentException|IllegalStateException)[ \t\n]*\(/u;
    const substantiveFacade = /(?:^|\n)[ \t]*(?:(?:public|internal|private|protected|expect|actual|final|open|abstract|sealed|data|value|inline|suspend|operator|infix|tailrec|external|const|lateinit)[ \t]+)*(?:fun|class|interface|object|enum[ \t]+class|typealias|val|var)\b/mu;
    for (const path of state.sourceFiles) {
      const text = readText(path);
      const source = scrubSlashCommentsAndStrings(text);
      const { isFacade, isTest } = state.assertFileLimits(path, text, inlineTest.test(source));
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
        if (/!!/u.test(source) || forbiddenTermination(source, assertions.has(path))) {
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

  return { assertKotlinSourcePolicy };
}
