// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { verifyArchitectureCapabilities } from "./architecture-capabilities.mjs";
import { buildCargoDependencyGraph, verifyArchitectureGraph } from "./architecture-graph.mjs";
import { verifyCapabilityOwnership } from "./capability-ownership.mjs";
import { scrubCommentsForAssertion } from "./core-scrub.mjs";
import { verifyNativePrimitiveMappings } from "./contract-primitives.mjs";
import { resolveEnforcementStage, verifyDependencyResolutionSnapshot } from "./dependency-stages.mjs";
import { createDiagnosticCollector } from "./diagnostics.mjs";
import { buildEcosystemDifferentialReport } from "./ecosystem-regression.mjs";
import { dependencyJson } from "./dependency-selection.mjs";
import { resolveNpmReexports } from "./npm-declarations.mjs";
import { verifyPublishedPackagePolicy } from "./package-verification.mjs";
import { verifyPanicSafetyPolicy } from "./panic-safety.mjs";
import { assertProtobufSources, requiresGeneration, generatorPolicy, rustReviewEnabled } from "./protobuf-source.mjs";
import { recheckProvenance, regeneratedPaths, verifyProvenanceManifest } from "./provenance.mjs";
import { verifyResourceGuaranteesPolicy } from "./resource-guarantees.mjs";
import { verifySelfCompliance } from "./self-compliance.mjs";
import {
  compileProtoDescriptorSet,
  extractKotlinApiInventory,
  extractProtoDescriptorContract,
  extractRustdocPublicApi,
  extractSwiftSymbolGraphApi,
  extractTypeScriptPublishedApi,
  verifySemanticContracts,
} from "./semantic-analysis.mjs";
import { verifyVerificationEvidencePolicy } from "./verification-evidence.mjs";

// Wires all v0.10.0 semantic, provenance, capability, architectural complexity,
// panic-safety, resource, verification-evidence, dependency-stage, package,
// ecosystem-regression, and self-compliance policies into the shared core context.
export function createV10Policies({
  root,
  fail,
  releaseReadinessVersion,
  assertRegularFile,
  readText,
  readJson,
  loadTrackedFiles,
  readCargoMetadata,
  readPackageModule,
  reportPolicy,
}) {
  const diagnosticCollector = createDiagnosticCollector({ version: releaseReadinessVersion });

  const failOnDiagnostics = (label, diagnostics) => {
    if (diagnostics.length === 0) return;
    const first = diagnostics[0];
    const prefix = first.rule ? `[${first.rule}] ` : "";
    fail(`${label}: ${prefix}${first.message} (${diagnostics.length} finding(s))`);
  };

  const readBytes = (path) => readFileSync(assertRegularFile(path));
  const assertPolicyObject = (name, policy, allowedKeys) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail(`${name} policy must be an object`);
    }
    const allowed = new Set(allowedKeys);
    for (const key of Object.keys(policy)) {
      if (!allowed.has(key)) fail(`${name} policy contains unknown key "${key}"`);
    }
  };

  let generationEvidence = null;
  let primitiveBindings = new Set();
  const sourceEvidence = () => {
    if (!generationEvidence && requiresGeneration(loadTrackedFiles())) {
      const plan = generatorPolicy(root);
      if (!plan && !loadTrackedFiles().has("gen/provenance.json")) fail("[PROVENANCE-005] invalid or conflicting CI generator configuration");
      if (plan) assertGeneratedProvenancePolicy({
        expectedGenerators: plan.expectedGenerators, isolatedRegeneration: plan.isolatedRegeneration,
      });
    }
    return generationEvidence;
  };
  const generatedInventory = () => {
    if (sourceEvidence() === null) return { generatedFiles: new Set() };
    const current = recheckProvenance(generationEvidence, {
      trackedFiles: loadTrackedFiles(), readText, readBytes, collector: diagnosticCollector,
    });
    failOnDiagnostics("generated provenance check failed", current.diagnostics);
    const paths = regeneratedPaths(generationEvidence, current);
    if (!paths.size) fail("[PROVENANCE-005] generated evidence changed after regeneration");
    const buffa = current.manifest.generators.find(generator => generator.id === "protoc-gen-reallyme-buffa");
    return { generatedFiles: paths, buffaVersion: buffa?.version };
  };
  const generatedPaths = () => generatedInventory().generatedFiles;
  const assertGeneratedProvenancePolicy = (policy = {}) => {
    assertPolicyObject("generated provenance", policy, [
      "manifestPath", "descriptorBytes", "expectedGenerators", "isolatedRegeneration", "requireAllTrackedSchemas",
    ]);
    if (!policy.isolatedRegeneration || !policy.expectedGenerators ||
        (policy.requireAllTrackedSchemas !== undefined && policy.requireAllTrackedSchemas !== true)) {
      fail("[PROVENANCE-005] generated provenance requires complete schema coverage and pinned clean regeneration");
    }
    const result = verifyProvenanceManifest({
      manifestPath: policy.manifestPath ?? "gen/provenance.json",
      trackedFiles: loadTrackedFiles(),
      readText,
      readBytes,
      descriptorBytes: policy.descriptorBytes ?? null,
      expectedGenerators: policy.expectedGenerators ?? null,
      isolatedRegeneration: policy.isolatedRegeneration ?? null,
      root,
      requireAllTrackedSchemas: policy.requireAllTrackedSchemas ?? true,
      collector: diagnosticCollector,
    });
    failOnDiagnostics("generated provenance check failed", result.diagnostics);
    generationEvidence = result;
    primitiveBindings = new Set();
    if ((policy.manifestPath ?? "gen/provenance.json") === "gen/provenance.json") reportPolicy("provenance");
    return result;
  };

  const inspectTypeScriptPackage = (spec) => {
    assertPolicyObject("TypeScript package", spec, ["packageJsonPath", "packageDir"]);
    const { packageJsonPath } = spec;
    const tracked = loadTrackedFiles();
    if (!tracked.has(packageJsonPath) || posix.basename(packageJsonPath) !== "package.json") {
      fail("TypeScript package must identify a tracked package.json");
    }
    const packageDir = posix.dirname(packageJsonPath);
    if (spec.packageDir !== undefined && spec.packageDir !== packageDir) {
      fail("TypeScript package directory must match its manifest");
    }
    const manifest = readText(packageJsonPath);
    const packageJson = dependencyJson(manifest, "TypeScript package");
    const api = extractTypeScriptPublishedApi({
      packageJson, packageDir,
      readText: path => readPackageModule(path, packageDir, packageJson.files),
    });
    const lockPath = posix.join(packageDir, "package-lock.json");
    if (!api.symbols.some(symbol => symbol.unresolvedExternal) || !tracked.has(lockPath) ||
        tracked.has(posix.join(packageDir, "npm-shrinkwrap.json"))) return api;
    return resolveNpmReexports(api, manifest, readText(lockPath), dependencyJson);
  };

  // Read the current proof at the point of use. Regeneration may have
  // occurred since the consumer created its policy context.
  const checkProtobufSources = () => assertProtobufSources({
    root, trackedFiles: loadTrackedFiles(), readText, readBytes, readPackageModule, fail,
    provenanceEvidence: sourceEvidence(), collector: diagnosticCollector,
  });

  const assertSemanticContractPolicy = (policy = {}) => {
    assertPolicyObject("semantic contract", policy, [
      "descriptorSet", "descriptorSetPath", "compileWithBuf", "bufTarget",
      "rustdocPaths", "typescriptPackages", "swiftSymbolGraphPaths", "kotlinApiPaths",
      "generatedFiles", "approvedPlatformSymbols",
    ]);
    let descriptorSet = policy.descriptorSet ?? null;
    if (descriptorSet === null && typeof policy.descriptorSetPath === "string") {
      descriptorSet = policy.descriptorSetPath.endsWith(".json")
        ? readText(policy.descriptorSetPath) : readBytes(policy.descriptorSetPath);
    }
    if (descriptorSet === null && policy.compileWithBuf === true) {
      const compiled = compileProtoDescriptorSet({ cwd: root, target: policy.bufTarget ?? "." });
      if (!compiled.ok) fail(`semantic contract policy could not compile protobuf descriptors: ${compiled.error}`);
      descriptorSet = compiled.descriptorSet;
    }
    if (descriptorSet === null) {
      fail("semantic contract policy requires descriptorSet, descriptorSetPath, or compileWithBuf: true");
    }
    const protoContract = extractProtoDescriptorContract(descriptorSet);
    const generatedFiles = generatedPaths();
    if ((policy.generatedFiles ?? []).some(file => !generatedFiles.has(file))) {
      fail("[PROVENANCE-005] semantic generated files must have clean rebuild evidence");
    }
    const rustApis = (policy.rustdocPaths ?? []).map((path) => extractRustdocPublicApi(readJson(path)));
    const typescriptApis = (policy.typescriptPackages ?? []).map(inspectTypeScriptPackage);
    const swiftApis = (policy.swiftSymbolGraphPaths ?? []).map((path) => extractSwiftSymbolGraphApi(readJson(path)));
    const kotlinApis = (policy.kotlinApiPaths ?? []).map((path) => extractKotlinApiInventory(readText(path), path));

    const result = verifySemanticContracts({
      protoContract,
      rustApis,
      rustReview: rustReviewEnabled && rustApis.length ? checkProtobufSources() : undefined,
      typescriptApis,
      swiftApis,
      kotlinApis,
      generatedFiles,
      approvedPrimitives: primitiveBindings,
      approvedPlatformSymbols: new Set(policy.approvedPlatformSymbols ?? []),
      collector: diagnosticCollector,
    });
    failOnDiagnostics("semantic contract policy failed", result.diagnostics);
    return result;
  };

  const assertNativePrimitiveMappingsPolicy = (policy = {}) => {
    assertPolicyObject("native primitive mapping", policy, [
      "mappings", "protoFiles", "generatedRustPaths", "allowedOwnerCrates",
    ]);
    const generated = generatedPaths();
    if (!Array.isArray(policy.generatedRustPaths) || !policy.generatedRustPaths.length ||
        policy.generatedRustPaths.some(path => typeof path !== "string" || !path.endsWith(".rs") || !generated.has(path))) {
      fail("[PROVENANCE-005] native primitive bindings require cleanly regenerated Rust artifacts");
    }
    const result = verifyNativePrimitiveMappings({
      mappings: policy.mappings ?? [],
      protoFiles: policy.protoFiles ?? [...loadTrackedFiles()].filter((p) => p.endsWith(".proto")),
      generatedRustPaths: policy.generatedRustPaths ?? [],
      allowedOwnerCrates: policy.allowedOwnerCrates,
      trackedFiles: loadTrackedFiles(),
      readText,
      collector: diagnosticCollector,
    });
    failOnDiagnostics("native primitive mapping policy failed", result.diagnostics);
    primitiveBindings = new Set(policy.mappings.map(mapping =>
      [mapping.ownerCrate.replaceAll("-", "_"), mapping.sourcePath, mapping.nativeType.split("::").at(-1)].join("#")));
    return result;
  };

  const assertArchitectureCapabilitiesPolicy = (policy = {}) => {
    assertPolicyObject("architecture capabilities", policy, ["contract", "contractPath"]);
    const contract = policy.contract ?? readJson(policy.contractPath ?? ".github/architecture-contract.json");
    const result = verifyArchitectureCapabilities({
      contract,
      trackedFiles: loadTrackedFiles(),
      readText,
      collector: diagnosticCollector,
    });
    failOnDiagnostics("architecture capabilities policy failed", result.diagnostics);
    return result;
  };

  const assertArchitectureGraphPolicy = (policy = {}) => {
    assertPolicyObject("architecture graph", policy, [
      "cargoMetadata", "metadataArgs", "componentLayers", "layerRules", "forbiddenFrameworksByLayer",
      "maxFanOut", "maxPublicSymbolsByComponent", "publicSymbolCounts", "forwardingFiles",
      "minForwardingFunctions", "maxForwardingRatio",
    ]);
    const metadata = policy.cargoMetadata ??
      readCargoMetadata(policy.metadataArgs ?? ["metadata", "--format-version", "1", "--no-deps", "--locked"]);
    const graph = buildCargoDependencyGraph(metadata);
    const forwardingChecks = (policy.forwardingFiles ?? []).map((file) => ({
      file,
      sourceText: scrubCommentsForAssertion(file, readText(file)),
      minFunctions: policy.minForwardingFunctions ?? 4,
      maxForwardingRatio: policy.maxForwardingRatio ?? 0.8,
    }));
    const result = verifyArchitectureGraph({
      graph,
      componentLayers: policy.componentLayers ?? {},
      layerRules: policy.layerRules,
      forbiddenFrameworksByLayer: policy.forbiddenFrameworksByLayer ?? {},
      maxFanOut: policy.maxFanOut ?? null,
      maxPublicSymbolsByComponent: policy.maxPublicSymbolsByComponent ?? null,
      publicSymbolCounts: policy.publicSymbolCounts ?? {},
      forwardingChecks,
      collector: diagnosticCollector,
    });
    failOnDiagnostics("architecture graph policy failed", result.diagnostics);
    return result;
  };

  const assertCapabilityOwnershipPolicy = (policy = {}) => {
    assertPolicyObject("capability ownership", policy, [
      "ownedCapabilities", "cargoMetadata", "metadataArgs", "npmPackageJson",
      "npmPackageLockJson", "registry", "approvedBoundaries", "todayIso",
    ]);
    const cargoMetadata = policy.cargoMetadata ??
      (loadTrackedFiles().has("Cargo.toml")
        ? readCargoMetadata(policy.metadataArgs ?? ["metadata", "--format-version", "1", "--locked"])
        : null);
    const result = verifyCapabilityOwnership({
      ...generatedInventory(),
      trackedFiles: loadTrackedFiles(),
      readText,
      ownedCapabilities: policy.ownedCapabilities ?? [],
      cargoMetadata,
      npmPackageJson: policy.npmPackageJson ?? null,
      npmPackageLockJson: policy.npmPackageLockJson ?? null,
      registry: policy.registry,
      approvedBoundaries: policy.approvedBoundaries ?? [],
      todayIso: policy.todayIso,
      collector: diagnosticCollector,
    });
    failOnDiagnostics("capability ownership policy failed", result.diagnostics);
    return result;
  };

  const assertPanicSafetyPolicy = (policy = {}) => {
    assertPolicyObject("panic-safety", policy, [
      "cargoTomlPath", "trustBoundaryFiles", "fuzzTargets", "requireOverflowChecks",
      "requireArithmeticLint", "forbidUncheckedIndexing", "requireFfiPanicGuards", "forbidUnboundedAllocations",
    ]);
    const result = verifyPanicSafetyPolicy({
      ...policy,
      trackedFiles: loadTrackedFiles(),
      readText,
      collector: diagnosticCollector,
    });
    failOnDiagnostics("panic-safety policy failed", result.diagnostics);
    return result;
  };

  const assertResourceGuaranteesPolicy = (policy = {}) => {
    assertPolicyObject("resource guarantees", policy, [
      "bounds", "sensitiveTypes", "sourceFiles", "performanceBaselinePath", "measuredPerformance",
    ]);
    const result = verifyResourceGuaranteesPolicy({
      ...policy,
      trackedFiles: loadTrackedFiles(),
      readText,
      collector: diagnosticCollector,
    });
    failOnDiagnostics("resource guarantees policy failed", result.diagnostics);
    return result;
  };

  const assertVerificationEvidencePolicy = (policy = {}) => {
    assertPolicyObject("verification evidence", policy, ["components"]);
    const result = verifyVerificationEvidencePolicy({
      components: policy.components ?? [],
      trackedFiles: loadTrackedFiles(),
      readText,
      collector: diagnosticCollector,
    });
    failOnDiagnostics("verification evidence policy failed", result.diagnostics);
    return result;
  };

  const assertDependencyResolutionPolicy = (policy = {}) => {
    assertPolicyObject("dependency resolution", policy, ["snapshotPath", "stage", "observedVersions"]);
    const result = verifyDependencyResolutionSnapshot({
      snapshotPath: policy.snapshotPath ?? ".github/dependency-resolution.json",
      stage: resolveEnforcementStage(policy.stage) ?? "release",
      observedVersions: policy.observedVersions ?? {},
      trackedFiles: loadTrackedFiles(),
      readText,
      collector: diagnosticCollector,
    });
    failOnDiagnostics("dependency resolution policy failed", result.diagnostics);
    return result;
  };

  const assertPublishedPackagePolicy = (policy = {}) => {
    assertPolicyObject("published package", policy, ["packages"]);
    const result = verifyPublishedPackagePolicy({
      packages: policy.packages ?? [],
      trackedFiles: loadTrackedFiles(),
      readText,
      collector: diagnosticCollector,
    });
    failOnDiagnostics("published package policy failed", result.diagnostics);
    return result;
  };

  const assertSelfCompliancePolicy = (policy = {}) => {
    assertPolicyObject("self-compliance", policy, ["baselinePath", "extraFiles", "complexity"]);
    const files = new Set(loadTrackedFiles());
    for (const extra of policy.extraFiles ?? []) files.add(extra);
    const result = verifySelfCompliance({
      trackedFiles: files,
      readText,
      baselinePath: policy.baselinePath ?? null,
      complexity: policy.complexity ?? null,
      collector: diagnosticCollector,
    });
    failOnDiagnostics("self-compliance policy failed", result.diagnostics);
    return result;
  };

  return {
    checkProtobufSources,
    diagnosticCollector,
    generatedPaths,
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
