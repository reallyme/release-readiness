// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";

/** @typedef {Readonly<Record<string, unknown>>} Metadata
 * @typedef {(path: string) => Uint8Array} ReadBytes
 * @typedef {Readonly<{schemas: readonly string[], readBytes: ReadBytes, descriptorBytes?: Uint8Array | null}>} SchemaInputs
 * @typedef {Readonly<{id: string, version: string, configPath: string, executableDigest?: string}>} Generator
 */

export const PROVENANCE_MANIFEST_SCHEMA = 1;

/** @param {Uint8Array} buffer */
export const sha256Buffer = (buffer) => createHash("sha256").update(buffer).digest("hex");
/** @param {string} text */
export const sha256String = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/** @param {SchemaInputs} input */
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

/** @param {SchemaInputs & {generators: readonly Generator[],
 * artifacts: readonly Readonly<{path: string, publicSymbols?: readonly string[]}>[],
 * nativePrimitiveMappings?: readonly Metadata[]}} input
 */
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
    .sort((a, b) => a.path === b.path ? 0 : a.path < b.path ? -1 : 1)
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
