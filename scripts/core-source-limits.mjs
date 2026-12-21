// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

// All source gates count physical lines, including non-LF line endings.
/** @param {string} text */
export function lineCount(text) {
  if (!text) return 0;
  const breaks = text.match(/\r\n|[\n\r\u2028\u2029]/gu)?.length ?? 0;
  return /[\n\r\u2028\u2029]$/u.test(text) ? breaks : breaks + 1;
}

/** @param {readonly string[]} prefixes @param {readonly string[]} sources
 * @param {() => ReadonlySet<string>} generatedPaths
 * @param {(path:string, prefix:string) => boolean} inside
 * @param {(message:string) => void} fail
 */
export function verifySourceExclusions(prefixes, sources, generatedPaths, inside, fail) {
  if (!prefixes.length) return;
  const verified = generatedPaths();
  for (const prefix of prefixes) {
    const matches = sources.filter(path => inside(path, prefix));
    if (!matches.length) fail(`generated source prefix ${prefix} does not match a tracked source file`);
    const unverified = matches.find(path => !verified.has(path));
    if (unverified) fail(`[PROVENANCE-005] source exclusion requires verified regeneration for ${unverified}`);
  }
}

export const MAX_FACADE_LINES = 100;
const MAX_PRODUCTION_SOURCE_LINES = 500;
const MAX_SEPARATE_TEST_SOURCE_LINES = 800;

export { MAX_PRODUCTION_SOURCE_LINES, MAX_SEPARATE_TEST_SOURCE_LINES };
