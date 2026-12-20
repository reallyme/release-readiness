// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { isSafeRepoPath, verifyIsolatedRegeneration } from "./isolated-regeneration.mjs";

export { verifyIsolatedRegeneration };
import { tokenize, MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_.:/-]*$/u;
const ALLOWED_TOP_KEYS = Object.freeze(new Set([
  "schema", "schemaDescriptorDigest", "schemas", "generators", "artifacts", "nativePrimitiveMappings",
]));

export const PROVENANCE_MANIFEST_SCHEMA = 1;

const sha256Buffer = (buffer) => createHash("sha256").update(buffer).digest("hex");
const sha256String = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function computeSchemaDescriptorDigest({ schemas, readBytes, descriptorBytes = null }) {
  if (descriptorBytes !== null && descriptorBytes !== undefined) {
    return sha256Buffer(descriptorBytes);
  }
  const hash = createHash("sha256");
  for (const path of [...schemas].sort()) {
    hash.update(path, "utf8");
    hash.update("\0", "utf8");
    hash.update(readBytes(path));
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
}

function validateManifestSchemas(schemas, errors) {
  if (!Array.isArray(schemas) || schemas.length === 0) {
    errors.push("provenance manifest requires a non-empty schemas array");
    return;
  }
  const seen = new Set();
  for (const [index, entry] of schemas.entries()) {
    const valid = isPlainObject(entry) && isSafeRepoPath(entry.path) &&
      entry.path.endsWith(".proto") && typeof entry.sha256 === "string" && SHA256_HEX.test(entry.sha256);
    if (!valid) {
      errors.push(`provenance schemas[${index}] requires a .proto path and sha256 digest`);
      continue;
    }
    if (seen.has(entry.path)) errors.push(`duplicate provenance schema entry: ${entry.path}`);
    seen.add(entry.path);
  }
}

function validateManifestGenerators(generators, errors) {
  if (!Array.isArray(generators) || generators.length === 0) {
    errors.push("provenance manifest requires a non-empty generators array");
    return;
  }
  const seen = new Set();
  for (const [index, gen] of generators.entries()) {
    const valid = isPlainObject(gen) && typeof gen.id === "string" && IDENTIFIER.test(gen.id) &&
      typeof gen.version === "string" && gen.version.length > 0 &&
      isSafeRepoPath(gen.configPath) && typeof gen.configDigest === "string" && SHA256_HEX.test(gen.configDigest);
    if (!valid) {
      errors.push(`provenance generators[${index}] requires id, version, configPath, and configDigest`);
      continue;
    }
    if (seen.has(gen.id)) errors.push("duplicate generator identity");
    seen.add(gen.id);
    if (gen.executableDigest !== undefined &&
        (typeof gen.executableDigest !== "string" || !SHA256_HEX.test(gen.executableDigest))) {
      errors.push(`provenance generators[${index}].executableDigest must be a SHA-256 hex digest`);
    }
  }
}

function validateManifestArtifacts(artifacts, errors) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    errors.push("provenance manifest requires a non-empty artifacts array");
    return;
  }
  const seen = new Set();
  for (const [index, artifact] of artifacts.entries()) {
    const valid = isPlainObject(artifact) && isSafeRepoPath(artifact.path) &&
      typeof artifact.sha256 === "string" && SHA256_HEX.test(artifact.sha256);
    if (!valid) {
      errors.push(`provenance artifacts[${index}] requires path and sha256`);
      continue;
    }
    if (artifact.publicSymbols !== undefined &&
        (!Array.isArray(artifact.publicSymbols) ||
         artifact.publicSymbols.some((sym) => typeof sym !== "string" || sym.length === 0))) {
      errors.push(`provenance artifacts[${index}].publicSymbols must be an array of non-empty strings`);
    }
    if (seen.has(artifact.path)) errors.push(`duplicate provenance artifact entry: ${artifact.path}`);
    seen.add(artifact.path);
  }
}

function validateManifestMappings(mappings, errors) {
  if (mappings === undefined) return;
  if (!Array.isArray(mappings)) {
    errors.push("provenance nativePrimitiveMappings must be an array when present");
    return;
  }
  for (const [index, mapping] of mappings.entries()) {
    const valid = isPlainObject(mapping) &&
      typeof mapping.protoType === "string" && mapping.protoType.length > 0 &&
      typeof mapping.nativeType === "string" && mapping.nativeType.length > 0 &&
      typeof mapping.ownerCrate === "string" && mapping.ownerCrate.length > 0;
    if (!valid) {
      errors.push(`provenance nativePrimitiveMappings[${index}] requires protoType, nativeType, and ownerCrate`);
    }
  }
}

export function validateProvenanceManifestShape(manifest) {
  if (!isPlainObject(manifest)) return ["provenance manifest must be a JSON object"];
  const errors = [];
  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_TOP_KEYS.has(key)) errors.push(`unexpected provenance manifest key: ${key}`);
  }
  if (manifest.schema !== PROVENANCE_MANIFEST_SCHEMA) {
    errors.push(`provenance manifest schema must be ${PROVENANCE_MANIFEST_SCHEMA}`);
  }
  if (typeof manifest.schemaDescriptorDigest !== "string" || !SHA256_HEX.test(manifest.schemaDescriptorDigest)) {
    errors.push("provenance schemaDescriptorDigest must be a 64-character lowercase SHA-256 hex digest");
  }
  validateManifestSchemas(manifest.schemas, errors);
  validateManifestGenerators(manifest.generators, errors);
  validateManifestArtifacts(manifest.artifacts, errors);
  validateManifestMappings(manifest.nativePrimitiveMappings, errors);
  return errors;
}

export function generateProvenanceManifest({
  schemas,
  generators,
  artifacts,
  nativePrimitiveMappings = [],
  readBytes,
  descriptorBytes = null,
}) {
  const sortedSchemas = [...schemas].sort().map((path) => ({ path, sha256: sha256Buffer(readBytes(path)) }));
  const schemaDescriptorDigest = computeSchemaDescriptorDigest({
    schemas: sortedSchemas.map((entry) => entry.path),
    readBytes,
    descriptorBytes,
  });
  const normalizedGenerators = generators.map((gen) => ({
    id: gen.id,
    version: gen.version,
    ...(gen.executableDigest !== undefined ? { executableDigest: gen.executableDigest } : {}),
    configPath: gen.configPath,
    configDigest: sha256Buffer(readBytes(gen.configPath)),
  }));
  const sortedArtifacts = [...artifacts]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((artifact) => ({
      path: artifact.path,
      sha256: sha256Buffer(readBytes(artifact.path)),
      ...(Array.isArray(artifact.publicSymbols)
        ? { publicSymbols: [...new Set(artifact.publicSymbols)].sort() }
        : {}),
    }));
  return {
    schema: PROVENANCE_MANIFEST_SCHEMA,
    schemaDescriptorDigest,
    schemas: sortedSchemas,
    generators: normalizedGenerators,
    artifacts: sortedArtifacts,
    ...(nativePrimitiveMappings.length > 0 ? { nativePrimitiveMappings } : {}),
  };
}

function verifyManifestSchemaEntries(manifest, { trackedFiles, readBytes, descriptorBytes, requireAllTrackedSchemas, report }) {
  const trackedSchemas = [...trackedFiles].filter((path) => path.endsWith(".proto")).sort();
  const manifestSchemas = manifest.schemas.map((entry) => entry.path).sort();
  if (requireAllTrackedSchemas) {
    for (const schema of trackedSchemas) {
      if (!manifestSchemas.includes(schema)) {
        report("PROVENANCE-002", `tracked protobuf schema ${schema} is missing from provenance manifest`, {
          authoritativeSource: schema,
        });
      }
    }
  }
  for (const entry of manifest.schemas) {
    if (!trackedFiles.has(entry.path)) {
      report("PROVENANCE-002", `provenance schema ${entry.path} is not tracked`, { authoritativeSource: entry.path });
      continue;
    }
    if (sha256Buffer(readBytes(entry.path)) !== entry.sha256) {
      report("PROVENANCE-002", `provenance schema digest mismatch for ${entry.path}`, { authoritativeSource: entry.path });
    }
  }
  if (manifest.schemas.every((entry) => trackedFiles.has(entry.path))) {
    const expected = computeSchemaDescriptorDigest({ schemas: manifestSchemas, readBytes, descriptorBytes });
    if (expected !== manifest.schemaDescriptorDigest) {
      report("PROVENANCE-002", "provenance schemaDescriptorDigest does not match recomputed schema descriptor");
    }
  }
}

// This inventory only checks the declarations listed on the receipt. Public
// reachability and omissions still require the corresponding compiler inventory.
function declaredSymbols(path, text) {
  if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return new Set();
  const lang = path.split(".").at(-1);
  const modifiers = new Set(["declare", "default", "abstract", "async", "final", "open", "static", "unsafe"]);
  const declarations = new Set(["struct", "enum", "interface", "class", "fn", "func", "fun", "function",
    "trait", "const", "object", "val", "type", "typealias", "protocol", "union", "mod"]);
  const symbols = new Set();
  const tokens = tokenize(text, lang, () => {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY, "invalid generated declaration");
  });
  for (let i = 0; i < tokens.length; i++) {
    if (!["pub", "export", "public", "open"].includes(tokens[i].value)) continue;
    let declaration = i + 1;
    while (modifiers.has(tokens[declaration]?.value)) declaration++;
    if (declarations.has(tokens[declaration]?.value)) symbols.add(tokens[declaration + 1]?.value);
  }
  return symbols;
}

function verifyManifestArtifactsEntries(manifest, { trackedFiles, readText, readBytes, report }) {
  const verifiedArtifacts = new Set();
  for (const artifact of manifest.artifacts) {
    if (!trackedFiles.has(artifact.path)) {
      report("PROVENANCE-004", `provenance artifact ${artifact.path} is not tracked`, { file: artifact.path });
      continue;
    }
    if (sha256Buffer(readBytes(artifact.path)) !== artifact.sha256) {
      report("PROVENANCE-004", `tracked artifact ${artifact.path} differs from verified provenance digest`, { file: artifact.path });
      continue;
    }
    if (Array.isArray(artifact.publicSymbols) && artifact.publicSymbols.length > 0) {
      let symbols;
      try {
        symbols = declaredSymbols(artifact.path, readText(artifact.path));
      } catch {
        report("PROVENANCE-004", "cannot verify generated symbol declarations", { file: artifact.path });
        continue;
      }
      for (const sym of artifact.publicSymbols) {
        if (!symbols.has(sym)) {
          report("PROVENANCE-004", `provenance artifact ${artifact.path} does not declare listed public symbol ${sym}`, {
            file: artifact.path,
            symbol: sym,
          });
        }
      }
    }
    verifiedArtifacts.add(artifact.path);
  }
  return verifiedArtifacts;
}

function verifyGenerators(manifest, { isolatedRegeneration, expectedGenerators, readBytes, trackedFiles, report }) {
  if (isolatedRegeneration !== null || expectedGenerators !== null) {
    if (!(expectedGenerators instanceof Map) || expectedGenerators.size !== manifest.generators.length) {
      report("PROVENANCE-003", "regeneration requires an independent pin for every generator");
    }
  }
  for (const gen of manifest.generators) {
    if (!trackedFiles.has(gen.configPath)) {
      report("PROVENANCE-003", `provenance generator config ${gen.configPath} is not tracked`, { file: gen.configPath });
      continue;
    }
    if (sha256Buffer(readBytes(gen.configPath)) !== gen.configDigest) {
      report("PROVENANCE-003", `provenance generator config digest mismatch for ${gen.configPath}`, { file: gen.configPath });
    }
    const expected = expectedGenerators instanceof Map ? expectedGenerators.get(gen.id) : undefined;
    if (expectedGenerators !== null && (!expected || typeof expected.version !== "string" ||
        !SHA256_HEX.test(expected.executableDigest ?? ""))) {
      report("PROVENANCE-003", "generator identity, version and executable digest must be pinned independently");
    }
    if (expected?.version !== undefined && expected.version !== gen.version) {
      report("PROVENANCE-003", `generator ${gen.id} version ${gen.version} does not match expected ${expected.version}`);
    }
    if (expected?.executableDigest !== undefined && expected.executableDigest !== gen.executableDigest) {
      report("PROVENANCE-003", `generator ${gen.id} executableDigest does not match pinned binary digest`);
    }
  }
}

export function verifyProvenanceManifest({
  manifestPath = "gen/provenance.json",
  trackedFiles,
  readText,
  readBytes = (path) => Buffer.from(readText(path), "utf8"),
  descriptorBytes = null,
  expectedGenerators = null,
  isolatedRegeneration = null,
  root = null,
  requireAllTrackedSchemas = true,
  collector = null,
}) {
  const diagnostics = [];
  const report = (rule, message, extra = {}) => {
    const entry = { rule, file: manifestPath, message, ...extra };
    diagnostics.push(entry);
    collector?.add(entry);
  };
  if (!trackedFiles.has(manifestPath)) {
    report("PROVENANCE-001", `provenance manifest ${manifestPath} is not tracked`);
    return { verifiedArtifacts: new Set(), manifest: null, diagnostics };
  }
  let manifest;
  try {
    manifest = JSON.parse(readText(manifestPath));
  } catch {
    report("PROVENANCE-001", `provenance manifest ${manifestPath} is not valid JSON`);
    return { verifiedArtifacts: new Set(), manifest: null, diagnostics };
  }
  const shapeErrors = validateProvenanceManifestShape(manifest);
  if (shapeErrors.length > 0) {
    for (const error of shapeErrors) report("PROVENANCE-001", error);
    return { verifiedArtifacts: new Set(), manifest: null, diagnostics };
  }
  verifyManifestSchemaEntries(manifest, {
    trackedFiles, readBytes, descriptorBytes, requireAllTrackedSchemas, report,
  });
  verifyGenerators(manifest, { isolatedRegeneration, expectedGenerators, readBytes, trackedFiles, report });
  const verifiedArtifacts = verifyManifestArtifactsEntries(manifest, { trackedFiles, readText, readBytes, report });
  const extraDigests = new Map();
  if (isolatedRegeneration !== null && diagnostics.length === 0) {
    const extras = isolatedRegeneration.extraInputs ?? [];
    if (typeof root !== "string" || root.length === 0) {
      report("PROVENANCE-005", "isolated regeneration requires repository root");
    } else if (!Array.isArray(extras) || extras.some(path => !isSafeRepoPath(path) || !trackedFiles.has(path))) {
      report("PROVENANCE-005", "invalid or untracked extra regeneration input");
    } else {
      for (const path of extras) extraDigests.set(path, sha256Buffer(readBytes(path)));
      const inputDigests = new Map(extraDigests);
      for (const schema of manifest.schemas) inputDigests.set(schema.path, schema.sha256);
      for (const gen of manifest.generators) inputDigests.set(gen.configPath, gen.configDigest);
      for (const msg of verifyIsolatedRegeneration({
        root, inputPaths: [...inputDigests.keys()], inputDigests, trackedFiles, expectedGenerators,
        outputDirectories: isolatedRegeneration.outputDirectories,
        commands: isolatedRegeneration.commands,
        expectedArtifacts: manifest.artifacts,
        env: isolatedRegeneration.env,
      })) {
        report("PROVENANCE-005", msg);
      }
    }
  }
  if (diagnostics.length > 0) return { verifiedArtifacts: new Set(), manifest, diagnostics };
  const manifestDigest = sha256String(JSON.stringify(manifest));
  // Hash agreement is useful for drift detection but cannot establish origin.
  // Keep the receipt private so a caller cannot edit the set of covered files.
  const result = { verifiedArtifacts: new Set(), manifest, diagnostics, manifestDigest };
  if (isolatedRegeneration !== null) {
    result.verifiedArtifacts = new Set(verifiedArtifacts);
    receipts.set(result, {
      manifestDigest, verifiedArtifacts, manifestPath, extraDigests,
      descriptorBytes: descriptorBytes === null ? null : Buffer.from(descriptorBytes),
    });
  }
  return result;
}

// Bind a successful clean rebuild to the manifest and bytes read by the source gate.
const receipts = new WeakMap();
export function recheckProvenance(evidence, inputs) {
  const proof = receipts.get(evidence);
  const manifestPath = proof?.manifestPath ?? inputs.manifestPath;
  const current = verifyProvenanceManifest({
    ...inputs, manifestPath, descriptorBytes: proof?.descriptorBytes ?? null,
  });
  if (!proof || current.diagnostics.length) return current;

  // A custom receipt can locate its manifest, but must never take precedence
  // over a different tracked manifest selected by the release gate.
  const conflicting = inputs.manifestPath !== undefined && inputs.manifestPath !== manifestPath &&
    inputs.trackedFiles.has(inputs.manifestPath);
  const readBytes = inputs.readBytes ?? (path => Buffer.from(inputs.readText(path), "utf8"));
  let issue;
  if (conflicting || proof.manifestDigest !== current.manifestDigest) {
    issue = {
      rule: "PROVENANCE-005", file: manifestPath,
      message: conflicting ? "conflicting tracked provenance manifests" : "manifest changed after regeneration",
    };
  }
  for (const [file, expected] of proof.extraDigests) {
    if (!inputs.trackedFiles.has(file) || sha256Buffer(readBytes(file)) !== expected) {
      issue = { rule: "PROVENANCE-005", file, message: "extra input changed after regeneration" };
      break;
    }
  }
  if (!issue) return current;
  inputs.collector?.add(issue);
  return { ...current, diagnostics: [issue] };
}

export function regeneratedPaths(evidence, current) {
  const proof = receipts.get(evidence);
  if (!proof || proof.manifestDigest !== current.manifestDigest || current.diagnostics.length !== 0) return new Set();
  return new Set(proof.verifiedArtifacts);
}
