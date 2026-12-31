// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash, timingSafeEqual } from "node:crypto";
import { DefaultDeserializer, serialize } from "node:v8";

/** @typedef {import("./rust-feature-pool.mjs").Receipt} Receipt
 * @typedef {import("./rust-feature-pool.mjs").Reply} Reply
 * @typedef {Record<string, unknown>} Fields
 * @typedef {{batch:number, row:number, wasm:boolean, probe:boolean,
 *   rejection:"compiler"|"visibility"|"unavailable"|"marker-limit"|"observation"}} Rejection */

const maximum = 64 * 1024 * 1024;
const checksumBytes = 32;

/** @param {unknown} value @param {string[]} keys @returns {value is Fields} */
function shape(value, keys) {
  return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

/** @param {unknown} value @param {number} max @returns {value is unknown[]} */
function dense(value, max) {
  return Array.isArray(value) && value.length <= max && Object.keys(value).length === value.length &&
    Array.from(value.keys()).every(i => Object.hasOwn(value, i));
}

/** @param {unknown} value */
function observed(value) {
  if (!dense(value, 2) || value.length !== 2) return false;
  const [row, wasm] = value;
  return typeof wasm === "boolean" && dense(row, 768) &&
    row.every(name => typeof name === "string" && name.length > 0 && name.length <= 256);
}

/** @param {unknown} site */
function location(site) {
  return typeof site === "string" && site.length <= 4096 && !site.startsWith("/") && !site.includes("//") &&
    /^(?!.*(?:^|\/)\.{1,2}(?:\/|:))[^\\:\x00-\x1f\x7f]+:(?:0|[1-9][0-9]{0,8})$/u.test(site);
}

// Preserve all candidate diagnostics, including unknown lints without a
// native identifier. The serial and isolated observers use the same filter.
/** @param {string} output */
export function activeMarkerLines(output) {
  return output.split("\n").filter(line => line.includes("unknown_lints") || line.includes("native_"));
}

/** @param {unknown} proof */
function validSites(proof) {
  if (!shape(proof, ["sites", "reason"]) || proof.reason !== null ||
      !(proof.sites instanceof Set) || proof.sites.size > 65536) return false;
  for (const site of proof.sites) if (!location(site)) return false;
  return true;
}

/** @param {unknown} value @returns {value is Receipt} */
export function receipt(value) {
  if (!shape(value, ["index", "successes", "proof", "markers", "observed"])) return false;
  const { index, successes, proof, markers, observed: pairs } = value;
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= 32 ||
      !validSites(proof) || !dense(pairs, 768) || !pairs.length || !pairs.every(observed) ||
      typeof successes !== "number" || successes < 1 || !dense(markers, 768) || markers.length !== successes) return false;
  // This exact Cloud manifest has no native/wasm provider selector.
  // A rejected configuration can never replace either successful target.
  if (successes !== pairs.length) return false;
  let bytes = 0;
  for (const text of markers) {
    if (typeof text !== "string") return false;
    bytes += Buffer.byteLength(text);
    if (bytes > 16 * 1024 * 1024) return false;
  }
  return true;
}

/** @param {unknown} value @returns {value is Reply} */
export function completeReply(value) {
  return shape(value, ["paired", "reason", "receipts"]) && value.paired === true && value.reason === null &&
    dense(value.receipts, 32) && value.receipts.length > 0 && value.receipts.every(receipt);
}

// A rejected row is never a partial receipt. Keep the diagnostic on a
// separate path, without forwarding compiler text, filenames or stderr.
/** @param {unknown} value @returns {value is Rejection} */
export function rejection(value) {
  if (!shape(value, ["batch", "row", "wasm", "probe", "rejection"])) return false;
  const { batch, row, wasm, probe, rejection } = value;
  return typeof batch === "number" && Number.isSafeInteger(batch) && batch >= 0 && batch < 32 &&
    typeof row === "number" && Number.isSafeInteger(row) && row >= 0 && row < 384 &&
    typeof wasm === "boolean" && typeof probe === "boolean" && typeof rejection === "string" &&
    ["compiler", "visibility", "unavailable", "marker-limit", "observation"].includes(rejection);
}

// The anonymous pipe establishes origin. The frame rejects truncation,
// trailing data and partial replies before decoding any evidence.
/** @param {Reply | Rejection} reply */
export function encode(reply) {
  const payload = serialize(reply);
  if (payload.length > maximum) return;
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(payload.length);
  return Buffer.concat([prefix, createHash("sha256").update(payload).digest(), payload]);
}

/** @param {Buffer} data */
export function readFrame(data) {
  const start = 4 + checksumBytes;
  if (data.length <= start || data.length > maximum + start || data.readUInt32BE() !== data.length - start) return;
  const payload = data.subarray(start);
  if (!timingSafeEqual(createHash("sha256").update(payload).digest(), data.subarray(4, start))) return;
  try {
    const decoder = new DefaultDeserializer(payload);
    if (!decoder.readHeader()) return;
    /** @type {unknown} */
    const reply = decoder.readValue();
    // readValue accepts streams of multiple values. A receipt is precisely
    // one value, even when the outer frame length and digest are valid.
    const cursor = decoder.readRawBytes(0);
    if (cursor.byteOffset === payload.byteOffset + payload.length && (completeReply(reply) || rejection(reply))) return reply;
  } catch {
    return;
  }
}

/** @param {Buffer} data */
export function decode(data) {
  const value = readFrame(data);
  if (completeReply(value)) return value;
}
