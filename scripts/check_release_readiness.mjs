#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { assertRepositoryPrivacy } from "./repository-privacy.mjs";
import { assertDocumentationPolicy } from "./documentation-policy.mjs";
import { assertDependencyUpdates } from "./dependency-updates.mjs";
assertRepositoryPrivacy();
assertDocumentationPolicy();
import { createReleaseReadinessContext, RELEASE_READINESS_VERSION } from "../core.mjs";

const context = createReleaseReadinessContext({ scriptUrl: import.meta.url, requireTrackedFiles: false });
assertDependencyUpdates(context, new Set([...context.loadTrackedFiles(), ...context.listFiles(".github")]));

const {
  assertContains, assertNotContains,
  assertFormalVerificationWorkflow,
  assertNodeWorkflowJobsPinNode, assertRepositoryShapePolicy,
  assertSelfCompliancePolicy,
  assertSpdxHeaders,
  assertWorkflowActionsPinned, assertWorkflowRunStep, assertWorkflowUsesStepPinnedTo,
  fail, readJson, readText,
} = context;

/** @param {unknown} value @returns {value is Readonly<Record<string, unknown>>} */
function packageRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;
}

const manifest = readJson("package.json");
const packageJson = packageRecord(manifest) ? manifest : fail("expected a package manifest object");
if (packageJson.name !== "@reallyme/release-readiness") {
  fail("package name must remain @reallyme/release-readiness");
}
if (packageJson.license !== "MIT OR Apache-2.0") {
  fail("package license must remain MIT OR Apache-2.0");
}
const dependencyLicenseBaseline = readText("templates/deny.toml")
  .split(/\r?\n/u)
  .map((line) => line.trim())
  .filter((line) => line.length !== 0 && !line.startsWith("#"))
  .join("\n");
if (dependencyLicenseBaseline !== `[advisories]
version = 2
yanked = "deny"
[bans]
multiple-versions = "warn"
wildcards = "deny"
[sources]
unknown-registry = "deny"
unknown-git = "deny"
[licenses]
allow = [
"MIT",
"Apache-2.0",
"BSD-2-Clause",
"BSD-3-Clause",
"ISC",
"Zlib",
"BlueOak-1.0.0",
"Unicode-3.0",
]`) {
  fail("Cargo Deny template must contain the approved dependency security and license baseline");
}
if (packageJson.version !== RELEASE_READINESS_VERSION) {
  fail("package version must match the shared core release version");
}
if (RELEASE_READINESS_VERSION !== "0.10.0") {
  fail("package version must remain 0.10.0 for this release");
}
if (JSON.stringify(packageJson.files) !== JSON.stringify([
    "LICENSE-APACHE",
    "LICENSE-MIT",
    "core.mjs",
    "docs/",
    "scripts/codec-framing.mjs",
    "scripts/consumer-reports.mjs",
    "scripts/core-archetypes.mjs",
    "scripts/core-assertions.mjs",
    "scripts/core-buffa.mjs",
    "scripts/core-cargo.mjs",
    "scripts/core-consumer.mjs",
    "scripts/core-freshness.mjs",
    "scripts/core-hardening.mjs",
    "scripts/core-inventory.mjs",
    "scripts/core-kotlin-source.mjs",
    "scripts/core-protobuf-release.mjs",
    "scripts/core-provider.mjs", "scripts/core-repository-io.mjs",
    "scripts/core-rust-release.mjs", "scripts/core-rust-source.mjs",
    "scripts/core-schema.mjs", "scripts/core-sdk-source.mjs",
    "scripts/core-source-limits.mjs", "scripts/core-source-state.mjs",
    "scripts/core-versions.mjs", "scripts/core-workflow-evidence.mjs",
    "scripts/core-workflow-jobs.mjs", "scripts/core-workflow-paths.mjs",
    "scripts/core-workflow-scalars.mjs", "scripts/core-workflow-steps.mjs",
    "scripts/core-workflow-tools.mjs", "scripts/cose-callbacks.mjs",
    "scripts/cose-native.mjs", "scripts/cose-projections.mjs",
    "scripts/dependency-holds.mjs", "scripts/dependency-ranges.mjs",
    "scripts/dependency-selection.mjs", "scripts/gradle-inventory.mjs",
    "scripts/guarded-json.mjs", "scripts/isolated-regeneration.mjs",
    "scripts/regeneration-inventory.mjs", "scripts/mixed-projections.mjs",
    "scripts/npm-declarations.mjs", "scripts/borrowed-json.mjs",
    "scripts/jose-json.mjs", "scripts/jose-views.mjs",
    "scripts/protobuf-declarations.mjs", "scripts/protobuf-package-surface.mjs",
    "scripts/protobuf-python-operations.mjs",
    "scripts/protobuf-python.py", "scripts/protobuf_python_calls.py",
    "scripts/protobuf_python_commands.py", "scripts/protobuf_python_entry.py",
    "scripts/protobuf_python_errors.py", "scripts/protobuf_python_generators.py",
    "scripts/protobuf_python_probes.py", "scripts/protobuf_python_process.py",
    "scripts/protobuf_python_readers.py", "scripts/protobuf_python_receivers.py",
    "scripts/protobuf_python_roles.py", "scripts/protobuf_python_templates.py",
    "scripts/protobuf_python_cargo.py", "scripts/protobuf_python_qualification.py", "scripts/protobuf_python_tools.py",
    "scripts/protobuf_python_build.py", "scripts/protobuf-framework.mjs",
    "scripts/javascript-diagnostics.mjs", "scripts/javascript-evidence.mjs",
    "scripts/javascript-conformance-inputs.mjs", "scripts/javascript-command-inputs.mjs",
    "scripts/javascript-projection-sites.mjs", "scripts/javascript-descriptors.mjs",
    "scripts/javascript-fixtures.mjs", "scripts/javascript-output-probe.mjs",
    "scripts/javascript-generator-data.mjs", "scripts/javascript-projections.mjs",
    "scripts/javascript-module-scope.mjs", "scripts/javascript-release-observations.mjs", "scripts/javascript-roles.mjs",
    "scripts/javascript-preview-review.mjs", "scripts/javascript-test-programs.mjs", "scripts/javascript-connect.mjs",
    "scripts/javascript-rust-literals.mjs", "scripts/javascript-rust-output.mjs",
    "scripts/javascript-source-output.mjs", "scripts/javascript-source-slots.mjs",
    "scripts/javascript-tool-inputs.mjs", "scripts/javascript-verification.mjs", "scripts/javascript-wasm-exercises.mjs",
    "scripts/protobuf-kotlin-tests.mjs", "scripts/protobuf-lex.mjs", "scripts/protobuf-patterns.mjs",
    "scripts/protobuf-native-policy.mjs",
    "scripts/protobuf-rust-fields.mjs",
    "scripts/protobuf-schema.mjs",
    "scripts/protobuf-ownership.mjs", "scripts/protobuf-projections.mjs",
    "scripts/protobuf-runtime.mjs", "scripts/release-config.mjs",
    "scripts/release-evidence.mjs", "scripts/release-workflows.mjs",
    "scripts/rust-exports.mjs", "scripts/rust-build-evidence.mjs",
    "scripts/rust-feature-pool.mjs", "scripts/rust-feature-receipts.mjs", "scripts/rust-feature-lane.mjs", "scripts/rust-feature-supervisor.mjs", "scripts/rust-feature-guardian.py", "scripts/rust-feature-batches.mjs", "scripts/rust-identity-resources.mjs",
    "scripts/rust-identity-builds.mjs", "scripts/rust-identity-delegates.mjs", "scripts/rust-identity-owners.mjs", "scripts/rust-status-delegation.mjs",
    "scripts/rust-cargo-visibility.mjs", "scripts/rust-worker-profile.mjs",
    "scripts/rust-reason-access.mjs", "scripts/rust-cargo-siblings.mjs", "scripts/rust-configuration.mjs",
    "scripts/rust-example-consumers.mjs", "scripts/rust-fixture-readers.mjs", "scripts/rust-fixtures.mjs",
    "scripts/rust-generated-json.mjs", "scripts/rust-fuzz-oracles.mjs",
    "scripts/rust-runtime-matrix.mjs", "scripts/rust-native-state.mjs",
    "scripts/rust-json-fixtures.mjs", "scripts/rust-native-selectors.mjs",
    "scripts/rust-provider-guards.mjs", "scripts/rust-document-delegation.mjs",
    "scripts/rust-json-inspections.mjs", "scripts/rust-api-review.mjs", "scripts/rust-adapter-consumers.mjs",
    "scripts/rust-authn-consumers.mjs", "scripts/rust-rmdoc-consumers.mjs", "scripts/rust-loopback-consumers.mjs",
    "scripts/rust-native-declarations.mjs",
    "scripts/rust-native-evidence.mjs", "scripts/rust-service-roles.mjs",
    "scripts/rust-signatures.mjs", "scripts/rust-string-data.mjs",
    "scripts/rust-targets.mjs",
    "scripts/rust-trust-build.mjs", "scripts/rust-verification-guards.mjs",
    "scripts/rust-visibility.mjs", "scripts/rustdoc-api.mjs",
    "scripts/secondary-inputs.mjs", "scripts/tooling-inputs.mjs",
    "scripts/typescript-api.mjs",
    "scripts/typescript-compiler.mjs",
    "scripts/typescript-crypto.mjs",
    "scripts/typescript-entrypoints.mjs",
    "scripts/preview-bindings.mjs",
    "scripts/preview-compiler.mjs",
    "scripts/preview-contracts.mjs",
    "scripts/preview-package.mjs",
    "scripts/sdk-compiler-calls.mjs",
    "scripts/sdk-csharp-operations.mjs", "scripts/sdk-go-decoders.mjs", "scripts/sdk-go-operations.mjs",
    "scripts/sdk-native-exercises.mjs", "scripts/sdk-swift-operations.mjs",
    "scripts/typescript-overlay.mjs",
    "scripts/typescript-private.mjs",
    "scripts/typescript-usage.mjs",
    "scripts/core-scrub.mjs",
    "scripts/core-repository-shape.mjs",
    "scripts/core-source-policies.mjs",
    "scripts/core-workflows.mjs",
    "scripts/core-protobuf.mjs",
    "scripts/core-v10-policies.mjs",
    "scripts/diagnostics.mjs",
    "scripts/provenance-inventory.mjs",
    "scripts/provenance.mjs",
    "scripts/semantic-analysis.mjs",
    "scripts/cloud-command-graph.mjs",
    "scripts/compiler-descriptors.mjs",
    "scripts/sdk-test-programs.mjs",
    "scripts/contract-primitives.mjs",
    "scripts/architecture-capabilities.mjs",
    "scripts/architecture-graph.mjs",
    "scripts/capability-ownership.mjs",
    "scripts/source-complexity.mjs",
    "scripts/panic-safety.mjs",
    "scripts/resource-guarantees.mjs",
    "scripts/verification-evidence.mjs",
    "scripts/dependency-stages.mjs",
    "scripts/descriptor-set.mjs",
    "scripts/package-verification.mjs",
    "scripts/ecosystem-regression.mjs",
    "scripts/self-compliance.mjs",
    "scripts/protobuf-buffa.mjs",
    "scripts/protobuf-sdk-bindings.mjs",
    "scripts/protobuf-source.mjs",
    "scripts/protobuf-cose.mjs",
    "scripts/protobuf-cose-sdk.mjs",
    "scripts/protobuf-jose-rust.mjs",
    "scripts/protobuf-jose-sdk.mjs",
    "scripts/protobuf-rust.mjs",
    "scripts/protobuf-bindings.mjs",
    "scripts/protobuf-json.mjs",
    "scripts/protobuf-typescript.mjs",
    "scripts/public-ci.mjs",
    "scripts/public-release.mjs",
    "scripts/public-repo-policy.mjs",
    "scripts/tooling-compatibility.mjs",
    "scripts/dependency-maintenance.mjs",
    "scripts/dependency-compatibility.mjs",
    "scripts/dependency-metadata.py",
    "scripts/dependency-versions.mjs",
    "scripts/secondary-dependencies.mjs",
    "scripts/cargo-dependencies.mjs",
    "scripts/cargo-manifests.mjs",
    "scripts/cargo-resolution.mjs",
    "scripts/dependency-updates.mjs",
    "scripts/documentation-policy.mjs",
    "scripts/repository-privacy.mjs",
    "scripts/check-before-push.mjs",
    "scripts/publication-paths.py",
    "scripts/run-consumer-check.mjs",
    "scripts/android-publication.mjs",
    "scripts/android-runtime.mjs",
    "templates/",
  ])
) {
  fail("package files must remain an explicit release-runtime allowlist");
}
for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
  const dependencies = packageJson[field];
  if (dependencies !== undefined && (!packageRecord(dependencies) || Object.keys(dependencies).length !== 0)) {
    fail(`package ${field} must remain empty`);
  }
}

assertContains("core.mjs", 'RELEASE_READINESS_VERSION = "0.10.0"');
assertNotContains("core.mjs", "RELEASE_READINESS_CORE_CONTRACT_VERSION");
if (Buffer.byteLength(readText("core.mjs"), "utf8") > 200_000) {
  fail("core.mjs must stay well below MAX_SHARED_CORE_BYTES (262144) by modularizing under scripts/core-*.mjs");
}
assertContains("package.json", '"reallyme-release-readiness": "scripts/run-consumer-check.mjs"');
assertContains("scripts/run-consumer-check.mjs", "RELEASE_READINESS_CORE_URL");
assertContains("scripts/run-consumer-check.mjs", "pathToFileURL(upstreamCorePath).href");
assertContains("scripts/run-consumer-check.mjs", "MAX_SHARED_CORE_BYTES");
assertContains("scripts/run-consumer-check.mjs", "RELEASE_READINESS_ENFORCED_VERSION");
assertContains("scripts/run-consumer-check.mjs", "requiredSourcePolicies");
assertContains("scripts/run-consumer-check.mjs", "assertPublicRepoPolicy");
assertContains("scripts/run-consumer-check.mjs", "assertRepositoryPrivacy");
assertContains("scripts/run-consumer-check.mjs", "assertDocumentationPolicy");
assertContains("scripts/run-consumer-check.mjs", "await reviewDependencies(false, ecosystem)");
assertContains("docs/dependency-maintenance.md", ".github/dependency-maintenance.json");
assertContains("README.md", "docs/repository-privacy.md");
assertContains("package.json", '"prepack": "node scripts/repository-privacy.mjs --npm-package"');
assertWorkflowRunStep(".github/workflows/checks.yml", "Check repository privacy", "node scripts/repository-privacy.mjs --staged");
assertContains("templates/cla.yaml", "https://github.com/reallyme/.github/blob/main/CLA.md");
assertFormalVerificationWorkflow("templates/formal-verification.yml", "proofs");
assertFormalVerificationWorkflow("templates/formal-verification-manual.yml", undefined, { mode: "manual" });
assertContains("README.md", "github:reallyme/release-readiness#FULL_COMMIT_SHA");
assertNotContains("README.md", "release-readiness#main");
assertContains("README.md", "Compatible dependency ranges and locked versions");
assertContains("README.md", "assertTypeScriptSourcePolicy");
assertContains("README.md", "assertSwiftSourcePolicy");
assertContains("README.md", "assertKotlinSourcePolicy");
assertContains("README.md", "docs/repository-shapes.md");
assertContains("docs/repository-shapes.md", "consistent directory grammar");
const repositoryArchetypes = [
  "foundational-library",
  "protocol-engine",
  "developer-platform",
  "application",
  "application-collection",
  "product-workspace",
  "hosted-service",
  "platform-workspace",
  "runtime-composition",
  "infrastructure",
  "conformance-suite",
  "taxonomy",
  "documentation-site",
  "tooling",
];
for (const archetype of repositoryArchetypes) {
  assertContains("scripts/core-archetypes.mjs", `"${archetype}": {`);
  assertContains("docs/repository-shapes.md", `| \`${archetype}\` |`);
  assertContains("docs/archetype-matrix.md", `| \`${archetype}\` |`);
}
assertContains("docs/repository-shapes.md", "## Choosing an Application Archetype");
assertContains("docs/archetype-matrix.md", "## Application Decision");
assertContains("docs/archetype-matrix.md", "## Server and Service Decision");
assertContains("docs/archetype-matrix.md", "Sharing `crates/domain`");
assertNotContains("docs/archetype-matrix.md", "| Example |");
assertContains(".gitignore", "/matrix.md");
assertContains("docs/repository-shapes.md", "## Facade Role");
assertContains("docs/repository-shapes.md", "## Cargo Crate Roles");
assertContains("docs/repository-shapes.md", "Select exactly one archetype");
assertContains("docs/repository-shapes.md", "apps/<app>/contract/proto");
assertContains(
  "docs/repository-shapes.md",
  "shared schemas live in `crates/proto`",
);
const cargoCrateRoles = [
  "adapter",
  "domain",
  "facade",
  "proto",
  "proto-codec",
  "provider",
  "runtime",
  "storage",
  "support",
  "test-support",
  "transport",
];
for (const role of cargoCrateRoles) {
  assertContains("scripts/core-repository-shape.mjs", `"${role}"`);
  assertContains("docs/repository-shapes.md", `| \`${role}\` |`);
}
assertContains("scripts/core-repository-shape.mjs", "permits at most one facade crate");
assertContains("scripts/core-repository-shape.mjs", "requires at least two application sublanes");
assertContains(
  "docs/repository-shapes.md",
  "cannot decide whether a conversion boundary",
);
assertContains("core.mjs", "assertGeneratedArtifactsFresh");
assertContains("core.mjs", "assertGeneratedProtoHardeningPolicy");
assertContains("core.mjs", "assertReallyMeProtobufReleasePolicy");
assertContains("core.mjs", "assertProtobufFirstPolicy");
assertContains("README.md", "docs/protobuf-first.md");
assertContains("core.mjs", "assertWorkflowChangePathCovered");
assertContains("scripts/core-protobuf-release.mjs", 'checkerPath = "scripts/check_release_readiness.mjs"');
assertContains("scripts/core-protobuf-release.mjs", "corePath = null");
assertContains(
  "scripts/core-protobuf-release.mjs",
  '"node .release-readiness/scripts/run-consumer-check.mjs --generated-freshness"',
);
assertContains("core.mjs", "assertWorkflowToolVersion");
assertContains("scripts/core-cargo.mjs", "DEFAULT_REALLYME_LATEST_STABLE_DEPENDENCIES");
assertContains("scripts/core-cargo.mjs", "reallyMeLatestStableDependencies");
assertContains("scripts/core-cargo.mjs", "loadLatestCargoRegistryVersion");
assertContains("core.mjs", "assertReallyMeVendoredCorePolicy");
assertContains("core.mjs", "assertReallyMeRustProtoRepositoryPolicy");
assertContains("core.mjs", "assertCargoMetadataPolicy");
assertContains("core.mjs", "assertCargoWorkspacePolicy");
assertContains("core.mjs", "assertRustReleasePolicy");
assertContains("README.md", "docs/rust-release.md");
assertContains("core.mjs", "assertRepositoryShapePolicy");
assertContains("scripts/core-repository-shape.mjs", "forbids compatibility proto package");
assertContains("core.mjs", "assertRustSourcePolicy");
assertContains("core.mjs", "assertTypeScriptSourcePolicy");
assertContains("core.mjs", "assertSwiftSourcePolicy");
assertContains("core.mjs", "assertKotlinSourcePolicy");
assertContains("core.mjs", "assertTextPolicy");
assertContains("core.mjs", "assertWorkflowActionsPinned");
assertContains("core.mjs", "assertWorkflowPolicy");
assertContains("core.mjs", "assertWorkflowPermissionsPolicy");
assertContains("core.mjs", "assertSpdxHeaders");
assertContains("core.mjs", "runCommands");
assertContains("scripts/core-freshness.mjs", "scalarFieldClassifications");
assertContains("core.mjs", "snapshotDirectory");
assertContains("core.mjs", "assertSnapshotsEqual");
assertContains("core.mjs", "snapshotRepositoryFilesOutside");
assertContains("core.mjs", "assertRepositorySnapshotsEqual");
assertContains("scripts/core-repository-io.mjs", 'createHash("sha256")');
assertContains("core.mjs", "assertProtoContract");
assertContains("core.mjs", "assertReallyMeOperationBoundaryContract");
assertContains("core.mjs", "assertGranularProviderBoundary");
assertContains("core.mjs", "assertPathsAbsent");
assertContains("scripts/core-provider.mjs", "provider request and result oneofs must contain only declared granular operations");
assertContains("scripts/core-repository-io.mjs", "lstatSync(absolute);");
assertContains("scripts/core-schema.mjs", "requiredCodecNeedles");
assertContains("scripts/core-schema.mjs", "forbiddenCodecNeedles");
assertContains("core.mjs", "assertNodeWorkflowJobsPinNode");
assertContains("core.mjs", "assertWorkflowRunStep");
assertContains("core.mjs", "assertWorkflowUsesStep");
assertContains("core.mjs", "assertLockPackageVersion");
assertContains("core.mjs", "assertPackageFiles");
assertContains("scripts/core-workflow-paths.mjs", "corepack");
assertContains("scripts/core-workflow-tools.mjs", "requiredInstallSteps");
assertContains("LICENSE-APACHE", "Apache License");
assertContains("LICENSE-APACHE", "Version 2.0, January 2004");
assertContains("LICENSE-MIT", "MIT License");
assertContains("LICENSE-MIT", "Copyright (c) 2026 ReallyMe Technologies Limited");
assertContains(
  ".github/workflows/checks.yml",
  "node-version: \"26\"",
);
assertContains("README.md", "Generated protobuf hardening checks");
assertContains("README.md", "Granular provider contracts");
assertContains("README.md", "retired-path enforcement");
assertContains("README.md", "buf generate");
assertContains("README.md", "ReallyMe Buffa generator");
assertContains("README.md", "actions/workflows/ci.yml/badge.svg");
assertContains("README.md", "docs/public-ci.md");
assertContains("README.md", 'RELEASE_READINESS_VERSION = "0.10.0"');
assertContains("README.md", "repository: reallyme/release-readiness");
assertContains("README.md", "ref: FULL_RELEASE_READINESS_COMMIT_SHA");
assertContains("README.md", "persist-credentials: false");
assertContains("README.md", "node .release-readiness/scripts/run-consumer-check.mjs");
assertContains("README.md", "github:reallyme/release-readiness#FULL_COMMIT_SHA");
assertNotContains("README.md", "Sister repositories can vendor the core");
assertContains("scripts/core-freshness.mjs", "scalarFieldClassifications");
assertContains("scripts/core-freshness.mjs", "unclassified protobuf scalar field");
const templatePath = "templates/check_release_readiness.mjs";
const templateSource = readText(templatePath);
/** @param {string} needle */
const assertTemplateContains = (needle) => {
  if (!templateSource.includes(needle)) {
    fail(`${templatePath} does not contain ${needle}`);
  }
};
assertTemplateContains("scalarFieldClassifications");
assertContains("README.md", "outside the declared generated directories");
assertContains("README.md", "neither sparse nor sequential numbering");
assertContains("README.md", 'sensitivity: "sensitive"');
assertContains("README.md", "templates/check_release_readiness.mjs");
for (const needle of [
  "assertReallyMeRustProtoRepositoryPolicy",
  "requireTrackedFiles: true",
  "assertNoTemplateMarkers(repositoryPolicy)",
  "validatePublishablePathDependencies: true",
  "rustRelease: {",
  "rustSource: {",
  'version: "0.10.0"',
  "repositoryShape: {",
  'archetype: "protocol-engine"',
  "typescriptSource: {",
  "swiftSource: {",
  "kotlinSource: {",
  "staticAnalysis: {",
  '"@typescript-eslint/consistent-type-assertions"',
  'roots: ["."]',
  "productionHardLines: 500",
  "testTargetLines: 800",
  "testHardLines: 800",
  "forbidInlineTests: true",
  "forbidSubstantiveFacades: true",
  "forbidPanickingProductionCode: true",
  "forbidDynamicErrorSurfaces: true",
  'roles: ["typecheck", "lint", "test"]',
  'roles: ["format", "lint", "build", "test"]',
  'roles: ["format", "static-analysis", "compile", "test"]',
  "requireExclusionsMatched: true",
  "requireExclusionReasons: true",
  "granularProviderBoundary",
  "operations: [",
  "retiredPaths: []",
  "requiredInstallSteps: [",
  "versionFromWorkflowEnv: true",
  'installBufAction: "bufbuild/buf-action"',
  "docs/protobuf-first.md",
  '["buf", ["generate"]]',
  'checkerPath: "scripts/check_release_readiness.mjs"',
  "node .release-readiness/scripts/run-consumer-check.mjs --generated-freshness",
]) {
  assertTemplateContains(needle);
}
assertNotContains("templates/check_release_readiness.mjs", "reallyMeLatestStableDependencies");
assertNotContains(templatePath, "hardeningScript");
assertNotContains(templatePath, "--check-idempotent");
assertNotContains(
  "templates/check_release_readiness.mjs",
  "requireTrackedFiles: false",
);
assertNotContains("core.mjs", 'from "yaml"');

assertWorkflowActionsPinned();
assertNodeWorkflowJobsPinNode({ nodeVersion: "26" });
assertWorkflowUsesStepPinnedTo(
  ".github/workflows/checks.yml",
  "Checkout",
  "actions/checkout",
);
assertWorkflowUsesStepPinnedTo(
  ".github/workflows/checks.yml",
  "Setup Node",
  "actions/setup-node",
);
assertWorkflowRunStep(
  ".github/workflows/checks.yml",
  "Run release readiness checks",
  "npm run check",
);
assertRepositoryShapePolicy({
  archetype: "tooling",
  requiredLanes: ["test", "docs", "scripts", ".github"],
  optionalLanes: ["templates"],
  exceptions: [],
  crates: [],
  subLanes: {},
  forbiddenPaths: [],
  requireReleaseReadiness: false,
});
assertSelfCompliancePolicy({
  baselinePath: ".github/self-compliance-baseline.tsv",
  extraFiles: [...context.listFiles("scripts"), ...context.listFiles("test"), ...context.listFiles("templates")],
  complexity: {
    maxFunctionComplexity: 20,
    maxNestingDepth: 5,
    maxImports: 20,
  },
});
assertSpdxHeaders();
