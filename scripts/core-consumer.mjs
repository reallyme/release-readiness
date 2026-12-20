// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { escapeRegExpLiteral, scrubJavaScriptCommentsAndStrings } from "./core-scrub.mjs";

export function createConsumer({
  fail,
  RELEASE_READINESS_VERSION,
  requireTracked,
  readText,
  assertContains,
  assertWorkflowActionsPinned,
  assertNodeWorkflowJobsPinNode,
  assertCargoFuzzWorkflowPolicy,
  assertCargoWorkspacePolicy,
  assertRustReleasePolicy,
  assertRepositoryShapePolicy,
  assertRustSourcePolicy,
  assertTypeScriptSourcePolicy,
  assertSwiftSourcePolicy,
  assertKotlinSourcePolicy,
  assertSpdxHeaders,
  assertReallyMeOperationBoundaryContract,
  assertGranularProviderBoundary,
  assertPathsAbsent,
  assertGeneratedProvenancePolicy,
  assertReallyMeProtobufReleasePolicy,
  assertCargoMetadataPolicy,
  assertTextPolicy,
  assertWorkflowPolicy,
  assertSemanticContractPolicy,
  assertNativePrimitiveMappingsPolicy,
  assertArchitectureCapabilitiesPolicy,
  assertArchitectureGraphPolicy,
  assertCapabilityOwnershipPolicy,
  assertPanicSafetyPolicy,
  assertResourceGuaranteesPolicy,
  assertVerificationEvidencePolicy,
  assertDependencyResolutionPolicy,
  assertPublishedPackagePolicy,
}) {
  const assertReallyMeVendoredCorePolicy = (policy = {}) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("vendored core policy must be an object");
    }
    if (Object.prototype.hasOwnProperty.call(policy, "contractVersion")) {
      fail("numeric release-readiness contractVersion is not supported");
    }
    const {
      scriptPath = "scripts/check_release_readiness.mjs",
      corePath = "scripts/release-readiness/core.mjs",
      version = RELEASE_READINESS_VERSION,
    } = policy;

    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version)) {
      fail("release-readiness version must be an exact semantic version");
    }

    requireTracked(scriptPath);
    requireTracked(corePath);
    const coreText = readText(corePath);
    const importedSources = [];
    const sources = new Map([[corePath, coreText]]);
    // Follow the entire local import closure. A declaration several modules
    // down is just as essential to a vendored core as a direct dependency.
    for (const [path, source] of sources) {
      const modules = scrubJavaScriptCommentsAndStrings(source, { preserveStrings: true });
      const imports = /^\s*(?:import|export)\s+(?:\{[^}]*\}\s+from\s+)?["'](\.\/(?:scripts\/)?[a-z0-9_-]+\.mjs)["'];/gmu;
      for (const [, specifier] of modules.matchAll(imports)) {
        const target = posix.join(posix.dirname(path), specifier);
        if (sources.has(target)) continue;
        requireTracked(target);
        const text = readText(target);
        sources.set(target, text);
        importedSources.push(text);
      }
    }
    const executableCore = scrubJavaScriptCommentsAndStrings(
      [coreText, ...importedSources].join("\n"),
    );
    const requireCoreDeclaration = (name) => {
      const declaration = new RegExp(
        `\\b(?:const|function)\\s+${escapeRegExpLiteral(name)}\\b`,
        "u",
      );
      if (!declaration.test(executableCore)) {
        fail(`${corePath} must define ${name}`);
      }
    };
    const requireCoreExport = (name) => {
      const exportPattern = new RegExp(`\\b${escapeRegExpLiteral(name)}\\s*,`, "u");
      if (!exportPattern.test(executableCore)) {
        fail(`${corePath} must export ${name}`);
      }
    };

    assertContains(corePath, `RELEASE_READINESS_VERSION = "${version}"`);
    for (const name of [
      "assertGeneratedArtifactsFresh",
      "assertGeneratedProtoHardeningPolicy",
      "assertReallyMeProtobufReleasePolicy",
      "assertReallyMeVendoredCorePolicy",
      "assertReallyMeRustProtoRepositoryPolicy",
      "assertCargoMetadataPolicy",
      "assertCargoWorkspacePolicy",
      "assertRepositoryShapePolicy",
      "assertRustSourcePolicy",
      "assertTypeScriptSourcePolicy",
      "assertSwiftSourcePolicy",
      "assertKotlinSourcePolicy",
      "assertTextPolicy",
      "assertSpdxHeaders",
      "assertWorkflowActionsPinned",
      "assertWorkflowPolicy",
      "runCommands",
      "assertProtoContract",
      "assertReallyMeOperationBoundaryContract",
      "assertWorkflowRunStep",
      "assertWorkflowUsesStep",
    ]) {
      requireCoreDeclaration(name);
      requireCoreExport(name);
    }
    for (const identifier of [
      "scalarFieldClassifications",
      "scalarSchemaKeys",
    ]) {
      if (!new RegExp(`\\b${escapeRegExpLiteral(identifier)}\\b`, "u").test(executableCore)) {
        fail(`${corePath} must enforce ${identifier}`);
      }
    }
  };

  const assertReallyMeReleasePackagePolicy = (policy = {}) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("release package policy must be an object");
    }
    const {
      scriptPath = "scripts/check_release_readiness.mjs",
      version = RELEASE_READINESS_VERSION,
    } = policy;
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version)) {
      fail("release-readiness version must be an exact semantic version");
    }
    if (process.env.RELEASE_READINESS_ENFORCED_VERSION !== version) {
      fail(`release-readiness runner must enforce version ${version}`);
    }
    requireTracked(scriptPath);
    assertContains(scriptPath, "RELEASE_READINESS_CORE_URL");
  };

  // Validate the complete policy before executing tools. A misspelled
  // opt-in must not silently skip a requested source or evidence gate.
  const additionalChecks = new Map([
    ["nativePrimitiveMappings", assertNativePrimitiveMappingsPolicy],
    ["semanticContract", assertSemanticContractPolicy],
    ["architectureCapabilities", assertArchitectureCapabilitiesPolicy],
    ["architectureGraph", assertArchitectureGraphPolicy],
    ["capabilityOwnership", assertCapabilityOwnershipPolicy],
    ["panicSafety", assertPanicSafetyPolicy],
    ["resourceGuarantees", assertResourceGuaranteesPolicy],
    ["verificationEvidence", assertVerificationEvidencePolicy],
    ["dependencyResolution", assertDependencyResolutionPolicy],
    ["publishedPackages", assertPublishedPackagePolicy],
  ]);
  const sections = new Set([
    "releasePackage", "vendoredCore", "workflowActions", "nodeWorkflows", "cargoFuzz", "cargoWorkspace",
    "rustRelease", "repositoryShape", "rustSource", "typescriptSource", "swiftSource", "kotlinSource",
    "spdx", "protobufBoundary", "granularProviderBoundary", "protobufRelease", "cargoMetadata",
    "text", "generatedProvenance", ...additionalChecks.keys(),
  ]);
  const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const validateRepositoryPolicy = policy => {
    if (!isObject(policy)) fail("ReallyMe Rust protobuf repository policy must be an object");
    for (const [name, value] of Object.entries(policy)) {
      if (["generatedFreshnessMode", "workflows", "retiredPaths"].includes(name)) continue;
      if (!sections.has(name)) fail(`unknown repository policy section ${name}`);
      if (value !== undefined && !isObject(value)) {
        fail(`ReallyMe Rust protobuf repository policy ${name} must be an object`);
      }
    }
    if (typeof policy.generatedFreshnessMode !== "boolean") {
      fail("ReallyMe Rust protobuf repository policy requires generatedFreshnessMode");
    }
    if (policy.releasePackage !== undefined && policy.vendoredCore !== undefined) {
      fail("ReallyMe Rust protobuf repository policy must select one release-readiness source");
    }
    if (policy.workflows !== undefined &&
        (!Array.isArray(policy.workflows) || !policy.workflows.every(isObject))) {
      fail("ReallyMe Rust protobuf repository workflows must be an array of objects");
    }
    if (!policy.protobufRelease || !policy.protobufBoundary) fail("missing required protobuf repository policies");
    if (Object.hasOwn(policy.protobufRelease, "generatedFreshnessMode")) {
      fail("generatedFreshnessMode must be configured once at the repository-policy level");
    }
  };

  const assertReallyMeRustProtoRepositoryPolicy = (policy) => {
    validateRepositoryPolicy(policy);
    const { generatedFreshnessMode, workflows = [], retiredPaths = [] } = policy;
    if (policy.releasePackage !== undefined) {
      assertReallyMeReleasePackagePolicy(policy.releasePackage);
    } else {
      assertReallyMeVendoredCorePolicy(policy.vendoredCore ?? {});
    }
    assertWorkflowActionsPinned(policy.workflowActions ?? {});
    assertNodeWorkflowJobsPinNode(policy.nodeWorkflows ?? {});
    assertCargoFuzzWorkflowPolicy(policy.cargoFuzz);
    assertCargoWorkspacePolicy(policy.cargoWorkspace ?? {});
    if (policy.rustRelease !== undefined) {
      assertRustReleasePolicy(policy.rustRelease, (policy.releasePackage ?? policy.vendoredCore)?.scriptPath);
    }
    if (policy.repositoryShape !== undefined) {
      assertRepositoryShapePolicy(policy.repositoryShape);
    }
    if (policy.rustSource !== undefined) {
      assertRustSourcePolicy(policy.rustSource);
    }
    if (policy.typescriptSource !== undefined) {
      assertTypeScriptSourcePolicy(policy.typescriptSource);
    }
    if (policy.swiftSource !== undefined) {
      assertSwiftSourcePolicy(policy.swiftSource);
    }
    if (policy.kotlinSource !== undefined) {
      assertKotlinSourcePolicy(policy.kotlinSource);
    }
    assertSpdxHeaders(policy.spdx ?? {});
    assertReallyMeOperationBoundaryContract(policy.protobufBoundary);
    if (policy.granularProviderBoundary !== undefined) {
      assertGranularProviderBoundary(policy.granularProviderBoundary);
    }
    assertPathsAbsent(retiredPaths);
    if (policy.generatedProvenance !== undefined) assertGeneratedProvenancePolicy(policy.generatedProvenance);
    assertReallyMeProtobufReleasePolicy({
      ...policy.protobufRelease,
      protoCargo: policy.protobufBoundary.protoCargo,
      bufGen: policy.protobufBoundary.bufGen,
      generatedFreshnessMode,
    });
    if (policy.cargoMetadata !== undefined) {
      assertCargoMetadataPolicy(policy.cargoMetadata);
    }
    if (policy.text !== undefined) {
      assertTextPolicy(policy.text);
    }
    for (const workflow of workflows) {
      assertWorkflowPolicy(workflow);
    }
    for (const [key, check] of additionalChecks) {
      if (policy[key] !== undefined) check(policy[key]);
    }
  };

  return {
    assertReallyMeReleasePackagePolicy,
    assertReallyMeVendoredCorePolicy,
    assertReallyMeRustProtoRepositoryPolicy,
  };
}
