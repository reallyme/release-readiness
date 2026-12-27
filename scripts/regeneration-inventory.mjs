// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

/** @typedef {Readonly<Record<string,string>>} Digests
 * @typedef {Readonly<{inputs: Digests, outputs: Digests, fragments: Digests}>} Receipt
 * @typedef {Readonly<{path: string, sha256: string}>} Artifact
 */

const prefix = "fragment-output/";

// Marker-only fragments exist exclusively inside the isolated build. They
// cannot become checked-in generated files or authorize an entire host.
/** @param {unknown} value @returns {value is Digests} */
export function fragmentPins(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rows = Object.entries(value);
  return rows.length > 0 && rows.length <= 512 && rows.every(([file, hash]) =>
    isSafeRepoPath(file) && !file.startsWith(prefix) && typeof hash === "string" && /^[a-f0-9]{64}$/u.test(hash));
}

/** @param {Digests | undefined} pins @param {Map<string,string>} produced
 * @param {ReadonlySet<string>} tracked @param {readonly string[]} directories
 * @param {ReadonlyMap<string,string>} inputs @param {string[]} failures
 */
export function collectFragments(pins, produced, tracked, directories, inputs, failures) {
  if (!pins) return;
  /** @type {Record<string,string>} */
  const fragments = Object.create(null);
  const inside = (/** @type {string} */ path) => directories.some(dir => dir === path || path.startsWith(dir + "/"));
  for (const [host, expected] of Object.entries(pins)) {
    const path = prefix + host;
    const hash = produced.get(path);
    if (!tracked.has(host) || tracked.has(path) || inputs.has(host) || inside(host) || inside(path) ||
        hash !== expected) {
      failures.push("missing, conflicting or changed isolated fragment for " + host);
      continue;
    }
    fragments[host] = hash;
    produced.delete(path);
  }
  return Object.freeze(fragments);
}

/** @param {ReadonlyMap<string,string>} inputs @param {ReadonlyMap<string,string>} produced @param {Digests} fragments */
export function capture(inputs, produced, fragments) {
  return Object.freeze({
    inputs: Object.freeze(Object.fromEntries(inputs)),
    outputs: Object.freeze(Object.fromEntries(produced)),
    fragments,
  });
}

/** @param {unknown} path
 * @returns {path is string}
 */
export function isSafeRepoPath(path) {
  return typeof path === "string" && !/[\\:\x00-\x1f\x7f]/u.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== "..");
}

/** @param {ReadonlyArray<string>} inputPaths @param {ReadonlyArray<string>} outputDirectories
 * @param {ReadonlyArray<Artifact>} expectedArtifacts @param {ReadonlySet<string>} trackedFiles
 * @param {ReadonlyMap<string, string>} inputDigests
 */
export function invalidInventory(inputPaths, outputDirectories, expectedArtifacts, trackedFiles, inputDigests) {
  if (!Array.isArray(outputDirectories) || outputDirectories.length === 0 ||
      outputDirectories.some((dir) => !isSafeRepoPath(dir))) {
    return "isolated regeneration requires non-empty repository-relative outputDirectories";
  }
  /** @param {string} path */
  const insideOutput = path => outputDirectories.some(dir => path === dir || path.startsWith(dir + "/"));
  if (!Array.isArray(inputPaths) || !inputPaths.length ||
      inputPaths.some(path => !isSafeRepoPath(path) || !trackedFiles.has(path) || insideOutput(path))) {
    return "regeneration inputs must be tracked and outside all output directories";
  }
  if (!Array.isArray(expectedArtifacts) || expectedArtifacts.some(entry =>
    !entry || typeof entry !== "object" || Array.isArray(entry) || !isSafeRepoPath(entry.path) || typeof entry.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(entry.sha256))) return "invalid generated artifact inventory";
  const declared = new Set(expectedArtifacts.map(entry => entry.path));
  if (!declared.size || declared.size !== expectedArtifacts.length ||
      [...declared].some(path => !isSafeRepoPath(path) || !trackedFiles.has(path) || !insideOutput(path))) {
    return "regeneration requires unique tracked artifacts inside output directories";
  }
  for (const path of trackedFiles) {
    if (insideOutput(path) && !declared.has(path)) return "tracked output is missing from the manifest";
  }
  if (!(inputDigests instanceof Map) || [...inputDigests.keys()].some(path => !inputPaths.includes(path))) {
    return "regeneration digest supplied for an undeclared input";
  }
  return null;
}
