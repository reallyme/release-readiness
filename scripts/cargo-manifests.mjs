// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { posix } from "node:path";

/** @typedef {Readonly<Record<string, unknown>>} Metadata
 * @typedef {(path: string) => string} ReadText
 */

const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
export const CARGO_TOML_ARGUMENTS = Object.freeze([
  "-I", "-c", "import json,sys,tomllib; json.dump([tomllib.loads(text) for text in json.load(sys.stdin)], sys.stdout, default=str)",
]);

// Isolated mode prevents a checked repository from replacing the standard
// TOML parser. A parse or size failure cannot confer any policy exemption.
/** @param {ReadonlyArray<string>} texts @returns {ReadonlyArray<Metadata> | undefined} */
export function parseCargoDocuments(texts) {
  let bytes = 0;
  for (const text of texts) {
    if (typeof text !== "string") return undefined;
    bytes += Buffer.byteLength(text);
    if (bytes > MAX_MANIFEST_BYTES) return undefined;
  }
  const result = spawnSync("python3", CARGO_TOML_ARGUMENTS, {
    input: JSON.stringify(texts), encoding: "utf8", timeout: 10_000, maxBuffer: MAX_MANIFEST_BYTES,
  });
  if (result.error || result.status !== 0) return undefined;
  try {
    /** @type {unknown} */
    const data = JSON.parse(result.stdout);
    if (!Array.isArray(data) || data.length !== texts.length ||
        !data.every(entry => entry !== null && typeof entry === "object" && !Array.isArray(entry))) return undefined;
    return data;
  } catch {
    return undefined;
  }
}

// Read only tracked manifests, without fetching dependencies or running a
// consumer build. A crate name or matching filename alone is not provenance.
/** @param {ReadonlySet<string>} files @param {ReadText} readText
 * @returns {ReadonlyMap<string, Metadata>}
 */
function cargoManifests(files, readText) {
  const paths = [...files].filter((path) => /(?:^|\/)Cargo\.toml$/u.test(path));
  /** @type {Map<string, Metadata>} */
  const manifests = new Map();
  if (!paths.length) return manifests;
  const data = parseCargoDocuments(paths.map(path => readText(path)));
  if (!data) return manifests;
  for (const [index, entry] of data.entries()) {
    const path = paths[index];
    if (path === undefined) return new Map();
    manifests.set(posix.dirname(path), entry);
  }
  return manifests;
}

// A single parse serves both the dependency resolver and executable examples.
/** @param {ReadonlySet<string>} files @param {ReadText} readText */
export function cargoManifestReader(files, readText) {
  /** @type {ReadonlyMap<string, Metadata> | undefined} */
  let cached;
  return () => cached ??= cargoManifests(files, readText);
}
