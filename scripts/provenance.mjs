// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { mappingShape } from "./contract-primitives.mjs";
import {
  computeSchemaDescriptorDigest, generateProvenanceManifest, PROVENANCE_MANIFEST_SCHEMA, sha256Buffer, sha256String,
} from "./provenance-inventory.mjs";
export { computeSchemaDescriptorDigest, generateProvenanceManifest, PROVENANCE_MANIFEST_SCHEMA };
import { requiresGeneration, isSafeRepoPath, verifiedInputs, verifyIsolatedRegeneration } from "./isolated-regeneration.mjs";

export { buildGeneratorPolicy, generatorEnvironment } from "./isolated-regeneration.mjs";
export { verifyIsolatedRegeneration };
import { tokenize, MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

/** @typedef {Readonly<Record<string, unknown>>} Metadata
 * @typedef {(path: string) => Uint8Array} ReadBytes
 * @typedef {ReturnType<typeof generateProvenanceManifest>} Manifest
 * @typedef {Parameters<typeof verifyIsolatedRegeneration>[0]} Rebuild
 * @typedef {Pick<Rebuild, "commands" | "outputDirectories" | "env"> & {extraInputs?: readonly string[]}} Plan
 * @typedef {ReadonlyMap<string, import("./isolated-regeneration.mjs").Approval>} Pins
 * @typedef {Readonly<{file: string, rule: string, message: string}>} Diagnostic
 * @typedef {(rule: string, message: string, extra?: Metadata) => void} Report
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: (path: string) => string,
 *   manifestPath?: string, readBytes?: ReadBytes, collector?: {add: (entry: Diagnostic) => unknown} | null}>} Sources
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readBytes: ReadBytes, report: Report}>} Context
 * @typedef {Readonly<{rebuild?: Rebuild, manifestDigest: string, manifestPath: string, derived: string | null, verifiedArtifacts: ReadonlySet<string>,
 *   projection?:import("./regeneration-inventory.mjs").Receipt, outputDirectories: readonly string[], descriptorBytes: Uint8Array | null, extraDigests: ReadonlyMap<string,string>}>} Proof
 */

/** @returns {Set<string>} */
const emptyPaths = () => new Set();
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_.:/-]*$/u;
const ALLOWED_TOP_KEYS = Object.freeze(new Set([
  "schema", "schemaDescriptorDigest", "schemas", "generators", "artifacts", "nativePrimitiveMappings",
]));

/** @param {unknown} value @returns {value is Metadata} */
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** @param {unknown} schemas @param {string[]} errors */
function validateManifestSchemas(schemas, errors) {
  if (!Array.isArray(schemas) || schemas.length === 0) {
    errors.push("provenance manifest requires a non-empty schemas array");
    return;
  }
  const seen = new Set();
  for (const [index, entry] of schemas.entries()) {
    const valid = isPlainObject(entry) && Object.keys(entry).length === 2 && isSafeRepoPath(entry.path) &&
      entry.path.endsWith(".proto") && typeof entry.sha256 === "string" && SHA256_HEX.test(entry.sha256);
    if (!valid) {
      errors.push(`provenance schemas[${index}] requires a .proto path and sha256 digest`);
      continue;
    }
    if (seen.has(entry.path)) errors.push(`duplicate provenance schema entry: ${entry.path}`);
    seen.add(entry.path);
  }
}

/** @param {unknown} generators @param {string[]} errors */
function validateManifestGenerators(generators, errors) {
  if (!Array.isArray(generators) || generators.length === 0) {
    errors.push("provenance manifest requires a non-empty generators array");
    return;
  }
  const seen = new Set();
  for (const [index, gen] of generators.entries()) {
    const valid = isPlainObject(gen) && typeof gen.id === "string" && IDENTIFIER.test(gen.id) &&
      typeof gen.version === "string" && gen.version.trim().length > 0 &&
      isSafeRepoPath(gen.configPath) && typeof gen.configDigest === "string" && SHA256_HEX.test(gen.configDigest);
    if (!valid) {
      errors.push(`provenance generators[${index}] requires id, version, configPath, and configDigest`);
      continue;
    }
    if (Object.keys(gen).some(key => !["id", "version", "configPath", "configDigest", "executableDigest"].includes(key))) {
      errors.push("unexpected provenance generator field");
    }
    if (seen.has(gen.id)) errors.push("duplicate generator identity");
    seen.add(gen.id);
    if (gen.executableDigest !== undefined &&
        (typeof gen.executableDigest !== "string" || !SHA256_HEX.test(gen.executableDigest))) {
      errors.push(`provenance generators[${index}].executableDigest must be a SHA-256 hex digest`);
    }
  }
}

/** @param {unknown} artifacts @param {string[]} errors */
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
    if (Object.keys(artifact).some(key => !["path", "sha256", "publicSymbols"].includes(key))) {
      errors.push("unexpected provenance artifact field");
    }
    if (artifact.publicSymbols !== undefined &&
        (!Array.isArray(artifact.publicSymbols) ||
         new Set(artifact.publicSymbols).size !== artifact.publicSymbols.length ||
         artifact.publicSymbols.some((/** @type {unknown} */ sym) => typeof sym !== "string" || !sym.trim()))) {
      errors.push(`provenance artifacts[${index}].publicSymbols must be an array of unique non-empty strings`);
    }
    if (seen.has(artifact.path)) errors.push(`duplicate provenance artifact entry: ${artifact.path}`);
    seen.add(artifact.path);
  }
}

/** @param {unknown} mappings @param {string[]} errors */
function validateManifestMappings(mappings, errors) {
  if (mappings === undefined) return;
  if (!Array.isArray(mappings)) {
    errors.push("provenance nativePrimitiveMappings must be an array when present");
    return;
  }
  for (const [index, mapping] of mappings.entries()) {
    if (!mappingShape(mapping) || !isSafeRepoPath(mapping.sourcePath)) {
      errors.push(`provenance nativePrimitiveMappings[${index}] requires a complete field, owner and invariant mapping`);
    }
  }
}

/** @param {unknown} manifest */
export function validateProvenanceManifestShape(manifest) {
  if (!isPlainObject(manifest)) return ["provenance manifest must be a JSON object"];
  /** @type {string[]} */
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

/** @param {Manifest} manifest
 * @param {Context & {descriptorBytes: Uint8Array | null, requireAllTrackedSchemas: boolean}} input
 */
function verifyManifestSchemaEntries(manifest, { trackedFiles, readBytes, descriptorBytes, requireAllTrackedSchemas, report }) {
  const trackedSchemas = [...trackedFiles].filter((path) => path.endsWith(".proto")).sort();
  const manifestSchemas = manifest.schemas.map((entry) => entry.path).sort();
  if (requireAllTrackedSchemas) {
    const declared = new Set(manifestSchemas);
    for (const schema of trackedSchemas) {
      if (!declared.has(schema)) {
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
/** @param {string} path @param {string} text */
function declaredSymbols(path, text) {
  if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return new Set();
  const lang = path.split(".").at(-1) ?? "";
  const modifiers = new Set(["declare", "default", "abstract", "async", "final", "open", "static", "unsafe"]);
  const declarations = new Set(["struct", "enum", "interface", "class", "fn", "func", "fun", "function",
    "trait", "const", "object", "val", "type", "typealias", "protocol", "union", "mod"]);
  const symbols = new Set();
  const tokens = tokenize(text, lang, () => {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY, "invalid generated declaration");
  });
  for (const [i, token] of tokens.entries()) {
    if (!["pub", "export", "public", "open"].includes(token.value)) continue;
    let declaration = i + 1;
    while (modifiers.has(tokens[declaration]?.value ?? "")) declaration++;
    const name = tokens[declaration + 1]?.value;
    if (name && declarations.has(tokens[declaration]?.value ?? "")) symbols.add(name);
  }
  return symbols;
}

/** @param {Manifest} manifest @param {Context} input */
function verifyManifestArtifactsEntries(manifest, { trackedFiles, readBytes, report }) {
  /** @type {Set<string>} */
  const verifiedArtifacts = new Set();
  for (const artifact of manifest.artifacts) {
    if (!trackedFiles.has(artifact.path)) {
      report("PROVENANCE-004", `provenance artifact ${artifact.path} is not tracked`, { file: artifact.path });
      continue;
    }
    const bytes = readBytes(artifact.path);
    if (sha256Buffer(bytes) !== artifact.sha256) {
      report("PROVENANCE-004", `tracked artifact ${artifact.path} differs from verified provenance digest`, { file: artifact.path });
      continue;
    }
    if (Array.isArray(artifact.publicSymbols) && artifact.publicSymbols.length > 0) {
      let symbols;
      try {
        symbols = declaredSymbols(artifact.path, new TextDecoder("utf-8", { fatal: true }).decode(bytes));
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

/** @param {Manifest} manifest @param {Context & {isolatedRegeneration: Plan | null, expectedGenerators: Pins | null}} input */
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
        !SHA256_HEX.test(expected.executableDigest ?? "") || expected.configPath !== gen.configPath ||
        expected.configDigest !== gen.configDigest)) {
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

/** @param {unknown} value @param {Report} report @returns {value is Manifest} */
function validManifest(value, report) {
  const errors = validateProvenanceManifestShape(value);
  for (const message of errors) report("PROVENANCE-001", message);
  return errors.length === 0;
}

/** @param {string} manifestPath @param {Sources} sources @param {Report} report */
function readManifest(manifestPath, { trackedFiles, readText }, report) {
  if (!isSafeRepoPath(manifestPath) || !trackedFiles.has(manifestPath)) {
    report("PROVENANCE-001", `provenance manifest ${manifestPath} is not tracked`);
    return null;
  }
  /** @type {unknown} */
  let manifest;
  try {
    const text = readText(manifestPath);
    if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) {
      report("PROVENANCE-001", "provenance manifest exceeds the source byte limit");
      return null;
    }
    manifest = JSON.parse(text);
  } catch {
    report("PROVENANCE-001", `provenance manifest ${manifestPath} is not valid JSON`);
    return null;
  }
  return validManifest(manifest, report) ? manifest : null;
}

// Derive expectations only from tracked inputs and the job's declared output
// roots. The clean rebuild independently enumerates what was actually produced.
/** @param {Context} context @param {Pins} pins @param {Plan} plan @param {Uint8Array | null} descriptorBytes */
function deriveInventory({ trackedFiles, readBytes, report }, pins, plan, descriptorBytes) {
  try {
    const files = [...trackedFiles];
    const generators = [...pins].map(([id, pin]) => ({ id, ...pin }));
    const schemas = files.filter(path => path.endsWith(".proto"));
    const artifacts = files.filter(path => plan.outputDirectories.some(dir => path === dir || path.startsWith(dir + "/")))
      .map(path => ({ path }));
    if (!schemas.length || !artifacts.length || !generators.length ||
        generators.some(gen => !isSafeRepoPath(gen.configPath) || !trackedFiles.has(gen.configPath)) ||
        !plan.outputDirectories.every(isSafeRepoPath) || !schemas.every(isSafeRepoPath) ||
        !artifacts.every(entry => isSafeRepoPath(entry.path))) {
      report("PROVENANCE-005", "clean regeneration requires tracked schemas, configurations and output files");
      return null;
    }
    const manifest = generateProvenanceManifest({ schemas, artifacts, generators, readBytes, descriptorBytes });
    return validManifest(manifest, report) ? manifest : null;
  } catch {
    report("PROVENANCE-005", "cannot inventory tracked generation inputs and outputs");
    return null;
  }
}

/** @param {Context & {manifestPath: string, readText: Sources["readText"], expectedGenerators: Pins | null,
 * isolatedRegeneration: Plan | null, descriptorBytes: Uint8Array | null}} input */
function verificationInventory(input) {
  const { manifestPath, trackedFiles, expectedGenerators, isolatedRegeneration, descriptorBytes, report } = input;
  if (manifestPath !== "gen/provenance.json" || trackedFiles.has(manifestPath) || !requiresGeneration(trackedFiles)) {
    return readManifest(manifestPath, input, report);
  }
  if (!expectedGenerators || !isolatedRegeneration) {
    report("PROVENANCE-005", "invalid or missing trusted CI generator configuration");
    return null;
  }
  return deriveInventory(input, expectedGenerators, isolatedRegeneration, descriptorBytes);
}

/** @param {Sources & {descriptorBytes?: Uint8Array | null, expectedGenerators?: Pins | null,
 * isolatedRegeneration?: Plan | null, root?: string | null, requireAllTrackedSchemas?: boolean}} input
 */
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
  /** @type {Diagnostic[]} */
  const diagnostics = [];
  /** @type {Report} */
  const report = (rule, message, extra = {}) => {
    const entry = { rule, file: manifestPath, message, ...extra };
    diagnostics.push(entry);
    collector?.add(entry);
  };
  if (typeof requireAllTrackedSchemas !== "boolean" || (isolatedRegeneration !== null && !requireAllTrackedSchemas)) {
    report("PROVENANCE-005", "verified regeneration requires complete tracked schema coverage");
    return { verifiedArtifacts: emptyPaths(), manifest: null, diagnostics };
  }
  const manifest = verificationInventory({
    manifestPath, trackedFiles, readText, readBytes, expectedGenerators, isolatedRegeneration, descriptorBytes, report,
  });
  if (!manifest) return { verifiedArtifacts: emptyPaths(), manifest: null, diagnostics };
  verifyManifestSchemaEntries(manifest, {
    trackedFiles, readBytes, descriptorBytes, requireAllTrackedSchemas, report,
  });
  verifyGenerators(manifest, { isolatedRegeneration, expectedGenerators, readBytes, trackedFiles, report });
  const verifiedArtifacts = verifyManifestArtifactsEntries(manifest, { trackedFiles, readBytes, report });
  /** @type {Map<string, string>} */
  const extraDigests = new Map();
  /** @type {Rebuild | undefined} */
  let rebuild;
  /** @type {import("./regeneration-inventory.mjs").Receipt|undefined} */ let projection;
  if (isolatedRegeneration !== null && expectedGenerators !== null && diagnostics.length === 0) {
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
      rebuild = {
        extraInputs: extras, root, inputPaths: [...inputDigests.keys()], inputDigests, trackedFiles, expectedGenerators,
        outputDirectories: isolatedRegeneration.outputDirectories,
        commands: isolatedRegeneration.commands,
        expectedArtifacts: manifest.artifacts,
        env: isolatedRegeneration.env,
      };
      for (const msg of verifyIsolatedRegeneration(rebuild, receipt => { projection = receipt; })) {
        report("PROVENANCE-005", msg);
      }
    }
  }
  if (diagnostics.length > 0) return { verifiedArtifacts: emptyPaths(), manifest, diagnostics };
  const serialized = JSON.stringify(manifest);
  const manifestDigest = sha256String(serialized);
  // Hash agreement is useful for drift detection but cannot establish origin.
  // Keep the receipt private so a caller cannot edit the set of covered files.
  const result = { verifiedArtifacts: emptyPaths(), manifest, diagnostics, manifestDigest };
  if (isolatedRegeneration !== null) {
    result.verifiedArtifacts = new Set(verifiedArtifacts);
    receipts.set(result, {
      manifestDigest, verifiedArtifacts, manifestPath, extraDigests, projection, rebuild: structuredClone(rebuild),
      derived: trackedFiles.has(manifestPath) ? null : serialized,
      outputDirectories: [...isolatedRegeneration.outputDirectories],
      descriptorBytes: descriptorBytes === null ? null : Buffer.from(descriptorBytes),
    });
  }
  return result;
}

// Bind a successful clean rebuild to the manifest and bytes read by the source gate.
/** @type {WeakMap<object, Proof>} */
const receipts = new WeakMap();
/** @type {WeakMap<ReadonlySet<string>, import("./regeneration-inventory.mjs").Receipt>} */ const projections = new WeakMap();
/** @param {ReadonlySet<string> | undefined} inputs */
export function recheckedProjection(inputs) { return inputs && projections.get(inputs); }
/** @type {WeakMap<object, Proof>} */
const rechecked = new WeakMap();

/** @param {object | null} evidence @param {Sources} inputs */
export function recheckProvenance(evidence, inputs) {
  const proof = evidence && receipts.get(evidence);
  const manifestPath = proof?.manifestPath ?? inputs.manifestPath ?? "gen/provenance.json";
  // Recheck the original inventory, never derive new expectations from files
  // that could have changed between the rebuild and a later policy check.
  const derived = proof?.derived;
  const current = verifyProvenanceManifest({
    trackedFiles: derived ? new Set([...inputs.trackedFiles, manifestPath]) : inputs.trackedFiles,
    readText: path => derived && path === manifestPath ? derived : inputs.readText(path), readBytes: inputs.readBytes,
    collector: inputs.collector, manifestPath, descriptorBytes: proof?.descriptorBytes ?? null,
  });
  if (!proof || current.diagnostics.length) return current;

  // A custom receipt can locate its manifest, but must never take precedence
  // over a different tracked manifest selected by the release gate.
  const conflicting = inputs.manifestPath !== undefined && inputs.manifestPath !== manifestPath &&
    inputs.trackedFiles.has(inputs.manifestPath);
  const readBytes = inputs.readBytes ?? (path => Buffer.from(inputs.readText(path), "utf8"));
  let issue;
  if (conflicting || (derived && inputs.trackedFiles.has(manifestPath)) ||
      !("manifestDigest" in current) || proof.manifestDigest !== current.manifestDigest) {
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
  // A later checkout may introduce an unlisted file under a generated root
  // without changing any of the previously hashed artifacts.
  for (const path of inputs.trackedFiles) {
    if (!proof.verifiedArtifacts.has(path) && proof.outputDirectories.some(dir => path === dir || path.startsWith(dir + "/"))) {
      issue = { rule: "PROVENANCE-005", file: path, message: "output inventory changed after regeneration" };
      break;
    }
  }
  if (!issue) {
    rechecked.set(current, proof);
    return current;
  }
  inputs.collector?.add(issue);
  return { ...current, diagnostics: [issue] };
}
/** @param {object | null} evidence @param {ReturnType<typeof recheckProvenance>} current */
function currentProof(evidence, current) {
  const proof = evidence && receipts.get(evidence);
  if (proof && rechecked.get(current) === proof && current.diagnostics.length === 0) return proof;
}
/** @param {object | null} evidence @param {ReturnType<typeof recheckProvenance>} current */
export function regeneratedPaths(evidence, current) {
  const proof = currentProof(evidence, current);
  return proof ? new Set(proof.verifiedArtifacts) : emptyPaths();
}

// Reviewed inputs may establish the role of a source generator. They are
// still authored files and never acquire generated-source exclusions.
/** @param {object | null} evidence @param {ReturnType<typeof recheckProvenance>} current */
export function regenerationInputs(evidence, current) {
  const proof = currentProof(evidence, current);
  const files = proof ? verifiedInputs(proof.extraDigests, proof.rebuild) : emptyPaths();
  if (proof?.projection) projections.set(files, proof.projection);
  return files;
}
