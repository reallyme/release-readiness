// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { ARCHITECTURE_CONTRACT_PATH, verifyArchitectureCapabilities } from "./architecture-capabilities.mjs";
import { extractProtoPrimitiveAnnotations, verifyNativePrimitiveMappings } from "./contract-primitives.mjs";
import { nextApplications } from "./protobuf-framework.mjs";
import { PolicyError, POLICY_ERROR_CODES } from "./diagnostics.mjs";
import { stateConsumers } from "./rust-native-state.mjs";
import { codecEvidence, generatedJsonSymbols, serdeReport } from "./protobuf-json.mjs";
import { dependencyRoot, generatedBindings, projectionInventory, verifiedProjections } from "./protobuf-bindings.mjs";
import {
  reject, MAX_SOURCE_BYTES, tokenize, hasNativeChecks, hasGeneratorHeader,
  bufPluginOutputs, sourceRule, MAX_DEPTH,
} from "./protobuf-lex.mjs";
import { recheckedProjection, regenerationInputs, regeneratedPaths, recheckProvenance, verifyProvenanceManifest } from "./provenance.mjs";
import { coseInventory, coseProjections, coseRustBindings } from "./protobuf-cose.mjs";
export { coseInventory, projectionInventory };
import { requiresGeneration, generatorPolicy } from "./isolated-regeneration.mjs";
export { requiresGeneration, generatorPolicy };
import { goDecoderSites, nativeExercises, sdkBindings } from "./protobuf-sdk-bindings.mjs";
import {
  checkedFunctions, compiledRoles, stagedTestBuilds, rustEnumLabels,
  createUnknownVisibilityTracker, indexFunctionChecks, indexGeneratedRust,
  joseRustBindings, schemaNativeChecks, rustVisibility, rustStringData, reviewRustApi,
} from "./protobuf-rust.mjs";
export { rustReviewEnabled } from "./protobuf-rust.mjs";
import { posix } from "node:path";
import { smokeRoot, joseFixture } from "./protobuf-runtime.mjs";
import { privateCryptoHelpers, typescriptBindings, privateScriptHelpers, workflowCommands } from "./protobuf-typescript.mjs";
import { indexContracts, checkSource, ownershipEvidence, outputEvidence, projectedApi } from "./protobuf-declarations.mjs";
import { isolatedRustProbes, rustSourceGraph, swiftTestExecutables } from "./rust-targets.mjs";
import { cargoManifestReader } from "./cargo-manifests.mjs";
import { kotlinTestEvidence, dedicatedTest, vendoredPolicyCore, pythonScopes, pythonRoleFinding,
  verificationTool, packagePrivateExports, standaloneVerificationExamples } from "./protobuf-package-surface.mjs";

const SOURCE = /\.(?:rs|[cm]?[jt]sx?|swift|kt|java|cs|go|py)$/iu;

/** @param {ReadonlySet<string>} trackedFiles @param {(path: string) => string} readText */
function bufOutputDirectories(trackedFiles, readText) {
  /** @type {Set<string>} */
  const outputs = new Set();
  for (const path of trackedFiles) {
    if (!/(?:^|\/)buf\.gen(?:\.[\w-]+)*\.ya?ml$/u.test(path)) continue;
    for (const out of bufPluginOutputs(readText(path))) {
      // Buf can run beside the template or target the repository root via
      // --output. Both locations require independent evidence.
      const relative = posix.join(out, ".");
      if (relative === ".") continue;
      outputs.add(relative);
      outputs.add(posix.join(posix.dirname(path), relative));
    }
  }
  return outputs;
}

// A marker in a declared Buf output is a reason to request evidence.
// Never feed a candidate into binding, capability or size authorization.
function pendingOutputs(trackedFiles, readText, generated) {
  const roots = [...bufOutputDirectories(trackedFiles, readText)];
  const pending = new Set();
  for (const path of trackedFiles) {
    if (!SOURCE.test(path) || generated.has(path)) continue;
    if (roots.some(root => path.startsWith(root + "/")) && hasGeneratorHeader(readText(path))) pending.add(path);
  }
  return pending;
}

function reportPrerequisite(paths, manifest, collector, fail, detail) {
  const affected = [...paths].sort();
  const preview = affected.slice(0, 10).map(path => JSON.stringify(path)).join(", ");
  const more = affected.length > 10 ? " (+" + (affected.length - 10) + " more)" : "";
  const message = "independent clean regeneration is required for " + affected.length +
    " candidate output(s) including " + preview + more +
    (detail ? ". " + detail : ". Run with the trusted CI generator environment to derive the inventory in memory.");
  collector?.add({
    rule: "PROVENANCE-005", file: manifest, line: 1, authoritativeSource: manifest,
    relatedLocations: affected.map(file => ({ file, line: 1, column: 1 })),
    relatedFindings: affected.length, classification: "insufficient-verification-evidence", message,
  });
  reject(fail, manifest, 1, message);
}

function indexContractSource(path, source, contract, fail, collector) {
  if (path === contract.codec?.output || (contract.codec?.outputDir && path.startsWith(contract.codec.outputDir))) {
    contract.codec.index(source, path);
  }
  contract.references.index(path, source);
  if (path.endsWith(".rs") && hasNativeChecks(source)) {
    const rejectAt = (line, reason) => reject(fail, path, line, reason, collector);
    if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return rejectAt(1, "oversized native declaration source");
    const tokens = tokenize(source, "rs", rejectAt);
    indexGeneratedRust(tokens, contract.native, rejectAt, MAX_DEPTH);
    contract.checks.generated.set(path, indexFunctionChecks(tokens));
  }
}

function indexSources({ trackedFiles, readText, contract, generated, authored, fail, collector }) {
  for (const path of trackedFiles) {
    if (!SOURCE.test(path)) continue;
    const source = readText(path);
    if (generated.has(path)) {
      if (source.includes("\uFFFD") || source.includes("\0")) reject(fail, path, 1, "invalid generated source", collector);
      indexContractSource(path, source, contract, fail, collector);
    } else if (!vendoredPolicyCore(path, source) &&
        !contract.examplePrograms.has(path) && !contract.rustTests.has(path) &&
        !dedicatedTest(path, source, contract.swiftTests.has(path))) {
      authored.add(path);
    }
  }
}

function reportGenerationIssues(provenance, contract, provenanceManifestPath, collector, fail) {
  for (const issue of provenance.diagnostics) {
    if (issue.rule === "PROVENANCE-005" && provenance.manifest?.artifacts?.length) {
      contract.generationFailure ??= issue.message;
      continue;
    }
    collector?.add(issue);
    reject(fail, issue.file ?? provenanceManifestPath, 1, issue.message);
  }
}

function verifySourceEvidence({ root, trackedFiles, readText, readBytes, contract, generated,
  provenanceEvidence, provenanceManifestPath, architectureContractPath, fail, collector }) {
  let inventory = [];
  if (provenanceEvidence !== null || requiresGeneration(trackedFiles, provenanceManifestPath)) {
    const inputs = { manifestPath: provenanceManifestPath, trackedFiles, readText, readBytes };
    // Report-mode callers collect all failures. Regeneration errors must
    // reach their JSON and SARIF reports even if no receipt can be issued.
    const policy = root && !provenanceEvidence ? generatorPolicy(root) : null;
    let provenance;
    if (policy) {
      const result = verifyProvenanceManifest({ ...inputs, root, ...policy });
      provenanceEvidence = result;
      if (result.diagnostics.length) provenance = result;
    }
    provenance ??= recheckProvenance(provenanceEvidence, inputs);
    reportGenerationIssues(provenance, contract, provenanceManifestPath, collector, fail);
    for (const artifact of regeneratedPaths(provenanceEvidence, provenance)) generated.add(artifact);
    if (generated.size) {
      contract.generatorInputs = regenerationInputs(provenanceEvidence, provenance);
      contract.mappings = provenance.manifest.nativePrimitiveMappings;
      contract.buffaVersion = provenance.manifest.generators.find(gen => gen.id === "protoc-gen-reallyme-buffa")?.version;
    }
    if (!generated.size) {
      inventory = provenance.manifest?.artifacts ?? [];
      if (!inventory.length && !provenance.diagnostics.length) {
        reject(fail, provenanceManifestPath, 1, "independent clean regeneration is required", collector, "PROVENANCE-005");
      }
    }
  }
  const pending = pendingOutputs(trackedFiles, readText, generated);
  for (const { path } of inventory) if (trackedFiles.has(path)) pending.add(path);
  if (!pending.size && contract.generationFailure) {
    reject(fail, provenanceManifestPath, 1, contract.generationFailure, collector, "PROVENANCE-005");
  }
  contract.pending = pending;
  contract.provenanceManifestPath = provenanceManifestPath;
  contract.verifiedCapabilities = null;
  if (trackedFiles.has(architectureContractPath)) {
    try {
      const parsedContract = JSON.parse(readText(architectureContractPath));
      const capResult = verifyArchitectureCapabilities({
        contract: parsedContract,
        trackedFiles,
        readText,
        collector,
      });
      for (const issue of capResult.diagnostics) {
        reject(fail, issue.file ?? architectureContractPath, 1, issue.message);
      }
      if (capResult.ok) contract.verifiedCapabilities = capResult.verifiedCapabilities;
    } catch {
      reject(fail, architectureContractPath, 1, "invalid architecture contract JSON", collector);
    }
  }
}

function verifyPrimitives({ trackedFiles, readText, fail, collector }, contract, mappings, schemas, generated, cargo) {
  contract.primitiveSites = new Map();
  if (!mappings?.length) {
    for (const path of schemas) {
      const source = readText(path);
      if (!/\b(?:fixed_length|native_primitive|guarded)\b/u.test(source)) continue;
      try {
        if (!extractProtoPrimitiveAnnotations(path, source).length) continue;
      } catch {
        reject(fail, path, 1, "invalid native primitive annotation", collector, "CONTRACT-004");
        continue;
      }
      reject(fail, path, 1, "schema annotation requires verified native primitive mappings", collector, "CONTRACT-004");
    }
    return;
  }
  const generatedRustPaths = [...generated].filter(path => path.endsWith(".rs"));
  if (!generatedRustPaths.length) {
    reject(fail, schemas[0], 1, "missing regenerated Rust primitive fields", collector, "CONTRACT-004");
    return;
  }
  const result = verifyNativePrimitiveMappings({
    mappings, protoFiles: schemas, generatedRustPaths, trackedFiles, readText, collector,
  });
  for (const issue of result.diagnostics) reject(fail, issue.file ?? schemas[0], 1, issue.message);
  if (result.ok) bindOwnedPrimitives(contract, mappings, cargo(), readText, fail, collector);
}

// Owner identity comes from the nearest Cargo package. An invariant
// verified for one declaration never authorizes its neighbours or methods.
function bindOwnedPrimitives(contract, mappings, manifests, readText, fail, collector) {
  for (const { sourcePath, nativeType, ownerCrate } of mappings) {
    let dir = posix.dirname(sourcePath);
    while (dir !== "." && !manifests.has(dir)) dir = posix.dirname(dir);
    if (manifests.get(dir)?.package?.name !== ownerCrate) {
      reject(fail, sourcePath, 1, "native primitive belongs to another crate", collector, "CONTRACT-004");
      continue;
    }
    const tokens = tokenize(readText(sourcePath), "rs", (line, reason) => reject(fail, sourcePath, line, reason, collector));
    const name = nativeType.split("::").at(-1);
    const sites = tokens.flatMap((token, i) => token.value === "pub" && tokens[i + 1]?.value === "struct" &&
      tokens[i + 2]?.value === name ? [i] : []);
    if (sites.length !== 1) {
      reject(fail, sourcePath, 1, "ambiguous native primitive", collector, "CONTRACT-004");
      continue;
    }
    if (!contract.primitiveSites.has(sourcePath)) contract.primitiveSites.set(sourcePath, new Set());
    contract.primitiveSites.get(sourcePath).add(sites[0]);
  }
}

function checkProjectionInventories({ trackedFiles, readText, contract, generated, fail, collector,
  pending, provenanceManifestPath, generationFailure }) {
  // Only schema-bound JOSE projections may participate in the JOSE reader
  // and value checks. Cleanly generated files from other tools are unrelated.
  const inventory = verifiedProjections(trackedFiles, readText,
    message => reject(fail, projectionInventory, 1, message, collector, "PROVENANCE-004"));
  contract.projections = new Set([...inventory].filter(path => generated.has(path)));
  const cose = coseProjections(trackedFiles, readText,
    message => reject(fail, coseInventory, 1, message, collector, "PROVENANCE-004"));
  const missing = [...inventory, ...cose].filter(path => !generated.has(path));
  for (const path of missing) {
    // Even a correctly hashed inventory cannot excuse authored declarations
    // prepended to an output. Keep checking unmarked files as authored.
    if (hasGeneratorHeader(readText(path), true)) pending.add(path);
  }
  if (!missing.length) return false;
  const detail = [generationFailure, "projection inventory lacks verified regeneration"].filter(Boolean).join(". ");
  reportPrerequisite(new Set([...pending, ...missing]), provenanceManifestPath, collector, fail, detail);
  return true;
}

function indexNativeProjections({ trackedFiles, readText, contract, generated, fail, collector }) {
  const abiInventory = trackedFiles.has(coseInventory) ? coseInventory : "gen/projections/jose.json";
  /** @param {string} reason */
  const abiError = reason => reject(fail, abiInventory, 1, reason, collector, "CONTRACT-005");
  contract.sdkBindings = sdkBindings(trackedFiles, generated, readText, abiError,
    file => reject(fail, file, 1, "native reader declaration drift", collector, "CONTRACT-005"));
  contract.schemaNative = schemaNativeChecks(trackedFiles, generated, readText,
    code => tokenize(code, "rs", (_line, reason) => abiError(reason)), abiError);
  contract.rustProjections = joseRustBindings(trackedFiles, generated, contract.schemaNative, readText,
    code => tokenize(code, "rs", (_line, reason) => abiError(reason)), abiError);
  for (const [path, indices] of coseRustBindings(trackedFiles, generated, readText,
    code => tokenize(code, "rs", (_line, reason) => abiError(reason)), abiError)) {
    contract.rustProjections.set(path, indices);
  }
}

/** @param {Readonly<{
 * trackedFiles: ReadonlySet<string>, readText: (path: string) => unknown,
 * readBytes?: import("./provenance.mjs").ReadBytes,
 * readPackageModule?: import("./protobuf-package-surface.mjs").ReadModule,
 * fail: (message: string) => void, collector?: ReturnType<typeof import("./diagnostics.mjs").createDiagnosticCollector> | null,
 * rustBuilds?: readonly object[], root?: string, provenanceEvidence?: object | null, provenanceManifestPath?: string, architectureContractPath?: string
 * }>} input */
export function assertProtobufSources({
  root,
  trackedFiles,
  readText: readSource,
  readBytes,
  fail: report,
  readPackageModule,
  collector = null,
  rustBuilds = root ? stagedTestBuilds({ root, trackedFiles }) : [], provenanceEvidence = null,
  provenanceManifestPath = "gen/provenance.json",
  architectureContractPath = ARCHITECTURE_CONTRACT_PATH,
}) {
  /** @param {string} path */
  const readText = path => {
    const contents = readSource(path);
    if (typeof contents !== "string") {
      collector?.add({ rule: "EVIDENCE-004", file: path, classification: "insufficient-verification-evidence" });
      throw new PolicyError(POLICY_ERROR_CODES.INVALID_ARGUMENT, "source reader must return text");
    }
    return contents;
  };
  // Collecting callers may encounter the same rule via multiple token checks.
  // Preserve the first diagnostic and keep distinct files, lines and rules.
  const seen = new Set();
  const fail = (diagnostic) => {
    if (seen.has(diagnostic)) return;
    seen.add(diagnostic);
    report(diagnostic);
  };
  // Approval establishes reproducibility only. Enforce ownership before a
  // configured generator runs, even if the checkout has no local schema.
  const inputs = { root, trackedFiles, readText, readBytes, readPackageModule, fail, collector };
  const index = indexContracts(inputs);
  if (index.schemas.length === 0) {
    const pending = pendingOutputs(trackedFiles, readText, new Set());
    if (provenanceEvidence !== null || requiresGeneration(trackedFiles, provenanceManifestPath) || pending.size ||
        trackedFiles.has(coseInventory) || trackedFiles.has(projectionInventory)) {
      const message = "generated provenance requires tracked protobuf schemas";
      collector?.add({ rule: "PROVENANCE-002", file: provenanceManifestPath, message });
      reject(fail, provenanceManifestPath, 1, message);
    }
    return;
  }
  const contract = {};
  const generated = new Set();
  verifySourceEvidence({ root, trackedFiles, readText, readBytes, contract, generated,
    provenanceEvidence, provenanceManifestPath, architectureContractPath, fail, collector });
  if (rustBuilds.length && readBytes) contract.rustRoles = compiledRoles({ trackedFiles, readBytes }, rustBuilds);
  const reviewed = analyzeProtobufBindings(inputs, generated, contract, index);
  if (!seen.size) return reviewed;
}

function validSource(source, rejectAt) {
  if (Buffer.byteLength(source) <= MAX_SOURCE_BYTES && !source.includes("\0") && !source.includes("\uFFFD")) return true;
  rejectAt(1, "invalid or oversized source");
  return false;
}

// Analyze the bound declarations separately from the proof of origin. The
// public source gate above always obtains its inventory from a fresh receipt.
export function analyzeProtobufBindings(inputs,
  generated, { verifiedCapabilities = null, mappings, buffaVersion, generatorInputs, pending = new Set(),
    provenanceManifestPath = "gen/provenance.json", generationFailure, rustRoles = [] } = {}, index) {
  const { trackedFiles, readText, readBytes, readPackageModule, fail, collector } = inputs;
  const schemas = index?.schemas ?? [...trackedFiles].filter(path => path.endsWith(".proto"));
  const contract = { verifiedCapabilities, generatorInputs, native: new Map() };
  if (trackedFiles.has("fuzz/Cargo.toml")) contract.fuzzManifest = readText("fuzz/Cargo.toml");
  contract.nextApplications = nextApplications(trackedFiles, readText);
  const cargo = cargoManifestReader(trackedFiles, readText);
  verifyPrimitives({ trackedFiles, readText, fail, collector }, contract, mappings, schemas, generated, cargo);
  const graph = rustSourceGraph({ trackedFiles, readText, cargo, generated },
    (path, reason) => reject(fail, path, 1, reason, collector, "EVIDENCE-004"));
  contract.rustTests = graph.tests;
  contract.localState = stateConsumers({ trackedFiles, readText, cargo, generated, generatorInputs }, graph);
  contract.proofs = graph.proofs;
  contract.swiftTests = swiftTestExecutables({ trackedFiles, readText, cargo }, contract.rustTests);
  contract.examplePrograms = standaloneVerificationExamples(trackedFiles, readText, cargo);
  contract.packagePrivate = packagePrivateExports({ trackedFiles, readText, readPackageModule });
  const symbols = generatedJsonSymbols({ trackedFiles, readText, generated, cargo }, graph,
    dir => dependencyRoot(cargo(), dir, "reallyme-ssi-proto") === "crates/proto");
  contract.serde = { generated, pending, readText, cache: new Map(), symbols };
  contract.checks = { generated: new Map(), sources: new Map() };
  contract.codec = codecEvidence(trackedFiles, readText, buffaVersion, pending);
  contract.references = generatedBindings(trackedFiles, readText, cargo, (path, source, language) => {
    const rejectAt = (line, reason) => reject(fail, path, line, reason, collector);
    if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) {
      rejectAt(1, "oversized binding source");
      return [];
    }
    return tokenize(source, language, rejectAt);
  }, generatorInputs, generated, readBytes);
  const authored = new Set();
  const reported = checkProjectionInventories({ trackedFiles, readText, contract, generated, fail, collector,
    pending, provenanceManifestPath, generationFailure });
  indexNativeProjections({ trackedFiles, readText, contract, generated, fail, collector });
  indexSources({ trackedFiles, readText, contract, generated, authored, fail, collector });
  // Index inclusions before checking declarations so file iteration order
  // cannot change the result. Never accept a match in an unrelated crate.
  for (const path of authored) {
    if (!path.endsWith(".rs") || !contract.checks.generated.size) continue;
    const source = readText(path);
    if (!source.includes("include") || Buffer.byteLength(source) > MAX_SOURCE_BYTES) continue;
    const tokens = tokenize(source, "rs", (line, reason) => reject(fail, path, line, reason, collector));
    checkedFunctions(path, tokens, contract.checks, (relative) => posix.join(posix.dirname(path), relative));
  }
  contract.projectedApi = projectedApi(
    { trackedFiles, generatorInputs, generated }, recheckedProjection(generatorInputs));
  const manifest = smokeRoot + "AndroidManifest.xml";
  contract.launcher = trackedFiles.has(manifest) &&
    /<activity\s+android:name="\.ConsumerR8RuntimeActivity"\s+android:exported="true">/u.test(
      readText(manifest).replace(/<!--[\s\S]*?-->/gu, ""));
  contract.joseFixture = contract.launcher && joseFixture(trackedFiles, readText);
  const isVerificationSource = path => verificationTool(path) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(path) || dedicatedTest(path, readText(path));
  contract.cryptoHelpers = privateCryptoHelpers({
    trackedFiles, generated, readText, isVerificationSource,
    lex: (text) => tokenize(text, "ts", () => {}),
  });
  const commands = workflowCommands(trackedFiles, readText);
  contract.scriptHelpers = privateScriptHelpers({
    trackedFiles, generated, generatorInputs, readText, readBytes, commands, rustTests: contract.rustTests,
    projectedApi: contract.projectedApi,
  });
  Object.assign(contract, index ?? indexContracts(inputs), {
    goDecoders: goDecoderSites({ trackedFiles, readText, readBytes, generated, generatorInputs }),
    nativeExercises: nativeExercises({ trackedFiles, readText, readBytes, generated, generatorInputs }),
  });
  contract.kotlinTests = kotlinTestEvidence(trackedFiles, readText, commands);
  contract.typescript = typescriptBindings({
    trackedFiles, generated, pending, readText, isVerificationSource, operations: contract.operations,
    surfaces: contract.packagePrivate, projectedApi: contract.projectedApi,
  });
  const python = pythonScopes({ trackedFiles, readText, readBytes }, new Set(contract.shapes.keys()), commands, generatorInputs, generated);
  contract.python = python;
  const sources = { checkoutRoot: inputs.root, trackedFiles, readText, readBytes, cargo, generated, generatorInputs,
    pinProject: contract.references.pinProject };
  const review = reviewRustApi(sources, graph, authored, contract, inputs.root);
  if (review.invalid) reject(fail, "Cargo.toml", 1, "invalid independent Rust API reference", collector, "EVIDENCE-004");
  for (const file of review.drift) {
    const message = "Rust-only function or method removed or changed from the approved public signature";
    collector?.add({ rule: "CONTRACT-002", file, line: 1, message, rootCause: "rust-signature-drift",
      remediation: "verify-reviewed-rust-api" });
    reject(fail, file, 1, message, null, "CONTRACT-002");
  }
  contract.visibility = rustVisibility({ ...sources, reviewRoots: review.required }, authored, graph, python.scopes, rustRoles);
  const reviewed = review.finish(contract.visibility);
  contract.reviewedRust = reviewed.sites;
  for (const [file, reason] of contract.visibility.native.failures) reject(fail, file, 1, reason, collector, "EVIDENCE-004");
  contract.stringData = rustStringData(graph, contract.visibility.roots, readText, contract.references.hasMime);
  const visibilityTracker = createUnknownVisibilityTracker(contract.visibility.unknown, pending);
  contract.recordUnknownVisibility = visibilityTracker.record;
  contract.rustProbes = isolatedRustProbes(trackedFiles, readText, graph, python.scopes);
  const checkLabels = rustEnumLabels(generated, readText);
  const links = contract.typescript.exportLinks;
  const exportScan = links && collector?.exportScan(links);
  for (const path of authored) {
    const source = python.scopes.get(path)?.source ?? readText(path);
    const rejectAt = (line, reason) => reject(fail, path, line, reason, collector);
    if (!validSource(source, rejectAt)) continue;
    const language = posix.extname(path).slice(1).toLowerCase();
    const tokens = tokenize(source, language, rejectAt);
    // Keep structural validation and duplicate ownership checks independent.
    // A pending artifact never establishes the origin of any declaration.
    const unresolved = graph.unverified?.candidates.has(path) ? graph.unverified : undefined;
    const reportSource = (line, reason, index) => {
      const finding = rejectAt(line, reason);
      if (exportScan && finding && language === "ts" && reason === "handwritten public API") {
        exportScan.record(finding, tokens[index]?.offset);
      }
    };
    const report = (line, reason, conflict, index) => {
      const rule = sourceRule(reason);
      if (pending.has(path) && (rule === "CONTRACT-003" || reason === "handwritten public API")) return;
      const roleDependent = rule === "CONTRACT-003" || rule === "CONTRACT-002";
      if (unresolved && roleDependent && (!conflict || typeof conflict === "string")) {
        const message = "possible " + reason + ". Cannot verify test-only use. Resolve the Rust module or inclusion at " +
          JSON.stringify(unresolved.file) + ":" + unresolved.line + " before changing the candidate test.";
        collector?.add({
          rule, file: path, line, message, classification: "insufficient-verification-evidence",
          authoritativeSource: unresolved.file, rootCause: "unverified-test-reachability",
          remediation: "resolve-rust-module-inclusion",
        });
        return reject(fail, path, line, message, null, rule);
      }
      // Reviewed generators can emit compiler metadata. An unavailable AST
      // cannot distinguish that use from a wire codec. Keep each site blocking.
      if (language === "py" && rule === "CONTRACT-003" && generatorInputs?.has(path) && python.failure) {
        conflict = { pythonAnalyzer: python.failure.file };
      }
      const evidence = pending.has(path) ? outputEvidence(rule, reason, provenanceManifestPath) :
        conflict && ownershipEvidence(reason, conflict, contract.visibility.unknown.get(path));
      if (!evidence && language === "rs" && reason === "handwritten public API") {
        const message = reason + ". Verify the contract, compare Rust-only functions and methods with independently approved source, or restrict visibility. " +
          "Keep non-wire Rust signatures out of protobuf and fix any local lint requiring them.";
        collector?.add({ rule, file: path, line, message, remediation: "verify-rust-contract-boundary" });
        return reject(fail, path, line, message, null, rule);
      }
      if (!evidence) return reportSource(line, reason, index);
      collector?.add({
        rule, file: path, line, ...evidence, classification: "insufficient-verification-evidence",
      });
      reject(fail, path, line, evidence.message, null, rule);
    };
    let serde;
    if (language === "rs") {
      checkLabels(path, tokens, report);
      serde = serdeReport(tokens, report);
    }
    checkSource(path, tokens, language, contract, serde?.record ?? report, source);
    serde?.flush();
  }
  if (python.failure) {
    const finding = pythonRoleFinding(python.failure);
    collector?.add(finding);
    reject(fail, finding.file, finding.line, finding.message);
  }
  exportScan?.finish();
  visibilityTracker.flush(collector, (file, line, message) => reject(fail, file, line, message));
  if (pending.size && !reported) reportPrerequisite(pending, provenanceManifestPath, collector, fail, generationFailure);
  return reviewed.proof;
}
