// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { isSafeRepoPath } from "./regeneration-inventory.mjs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cargoManifestReader } from "./cargo-manifests.mjs";
import { cargoVisibility } from "./rust-cargo-visibility.mjs";
import { verifyConfigurations } from "./rust-visibility.mjs";
import { consume } from "./rust-feature-batches.mjs";
import { activeMarkerLines, encode, completeReply, rejection } from "./rust-feature-receipts.mjs";
import { planDigest } from "./rust-feature-pool.mjs";

/** @typedef {import("./rust-feature-pool.mjs").Work} Work
 * @typedef {import("./rust-feature-pool.mjs").Reply} Reply
 * @typedef {import("./rust-feature-pool.mjs").Lane} Lane
 * @typedef {import("./rust-feature-pool.mjs").Observer} Observer */

class FeatureLaneError extends Error {
  /** @param {"missing-input"|"marker-limit"|"invalid-overlay"} code */
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const invalid = () => ({ sites: null, reason: "incomplete feature partition" });

/** @param {Work} work @returns {Reply | import("./rust-feature-receipts.mjs").Rejection} */
function execute(work) {
  const { request, inputs, indices, until } = work;
  const deadline = performance.now() + Number((until - process.hrtime.bigint()) / 1_000_000n);
  const trackedFiles = new Set(inputs.keys());
  /** @param {string} file */
  const readBytes = file => {
    const bytes = inputs.get(file);
    if (!bytes) throw new FeatureLaneError("missing-input");
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  };
  /** @param {string} file */
  const readText = file => readBytes(file).toString("utf8");
  const sources = { readText, readBytes, trackedFiles, generated: work.generated, generatorInputs: work.generatorInputs,
    cargo: cargoManifestReader(trackedFiles, readText) };
  /** @type {Reply["receipts"]} */
  const receipts = [];
  /** @type {string[]} */
  let markers = [];
  /** @type {import("./rust-feature-receipts.mjs").Rejection | undefined} */
  let current;
  let batchNumber = -1;
  let markerBytes = 0;
  let successes = 0;
  /** @type {Observer} */
  const observe = (_, text) => {
    const relevant = activeMarkerLines(text).join("\n");
    markerBytes += Buffer.byteLength(relevant);
    if (markerBytes > 16 * 1024 * 1024) {
      if (current) current.rejection = "marker-limit";
      throw new FeatureLaneError("marker-limit");
    }
    markers.push(relevant);
  };
  /** @type {Lane} */
  const lane = {
    ready: () => performance.now() < deadline,
    execute(plan, run) {
      if (!lane.ready() || planDigest(plan) !== work.planDigest || !indices.length) return invalid();
      const jobs = [];
      for (const index of indices) {
        const rows = plan.jobs[index];
        if (!rows) return invalid();
        jobs.push(rows);
      }
      const count = jobs.reduce((sum, rows) => sum + rows.length, 0);
      let cursor = 0;
      return consume({ jobs, deadline, count }, (rows, batch) => {
        const index = indices[cursor++];
        if (index === undefined || !lane.ready()) return invalid();
        /** @type {[string[], boolean][]} */
        const observed = [];
        markers = [];
        successes = 0;
        batchNumber = index;
        current = undefined;
        const proof = run(rows, { deadline, observe(row, target) {
          batch.observe(row, target);
          observed.push([row, target]);
        } });
        receipts.push({ index, successes, observed, proof, markers });
        return proof;
      });
    },
  };
  // Each lane starts with its own authenticated source tree, dependency
  // resolution and empty target. Probe edits stay local to that lane.
  const cargo = cargoVisibility(sources, (dir, files, matrix, compile, failure, wasmManifest, tree) => {
    for (const [path, text] of files) {
      if (!isSafeRepoPath(path) || !inputs.has(path)) throw new FeatureLaneError("invalid-overlay");
      if (readText(path) !== text) writeFileSync(join(dir, path), text);
    }
    return verifyConfigurations(dir, files, matrix, (row, probe, target) => {
      // Progress is never evidence. The supervisor still requires an
      // exact terminal receipt and a successful exit from this lane.
      if (!process.connected || !process.send) return null;
      process.send("compiling", (/** @type {Error|null} */ error) => {
        if (error) process.exit(1);
      });
      const position = matrix?.indexOf(row) ?? -1;
      current = { batch: batchNumber, row: position, wasm: target, probe, rejection: "unavailable" };
      const result = compile(row, probe, target);
      if (result) current.rejection = probe ? "visibility" : result.status === 0 ? "observation" : "compiler";
      if (!probe && result?.status === 0) successes++;
      return result;
    }, failure, { observe }, { sources, wasmManifest, tree });
  }, () => request.flags, undefined, lane);
  try {
    const result = cargo.inspect(request.root, request.files, request.manifest, request.referenced, request.wasm);
    if (!result.sites && rejection(current)) return current;
    return { receipts, reason: result.reason, paired: result.paired };
  } finally {
    cargo.close();
  }
}

// Only the private IPC channel from the supervisor supplies work. A
// successful exit alone cannot convey any compiler evidence.
if (process.send) {
  const startup = setTimeout(() => process.exit(1), 30_000);
  process.once("message", (/** @type {Work} */ work) => {
    clearTimeout(startup);
    const reply = execute(work);
    const response = (rejection(reply) || completeReply(reply)) && encode(reply);
    if (!response || !process.connected || !process.send) process.exit(1);
    process.send(response, (/** @type {Error|null} */ error) => {
      if (error) process.exitCode = 1;
      if (process.connected) process.disconnect?.();
    });
  });
}
