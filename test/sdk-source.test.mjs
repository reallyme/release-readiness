// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import {
  createTrackedFixture,
  typeScriptConfiguration,
  createContext,
  typeScriptStaticAnalysis,
  verificationPolicy,
  runFixtureScript,
  runTrackedFixtureScript,
} from "./core-fixtures.mjs";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { scrubJavaScriptCommentsAndStrings } from "../scripts/core-scrub.mjs";

test("TypeScript source policy accepts strict, typed, separately tested code", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "tsconfig.json"),
    `${JSON.stringify(typeScriptConfiguration, null, 2)}\n`,
  );
  writeFileSync(
    join(root, "src", "create.ts"),
    `export type CreateErrorCode = "invalid-input";

export class CreateError extends Error {
  public readonly code: CreateErrorCode;

  public constructor(code: CreateErrorCode) {
    super(code);
    this.code = code;
  }
}

export const create = (input: unknown): Readonly<{ value: unknown }> => ({ value: input });
`,
  );
  writeFileSync(
    join(root, "src", "create.test.ts"),
    `test("create", () => {
  // @ts-expect-error -- malicious input must remain rejected by the type surface
  const invalid: never = "invalid";
  void invalid;
});
`,
  );
  const gitAdd = spawnSync("git", ["add", "tsconfig.json", "src"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);

  context.assertTypeScriptSourcePolicy({
    roots: ["src"],
    tsconfigPaths: ["tsconfig.json"],
    staticAnalysis: typeScriptStaticAnalysis,
    verification: verificationPolicy(["typecheck", "lint", "test"]),
  });
});

test("TypeScript source policy rejects unsafe and structurally weak production code", () => {
  const cases = [
    ["export const value: any = 1;\n", /forbidden TypeScript any/u],
    ['const f = (x: string) => /"/.test(x); const value: any = 1;', /forbidden TypeScript any/u],
    ['function f(x: string) { return /* pattern */ /"/.test(x); } const value: any = 1;', /forbidden TypeScript any/u],
    ['if (Boolean(true)) /"/.test(""); const value: any = 1;', /forbidden TypeScript any/u],
    ["// comment\u2028const value: any = 1;", /forbidden TypeScript any/u],
    ['export * from "./internal.js";\n', /wildcard import or export/u],
    ["test(\"embedded\", () => undefined);\n", /separate test file/u],
    ["export const value = candidate!;\n", /unsafe TypeScript assertion/u],
    ["export const value = candidate as unknown;\n", /unsafe TypeScript assertion/u],
    ["export const create = () => { throw new Error(\"failed\"); };\n", /untyped TypeScript failure/u],
    ["// @ts-ignore\nexport const value = 1;\n", /forbidden TypeScript or ESLint suppression/u],
  ];
  for (const [source, expected] of cases) {
    const root = createTrackedFixture();
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(typeScriptConfiguration)}\n`);
    writeFileSync(join(root, "src", "create.ts"), source);
    const gitAdd = spawnSync("git", ["add", "tsconfig.json", "src/create.ts"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const result = runFixtureScript(
      root,
      `context.assertTypeScriptSourcePolicy(${JSON.stringify({
        roots: ["src"],
        tsconfigPaths: ["tsconfig.json"],
        staticAnalysis: typeScriptStaticAnalysis,
        verification: verificationPolicy(["typecheck", "lint", "test"]),
      })});`,
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
});

test("JavaScript expressions distinguish regular expressions from division across comments and control flow", () => {
  for (const prefix of [
    "x => ", "return /* note */ ", "throw ", "if (ready(x)) ", "while (ready()) ",
    "for (;;) ", "else ", "x && ", "x / ", "x + ", "x ?? ", "case ", "yield* ",
    "if (ready()) {} ", "for await (const value of stream) ", "send(...", "x || !",
  ]) {
    const source = prefix + '/["/🦀]any/iu.test(x); visible(); // note';
    const result = scrubJavaScriptCommentsAndStrings(source);
    assert.equal(result.length, source.length, prefix);
    assert.equal(result.indexOf("visible"), source.indexOf("visible"), prefix);
    assert.doesNotMatch(result, /any|note|🦀/u, prefix);
    const literals = scrubJavaScriptCommentsAndStrings(source, { preserveStrings: true });
    assert.match(literals, /any/u, prefix);
    assert.doesNotMatch(literals, /note/u, prefix);
  }
  const jsx = "const view = <div><span></span>{data as any}</div>;";
  assert.equal(scrubJavaScriptCommentsAndStrings(jsx), jsx);
  for (const value of ["obj.return", "obj.if()", "fn(x)", "x++", "x--", "x!", "list[0]", "({})", "2", "π", "`text`"]) {
    const source = value + " /* note */ / visible / divisor";
    assert.ok(scrubJavaScriptCommentsAndStrings(source).endsWith("/ visible / divisor"), value);
  }
  for (const end of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
    const source = "// 🦀" + end + "visible()";
    assert.equal(scrubJavaScriptCommentsAndStrings(source), " ".repeat(5) + end + "visible()");
  }
  const malformed = "/[".repeat(20_000) + "visible();\n";
  const recovered = scrubJavaScriptCommentsAndStrings(malformed + 'return /"/.test(input);');
  assert.equal(recovered, malformed + "return    .test(input);");
});

test("TypeScript source policy requires explicit strict compiler options and thin facades", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src"), { recursive: true });
  const incompleteConfiguration = structuredClone(typeScriptConfiguration);
  delete incompleteConfiguration.compilerOptions.noUncheckedIndexedAccess;
  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(incompleteConfiguration)}\n`);
  writeFileSync(join(root, "src", "index.ts"), "export const create = () => 1;\n");
  const gitAdd = spawnSync("git", ["add", "tsconfig.json", "src/index.ts"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    roots: ["src"],
    tsconfigPaths: ["tsconfig.json"],
    staticAnalysis: typeScriptStaticAnalysis,
    verification: verificationPolicy(["typecheck", "lint", "test"]),
  };
  let result = runFixtureScript(
    root,
    `context.assertTypeScriptSourcePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /noUncheckedIndexedAccess must be explicitly true/u);

  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(typeScriptConfiguration)}\n`);
  result = runFixtureScript(
    root,
    `context.assertTypeScriptSourcePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /index\.ts must remain an explicit import, export, and type-only facade/u);
});

test("Swift source policy accepts typed throws and separately located tests", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "Sources", "Identity"), { recursive: true });
  mkdirSync(join(root, "Tests", "IdentityTests"), { recursive: true });
  writeFileSync(
    join(root, "Package.swift"),
    'let strictConcurrency = "StrictConcurrency"\nlet warningsAsErrors = "warnings-as-errors"\n',
  );
  writeFileSync(
    join(root, "Sources", "Identity", "create.swift"),
    `enum CreateError: Error { case invalidInput }

func create() throws(CreateError) {}
`,
  );
  writeFileSync(
    join(root, "Tests", "IdentityTests", "CreateTests.swift"),
    "final class CreateTests: XCTestCase {}\n",
  );
  const gitAdd = spawnSync("git", ["add", "Package.swift", "Sources", "Tests"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);

  context.assertSwiftSourcePolicy({
    roots: ["Sources", "Tests"],
    configuration: {
      files: [{ path: "Package.swift", required: ["StrictConcurrency", "warnings-as-errors"] }],
    },
    verification: verificationPolicy(["format", "lint", "build", "test"]),
  });
});

test("Swift source policy rejects unsafe operations, untyped errors, and escape hatches", () => {
  const cases = [
    ["func create() { _ = try! operation() }\n", /unsafe or terminating Swift operation/u],
    ["func create(value: String?) { _ = value! }\n", /unsafe or terminating Swift operation/u],
    ["func create() throws {}\n", /typed throws or a typed Result/u],
    ["func create() { fatalError() }\n", /unsafe or terminating Swift operation/u],
    ["final class EmbeddedTests: XCTestCase {}\n", /separate test file/u],
    ["struct Value: @unchecked Sendable {}\n", /concurrency escape hatch/u],
    ["// swiftlint:disable all\nfunc create() {}\n", /SwiftLint suppression/u],
  ];
  for (const [source, expected] of cases) {
    const root = createTrackedFixture();
    mkdirSync(join(root, "Sources", "Identity"), { recursive: true });
    writeFileSync(join(root, "Package.swift"), 'let strictConcurrency = "StrictConcurrency"\n');
    writeFileSync(join(root, "Sources", "Identity", "create.swift"), source);
    const gitAdd = spawnSync("git", ["add", "Package.swift", "Sources"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const result = runFixtureScript(
      root,
      `context.assertSwiftSourcePolicy(${JSON.stringify({
        roots: ["Sources"],
        configuration: {
          files: [{ path: "Package.swift", required: ["StrictConcurrency"] }],
        },
        verification: verificationPolicy(["format", "lint", "build", "test"]),
      })});`,
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
});

test("Swift source policy accepts Boolean negation without weakening force unwrap checks", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "Sources", "Identity"), { recursive: true });
  writeFileSync(join(root, "Package.swift"), 'let strictConcurrency = "StrictConcurrency"\n');
  writeFileSync(
    join(root, "Sources", "Identity", "create.swift"),
    "func create(_ ready: Bool) -> Bool { if !ready { return false }; return true }\n",
  );
  const gitAdd = spawnSync("git", ["add", "Package.swift", "Sources"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);
  context.assertSwiftSourcePolicy({
    roots: ["Sources"],
    configuration: { files: [{ path: "Package.swift", required: ["StrictConcurrency"] }] },
    verification: verificationPolicy(["format", "lint", "build", "test"]),
  });
});

test("Swift source policy binds vendor and audited concurrency bridges to reviewed hashes", () => {
  const root = createTrackedFixture();
  const vendor = "apple/Vendor/WireGuardKit";
  const bridge = "apple/Sources/Tunnel/OwnCompletion.swift";
  mkdirSync(join(root, vendor), { recursive: true });
  mkdirSync(join(root, "apple", "Sources", "Tunnel"), { recursive: true });
  writeFileSync(join(root, "apple", "Package.swift"), "import PackageDescription\n");
  writeFileSync(join(root, "THIRD_PARTY_NOTICES.md"), "WireGuardKit is vendored.\n");
  writeFileSync(join(root, vendor, "Adapter.swift"), "func vendor() { fatalError() }\n");
  writeFileSync(join(root, bridge), "final class OwnCompletion: @unchecked Sendable {}\n");
  const gitAdd = spawnSync("git", ["add", "."], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);
  const snapshot = [...context.snapshotDirectory(vendor)].sort(([left], [right]) => left.localeCompare(right));
  const policy = {
    roots: ["apple"],
    configuration: { files: [{ path: "apple/Package.swift", required: ["import PackageDescription"] }] },
    vendoredSources: [{
      path: vendor,
      digest: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
      noticePath: "THIRD_PARTY_NOTICES.md",
    }],
    auditedConcurrencyBridges: [{
      path: bridge,
      digest: createHash("sha256").update(readFileSync(join(root, bridge))).digest("hex"),
      tokens: ["@unchecked Sendable"],
      reason: "The completion owner serializes every access to its state under a lock.",
    }],
    verification: verificationPolicy(["format", "lint", "build", "test"]),
  };
  assert.equal(runTrackedFixtureScript(root, `context.assertSwiftSourcePolicy(${JSON.stringify(policy)});`).status, 0);
  writeFileSync(join(root, vendor, "Adapter.swift"), "func vendor() { fatalError(); print(1) }\n");
  const vendorFailure = runTrackedFixtureScript(root, `context.assertSwiftSourcePolicy(${JSON.stringify(policy)});`);
  assert.equal(vendorFailure.status, 1);
  assert.match(vendorFailure.stderr, /differs from its reviewed tree digest/u);
  writeFileSync(join(root, vendor, "Adapter.swift"), "func vendor() { fatalError() }\n");
  writeFileSync(join(root, bridge), "final class OwnCompletion: @unchecked Sendable { let value = 1 }\n");
  const bridgeFailure = runTrackedFixtureScript(root, `context.assertSwiftSourcePolicy(${JSON.stringify(policy)});`);
  assert.equal(bridgeFailure.status, 1);
  assert.match(bridgeFailure.stderr, /differs from its reviewed file digest/u);
});

test("Kotlin source policy accepts explicit API configuration and separate tests", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src", "main", "kotlin"), { recursive: true });
  mkdirSync(join(root, "src", "test", "kotlin"), { recursive: true });
  writeFileSync(
    join(root, "build.gradle.kts"),
    "explicitApi()\nallWarningsAsErrors = true\n",
  );
  writeFileSync(
    join(root, "src", "main", "kotlin", "Create.kt"),
    `sealed interface CreateOutcome
data object Created : CreateOutcome
fun create(): CreateOutcome = Created
`,
  );
  writeFileSync(
    join(root, "src", "test", "kotlin", "CreateTest.kt"),
    "@Test fun createSucceeds() {}\n",
  );
  const gitAdd = spawnSync("git", ["add", "build.gradle.kts", "src"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);

  context.assertKotlinSourcePolicy({
    roots: ["src"],
    configuration: {
      files: [
        {
          path: "build.gradle.kts",
          required: ["explicitApi()", "allWarningsAsErrors = true"],
        },
      ],
    },
    verification: verificationPolicy(["format", "static-analysis", "compile", "test"]),
  });
});

test("ReallyMe Kotlin house style requires the profile and applied ktlint pins", () => {
  const root = createTrackedFixture();
  const buildFile = "build.gradle.kts";
  const build = `plugins {
    id("org.jlleitschuh.gradle.ktlint") version "15.0.1"
}
ktlint {
    version.set("2.0.0")
}
explicitApi()
`;
  const profile = `root = true

[*.toml]
indent_size = 2

[*.{kt,kts}]
charset = utf-8
end_of_line = lf
indent_style = space
indent_size = 4
insert_final_newline = true
trim_trailing_whitespace = true
max_line_length = 120
ktlint_code_style = ktlint_official
ij_kotlin_allow_trailing_comma = true
ij_kotlin_allow_trailing_comma_on_call_site = true
ij_kotlin_packages_to_use_import_on_demand = unset
ij_kotlin_name_count_to_use_star_import = 9999
ij_kotlin_name_count_to_use_star_import_for_members = 9999
ktlint_standard_filename = disabled
ktlint_standard_function-naming = disabled
ktlint_standard_property-naming = disabled
ktlint_function_signature_rule_force_multiline_when_parameter_count_greater_or_equal_than = unset
ktlint_class_signature_rule_force_multiline_when_parameter_count_greater_or_equal_than = unset
ktlint_standard_when-entry-bracing = disabled
ktlint_standard_blank-line-between-when-conditions = disabled
`;
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "Create.kt"), "fun create(): Int = 1\n");
  writeFileSync(join(root, buildFile), build);
  writeFileSync(join(root, ".editorconfig"), profile);
  writeFileSync(join(root, "gradlew"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const add = (...paths) => {
    const result = spawnSync("git", ["add", ...paths], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  add(buildFile, ".editorconfig", "gradlew", "src");
  const policy = {
    houseStyle: { gradleBuildFiles: [buildFile] },
    configuration: { files: [{ path: buildFile, required: ["explicitApi()"] }] },
    verification: verificationPolicy(["format", "static-analysis", "compile", "test"]),
  };
  const runPolicy = (overrides = {}) => runTrackedFixtureScript(
    root,
    `context.assertKotlinSourcePolicy(${JSON.stringify({ ...policy, ...overrides })});`,
  );
  assert.equal(runPolicy().status, 0);

  for (const version of ["15.0.2", "15.0.10", "15.1.0", "15.12.34"]) {
    writeFileSync(join(root, buildFile), build.replace("15.0.1", version));
    const result = runPolicy();
    assert.equal(result.status, 0, result.stderr);
  }
  for (const version of [
    "14.99.99", "15.0.0", "16.0.0", "150.0.1", "^15.0.1", "15.+", "[15.0.1,16.0.0)",
    "15.1", "15.00.1", "15.0.01", "15.1.0-rc.1", "15.0.1+build", "15.9007199254740992.0",
  ]) {
    writeFileSync(join(root, buildFile), build.replace("15.0.1", version));
    const result = runPolicy();
    assert.equal(result.status, 1, version);
    assert.match(result.stderr, /exact plugin version satisfying \^15\.0\.1/u);
  }
  writeFileSync(join(root, buildFile), build);

  for (const changedProfile of [
    profile.replace("max_line_length = 120", "max_line_length = 140"),
    `${profile}\n[*]\nindent_size = 2\n`,
    profile.replace("indent_size = 2", "ktlint_standard_no-wildcard-imports = disabled"),
    profile.replace("root = true", "root = true\nroot = false"),
  ]) {
    writeFileSync(join(root, ".editorconfig"), changedProfile);
    const result = runPolicy();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /must end with the ReallyMe Kotlin style section/u);
  }
  writeFileSync(join(root, ".editorconfig"), profile);

  for (const [changedBuild, expected] of [
    [build.replace('"15.0.1"', '"15.0.1" apply false'), /must apply .* pins/u],
    [build.replace('"2.0.0"', '"1.8.0"'), /must apply .* pins/u],
    [build.replace('    version.set("2.0.0")', '    // version.set("2.0.0")'), /must apply .* pins/u],
    [build.replace('    version.set("2.0.0")', '    version.set("2.0.0")\n    ignoreFailures.set(true)'), /must not configure a ktlint bypass/u],
  ]) {
    writeFileSync(join(root, buildFile), changedBuild);
    const result = runPolicy();
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
  writeFileSync(join(root, buildFile), build);

  const directVerification = (command, args) => ({
    verification: [{ roles: ["format", "static-analysis", "compile", "test"], command, args }],
  });
  assert.equal(runPolicy(directVerification("./gradlew", ["--no-daemon", ":check"])).status, 0);
  const androidStyleVerification = {
    verification: [
      { roles: ["format"], command: "./gradlew", args: ["ktlintCheck"] },
      ...verificationPolicy(["static-analysis", "compile", "test"]),
    ],
  };
  assert.equal(runPolicy(androidStyleVerification).status, 0);
  for (const [command, args, expected] of [
    ["gradle", ["check"], /must invoke the repository's Gradle wrapper/u],
    ["./gradlew", ["test"], /must run check/u],
    ["./gradlew", ["-p", "check"], /must run check/u],
    ["./gradlew", ["check", "--dry-run"], /must execute its tasks/u],
    ["./gradlew", ["check", "--task-graph"], /must execute its tasks/u],
    ["./gradlew", ["-qm", "check"], /must execute its tasks/u],
    ["./gradlew", ["check", "-xktlintCheck"], /must execute its tasks/u],
    ["./gradlew", ["check", "--exclude-task=ktlintCheck"], /must execute its tasks/u],
    ["./gradlew", ["check", "--tests", "example.*"], /must run the complete test suite/u],
    ["./gradlew", [":sdk:ktlintFormat", "check"], /must leave Kotlin sources untouched/u],
  ]) {
    const result = runPolicy(directVerification(command, args));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expected);
  }

  const kotlinSource = join(root, "src", "Create.kt");
  const normalSource = readFileSync(kotlinSource, "utf8");
  writeFileSync(kotlinSource, '@file:kotlin.Suppress("ktlint")\n' + normalSource);
  const sourceSuppression = runPolicy();
  assert.equal(sourceSuppression.status, 1);
  assert.match(sourceSuppression.stderr, /forbidden Kotlin suppression/u);
  writeFileSync(kotlinSource, normalSource);

  const supportScript = join(root, "support.gradle.kts");
  writeFileSync(supportScript, '@file:Suppress("ktlint:standard:filename")\n');
  add("support.gradle.kts");
  const scriptSuppression = runPolicy();
  assert.equal(scriptSuppression.status, 1);
  assert.match(scriptSuppression.stderr, /forbidden ktlint suppression/u);
  writeFileSync(supportScript, '// @file:Suppress("ktlint:standard:filename")\n');
  assert.equal(runPolicy().status, 0);

  mkdirSync(join(root, "nested", "src"), { recursive: true });
  const nestedBuild = "nested/build.gradle.kts";
  writeFileSync(join(root, nestedBuild), build);
  writeFileSync(join(root, "nested", "src", "More.kt"), "fun more(): Int = 2\n");
  add("nested");
  const uncovered = runPolicy();
  assert.equal(uncovered.status, 1);
  assert.match(uncovered.stderr, /outside the declared Kotlin house-style Gradle projects/u);
  const allBuilds = { houseStyle: { gradleBuildFiles: [buildFile, nestedBuild] } };
  assert.equal(runPolicy(allBuilds).status, 0);

  writeFileSync(join(root, "src", ".editorconfig"), "[*.kt]\nindent_size = 2\n");
  add("src/.editorconfig");
  const result = runPolicy(allBuilds);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /can override ReallyMe Kotlin house style/u);
});

test("Kotlin source policy permits a typed exception subclass but rejects direct generic construction", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src", "main", "kotlin"), { recursive: true });
  writeFileSync(join(root, "build.gradle.kts"), "explicitApi()\n");
  const sourcePath = join(root, "src", "main", "kotlin", "DomainError.kt");
  writeFileSync(sourcePath, "enum class Reason { INVALID }\nclass DomainError(val reason: Reason) : RuntimeException()\n");
  const gitAdd = spawnSync("git", ["add", "build.gradle.kts", "src"], { cwd: root, encoding: "utf8" });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    roots: ["src"],
    configuration: { files: [{ path: "build.gradle.kts", required: ["explicitApi()"] }] },
    verification: verificationPolicy(["format", "static-analysis", "compile", "test"]),
  };
  assert.equal(runTrackedFixtureScript(root, `context.assertKotlinSourcePolicy(${JSON.stringify(policy)});`).status, 0);
  writeFileSync(sourcePath, "fun fail(): Nothing = throw RuntimeException()\n");
  const rejected = runTrackedFixtureScript(root, `context.assertKotlinSourcePolicy(${JSON.stringify(policy)});`);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /forbidden generic Kotlin error/u);
});

test("Kotlin source policy rejects unsafe operations and weak boundaries", () => {
  const cases = [
    ["fun create(value: String?) = value!!\n", /unsafe or terminating Kotlin operation/u],
    ["fun create(): Nothing = error(\"failed\")\n", /unsafe or terminating Kotlin operation/u],
    ["fun create(value: Any) = value as String\n", /unsafe Kotlin cast/u],
    ["fun create(): Nothing = throw RuntimeException()\n", /generic Kotlin error/u],
    ["@Suppress(\"UNCHECKED_CAST\")\nfun create() {}\n", /Kotlin suppression/u],
    ["import example.internal.*\nfun create() {}\n", /wildcard Kotlin import/u],
    ["lateinit var value: String\n", /Kotlin lateinit state/u],
    ["@Test fun embeddedTest() {}\n", /separate test file/u],
  ];
  for (const [source, expected] of cases) {
    const root = createTrackedFixture();
    mkdirSync(join(root, "src", "main", "kotlin"), { recursive: true });
    writeFileSync(join(root, "build.gradle.kts"), "explicitApi()\n");
    writeFileSync(join(root, "src", "main", "kotlin", "Create.kt"), source);
    const gitAdd = spawnSync("git", ["add", "build.gradle.kts", "src"], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const result = runFixtureScript(
      root,
      `context.assertKotlinSourcePolicy(${JSON.stringify({
        roots: ["src"],
        configuration: {
          files: [{ path: "build.gradle.kts", required: ["explicitApi()"] }],
        },
        verification: verificationPolicy(["format", "static-analysis", "compile", "test"]),
      })});`,
    );

    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
});

test("language verification policies require every native-tooling role", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(typeScriptConfiguration)}\n`);
  writeFileSync(join(root, "src", "create.ts"), "export type Created = Readonly<{}>;\n");
  const gitAdd = spawnSync("git", ["add", "tsconfig.json", "src/create.ts"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const result = runFixtureScript(
    root,
    `context.assertTypeScriptSourcePolicy(${JSON.stringify({
      roots: ["src"],
      tsconfigPaths: ["tsconfig.json"],
      staticAnalysis: typeScriptStaticAnalysis,
      verification: verificationPolicy(["typecheck", "lint"]),
    })});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing the test role/u);
});

test("cross-language source limits preserve the 500 and 800 line ceilings", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(typeScriptConfiguration)}\n`);
  writeFileSync(join(root, "src", "create.ts"), "type Value = number;\n".repeat(501));
  writeFileSync(join(root, "src", "create.test.ts"), 'test("value", () => {});\n' + "// line\n".repeat(799));
  const gitAdd = spawnSync("git", ["add", "tsconfig.json", "src"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    roots: ["src"],
    tsconfigPaths: ["tsconfig.json"],
    staticAnalysis: typeScriptStaticAnalysis,
    verification: verificationPolicy(["typecheck", "lint", "test"]),
  };
  const run = () => runFixtureScript(root, `context.assertTypeScriptSourcePolicy(${JSON.stringify(policy)});`);
  let result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /create\.ts has 501 lines, exceeding its hard limit 500/u);

  writeFileSync(join(root, "src", "create.ts"), "export type Value = number;\n");
  writeFileSync(join(root, "src", "create.test.ts"), 'test("value", () => {});\n' + "// line\n".repeat(800));
  result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /create\.test\.ts has 801 lines, exceeding its hard limit 800/u);
  const mixed = 'export function run() {}\ntest("value", () => {});\n' + "// line\n".repeat(499);
  writeFileSync(join(root, "src", "create.test.ts"), mixed);
  result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /create\.test\.ts has 501 lines, exceeding its hard limit 500/u);
});

test("cross-language source policies cannot raise the contract ceilings", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(typeScriptConfiguration)}\n`);
  writeFileSync(join(root, "src", "create.ts"), "export type Value = number;\n");
  const gitAdd = spawnSync("git", ["add", "tsconfig.json", "src"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    roots: ["src"],
    productionHardLines: 501,
    tsconfigPaths: ["tsconfig.json"],
    staticAnalysis: typeScriptStaticAnalysis,
    verification: verificationPolicy(["typecheck", "lint", "test"]),
  };

  const result = runFixtureScript(
    root,
    `context.assertTypeScriptSourcePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /production hard limit cannot exceed 500 lines/u);
});

test("cross-language baselines shrink and generated prefixes require proof", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "src", "generated"), { recursive: true });
  mkdirSync(join(root, "scripts", "policy"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(typeScriptConfiguration)}\n`);
  writeFileSync(join(root, "src", "legacy.ts"), "type Value = number;\n".repeat(6));
  writeFileSync(
    join(root, "src", "generated", "unsafe.ts"),
    "export const value: any = 1;\n".repeat(1_000),
  );
  writeFileSync(
    join(root, "scripts", "policy", "typescript-size-baseline.tsv"),
    "src/legacy.ts\t6\n",
  );
  const gitAdd = spawnSync("git", ["add", "tsconfig.json", "src", "scripts/policy"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const policy = {
    roots: ["src"],
    generatedPrefixes: ["src/generated"],
    baselinePath: "scripts/policy/typescript-size-baseline.tsv",
    productionTargetLines: 5,
    productionHardLines: 10,
    testTargetLines: 8,
    testHardLines: 12,
    facadeHardLines: 10,
    tsconfigPaths: ["tsconfig.json"],
    staticAnalysis: typeScriptStaticAnalysis,
    verification: verificationPolicy(["typecheck", "lint", "test"]),
  };
  const rejected = runFixtureScript(root, `context.assertTypeScriptSourcePolicy(${JSON.stringify(policy)});`);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /PROVENANCE-005.*unsafe\.ts/u);
  writeFileSync(join(root, "src", "generated", "unsafe.ts"), "type Value = number;\n");
  policy.generatedPrefixes = [];
  createContext(root).assertTypeScriptSourcePolicy(policy);
  writeFileSync(join(root, "src", "legacy.ts"), "type Value = number;\n".repeat(7));
  const result = runFixtureScript(
    root,
    `context.assertTypeScriptSourcePolicy(${JSON.stringify(policy)});`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /legacy\.ts grew from its baseline 6 to 7 lines/u);
});

test("Swift and Kotlin facade policies reject substantive configured entrypoints", () => {
  const cases = [
    {
      language: "Swift",
      configurationPath: "Package.swift",
      configurationText: 'let strictConcurrency = "StrictConcurrency"\n',
      sourcePath: "Sources/Identity/Exports.swift",
      source: "public func create() {}\n",
      body: (verification) => `context.assertSwiftSourcePolicy({
  roots: ["Sources"],
  facadeFiles: ["Sources/Identity/Exports.swift"],
  configuration: { files: [{ path: "Package.swift", required: ["StrictConcurrency"] }] },
  verification: ${JSON.stringify(verification)},
});`,
      expected: /declaration-and-re-export-only Swift facade/u,
      roles: ["format", "lint", "build", "test"],
    },
    {
      language: "Kotlin",
      configurationPath: "build.gradle.kts",
      configurationText: "explicitApi()\n",
      sourcePath: "src/main/kotlin/Identity.kt",
      source: "public fun create() = Unit\n",
      body: (verification) => `context.assertKotlinSourcePolicy({
  roots: ["src"],
  facadeFiles: ["src/main/kotlin/Identity.kt"],
  configuration: { files: [{ path: "build.gradle.kts", required: ["explicitApi()"] }] },
  verification: ${JSON.stringify(verification)},
});`,
      expected: /declaration-and-re-export-only Kotlin facade/u,
      roles: ["format", "static-analysis", "compile", "test"],
    },
  ];
  for (const entry of cases) {
    const root = createTrackedFixture();
    mkdirSync(join(root, entry.sourcePath, ".."), { recursive: true });
    writeFileSync(join(root, entry.configurationPath), entry.configurationText);
    writeFileSync(join(root, entry.sourcePath), entry.source);
    const gitAdd = spawnSync("git", ["add", entry.configurationPath, entry.sourcePath], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);
    const result = runFixtureScript(
      root,
      entry.body(verificationPolicy(entry.roles)),
    );

    assert.equal(result.status, 1, entry.language);
    assert.match(result.stderr, entry.expected);
  }
});

test("language source policies ignore forbidden tokens inside string literals", () => {
  const root = createTrackedFixture();
  mkdirSync(join(root, "typescript"), { recursive: true });
  mkdirSync(join(root, "swift"), { recursive: true });
  mkdirSync(join(root, "kotlin"), { recursive: true });
  writeFileSync(join(root, "tsconfig.json"), `${JSON.stringify(typeScriptConfiguration)}\n`);
  writeFileSync(
    join(root, "typescript", "create.ts"),
    'export const marker = "// @ts-ignore any throw new Error";\n',
  );
  writeFileSync(join(root, "Package.swift"), 'let strictConcurrency = "StrictConcurrency"\n');
  writeFileSync(
    join(root, "swift", "create.swift"),
    'let marker = "// swiftlint:disable all try! fatalError()"\n',
  );
  writeFileSync(join(root, "build.gradle.kts"), "explicitApi()\n");
  writeFileSync(
    join(root, "kotlin", "Create.kt"),
    'val marker = "@Suppress !! error() RuntimeException()"\n',
  );
  const gitAdd = spawnSync(
    "git",
    ["add", "tsconfig.json", "Package.swift", "build.gradle.kts", "typescript", "swift", "kotlin"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(gitAdd.status, 0, gitAdd.stderr);
  const context = createContext(root);

  context.assertTypeScriptSourcePolicy({
    roots: ["typescript"],
    tsconfigPaths: ["tsconfig.json"],
    staticAnalysis: typeScriptStaticAnalysis,
    verification: verificationPolicy(["typecheck", "lint", "test"]),
  });
  context.assertSwiftSourcePolicy({
    roots: ["swift"],
    configuration: {
      files: [{ path: "Package.swift", required: ["StrictConcurrency"] }],
    },
    verification: verificationPolicy(["format", "lint", "build", "test"]),
  });
  context.assertKotlinSourcePolicy({
    roots: ["kotlin"],
    configuration: {
      files: [{ path: "build.gradle.kts", required: ["explicitApi()"] }],
    },
    verification: verificationPolicy(["format", "static-analysis", "compile", "test"]),
  });
});
