// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createWorkflowScalars } from "./core-workflow-scalars.mjs";
import { createWorkflowJobs } from "./core-workflow-jobs.mjs";
import { createWorkflowPaths } from "./core-workflow-paths.mjs";
import { createWorkflowSteps } from "./core-workflow-steps.mjs";
import { createRustRelease } from "./core-rust-release.mjs";
import { createWorkflowEvidence } from "./core-workflow-evidence.mjs";
import { createWorkflowTools } from "./core-workflow-tools.mjs";

export function createWorkflowPolicies({
  root,
  fail,
  coreModuleUrl,
  releaseReadinessVersion,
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
}) {

  const {
    normalizeWorkflowCoveragePath,
    stripWorkflowInlineComment,
    parseWorkflowInlineSequence,
    unquoteWorkflowScalar,
    countLeadingSpaces,
    parseWorkflowBlockSequence,
    normalizeWorkflowRunCommand,
  } = createWorkflowScalars({ fail, resolveRepositoryPath, root });

  const {
    readPublicWorkflow,
    extractWorkflowStepsFromLines,
    extractWorkflowJobs,
    assertWorkflowPermissionsPolicy,
  } = createWorkflowJobs({
    stripWorkflowInlineComment,
    countLeadingSpaces,
    unquoteWorkflowScalar,
    fail,
    readText,
    parseWorkflowInlineSequence,
    parseWorkflowBlockSequence,
  });

  const { assertWorkflowChangePathCovered, assertNodeWorkflowJobsPinNode } = createWorkflowPaths({
    assertRepositoryDirectory,
    fail,
    readPublicWorkflow,
    extractWorkflowStepsFromLines,
    normalizeWorkflowCoveragePath,
    readText,
    stripWorkflowInlineComment,
    coreModuleUrl,
    releaseReadinessVersion,
    parseWorkflowInlineSequence,
    unquoteWorkflowScalar,
    countLeadingSpaces,
    parseWorkflowBlockSequence,
  });

  const {
    assertRequiredVerificationStep,
    extractWorkflowSteps,
    readWorkflowStepInputs,
    assertWorkflowRunStep,
    parseWorkflowJobScalar,
    conditionIsStaticallyFalse,
    assertWorkflowUsesStepPinnedTo,
    assertWorkflowUsesStep,
  } = createWorkflowSteps({
    extractWorkflowJobs,
    readText,
    extractWorkflowStepsFromLines,
    fail,
    countLeadingSpaces,
    normalizeWorkflowRunCommand,
    unquoteWorkflowScalar,
    assertRepositoryDirectory,
    requireTracked,
    assertWorkflowChangePathCovered,
    stripWorkflowInlineComment,
  });

  const { assertPublicPolicyWorkflow, assertFuzzLockfileWorkflow, assertRustReleasePolicy } = createRustRelease({
    assertRequiredVerificationStep,
    extractWorkflowSteps,
    readPublicWorkflow,
    readWorkflowStepInputs,
    fail,
    normalizeWorkflowRunCommand,
    requireTracked,
    assertRegularFile,
    assertPathsAbsent,
    readText,
    readCargoMetadata,
    assertNoUpstreamBuffaDependencies,
    isUpstreamBuffaPackage,
    root,
    assertRepositoryDirectory,
    assertWorkflowRunStep,
    reportPolicy,
  });

  const {
    assertWorkflowJobs,
    assertWorkflowPrivacyWiring,
    trackedKaniHarnesses,
    assertFormalVerificationWorkflow,
  } = createWorkflowEvidence({
    parseWorkflowJobScalar,
    unquoteWorkflowScalar,
    fail,
    root,
    readText,
    assertWorkflowPermissionsPolicy,
    extractWorkflowJobs,
    extractWorkflowSteps,
    countLeadingSpaces,
    readWorkflowStepInputs,
    conditionIsStaticallyFalse,
    stripWorkflowInlineComment,
    resolveRepositoryPath,
    assertRepositoryDirectory,
    assertRegularFile,
  });

  const {
    assertWorkflowToolVersion,
    assertWorkflowPolicy,
    assertWorkflowActionsPinned,
    assertCargoFuzzWorkflowPolicy,
  } = createWorkflowTools({
    fail,
    assertWorkflowJobs,
    assertContains,
    assertNotContains,
    assertWorkflowRunStep,
    assertWorkflowUsesStepPinnedTo,
    assertWorkflowUsesStep,
    assertWorkflowPrivacyWiring,
    assertRepositoryDirectory,
    readText,
    unquoteWorkflowScalar,
    resolveRepositoryPath,
    countLeadingSpaces,
    extractWorkflowSteps,
    normalizeWorkflowRunCommand,
    stripWorkflowInlineComment,
  });

  return {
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
  };
}
