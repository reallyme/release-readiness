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

  const assertReallyMeRustProtoRepositoryPolicy = (policy) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("ReallyMe Rust protobuf repository policy must be an object");
    }
    const {
      generatedFreshnessMode,
      releasePackage,
      vendoredCore,
      workflowActions = {},
      nodeWorkflows = {},
      cargoFuzz,
      cargoWorkspace = {},
      rustRelease,
      repositoryShape,
      rustSource,
      typescriptSource,
      swiftSource,
      kotlinSource,
      spdx = {},
      protobufBoundary,
      granularProviderBoundary,
      protobufRelease,
      cargoMetadata,
      text,
      workflows = [],
      retiredPaths = [],
      generatedProvenance,
      semanticContract,
      nativePrimitiveMappings,
      architectureCapabilities,
      architectureGraph,
      capabilityOwnership,
      panicSafety,
      resourceGuarantees,
      verificationEvidence,
      dependencyResolution,
      publishedPackages,
    } = policy;
    if (typeof generatedFreshnessMode !== "boolean") {
      fail("ReallyMe Rust protobuf repository policy requires generatedFreshnessMode");
    }
    if (releasePackage !== undefined && vendoredCore !== undefined) {
      fail("ReallyMe Rust protobuf repository policy must select one release-readiness source");
    }
    const selectedVendoredCore =
      releasePackage === undefined && vendoredCore === undefined ? {} : vendoredCore;
    for (const [name, value] of [
      ["releasePackage", releasePackage],
      ["vendoredCore", selectedVendoredCore],
      ["workflowActions", workflowActions],
      ["nodeWorkflows", nodeWorkflows],
      ["cargoFuzz", cargoFuzz],
      ["cargoWorkspace", cargoWorkspace],
      ["rustRelease", rustRelease],
      ["spdx", spdx],
      ["protobufBoundary", protobufBoundary],
      ["protobufRelease", protobufRelease],
    ]) {
      if (
        value !== undefined &&
        (value === null || typeof value !== "object" || Array.isArray(value))
      ) {
        fail(`ReallyMe Rust protobuf repository policy ${name} must be an object`);
      }
    }
    if (
      rustSource !== undefined &&
      (rustSource === null || typeof rustSource !== "object" || Array.isArray(rustSource))
    ) {
      fail("ReallyMe Rust protobuf repository policy rustSource must be an object");
    }
    if (
      repositoryShape !== undefined &&
      (repositoryShape === null ||
        typeof repositoryShape !== "object" ||
        Array.isArray(repositoryShape))
    ) {
      fail("ReallyMe Rust protobuf repository policy repositoryShape must be an object");
    }
    for (const [name, value] of [
      ["typescriptSource", typescriptSource],
      ["swiftSource", swiftSource],
      ["kotlinSource", kotlinSource],
    ]) {
      if (
        value !== undefined &&
        (value === null || typeof value !== "object" || Array.isArray(value))
      ) {
        fail(`ReallyMe Rust protobuf repository policy ${name} must be an object`);
      }
    }
    if (
      cargoMetadata !== undefined &&
      (cargoMetadata === null ||
        typeof cargoMetadata !== "object" ||
        Array.isArray(cargoMetadata))
    ) {
      fail("ReallyMe Rust protobuf repository policy cargoMetadata must be an object");
    }
    if (
      granularProviderBoundary !== undefined &&
      (granularProviderBoundary === null ||
        typeof granularProviderBoundary !== "object" ||
        Array.isArray(granularProviderBoundary))
    ) {
      fail("ReallyMe Rust protobuf repository policy granularProviderBoundary must be an object");
    }
    if (
      text !== undefined &&
      (text === null || typeof text !== "object" || Array.isArray(text))
    ) {
      fail("ReallyMe Rust protobuf repository policy text must be an object");
    }
    if (
      !Array.isArray(workflows) ||
      workflows.some(
        (workflow) =>
          workflow === null ||
          typeof workflow !== "object" ||
          Array.isArray(workflow),
      )
    ) {
      fail("ReallyMe Rust protobuf repository workflows must be an array of objects");
    }
    if (
      Object.prototype.hasOwnProperty.call(
        protobufRelease,
        "generatedFreshnessMode",
      )
    ) {
      fail(
        "generatedFreshnessMode must be configured once at the repository-policy level",
      );
    }

    if (releasePackage !== undefined) {
      assertReallyMeReleasePackagePolicy(releasePackage);
    } else {
      assertReallyMeVendoredCorePolicy(selectedVendoredCore);
    }
    assertWorkflowActionsPinned(workflowActions);
    assertNodeWorkflowJobsPinNode(nodeWorkflows);
    assertCargoFuzzWorkflowPolicy(cargoFuzz);
    assertCargoWorkspacePolicy(cargoWorkspace);
    if (rustRelease !== undefined) {
      assertRustReleasePolicy(rustRelease, (releasePackage ?? selectedVendoredCore)?.scriptPath);
    }
    if (repositoryShape !== undefined) {
      assertRepositoryShapePolicy(repositoryShape);
    }
    if (rustSource !== undefined) {
      assertRustSourcePolicy(rustSource);
    }
    if (typescriptSource !== undefined) {
      assertTypeScriptSourcePolicy(typescriptSource);
    }
    if (swiftSource !== undefined) {
      assertSwiftSourcePolicy(swiftSource);
    }
    if (kotlinSource !== undefined) {
      assertKotlinSourcePolicy(kotlinSource);
    }
    assertSpdxHeaders(spdx);
    assertReallyMeOperationBoundaryContract(protobufBoundary);
    if (granularProviderBoundary !== undefined) {
      assertGranularProviderBoundary(granularProviderBoundary);
    }
    assertPathsAbsent(retiredPaths);
    if (generatedProvenance !== undefined) assertGeneratedProvenancePolicy(generatedProvenance);
    assertReallyMeProtobufReleasePolicy({
      ...protobufRelease,
      protoCargo: protobufBoundary.protoCargo,
      bufGen: protobufBoundary.bufGen,
      generatedFreshnessMode,
    });
    if (cargoMetadata !== undefined) {
      assertCargoMetadataPolicy(cargoMetadata);
    }
    if (text !== undefined) {
      assertTextPolicy(text);
    }
    for (const workflow of workflows) {
      assertWorkflowPolicy(workflow);
    }
    if (nativePrimitiveMappings !== undefined) assertNativePrimitiveMappingsPolicy(nativePrimitiveMappings);
    if (semanticContract !== undefined) assertSemanticContractPolicy(semanticContract);
    if (architectureCapabilities !== undefined) assertArchitectureCapabilitiesPolicy(architectureCapabilities);
    if (architectureGraph !== undefined) assertArchitectureGraphPolicy(architectureGraph);
    if (capabilityOwnership !== undefined) assertCapabilityOwnershipPolicy(capabilityOwnership);
    if (panicSafety !== undefined) assertPanicSafetyPolicy(panicSafety);
    if (resourceGuarantees !== undefined) assertResourceGuaranteesPolicy(resourceGuarantees);
    if (verificationEvidence !== undefined) assertVerificationEvidencePolicy(verificationEvidence);
    if (dependencyResolution !== undefined) assertDependencyResolutionPolicy(dependencyResolution);
    if (publishedPackages !== undefined) assertPublishedPackagePolicy(publishedPackages);
  };

  return {
    assertReallyMeReleasePackagePolicy,
    assertReallyMeVendoredCorePolicy,
    assertReallyMeRustProtoRepositoryPolicy,
  };
}
