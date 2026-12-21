// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { ARCHITECTURE_CONTRACT_PATH, verifyArchitectureCapabilities } from "./architecture-capabilities.mjs";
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
import { regeneratedPaths, recheckProvenance } from "./provenance.mjs";
import { coseInventory, coseProjections, coseRustBindings } from "./protobuf-cose.mjs";
export { coseInventory, projectionInventory };
import { coseSdkBindings } from "./protobuf-cose-sdk.mjs";
import { joseSdkBindings } from "./protobuf-jose-sdk.mjs";
import {
  checkedFunctions,
  indexFunctionChecks,
  indexGeneratedRust,
  joseRustBindings,
  schemaNativeChecks,
  privateRustUnitStructs,
} from "./protobuf-rust.mjs";
import { posix } from "node:path";
import { createHash } from "node:crypto";
import { smokeRoot, joseFixture } from "./protobuf-runtime.mjs";
import {
  privateCryptoHelpers,
  privateHelpers,
  privateScriptHelpers,
  privateWriterExport,
  writerPath,
} from "./protobuf-typescript.mjs";
import { checkSource } from "./protobuf-declarations.mjs";
import { cargoManifestReader } from "./cargo-manifests.mjs";
import { dedicatedTest, verificationTool, packagePrivateExports, standaloneVerificationExamples } from "./protobuf-package-surface.mjs";

const SOURCE = /\.(?:rs|[cm]?[jt]sx?|swift|kt|java|cs|go|py)$/iu;
const GENERATED_DIRECTORY = /(?:^|\/)(?:gen|generated)(?:[._-][\w.-]+)?\//iu;

function bufOutputDirectories(trackedFiles, readText) {
  const outputs = new Set();
  for (const path of trackedFiles) {
    if (!/(?:^|\/)buf\.gen\.ya?ml$/u.test(path)) continue;
    for (const [, out] of readText(path).matchAll(/^ +out:\s*["']?([\w./-]+)["']?[ \t]*(?:#.*)?$/gmu)) {
      if (!out.split("/").includes("..") && !posix.isAbsolute(out)) outputs.add(posix.join(posix.dirname(path), out));
    }
  }
  return outputs;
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

function indexGeneratedSources({ trackedFiles, readText, schemas, contract, generated, authored, fail, collector }) {
  const fingerprints = new Set();
  const copies = new Map();
  const outputs = bufOutputDirectories(trackedFiles, readText);
  for (const path of trackedFiles) {
    if (!SOURCE.test(path)) continue;
    if (dedicatedTest(path, readText(path)) || contract.examplePrograms.has(path)) continue;
    authored.add(path);
    // A clean rebuild establishes an exact inventory. A header in another
    // file, even under a declared output directory, cannot extend that proof.
    const verified = contract.regenerated?.has(path);
    if (contract.regenerated?.size && !verified) continue;
    if (!verified && !GENERATED_DIRECTORY.test(path)) continue;
    const source = readText(path);
    if (!verified && !hasGeneratorHeader(source)) continue;
    if (source.includes("\uFFFD") || source.includes("\0")) reject(fail, path, 1, "invalid generated source", collector);
    const fingerprint = posix.extname(path) + ":" + createHash("sha256").update(source).digest("hex");
    if (verified || [...outputs].some((out) => path.startsWith(out + "/"))) {
      if (verified || hasSchemaOrigin(source, schemas)) indexContractSource(path, source, contract, fail, collector);
      fingerprints.add(fingerprint);
      generated.add(path);
    } else {
      copies.set(path, fingerprint);
    }
  }
  // SDK packaging may rename a hardened Buf output. Only an identical file
  // in the same language inherits its status, independent of Git path order.
  for (const [path, fingerprint] of copies) {
    if (fingerprints.has(fingerprint)) generated.add(path);
  }
  for (const path of generated) {
    authored.delete(path);
  }
}

function verifySourceEvidence({ trackedFiles, readText, readBytes, contract, generated,
  provenanceEvidence, provenanceManifestPath, architectureContractPath, fail, collector }) {
  if (provenanceEvidence !== null || trackedFiles.has(provenanceManifestPath)) {
    const provenance = recheckProvenance(provenanceEvidence, {
      manifestPath: provenanceManifestPath,
      trackedFiles,
      readText,
      readBytes,
      collector,
    });
    for (const issue of provenance.diagnostics) {
      reject(fail, issue.file ?? provenanceManifestPath, 1, issue.message);
    }
    contract.regenerated = regeneratedPaths(provenanceEvidence, provenance);
    for (const artifactPath of contract.regenerated) generated.add(artifactPath);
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
  for (const path of coseProjections(trackedFiles, readText, projectionError)) {
    generated.add(path);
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
 * provenanceEvidence?: object | null, provenanceManifestPath?: string, architectureContractPath?: string
 * }>} input */
export function assertProtobufSources({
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
  const contract = { joseSdkCodes: new Set(), names: new Set(), operations: new Set(), shapes: new Set(), fieldsByName: new Set(), native: new Map() };
  if (trackedFiles.has("fuzz/Cargo.toml")) contract.fuzzManifest = readText("fuzz/Cargo.toml");
  contract.nextApplications = nextApplications(trackedFiles, readText);
  const cargo = cargoManifestReader(trackedFiles, readText);
  contract.examplePrograms = standaloneVerificationExamples(trackedFiles, readText, cargo);
  contract.packagePrivate = packagePrivateExports({ trackedFiles, readText, readPackageModule });
  contract.checks = { generated: new Map(), sources: new Map() };
  contract.codec = codecEvidence(trackedFiles, readText);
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
  const generated = verifiedProjections(trackedFiles, readText,
    message => reject(fail, "gen/projections/jose.json", 1, message, collector, "PROVENANCE-004"));
  contract.projections = new Set(generated);
  verifySourceEvidence({ trackedFiles, readText, readBytes, contract, generated,
    provenanceEvidence, provenanceManifestPath, architectureContractPath, fail, collector });
  indexNativeProjections({ trackedFiles, readText, contract, generated, fail, collector });
  indexGeneratedSources({ trackedFiles, readText, schemas, contract, generated, authored, fail, collector });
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
  contract.privateRustUnitStructs = privateRustUnitStructs({
    trackedFiles, readText, lex: (text) => tokenize(text, "rs", () => {}),
  });
  for (const path of [...schemas, ...authored]) {
    const source = readText(path);
    const rejectAt = (line, reason) => reject(fail, path, line, reason, collector);
    if (Buffer.byteLength(source) > MAX_SOURCE_BYTES || source.includes("\0") || source.includes("\uFFFD")) {
      rejectAt(1, "invalid or oversized source");
      continue;
    }
    if (path.endsWith(".proto")) {
      const schemaTokens = tokenize(source, "proto", rejectAt);
      addSchema(schemaTokens, contract);
      if (path === "crates/proto/proto/reallyme/jose/v1/jose.proto") {
        contract.joseSdkCodes = positiveEnumDiscriminators(schemaTokens, "JoseSdkErrorCode");
      }
      continue;
    }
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
