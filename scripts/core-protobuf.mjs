// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createBuffa } from "./core-buffa.mjs";
import { createSchema } from "./core-schema.mjs";
import { createFreshness } from "./core-freshness.mjs";
import { createHardening } from "./core-hardening.mjs";
import { createProtobufRelease } from "./core-protobuf-release.mjs";
import { createProvider } from "./core-provider.mjs";

/** @param {import("./core-protobuf-release.mjs").ReleaseInputs &
 * Pick<ReturnType<typeof import("./core-repository-io.mjs").createRepositoryIo>,
 *   "resolveRepositoryPath" | "assertRepositoryDirectory" | "assertPathsAbsent"> &
 * Pick<ReturnType<typeof import("./core-assertions.mjs").createAssertions>, "assertNotContains" | "runCommands"> &
 * Pick<ReturnType<typeof import("./core-cargo.mjs").createCargo>, "readCargoMetadata" | "assertCargoMetadataDocument"> &
 * Pick<ReturnType<typeof import("./core-inventory.mjs").createInventory>,
 *   "snapshotDirectory" | "assertSnapshotsEqual" | "snapshotRepositoryFilesOutside" |
 *   "assertRepositorySnapshotsEqual" | "assertNoUpstreamBuffaDependencies"> &
 * Pick<ReturnType<typeof import("./core-workflows.mjs").createWorkflowPolicies>,
 *   "stripWorkflowInlineComment" | "unquoteWorkflowScalar" | "parseWorkflowInlineSequence" |
 *   "parseWorkflowBlockSequence">} options */
export function createProtobufPolicies({
  checkProtobufSources,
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
}) {

  const { assertReallyMeBuffaPlugins, assertReallyMeBuffaRuntime } = createBuffa({
    requireTrackedFiles,
    requireTracked,
    assertRegularFile,
    readCargoMetadata,
    fail,
    assertNoUpstreamBuffaDependencies,
    assertCargoMetadataDocument,
    readText,
    stripWorkflowInlineComment,
    unquoteWorkflowScalar,
    parseWorkflowBlockSequence,
    parseWorkflowInlineSequence,
  });

  const {
    extractProtoBlocks,
    assertProtoContract,
    stripProtoLineComments,
    assertReallyMeOperationBoundaryContract,
  } = createSchema({ fail, readText, assertContains, assertReallyMeBuffaPlugins, assertNotContains });

  const {
    classifyProtoScalars,
    validateGeneratedArtifactsPolicy,
    assertGeneratedArtifactsFresh,
  } = createFreshness({
    fail,
    root,
    assertRepositoryDirectory,
    pathIsInside,
    snapshotDirectory,
    requireTrackedFiles,
    snapshotRepositoryFilesOutside,
    runCommands,
    assertSnapshotsEqual,
    assertRepositorySnapshotsEqual,
    extractProtoBlocks,
  });

  const { assertGeneratedProtoHardeningPolicy } = createHardening({
    fail,
    readText,
    classifyProtoScalars,
    assertReallyMeBuffaPlugins,
    extractProtoBlocks,
  });

  const { assertReallyMeProtobufReleasePolicy, assertProtobufFirstPolicy } = createProtobufRelease({
    fail,
    assertRequiredVerificationStep,
    normalizeWorkflowCoveragePath,
    assertWorkflowToolVersion,
    assertWorkflowChangePathCovered,
    validateGeneratedArtifactsPolicy,
    requireTrackedFiles,
    readText,
    checkProtobufSources,
    assertWorkflowUsesStep,
    assertWorkflowUsesStepPinnedTo,
    assertWorkflowRunStep,
    extractWorkflowSteps,
    assertReallyMeBuffaRuntime,
    assertGeneratedProtoHardeningPolicy,
    root,
    assertRegularFile,
    pathIsInside,
    run,
    assertGeneratedArtifactsFresh,
    requireTracked,
    assertContains,
    assertProtoContract,
    extractProtoBlocks,
  });

  const { assertGranularProviderBoundary } = createProvider({
    fail,
    assertProtoContract,
    readText,
    extractProtoBlocks,
    assertContains,
    assertNotContains,
    assertPathsAbsent,
  });


  return {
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
  };
}
