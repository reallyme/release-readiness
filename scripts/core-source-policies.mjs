// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createRustSource } from "./core-rust-source.mjs";
import { createSourceState } from "./core-source-state.mjs";
import { createKotlinSource } from "./core-kotlin-source.mjs";
import { createSdkSource } from "./core-sdk-source.mjs";

export function createSourcePolicies({
  generatedPaths,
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

  const { assertRustSourcePolicy } = createRustSource({
    assertRegularFile,
    generatedPaths,
    fail,
    resolveRepositoryPath,
    root,
    assertRepositoryDirectory,
    loadTrackedFiles,
    pathIsInside,
    readText,
    reportPolicy,
  });

  const {
    assertBooleanPolicyOptions,
    assertLanguageConfigurationPolicy,
    createSourcePolicyState,
    assertLanguageVerificationPolicy,
  } = createSourceState({
    generatedPaths,
    fail,
    run,
    resolveRepositoryPath,
    root,
    assertRepositoryDirectory,
    loadTrackedFiles,
    pathIsInside,
    readText,
    assertTextPolicy,
  });

  const { assertKotlinSourcePolicy } = createKotlinSource({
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
  });

  const { assertTypeScriptSourcePolicy, assertSwiftSourcePolicy } = createSdkSource({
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
  });


  return {
    assertRustSourcePolicy,
    assertTypeScriptSourcePolicy,
    assertSwiftSourcePolicy,
    assertKotlinSourcePolicy,
  };
}
