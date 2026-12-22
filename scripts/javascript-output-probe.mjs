// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { extname } from "node:path";
import { MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";

/** @typedef {{file: string, offsets: readonly number[], pending: Map<number, Set<string>>}} Probe */

// Reserve one block of private-use characters per source site. Replacing
// the first ASCII character preserves the column width seen by formatters.
// The original spelling is recoverable without trusting generator logs.
const BASE = 0xe000;
const WIDTH = 128;
const MARK = /[\ue000-\uefff]/gu;
const CALL = "JSON.stringify";

/** @param {string} path @param {Probe} probe */
export function markQuotes(path, { offsets }) {
  if (!offsets.length || offsets.length > 32 || statSync(path).size > MAX_SOURCE_BYTES) return false;
  let text = readFileSync(path, "utf8");
  if (text.match(MARK)) return false;
  for (let i = offsets.length - 1; i >= 0; i--) {
    const start = offsets[i];
    if (start === undefined || !Number.isSafeInteger(start) || start < 0 ||
        !text.startsWith(CALL + "(", start)) return false;
    const quote = '((s)=>{if(typeof s!=="string"||!/^[A-Za-z0-9_-]{1,128}$/.test(s))throw new TypeError();' +
      "return JSON.stringify(String.fromCharCode(" + (BASE + i * WIDTH) + "+s.charCodeAt(0))+s.slice(1))})";
    text = text.slice(0, start) + quote + text.slice(start + CALL.length);
  }
  writeFileSync(path, text);
  return true;
}

/** @param {string} file @param {string} path @param {Probe} probe */
export function originalDigest(file, path, { pending, offsets }) {
  const language = extname(file).slice(1);
  if (!["ts", "swift", "kt", "rs"].includes(language) || statSync(file).size > MAX_SOURCE_BYTES) return;
  const text = readFileSync(file, "utf8");
  const marks = text.match(MARK);
  if (!marks || text.includes("\ufffd")) return;
  let invalid = false;
  const tokens = tokenize(text, language, () => { invalid = true; });
  if (invalid) return;
  let count = 0;
  const reached = new Set();
  for (const token of tokens) {
    if (token.quote !== '"' || !token.literal || !/^[\ue000-\uefff][A-Za-z0-9_-]*$/u.test(token.literal)) continue;
    const index = Math.floor((token.literal.charCodeAt(0) - BASE) / WIDTH);
    const site = offsets[index];
    if (site === undefined || !pending.get(site)?.has(path)) return;
    reached.add(site);
    count++;
  }
  // Reject markers embedded in documents, comments or larger strings.
  if (count !== marks.length) return;
  for (const site of reached) pending.get(site)?.delete(path);
  const original = text.replace(MARK, c => String.fromCharCode((c.charCodeAt(0) - BASE) % WIDTH));
  return createHash("sha256").update(original).digest("hex");
}
