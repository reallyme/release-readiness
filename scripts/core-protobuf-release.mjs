// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { BUFFA_REQUIREMENT, supportedBuffaVersion } from "./protobuf-buffa.mjs";
import { REALLYME_BUFFA_GENERATORS } from "./core-buffa.mjs";
import { relative } from "node:path";
import { scrubSlashCommentsPreservingStrings } from "./core-scrub.mjs";

const REALLYME_ENGINEERING_REFERENCES = [
  "https://github.com/reallyme/.github/blob/HEAD/ENGINEERING_PHILOSOPHY.md",
  "https://github.com/reallyme/.github/blob/e06ea96b209f3e2037f3414024508b78832d0986/ARCHITECTURE.md",
];

/** @typedef {Pick<ReturnType<typeof import("./core-repository-io.mjs").createRepositoryIo>,
 *   "fail" | "readText" | "run" | "requireTracked" | "assertRegularFile"> &
 * Pick<ReturnType<typeof import("./core-inventory.mjs").createInventory>, "pathIsInside"> &
 * Pick<ReturnType<typeof import("./core-assertions.mjs").createAssertions>, "assertContains"> &
 * Pick<ReturnType<typeof import("./core-workflows.mjs").createWorkflowPolicies>,
 *   "assertRequiredVerificationStep" | "normalizeWorkflowCoveragePath" | "assertWorkflowToolVersion" |
 *   "assertWorkflowChangePathCovered" | "assertWorkflowUsesStep" | "assertWorkflowUsesStepPinnedTo" |
 *   "assertWorkflowRunStep" | "extractWorkflowSteps"> &
 * Readonly<{root: string, requireTrackedFiles: boolean, checkProtobufSources: () => void}>} ReleaseInputs
 * @param {ReleaseInputs &
 * Pick<ReturnType<typeof import("./core-freshness.mjs").createFreshness>,
 *   "validateGeneratedArtifactsPolicy" | "assertGeneratedArtifactsFresh"> &
 * Pick<ReturnType<typeof import("./core-buffa.mjs").createBuffa>, "assertReallyMeBuffaRuntime"> &
 * Pick<ReturnType<typeof import("./core-hardening.mjs").createHardening>, "assertGeneratedProtoHardeningPolicy"> &
 * Pick<ReturnType<typeof import("./core-schema.mjs").createSchema>, "assertProtoContract" | "extractProtoBlocks">} options */
export function createProtobufRelease({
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
}) {
  const assertReallyMeProtobufReleasePolicy = (policy) => {
    const assertBufBreakingStep = (breaking, label, inputs) => {
      if (breaking === null || typeof breaking !== "object" || Array.isArray(breaking)) {
        fail(`${label} must be an object`);
      }
      if (
        typeof breaking.run !== "string" ||
        !/(?:^|[\n;&|])\s*buf\s+breaking\b/u.test(breaking.run) ||
        /\|\|\s*true\b/u.test(breaking.run)
      ) {
        fail(`${label} run command must execute buf breaking without suppressing failures`);
      }
      assertRequiredVerificationStep(breaking, label, inputs);
    };

    const {
      workflow = ".github/workflows/protobuf-ci.yml",
      checkerPath = "scripts/check_release_readiness.mjs",
      // Retain an explicit legacy override while pinned consumers migrate from
      // the former vendored-core model. New consumers reference their checker;
      // the immutable core remains owned by the package runner.
      corePath = null,
      bufVersion = null,
      buffaVersion = null,
      installBufStepName = "Install buf",
      installBufUses = null,
      installBufAction = null,
      installBufRun = null,
      installBuffaStepName = "Install pinned Buffa generators",
      lintStepName = "Lint protobuf schema",
      generateStepName = "Regenerate protobuf artifacts",
      hardeningPolicy,
      protoCargo = "crates/proto/Cargo.toml",
      bufGen = "buf.gen.yaml",
      protobufFirst,
      breaking,
      generatedFreshnessMode = false,
      generatedFreshness,
      generatedFreshnessStepName = "Check release readiness generated freshness",
      generatedFreshnessStepRun =
        "node .release-readiness/scripts/run-consumer-check.mjs --generated-freshness",
      workflowMode = "explicit",
    } = policy ?? {};

    if (typeof checkerPath !== "string" || checkerPath.length === 0) {
      fail("protobuf release checker path must be a non-empty string");
    }
    if (corePath !== null && (typeof corePath !== "string" || corePath.length === 0)) {
      fail("legacy protobuf release core path must be null or a non-empty string");
    }
    const releaseReadinessPath = normalizeWorkflowCoveragePath(
      workflow,
      corePath ?? checkerPath,
    );

    assertWorkflowToolVersion(workflow, "BUF_VERSION", bufVersion);
    const toolchainVersion = assertWorkflowToolVersion(workflow, "BUFFA_VERSION", buffaVersion);
    if (!supportedBuffaVersion(toolchainVersion)) {
      fail(`${workflow} BUFFA_VERSION must satisfy ${BUFFA_REQUIREMENT}`);
    }
    assertWorkflowChangePathCovered(workflow, releaseReadinessPath);
    const { generatedPaths } = validateGeneratedArtifactsPolicy(generatedFreshness);
    if (protobufFirst !== undefined) {
      assertProtobufFirstPolicy(protobufFirst, checkerPath);
    } else if (requireTrackedFiles) {
      checkProtobufSources();
    }
    if (breaking !== undefined) {
      assertBufBreakingStep(
        { workflow, ...breaking },
        "protobuf release breaking-change check",
        [releaseReadinessPath],
      );
    }

    if (installBufUses !== null && installBufAction !== null) {
      fail("protobuf release policy must select one install-buf action constraint");
    }
    if (installBufUses !== null) {
      assertWorkflowUsesStep(workflow, installBufStepName, installBufUses);
    }
    if (installBufAction !== null) {
      assertWorkflowUsesStepPinnedTo(workflow, installBufStepName, installBufAction);
    }
    if (installBufRun !== null) {
      assertWorkflowRunStep(workflow, installBufStepName, installBufRun);
    }
    assertWorkflowRunStep(
      workflow,
      installBuffaStepName,
      REALLYME_BUFFA_GENERATORS.map((generator) =>
        `cargo install ${generator.package} --version "=$BUFFA_VERSION" --locked`,
      ).join("\n"),
    );
    assertWorkflowRunStep(workflow, generatedFreshnessStepName, generatedFreshnessStepRun);

    if (workflowMode === "explicit") {
      assertWorkflowRunStep(workflow, lintStepName, "buf lint");
      assertWorkflowRunStep(workflow, generateStepName, "buf generate");
    } else if (workflowMode === "delegated") {
      const duplicateCommands = extractWorkflowSteps(workflow).filter(
        (step) =>
          step.name !== generatedFreshnessStepName &&
          typeof step.run === "string" &&
          /(?:^|\n)\s*buf\s+(?:lint|generate)\b/u.test(step.run),
      );
      if (duplicateCommands.length > 0) {
        fail(
          `${workflow} duplicates protobuf generation outside ${generatedFreshnessStepName}`,
        );
      }
    } else {
      fail(`unsupported protobuf workflow mode ${workflowMode}`);
    }

    if (hardeningPolicy === null || typeof hardeningPolicy !== "object" || Array.isArray(hardeningPolicy)) {
      fail("protobuf release policy requires native Buffa hardeningPolicy");
    }
    assertReallyMeBuffaRuntime(protoCargo, toolchainVersion);
    assertGeneratedProtoHardeningPolicy({ ...hardeningPolicy, bufGen, buffaVersion: toolchainVersion });
    const generatedRust = relative(root, assertRegularFile(hardeningPolicy.generatedRust))
      .replaceAll("\\", "/");
    if (!generatedPaths.some((path) => pathIsInside(generatedRust, path))) {
      fail("native Buffa generatedRust must be inside a declared regeneration directory");
    }

    if (generatedFreshnessMode) {
      for (const { executable } of REALLYME_BUFFA_GENERATORS) {
        const result = run(executable, ["--version"], { capture: true });
        if (result.stdout.trim() !== `${executable} ${toolchainVersion}`) {
          fail(`${executable} must report version ${toolchainVersion}`);
        }
      }
      assertGeneratedArtifactsFresh(generatedFreshness);
    }
  };


  const assertProtobufFirstPolicy = (policy, defaultCheckerPath = "scripts/check_release_readiness.mjs") => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("protobuf-first policy must be an object");
    }
    const {
      contractPath = "contracts/README.md",
      checkerPath = defaultCheckerPath,
      schemaPaths,
      verification,
      breaking,
      sdkConformance,
    } = policy;
    const requireTrackedInputs = (paths, label) => {
      if (!Array.isArray(paths) || paths.length === 0 || new Set(paths).size !== paths.length) {
        fail(`protobuf-first ${label} must list at least one unique tracked file`);
      }
      for (const path of paths) {
        requireTracked(path);
        assertRegularFile(path);
      }
    };

    requireTrackedInputs([contractPath, checkerPath], "contract and checker");
    for (const reference of REALLYME_ENGINEERING_REFERENCES) {
      assertContains(contractPath, `](${reference})`);
    }
    requireTrackedInputs(schemaPaths, "schemaPaths");
    for (const path of schemaPaths) {
      if (!path.endsWith(".proto")) {
        fail(`${path} must be a protobuf schema`);
      }
      assertProtoContract(path);
    }
    checkProtobufSources();
    const contractInputs = [contractPath, checkerPath, ...schemaPaths];
    assertRequiredVerificationStep(verification, "protobuf-first verification", contractInputs);
    if (breaking !== undefined) {
      if (breaking === null || typeof breaking !== "object" || Array.isArray(breaking)) {
        fail("protobuf-first breaking policy must be an object");
      }
      if (
        typeof breaking.run !== "string" ||
        !/(?:^|[\n;&|])\s*buf\s+breaking\b/u.test(breaking.run) ||
        /\|\|\s*true\b/u.test(breaking.run)
      ) {
        fail("protobuf-first breaking run command must execute buf breaking without suppressing failures");
      }
      assertRequiredVerificationStep(breaking, "protobuf-first breaking-change verification", contractInputs);
    }

    if (sdkConformance === undefined) {
      return;
    }
    if (sdkConformance === null || typeof sdkConformance !== "object" || Array.isArray(sdkConformance)) {
      fail("protobuf-first sdkConformance must be an object");
    }
    const { sharedFixtures, lanes, errorReasonEnum } = sdkConformance;
    requireTrackedInputs(sharedFixtures, "sdkConformance.sharedFixtures");
    if (errorReasonEnum !== undefined) {
      if (
        errorReasonEnum === null ||
        typeof errorReasonEnum !== "object" ||
        Array.isArray(errorReasonEnum) ||
        typeof errorReasonEnum.schemaPath !== "string" ||
        !schemaPaths.includes(errorReasonEnum.schemaPath) ||
        typeof errorReasonEnum.enumName !== "string" ||
        !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(errorReasonEnum.enumName)
      ) {
        fail("protobuf-first sdkConformance.errorReasonEnum requires a declared schemaPath and enumName");
      }
      const proto = scrubSlashCommentsPreservingStrings(readText(errorReasonEnum.schemaPath));
      const enumBlock = extractProtoBlocks(proto, "enum").find(
        (block) => block.name === errorReasonEnum.enumName,
      );
      if (enumBlock === undefined) {
        return fail(`${errorReasonEnum.schemaPath} does not define error reason enum ${errorReasonEnum.enumName}`);
      }
      const reasons = [
        ...enumBlock.body.matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(-?\d+)\s*(?:\[[^\]]*\])?\s*;/gmu),
      ]
        .map((match) => ({ name: match[1], number: Number.parseInt(match[2], 10) }))
        .filter(({ name, number }) => number !== 0 && !name.endsWith("_UNSPECIFIED"));
      const fixtureCorpus = sharedFixtures.map((fixture) => readText(fixture)).join("\n");
      for (const { name } of reasons) {
        if (!fixtureCorpus.includes(name)) {
          fail(`protobuf-first shared fixtures do not cover shared error reason ${name}`);
        }
      }
    }
    if (!Array.isArray(lanes) || lanes.length === 0) {
      fail("protobuf-first sdkConformance must declare at least one SDK lane");
    }
    const sdkNames = new Set();
    const steps = new Set();
    for (const lane of lanes) {
      const { sdk, workflow, job, step } = lane ?? {};
      if (typeof sdk !== "string" || !/^[a-z][a-z0-9-]*$/u.test(sdk) || sdkNames.has(sdk)) {
        fail("protobuf-first SDK lanes must have distinct lowercase SDK identifiers");
      }
      sdkNames.add(sdk);
      assertRequiredVerificationStep(lane, `protobuf-first SDK lane ${sdk}`, [...contractInputs, ...sharedFixtures]);
      const location = JSON.stringify([workflow, job, step]);
      if (steps.has(location)) {
        fail("protobuf-first SDK lanes must use distinct workflow steps");
      }
      steps.add(location);
    }
  };

  return { assertReallyMeProtobufReleasePolicy, assertProtobufFirstPolicy };
}
