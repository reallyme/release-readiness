// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { scrubCommentsForAssertion } from "./core-scrub.mjs";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const SAFE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0]+$/u;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_.:/-]*$/u;
const ALLOWED_TOP_KEYS = Object.freeze(new Set([
  "schema", "schemaDescriptorDigest", "schemas", "generators", "artifacts", "nativePrimitiveMappings",
]));

export const PROVENANCE_MANIFEST_SCHEMA = 1;

const sha256Buffer = (buffer) => createHash("sha256").update(buffer).digest("hex");
const sha256String = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isSafeRepoPath = (value) => typeof value === "string" && value.length > 0 && SAFE_PATH.test(value);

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
  for (const [index, gen] of generators.entries()) {
    const valid = isPlainObject(gen) && typeof gen.id === "string" && IDENTIFIER.test(gen.id) &&
      typeof gen.version === "string" && gen.version.length > 0 &&
      isSafeRepoPath(gen.configPath) && typeof gen.configDigest === "string" && SHA256_HEX.test(gen.configDigest);
    if (!valid) {
      errors.push(`provenance generators[${index}] requires id, version, configPath, and configDigest`);
      continue;
    }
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

function collectDirectoryFiles(rootDir, currentDir = rootDir, result = new Map()) {
  for (const entry of readdirSync(currentDir).sort()) {
    const abs = resolve(currentDir, entry);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) {
      throw new PolicyError(
        POLICY_ERROR_CODES.ISOLATED_REGENERATION_UNSAFE,
        `isolated regeneration produced a symlink at ${relative(rootDir, abs)}`,
      );
    }
    if (stat.isDirectory()) collectDirectoryFiles(rootDir, abs, result);
    else if (stat.isFile()) result.set(relative(rootDir, abs).replaceAll("\\", "/"), sha256Buffer(readFileSync(abs)));
  }
  return result;
}

function stageIsolatedInputs(root, scratch, inputPaths, failures) {
  for (const relPath of inputPaths) {
    if (!isSafeRepoPath(relPath)) {
      failures.push(`unsafe input path for isolated regeneration: ${relPath}`);
      continue;
    }
    const src = resolve(root, relPath);
    if (lstatSync(src).isSymbolicLink()) {
      failures.push(`isolated regeneration input must not be a symlink: ${relPath}`);
      continue;
    }
    const dst = resolve(scratch, relPath);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst, { recursive: false, dereference: false });
  }
}

function runIsolatedCommands(scratch, commands, env, failures) {
  if (!Array.isArray(commands) || commands.length === 0) {
    failures.push("isolated regeneration requires at least one command tuple");
    return false;
  }
  for (const tuple of commands) {
    if (!Array.isArray(tuple) || tuple.length < 2 || tuple.length > 3 ||
        typeof tuple[0] !== "string" || !Array.isArray(tuple[1])) {
      failures.push("isolated regeneration command must be [command, args, options?]");
      return false;
    }
    const [command, args, options = {}] = tuple;
    const cwd = options.cwd !== undefined ? resolve(scratch, options.cwd) : scratch;
    const relCwd = relative(scratch, cwd);
    if (relCwd.startsWith("..") || isAbsolute(relCwd)) {
      failures.push(`isolated regeneration command cwd escapes sandbox: ${options.cwd}`);
      return false;
    }
    const result = spawnSync(command, args, {
      cwd,
      encoding: "utf8",
      env: { ...env, ...(options.env ?? {}), REALLYME_PROVENANCE_ISOLATED: "1" },
      timeout: options.timeoutMs ?? 120_000,
    });
    if (result.error || result.status !== 0) {
      failures.push(
        `isolated regeneration command failed: ${[command, ...args].join(" ")} (${result.error?.message ?? `exit ${result.status}`})`,
      );
      return false;
    }
  }
  return true;
}

export function verifyIsolatedRegeneration({
  root,
  inputPaths,
  outputDirectories,
  commands,
  expectedArtifacts,
  env = process.env,
}) {
  const failures = [];
  if (!Array.isArray(outputDirectories) || outputDirectories.length === 0 ||
      outputDirectories.some((dir) => !isSafeRepoPath(dir))) {
    return ["isolated regeneration requires non-empty repository-relative outputDirectories"];
  }
  const scratch = mkdtempSync(join(tmpdir(), "reallyme-provenance-"));
  try {
    stageIsolatedInputs(root, scratch, inputPaths, failures);
    if (failures.length > 0 || !runIsolatedCommands(scratch, commands, env, failures)) return failures;
    const produced = new Map();
    for (const outputDir of outputDirectories) {
      const absOut = resolve(scratch, outputDir);
      let stat;
      try {
        stat = lstatSync(absOut);
      } catch {
        failures.push(`isolated regeneration did not create output directory ${outputDir}`);
        continue;
      }
      if (!stat.isDirectory()) {
        failures.push(`isolated regeneration output ${outputDir} is not a directory`);
        continue;
      }
      for (const [rel, digest] of collectDirectoryFiles(absOut)) {
        produced.set(posix.join(outputDir, rel), digest);
      }
    }
    const expectedMap = new Map(expectedArtifacts.map((entry) => [entry.path, entry.sha256]));
    for (const [path, expectedDigest] of expectedMap) {
      const actualDigest = produced.get(path);
      if (actualDigest === undefined) failures.push(`isolated regeneration omitted tracked artifact ${path}`);
      else if (actualDigest !== expectedDigest) failures.push(`isolated regeneration produced different bytes for ${path}`);
    }
    for (const path of produced.keys()) {
      if (!expectedMap.has(path)) failures.push(`isolated regeneration produced untracked artifact ${path}`);
    }
  } catch (error) {
    failures.push(error instanceof PolicyError ? error.message : "isolated regeneration failed unexpectedly");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return failures;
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
  return manifestSchemas;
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
      const scrubbed = scrubCommentsForAssertion(artifact.path, readText(artifact.path));
      for (const sym of artifact.publicSymbols) {
        if (!scrubbed.includes(sym)) {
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
  const manifestSchemas = verifyManifestSchemaEntries(manifest, {
    trackedFiles, readBytes, descriptorBytes, requireAllTrackedSchemas, report,
  });
  for (const gen of manifest.generators) {
    if (!trackedFiles.has(gen.configPath)) {
      report("PROVENANCE-003", `provenance generator config ${gen.configPath} is not tracked`, { file: gen.configPath });
      continue;
    }
    if (sha256Buffer(readBytes(gen.configPath)) !== gen.configDigest) {
      report("PROVENANCE-003", `provenance generator config digest mismatch for ${gen.configPath}`, { file: gen.configPath });
    }
    const expected = expectedGenerators instanceof Map ? expectedGenerators.get(gen.id) : undefined;
    if (expected?.version !== undefined && expected.version !== gen.version) {
      report("PROVENANCE-003", `generator ${gen.id} version ${gen.version} does not match expected ${expected.version}`);
    }
    if (expected?.executableDigest !== undefined && expected.executableDigest !== gen.executableDigest) {
      report("PROVENANCE-003", `generator ${gen.id} executableDigest does not match pinned binary digest`);
    }
  }
  const verifiedArtifacts = verifyManifestArtifactsEntries(manifest, { trackedFiles, readText, readBytes, report });
  if (isolatedRegeneration !== null && diagnostics.length === 0) {
    if (typeof root !== "string" || root.length === 0) {
      report("PROVENANCE-005", "isolated regeneration requires repository root");
    } else {
      const inputPaths = [...new Set([
        ...manifestSchemas,
        ...manifest.generators.map((gen) => gen.configPath),
        ...(isolatedRegeneration.extraInputs ?? []),
      ])];
      for (const msg of verifyIsolatedRegeneration({
        root, inputPaths,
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
  return { verifiedArtifacts, manifest, diagnostics, manifestDigest: sha256String(JSON.stringify(manifest)) };
}
