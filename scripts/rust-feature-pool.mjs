// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { statfsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { availableParallelism, totalmem, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { serialize } from "node:v8";
import { readFrame, rejection, receipt } from "./rust-feature-receipts.mjs";
import { isSafeRepoPath } from "./regeneration-inventory.mjs";
import { reviewedSdkConfig, trackedLockDigest } from "./rust-cargo-siblings.mjs";
import { consume, schedule } from "./rust-feature-batches.mjs";

/** @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {import("./rust-feature-batches.mjs").Schedule} Schedule
 * @typedef {import("./rust-feature-batches.mjs").Run} Run
 * @typedef {import("./rust-feature-batches.mjs").Evidence} Evidence
 * @typedef {ReadonlyMap<string, string>} Files
 * @typedef {(files: Files, text: string) => void} Observer
 * @typedef {{ready:() => boolean, execute:(plan: Schedule, run: Run) => Evidence}} Lane
 * @typedef {{root: string, manifest: string, files: Files, referenced: Set<string>, flags: string[], wasm: boolean}} Request
 * @typedef {Request & {sources: Sources, definitions: Record<string, unknown>, authorized: boolean,
 *   observe?:Observer, lane?:Lane, run: Run}} Context
 * @typedef {{index: number, successes: number, observed: [string[], boolean][], proof: Evidence, markers: string[]}} Receipt
 * @typedef {{receipts: Receipt[], reason: string|null, paired?:boolean}} Reply
 * @typedef {{indices: number[], planDigest: string, until: bigint, request: Request, inputs: Map<string, Uint8Array>,
 * generated?:ReadonlySet<string>, generatorInputs?:ReadonlySet<string>}} Work
 * @typedef {{lanes: number[][], work: Omit<Work, "indices">}} Supervision */

const GiB = 1024 ** 3;
const reserve = 8 * GiB;
const perLane = 16 * GiB;
const maxLanes = 7;

/** @param {string} reason */
const failure = reason => ({ sites: null, reason });
const incomplete = () => failure("incomplete parallel feature evidence");

/** @param {Schedule} plan */
export function planDigest(plan) {
  return createHash("sha256").update(JSON.stringify(plan.jobs)).digest("hex");
}

/** @param {number} cpus @param {number} disk @param {number} memory @param {number} groups */
export function laneLimit(cpus, disk, memory, groups) {
  const width = Math.min(maxLanes, groups, cpus - 1, Math.floor((disk - reserve) / perLane), Math.floor((memory - 4 * GiB) / (6 * GiB)));
  return Number.isSafeInteger(width) && width > 1 ? width : 1;
}

function availableDisk() {
  const fs = statfsSync(tmpdir());
  return fs.bavail * fs.bsize;
}

// Use the requested dependency features as a scheduling hint only. Cargo
// still resolves every row. Never split a probe group or increase the
// largest lane by trading cheap configurations for expensive ones.
/** @param {string[][][]} jobs @param {Record<string, unknown>} definitions @param {number} width */
export function allocate(jobs, definitions, width) {
  /** @type {number[][]} */
  const lanes = Array.from({ length: width }, () => []);
  jobs.forEach((_, i) => lanes[i % width]?.push(i));
  const signatures = jobs.map(rows => new Set(rows.map(row => {
    const edges = new Set();
    for (const feature of row) {
      const items = definitions[feature];
      if (Array.isArray(items)) for (const item of items) if (!Object.hasOwn(definitions, item)) edges.add(item);
    }
    return JSON.stringify([...edges].sort());
  })));
  /** @param {number[]} list */
  const count = list => list.reduce((n, i) => n + (jobs[i]?.length ?? 0), 0);
  /** @param {number[]} list */
  const cost = list => new Set(list.flatMap(i => [...(signatures[i] ?? [])])).size;
  const cap = Math.max(...lanes.map(count));
  /** @param {number[]} a @param {number[]} b */
  function trade(a, b) {
    const before = cost(a) + cost(b);
    let best = 0, change;
    for (const [m, one] of a.entries()) for (const [n, two] of b.entries()) {
      const x = a.with(m, two), y = b.with(n, one);
      if (count(x) > cap || count(y) > cap) continue;
      const gain = before - cost(x) - cost(y);
      if (gain > best) { best = gain; change = { gain, x, y }; }
    }
    return change;
  }
  for (let pass = 0; pass < jobs.length; pass++) {
    let change;
    for (const [i, a] of lanes.entries()) for (const [j, b] of lanes.entries()) {
      if (j <= i) continue;
      const next = trade(a, b);
      if (next && next.gain > (change?.gain ?? 0)) change = { ...next, i, j };
    }
    if (!change) break;
    lanes[change.i] = change.x;
    lanes[change.j] = change.y;
  }
  return lanes;
}

// Never accept persisted observations. Only the newly launched checker supervisor
// writes to the anonymous pipe, and the guardian confirms its exit.
/** @param {Schedule} plan @param {Receipt[]} receipts @param {Observer} observe @param {Files} files */
export function aggregate(plan, receipts, observe, files) {
  if (!Array.isArray(receipts) || receipts.length !== plan.jobs.length) return incomplete();
  const sizes = new Map([...files].map(([path, source]) => [path, Buffer.byteLength(source)]));
  /** @type {Map<number, Receipt>} */
  const ordered = new Map();
  for (const item of receipts) {
    if (!receipt(item) || !item.proof.sites) return incomplete();
    const rows = plan.jobs[item.index];
    if (!rows || ordered.has(item.index) || item.observed.length !== rows.length * 2) return incomplete();
    for (const site of item.proof.sites) {
      const split = site.lastIndexOf(":");
      const size = sizes.get(site.slice(0, split));
      if (!size || Number(site.slice(split + 1)) >= size) return incomplete();
    }
    ordered.set(item.index, item);
  }
  let index = 0;
  const result = consume(plan, (_, batch) => {
    const item = ordered.get(index++);
    if (!item) return incomplete();
    for (const [row, target] of item.observed) batch.observe(row, target);
    return item.proof;
  });
  if (!result.sites) return result;
  for (const batch of plan.jobs.keys()) {
    const item = ordered.get(batch);
    if (!item) return incomplete();
    for (const text of item.markers) observe(files, text);
  }
  return performance.now() < plan.deadline ? { ...result, paired: true } : incomplete();
}

/** @param {Sources} sources @param {Files} files */
function snapshot(sources, files) {
  if (!sources.readBytes) return;
  let overlayBytes = 0;
  for (const [path, text] of files) {
    if (!isSafeRepoPath(path) || !sources.trackedFiles.has(path)) return;
    overlayBytes += Buffer.byteLength(path) + Buffer.byteLength(text);
    if (overlayBytes > 64 * 1024 * 1024) return;
  }
  /** @type {Map<string, Uint8Array<ArrayBuffer>>} */
  const inputs = new Map();
  let size = 0;
  for (const path of sources.trackedFiles) {
    if (!isSafeRepoPath(path) || inputs.size >= 16_384) return;
    const bytes = sources.readBytes(path);
    size += bytes.byteLength + Buffer.byteLength(path);
    if (size > 64 * 1024 * 1024) return;
    // Avoid cloning the entire backing slab of small, pooled Buffers.
    inputs.set(path, new Uint8Array(bytes));
  }
  return inputs;
}

/** @param {Context} context */
export function dispatchPartitions(context) {
  const { sources, manifest, definitions, authorized, run, lane, observe } = context;
  const digest = createHash("sha256").update(sources.readText(manifest)).digest("hex");
  const plan = schedule(manifest, digest, definitions, authorized);
  if (!plan) return failure("distinct feature configurations exceed the verification budget");
  if (lane) return lane.execute(plan, run);
  // Only the standalone root-lock plan with a reviewed private host has
  // been exercised with isolated Cargo targets. Keep other profiles serial.
  if (manifest !== "crates/application/Cargo.toml" || !observe || !sources.readBytes ||
      !sources.trackedFiles.has("conformance/sd-jwt-wallet/Cargo.lock")) return consume(plan, run);
  const input = process.env.RELEASE_READINESS_CI_CARGO_SIBLINGS;
  if (!input || process.platform === "win32") return consume(plan, run);
  /** @type {unknown} */
  const graph = JSON.parse(input);
  if (!graph || typeof graph !== "object" || !("consumer" in graph) || graph.consumer !== "cloud" ||
      !("repositories" in graph) || !graph.repositories || typeof graph.repositories !== "object" ||
      !Object.hasOwn(graph.repositories, "servers")) return consume(plan, run);
  if (!reviewedSdkConfig(graph, process.env, trackedLockDigest(sources))) return incomplete();
  const disk = availableDisk();
  const memory = Math.min(totalmem(), process.availableMemory());
  const width = laneLimit(availableParallelism(), disk, memory, plan.jobs.length);
  if (width === 1) return consume(plan, run);
  const inputs = snapshot(sources, context.files);
  if (!inputs) return failure("invalid feature snapshot or staging limit");
  return parallel(plan, context, inputs, width, disk, observe);
}

/** @param {Schedule} plan @param {Context} context @param {Map<string, Uint8Array<ArrayBuffer>>} inputs
 * @param {number} width @param {number} disk @param {Observer} observe */
function parallel(plan, context, inputs, width, disk, observe) {
  const { sources, manifest, definitions, root, files, referenced, flags, wasm } = context;
  const lanes = allocate(plan.jobs, definitions, width);
  const remaining = Math.floor(plan.deadline - performance.now());
  if (remaining <= 0) return incomplete();
  // hrtime has a common monotonic origin across the forked processes.
  const until = process.hrtime.bigint() + BigInt(remaining) * 1_000_000n;
  const work = { request: { root, files, referenced, flags, wasm, manifest }, inputs,
    planDigest: planDigest(plan), until, generated: sources.generated, generatorInputs: sources.generatorInputs };
  // The guardian creates a single isolated session. Its direct child is
  // the supervisor, which exclusively owns the private IPC to each lane.
  const input = serialize({ lanes, work });
  if (input.length > 144 * 1024 * 1024) return incomplete();
  const guard = fileURLToPath(new URL("./rust-feature-guardian.py", import.meta.url));
  const minimum = Math.max(reserve, disk - width * perLane);
  const result = spawnSync("python3", [
    "-I", "-B", "-S", guard, process.execPath, String(process.pid),
    String(Math.floor(plan.deadline - performance.now())), String(minimum),
  ], { input, maxBuffer: 96 * 1024 * 1024, env: compilerEnvironment() });
  if (result.status === 73) return failure("compiler storage budget exhausted");
  if (result.error || result.signal || result.status !== 0 || performance.now() >= plan.deadline) return incomplete();
  const reply = readFrame(result.stdout);
  if (rejection(reply)) return rejectedRow(plan, reply);
  if (!reply) return incomplete();
  return aggregate(plan, reply.receipts, observe, files);
}

// Use the parent schedule for the coordinates. No raw source or child
// diagnostic may become part of a public verification error.
/** @param {Schedule} plan @param {import("./rust-feature-receipts.mjs").Rejection} issue */
export function rejectedRow(plan, issue) {
  if (!rejection(issue) || !plan.jobs[issue.batch]?.[issue.row]) return incomplete();
  const stage = issue.probe ? "visibility probe" : "build";
  const target = issue.wasm ? "Wasm" : "native";
  return failure("feature batch " + (issue.batch + 1) + ", row " + (issue.row + 1) +
    ", " + target + " " + stage + " failed (" + issue.rejection + ")");
}

// In particular, do not pass inherited JavaScript loaders, local compiler
// wrappers or consumer credentials through the supervisor's private IPC.
export function compilerEnvironment() {
  const { PATH, HOME, TMPDIR, CARGO_HOME, RUSTUP_HOME, RUSTUP_TOOLCHAIN,
    RELEASE_READINESS_CI_CARGO_SIBLINGS, RELEASE_READINESS_CI_CARGO_LOCKS } = process.env;
  return { PATH, HOME, TMPDIR, CARGO_HOME, RUSTUP_HOME, RUSTUP_TOOLCHAIN,
    RELEASE_READINESS_CI_CARGO_SIBLINGS, RELEASE_READINESS_CI_CARGO_LOCKS, LC_ALL: "C",
    CARGO_BUILD_JOBS: "1", CARGO_NET_OFFLINE: "true", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_ALLOW_PROTOCOL: "file" };
}
