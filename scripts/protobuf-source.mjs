// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { ARCHITECTURE_CONTRACT_PATH, verifyArchitectureCapabilities } from "./architecture-capabilities.mjs";
import { extractProtoPrimitiveAnnotations, verifyNativePrimitiveMappings } from "./contract-primitives.mjs";
import { nextApplications } from "./protobuf-framework.mjs";
import { PolicyError, POLICY_ERROR_CODES } from "./diagnostics.mjs";
import { codecEvidence } from "./protobuf-json.mjs";
import { generatedBindings, projectionInventory, verifiedProjections } from "./protobuf-bindings.mjs";
import {
  reject,
  MAX_SOURCE_BYTES,
  tokenize,
  hasGeneratorHeader,
  hasSchemaOrigin,
  hasNativeChecks,
  MAX_DEPTH,
  addSchema,
} from "./protobuf-lex.mjs";
import {
  generatorPolicy, isSafeRepoPath, regeneratedPaths, recheckProvenance, sha256Hex, verifyProvenanceManifest,
} from "./provenance.mjs";
import { coseInventory, coseProjections, coseRustBindings } from "./protobuf-cose.mjs";
export { coseInventory, generatorPolicy, projectionInventory };
import { coseSdkBindings } from "./protobuf-cose-sdk.mjs";
import { joseSdkBindings } from "./protobuf-jose-sdk.mjs";
import {
  checkedFunctions,
  indexFunctionChecks,
  indexGeneratedRust,
  joseRustBindings,
  schemaNativeChecks,
  rustVisibility,
} from "./protobuf-rust.mjs";
import { posix } from "node:path";
import { smokeRoot, joseFixture } from "./protobuf-runtime.mjs";
import {
  privateCryptoHelpers,
  privateHelpers,
  privateScriptHelpers,
  privateWriterExport,
  writerPath,
} from "./protobuf-typescript.mjs";
import { checkSource } from "./protobuf-declarations.mjs";
import { rustTestTargets, swiftTestExecutables } from "./rust-targets.mjs";
import { cargoManifestReader } from "./cargo-manifests.mjs";
import { dedicatedTest, vendoredPolicyCore, pythonScopes, verificationTool, packagePrivateExports, standaloneVerificationExamples } from "./protobuf-package-surface.mjs";

const SOURCE = /\.(?:rs|[cm]?[jt]sx?|swift|kt|java|cs|go|py)$/iu;
const GENERATED_DIRECTORY = /(?:^|\/)(?:gen|generated)(?:[._-][\w.-]+)?\//iu;

/** @param {ReadonlySet<string>} trackedFiles @param {(path: string) => string} readText */
function bufOutputDirectories(trackedFiles, readText) {
  /** @type {Set<string>} */
  const outputs = new Set();
  for (const path of trackedFiles) {
    if (!/(?:^|\/)buf\.gen\.ya?ml$/u.test(path)) continue;
    for (const [, out] of readText(path).matchAll(/^ +out:\s*["']?([\w./-]+)["']?[ \t]*(?:#.*)?$/gmu)) {
      if (out.split("/").includes("..") || posix.isAbsolute(out)) continue;
      const resolved = posix.join(posix.dirname(path), out);
      if (resolved !== ".") outputs.add(resolved);
    }
  }
  return outputs;
}

// Discover generated outputs produced by Buf (configured buf.gen.yaml output
// directories with generator headers, identical packaged copies under a
// gen/generated folder, and verified COSE/JOSE projection inventories).
/** @param {Readonly<{trackedFiles: ReadonlySet<string>, readText: (path: string) => string}>} input */
export function discoverBufGenerated({ trackedFiles, readText }) {
  const outputs = bufOutputDirectories(trackedFiles, readText);
  /** @type {Set<string>} */
  const generated = new Set();
  /** @type {Set<string>} */
  const direct = new Set();
  /** @type {Set<string>} */
  const fingerprints = new Set();
  /** @type {Map<string, string>} */
  const copies = new Map();
  for (const path of trackedFiles) {
    if (!SOURCE.test(path)) continue;
    const isDirect = [...outputs].some(out => path.startsWith(out + "/"));
    if (!isDirect && !GENERATED_DIRECTORY.test(path)) continue;
    const source = readText(path);
    if (!hasGeneratorHeader(source)) continue;
    const fingerprint = posix.extname(path) + ":" + sha256Hex(source);
    if (isDirect) {
      direct.add(path);
      generated.add(path);
      fingerprints.add(fingerprint);
    } else {
      copies.set(path, fingerprint);
    }
  }
  for (const [path, fingerprint] of copies) {
    if (fingerprints.has(fingerprint)) generated.add(path);
  }
  for (const path of verifiedProjections(trackedFiles, readText, () => {})) generated.add(path);
  for (const path of coseProjections(trackedFiles, readText, () => {})) generated.add(path);
  return { generated, direct };
}

/** @param {ReadonlySet<string>} trackedFiles @param {(path: string) => string} readText @param {string} manifestPath */
function declaredManifestArtifacts(trackedFiles, readText, manifestPath) {
  if (!trackedFiles.has(manifestPath)) return [];
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(readText(manifestPath));
    if (!parsed || typeof parsed !== "object" || !Array.isArray(/** @type {{artifacts?: unknown}} */ (parsed).artifacts)) return [];
    const paths = [];
    for (const entry of /** @type {{artifacts: unknown[]}} */ (parsed).artifacts) {
      const path = entry && typeof entry === "object" ? /** @type {{path?: unknown}} */ (entry).path : undefined;
      if (isSafeRepoPath(path) && trackedFiles.has(path)) paths.push(path);
    }
    return [...new Set(paths)].sort();
  } catch {
    return [];
  }
}

/** @param {string[]} affected */
function formatMissingProvenance(affected) {
  const preview = affected.slice(0, 10).join(", ") + (affected.length > 10 ? ` (+${affected.length - 10} more)` : "");
  return `independent clean regeneration is required for ${affected.length} declared generated file(s): ${preview}`;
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

function indexSources({ trackedFiles, readText, schemas, contract, generated, authored, fail, collector }) {
  for (const path of trackedFiles) {
    if (!SOURCE.test(path)) continue;
    if (contract.unverifiedArtifacts?.has(path)) continue;
    const source = readText(path);
    if (generated.has(path)) {
      if (source.includes("\uFFFD") || source.includes("\0")) reject(fail, path, 1, "invalid generated source", collector);
      const canIndex = contract.strictProvenance || contract.projections?.has(path) ||
        contract.coseOutputs?.has(path) || (contract.bufDirect?.has(path) && hasSchemaOrigin(source, schemas));
      if (canIndex) indexContractSource(path, source, contract, fail, collector);
    } else if (!vendoredPolicyCore(path, source) &&
        !contract.examplePrograms.has(path) && !contract.rustTests.has(path) &&
        !dedicatedTest(path, source, contract.swiftTests.has(path))) {
      authored.add(path);
    }
  }
}

function verifySourceEvidence({ root, trackedFiles, readText, readBytes, contract, generated,
  provenanceEvidence, provenanceManifestPath, architectureContractPath, fail, collector }) {
  contract.strictProvenance = provenanceEvidence !== null || trackedFiles.has(provenanceManifestPath);
  contract.unverifiedArtifacts = new Set();
  if (contract.strictProvenance) {
    const inputs = { manifestPath: provenanceManifestPath, trackedFiles, readText, readBytes, collector };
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
    for (const issue of provenance.diagnostics) {
      reject(fail, issue.file ?? provenanceManifestPath, 1, issue.message);
    }
    for (const artifact of regeneratedPaths(provenanceEvidence, provenance)) generated.add(artifact);
    if (generated.size) {
      contract.mappings = provenance.manifest.nativePrimitiveMappings;
      contract.buffaVersion = provenance.manifest.generators.find(gen => gen.id === "protoc-gen-reallyme-buffa")?.version;
    } else {
      const affected = declaredManifestArtifacts(trackedFiles, readText, provenanceManifestPath);
      for (const artifact of affected) contract.unverifiedArtifacts.add(artifact);
      if (affected.length) {
        const message = formatMissingProvenance(affected);
        collector?.add({
          rule: "PROVENANCE-005", file: provenanceManifestPath, line: 1,
          authoritativeSource: provenanceManifestPath, relatedFindings: affected.length,
          classification: "insufficient-verification-evidence", message,
        });
        reject(fail, provenanceManifestPath, 1, message);
      } else if (!provenance.diagnostics.length) {
        reject(fail, provenanceManifestPath, 1, "independent clean regeneration is required", collector, "PROVENANCE-005");
      }
    }
  } else {
    const discovered = discoverBufGenerated({ trackedFiles, readText });
    contract.bufDirect = discovered.direct;
    for (const path of discovered.generated) generated.add(path);
  }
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

// Only direct members of the top-level SDK enum can authorize a branch.
// Option assignments and nested declarations are not discriminators.
function positiveEnumDiscriminators(tokens, name) {
  const codes = new Set();
  const numbers = new Set();
  let depth = 0;
  let selected = false;
  let found = false;
  for (const [i, token] of tokens.entries()) {
    if (token.value === "{") {
      if (depth === 0 && tokens[i - 2]?.value === "enum" && tokens[i - 1]?.value === name) {
        if (found) return new Set();
        found = true;
        selected = true;
      }
      depth++;
    } else if (token.value === "}") {
      if (--depth < 0) return new Set();
      if (!depth) selected = false;
    } else if (selected && depth === 1 && ["{", ";"].includes(tokens[i - 1]?.value)) {
      if (tokens[i + 1]?.value !== "=" || ![";", "["].includes(tokens[i + 3]?.value)) continue;
      const number = tokens[i + 2]?.value;
      if (!/^[1-9]\d*$/u.test(number) || Number(number) > 2_147_483_647) continue;
      if (codes.has(token.value) || numbers.has(number)) return new Set();
      codes.add(token.value);
      numbers.add(number);
    }
  }
  return depth === 0 ? codes : new Set();
}

function indexNativeProjections({ trackedFiles, readText, contract, generated, fail, collector }) {
  /** @param {string} message */
  const projectionError = message => reject(fail, coseInventory, 1, message, collector, "PROVENANCE-004");
  contract.coseOutputs = new Set();
  for (const path of coseProjections(trackedFiles, readText, projectionError)) {
    if (contract.strictProvenance && !generated.has(path)) {
      projectionError("COSE projection inventory lacks verified regeneration for " + path);
      continue;
    }
    generated.add(path);
    contract.coseOutputs.add(path);
  }
  const abiInventory = trackedFiles.has(coseInventory) ? coseInventory : "gen/projections/jose.json";
  /** @param {string} reason */
  const abiError = reason => reject(fail, abiInventory, 1, reason, collector, "CONTRACT-005");
  contract.sdkBindings = coseSdkBindings(trackedFiles, generated, readText,
    (code, language) => tokenize(code, language, (_line, reason) => abiError(reason)), abiError);
  for (const [path, indices] of joseSdkBindings(trackedFiles, generated, readText,
    (code, language) => tokenize(code, language, (_line, reason) => abiError(reason)))) {
    contract.sdkBindings.set(path, indices);
  }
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
 * root?: string, provenanceEvidence?: object | null, provenanceManifestPath?: string, architectureContractPath?: string
 * }>} input */
export function assertProtobufSources({
  root,
  trackedFiles,
  readText: readSource,
  readBytes,
  fail: report,
  readPackageModule,
  collector = null,
  provenanceEvidence = null,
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
  const schemas = [...trackedFiles].filter((path) => path.endsWith(".proto"));
  if (schemas.length === 0) {
    if (provenanceEvidence !== null || trackedFiles.has(provenanceManifestPath)) {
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
  analyzeProtobufBindings({ trackedFiles, readText, readPackageModule, fail, collector },
    generated, contract);
}

function validSource(source, rejectAt) {
  if (Buffer.byteLength(source) <= MAX_SOURCE_BYTES && !source.includes("\0") && !source.includes("\uFFFD")) return true;
  rejectAt(1, "invalid or oversized source");
  return false;
}

// Analyze the bound declarations separately from the proof of origin. The
// public source gate above always obtains its inventory from a fresh receipt.
export function analyzeProtobufBindings({ trackedFiles, readText, readPackageModule, fail, collector },
  generated, {
    verifiedCapabilities = null, mappings, buffaVersion, strictProvenance = true, bufDirect, unverifiedArtifacts,
  } = {}) {
  const schemas = [...trackedFiles].filter(path => path.endsWith(".proto"));
  const contract = {
    verifiedCapabilities, strictProvenance, bufDirect, unverifiedArtifacts,
    joseSdkCodes: new Set(), names: new Set(), operations: new Set(), shapes: new Set(), fieldsByName: new Set(), native: new Map(),
  };
  if (trackedFiles.has("fuzz/Cargo.toml")) contract.fuzzManifest = readText("fuzz/Cargo.toml");
  contract.nextApplications = nextApplications(trackedFiles, readText);
  const cargo = cargoManifestReader(trackedFiles, readText);
  verifyPrimitives({ trackedFiles, readText, fail, collector }, contract, mappings, schemas, generated, cargo);
  contract.rustTests = rustTestTargets({ trackedFiles, readText, cargo },
    (path, reason) => reject(fail, path, 1, reason, collector, "EVIDENCE-004"));
  contract.swiftTests = swiftTestExecutables({ trackedFiles, readText, cargo }, contract.rustTests);
  contract.examplePrograms = standaloneVerificationExamples(trackedFiles, readText, cargo);
  contract.packagePrivate = packagePrivateExports({ trackedFiles, readText, readPackageModule });
  contract.checks = { generated: new Map(), sources: new Map() };
  contract.codec = codecEvidence(trackedFiles, readText, buffaVersion);
  contract.references = generatedBindings(trackedFiles, readText, cargo, (path, source, language) => {
    const rejectAt = (line, reason) => reject(fail, path, line, reason, collector);
    if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) {
      rejectAt(1, "oversized binding source");
      return [];
    }
    return tokenize(source, language, rejectAt);
  });
  const authored = new Set();
  // Only schema-bound JOSE projections may participate in the JOSE reader
  // and value checks. Cleanly generated files from other tools are unrelated.
  const inventory = verifiedProjections(trackedFiles, readText,
    message => reject(fail, projectionInventory, 1, message, collector, "PROVENANCE-004"));
  contract.projections = new Set();
  for (const path of inventory) {
    if (contract.strictProvenance && !generated.has(path)) {
      reject(fail, projectionInventory, 1, "JOSE projection inventory lacks verified regeneration for " + path,
        collector, "PROVENANCE-005");
      continue;
    }
    generated.add(path);
    contract.projections.add(path);
  }
  indexNativeProjections({ trackedFiles, readText, contract, generated, fail, collector });
  indexSources({ trackedFiles, readText, schemas, contract, generated, authored, fail, collector });
  // Index inclusions before checking declarations so file iteration order
  // cannot change the result. Never accept a match in an unrelated crate.
  for (const path of authored) {
    if (!path.endsWith(".rs") || !contract.checks.generated.size) continue;
    const source = readText(path);
    if (!source.includes("include") || Buffer.byteLength(source) > MAX_SOURCE_BYTES) continue;
    const tokens = tokenize(source, "rs", (line, reason) => reject(fail, path, line, reason, collector));
    checkedFunctions(path, tokens, contract.checks, (relative) => posix.join(posix.dirname(path), relative));
  }
  const manifest = smokeRoot + "AndroidManifest.xml";
  contract.launcher = trackedFiles.has(manifest) &&
    /<activity\s+android:name="\.ConsumerR8RuntimeActivity"\s+android:exported="true">/u.test(
      readText(manifest).replace(/<!--[\s\S]*?-->/gu, ""));
  contract.joseFixture = contract.launcher && joseFixture(trackedFiles, readText);
  contract.helpers = privateHelpers({ trackedFiles, generated, readText });
  const isVerificationSource = path => verificationTool(path) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(path) || dedicatedTest(path, readText(path));
  contract.cryptoHelpers = privateCryptoHelpers({
    trackedFiles, generated, readText, isVerificationSource,
    lex: (text) => tokenize(text, "ts", () => {}),
  });
  contract.scriptHelpers = privateScriptHelpers({ trackedFiles, generated, readText, isVerificationSource });
  contract.visibility = rustVisibility({ trackedFiles, readText, cargo }, authored);
  for (const path of schemas) {
    const source = readText(path);
    const rejectAt = (line, reason) => reject(fail, path, line, reason, collector);
    if (!validSource(source, rejectAt)) continue;
    const schemaTokens = tokenize(source, "proto", rejectAt);
    addSchema(schemaTokens, contract);
    if (path === "crates/proto/proto/reallyme/jose/v1/jose.proto") {
      contract.joseSdkCodes = positiveEnumDiscriminators(schemaTokens, "JoseSdkErrorCode");
    }
  }
  contract.python = pythonScopes({ trackedFiles, readText }, contract.shapes);
  for (const path of authored) {
    const source = contract.python.get(path)?.source ?? readText(path);
    const rejectAt = (line, reason) => reject(fail, path, line, reason, collector);
    if (!validSource(source, rejectAt)) continue;
    const language = posix.extname(path).slice(1).toLowerCase();
    const tokens = tokenize(source, language, rejectAt);
    if (path === writerPath) {
      contract.writerExport = privateWriterExport({
        tokens, trackedFiles, generated, readText, isVerificationSource,
        lex: (text) => tokenize(text, "ts", rejectAt),
      });
    }
    checkSource(path, tokens, language, contract, rejectAt, (specifier) => {
      if (!specifier?.startsWith(".")) return false;
      const target = posix.join(posix.dirname(path), specifier);
      return generated.has(target) || generated.has(target.replace(/\.js$/u, ".ts"));
    });
  }
}
