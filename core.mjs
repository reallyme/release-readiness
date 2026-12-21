// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { scrubCommentsForAssertion } from "./scripts/core-scrub.mjs";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRepositoryShapePolicy } from "./scripts/core-repository-shape.mjs";
import { createSourcePolicies } from "./scripts/core-source-policies.mjs";
import { createWorkflowPolicies } from "./scripts/core-workflows.mjs";
import { createProtobufPolicies } from "./scripts/core-protobuf.mjs";
import { createV10Policies } from "./scripts/core-v10-policies.mjs";
import { createRepositoryIo } from "./scripts/core-repository-io.mjs";
import { createAssertions } from "./scripts/core-assertions.mjs";
import { createCargo } from "./scripts/core-cargo.mjs";
import { createInventory } from "./scripts/core-inventory.mjs";
import { createConsumer } from "./scripts/core-consumer.mjs";

export { scrubCommentsForAssertion };

// This module is the release package's shared policy core. The public runner
// supplies this exact immutable module to consumers so release-critical checks
// cannot drift independently from the pinned package revision.
export const RELEASE_READINESS_VERSION = "0.10.0";

const DEFAULT_FAILURE_PREFIX = "release readiness check failed";
/** @param {unknown} name */
const isUpstreamBuffaPackage = (name) =>
  typeof name === "string" &&
  /^(?:buffa(?:-[a-z0-9_-]+)?|protoc-gen-buffa(?:-packaging)?)$/u.test(name);

/** @param {Readonly<{scriptUrl?: string, repoRoot?: string, requireTrackedFiles?: boolean, failurePrefix?: string}>} options */
export function createReleaseReadinessContext(options) {
  const {
    scriptUrl,
    repoRoot = "..",
    requireTrackedFiles = false,
    failurePrefix = DEFAULT_FAILURE_PREFIX,
  } = options ?? {};

  if (typeof failurePrefix !== "string" || typeof requireTrackedFiles !== "boolean" || typeof repoRoot !== "string") {
    console.error(`${DEFAULT_FAILURE_PREFIX}: invalid repository settings`);
    process.exit(1);
  }
  if (typeof scriptUrl !== "string" || scriptUrl.length === 0) {
    console.error(`${failurePrefix}: scriptUrl is required`);
    process.exit(1);
  }

  let root;
  try {
    // Canonicalize the repository root so containment checks remain stable when
    // the caller reached the worktree through an operating-system path alias
    // such as /tmp versus /private/tmp.
    root = realpathSync(resolve(fileURLToPath(new URL(repoRoot, scriptUrl))));
  } catch {
    console.error(`${failurePrefix}: repository root is missing or inaccessible`);
    process.exit(1);
  }

  const {
    readText,
    fail,
    run,
    resolveRepositoryPath,
    loadTrackedFiles,
    assertRepositoryDirectory,
    fingerprintFile,
    listFiles,
    loadUntrackedFiles,
    requireTracked,
    assertRegularFile,
    assertPathsAbsent,
    readJson,
    readPackageModule,
    reportPolicy,
  } = createRepositoryIo({
    failurePrefix,
    RELEASE_READINESS_VERSION,
    root,
    requireTrackedFiles,
    coreModuleUrl: import.meta.url,
  });

  const {
    assertPackageFiles,
    assertContains,
    assertTextPolicy,
    assertNotContains,
    runCommands,
    assertMinOccurrences,
    requireMatch,
    assertNotMatches,
    assertLockPackageVersion,
    runNodeCheck,
    packageList,
  } = createAssertions({ readText, fail, root, run });

  const {
    readCargoMetadata,
    assertCargoMetadataDocument,
    assertCargoWorkspacePolicy,
    assertCargoMetadataPolicy,
  } = createCargo({ fail, run, assertPackageFiles, root, readText });

  const {
    pathIsInside,
    snapshotDirectory,
    assertNoUpstreamBuffaDependencies,
    assertSnapshotsEqual,
    snapshotRepositoryFilesOutside,
    assertRepositorySnapshotsEqual,
    assertSpdxHeaders,
  } = createInventory({
    fail,
    resolveRepositoryPath,
    root,
    loadTrackedFiles,
    readText,
    assertRepositoryDirectory,
    fingerprintFile,
    requireTrackedFiles,
    listFiles,
    loadUntrackedFiles,
    isUpstreamBuffaPackage,
  });

  const { assertRepositoryShapePolicy } = createRepositoryShapePolicy({
    root,
    fail,
    requireTrackedFiles,
    loadTrackedFiles,
    loadUntrackedFiles,
    requireTracked,
    resolveRepositoryPath,
    assertRegularFile,
    assertRepositoryDirectory,
    assertPathsAbsent,
    readText,
    readJson,
    readCargoMetadata,
    assertContains,
    pathIsInside,
  });

  const {
    assertRustSourcePolicy,
    assertTypeScriptSourcePolicy,
    assertSwiftSourcePolicy,
    assertKotlinSourcePolicy,
  } = createSourcePolicies({
    generatedPaths: () => v10Policies.generatedPaths(),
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
  });

  const workflows = createWorkflowPolicies({
    root,
    fail,
    coreModuleUrl: import.meta.url,
    releaseReadinessVersion: RELEASE_READINESS_VERSION,
    reportPolicy,
    requireTracked,
    resolveRepositoryPath,
    assertRegularFile,
    assertRepositoryDirectory,
    assertPathsAbsent,
    readText,
    listFiles,
    loadTrackedFiles,
    assertContains,
    assertNotContains,
    readCargoMetadata,
    assertNoUpstreamBuffaDependencies,
    isUpstreamBuffaPackage,
  });
  const {
    assertWorkflowToolVersion,
    assertNodeWorkflowJobsPinNode,
    normalizeWorkflowRunCommand,
    stripWorkflowInlineComment,
    unquoteWorkflowScalar,
    parseWorkflowInlineSequence,
    parseWorkflowBlockSequence,
    normalizeWorkflowCoveragePath,
    assertWorkflowChangePathCovered,
    extractWorkflowSteps,
    readPublicWorkflow,
    readWorkflowStepInputs,
    assertWorkflowPermissionsPolicy,
    assertWorkflowRunStep,
    assertWorkflowUsesStep,
    assertWorkflowUsesStepPinnedTo,
    assertRequiredVerificationStep,
    assertPublicPolicyWorkflow,
    assertFuzzLockfileWorkflow,
    assertRustReleasePolicy,
    trackedKaniHarnesses,
    assertFormalVerificationWorkflow,
    assertWorkflowJobs,
    assertWorkflowPrivacyWiring,
    assertWorkflowPolicy,
    assertWorkflowActionsPinned,
    assertCargoFuzzWorkflowPolicy,
  } = workflows;

  const v10Policies = createV10Policies({
    reportPolicy,
    root,
    fail,
    releaseReadinessVersion: RELEASE_READINESS_VERSION,
    assertRegularFile,
    readText,
    readJson,
    loadTrackedFiles,
    readCargoMetadata,
    readPackageModule,
  });

  const {
    validateGeneratedArtifactsPolicy,
    assertGeneratedArtifactsFresh,
    assertGeneratedProtoHardeningPolicy,
    assertReallyMeProtobufReleasePolicy,
    assertProtobufFirstPolicy,
    stripProtoLineComments,
    extractProtoBlocks,
    assertProtoContract,
    assertReallyMeOperationBoundaryContract,
    assertGranularProviderBoundary,
  } = createProtobufPolicies({
    checkProtobufSources: v10Policies.checkProtobufSources,
    root,
    fail,
    requireTrackedFiles,
    requireTracked,
    resolveRepositoryPath,
    assertRegularFile,
    assertRepositoryDirectory,
    assertPathsAbsent,
    readText,
    assertContains,
    assertNotContains,
    run,
    runCommands,
    snapshotDirectory,
    assertSnapshotsEqual,
    snapshotRepositoryFilesOutside,
    assertRepositorySnapshotsEqual,
    pathIsInside,
    readCargoMetadata,
    assertCargoMetadataDocument,
    assertNoUpstreamBuffaDependencies,
    stripWorkflowInlineComment,
    unquoteWorkflowScalar,
    parseWorkflowInlineSequence,
    parseWorkflowBlockSequence,
    normalizeWorkflowCoveragePath,
    assertWorkflowChangePathCovered,
    assertWorkflowUsesStep,
    assertWorkflowUsesStepPinnedTo,
    assertWorkflowRunStep,
    assertWorkflowToolVersion,
    extractWorkflowSteps,
    assertRequiredVerificationStep,
  });

  const {
    diagnosticCollector,
    assertGeneratedProvenancePolicy,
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
    assertSelfCompliancePolicy,
    buildEcosystemDifferentialReport,
  } = v10Policies;

  const {
    assertReallyMeReleasePackagePolicy,
    assertReallyMeVendoredCorePolicy,
    assertReallyMeRustProtoRepositoryPolicy,
  } = createConsumer({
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
  });
  return {
    root,
    fail,
    diagnosticCollector,
    readText,
    readJson,
    listFiles,
    requireTracked,
    assertPathsAbsent,
    loadTrackedFiles,
    assertContains,
    assertNotContains,
    assertMinOccurrences,
    assertTextPolicy,
    requireMatch,
    assertNotMatches,
    assertLockPackageVersion,
    run,
    runCommands,
    runNodeCheck,
    packageList,
    assertPackageFiles,
    assertCargoMetadataDocument,
    assertCargoMetadataPolicy,
    assertCargoWorkspacePolicy,
    assertRustReleasePolicy,
    assertRepositoryShapePolicy,
    assertRustSourcePolicy,
    assertTypeScriptSourcePolicy,
    assertSwiftSourcePolicy,
    assertKotlinSourcePolicy,
    snapshotDirectory,
    assertSnapshotsEqual,
    validateGeneratedArtifactsPolicy,
    assertGeneratedArtifactsFresh,
    assertGeneratedProtoHardeningPolicy,
    assertReallyMeProtobufReleasePolicy,
    assertReallyMeReleasePackagePolicy,
    assertReallyMeVendoredCorePolicy,
    assertNodeWorkflowJobsPinNode,
    assertWorkflowActionsPinned,
    assertWorkflowPermissionsPolicy,
    assertCargoFuzzWorkflowPolicy,
    assertReallyMeRustProtoRepositoryPolicy,
    normalizeWorkflowRunCommand,
    extractWorkflowSteps,
    readPublicWorkflow,
    readWorkflowStepInputs,
    assertPublicPolicyWorkflow,
    assertFuzzLockfileWorkflow,
    assertWorkflowRunStep,
    assertWorkflowUsesStep,
    assertWorkflowUsesStepPinnedTo,
    assertWorkflowPrivacyWiring,
    assertWorkflowPolicy,
    assertFormalVerificationWorkflow,
    trackedKaniHarnesses,
    assertProtobufFirstPolicy,
    stripProtoLineComments,
    extractProtoBlocks,
    assertProtoContract,
    assertReallyMeOperationBoundaryContract,
    assertGranularProviderBoundary,
    assertSpdxHeaders,
    assertGeneratedProvenancePolicy,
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
    assertSelfCompliancePolicy,
    buildEcosystemDifferentialReport,
  };
}
