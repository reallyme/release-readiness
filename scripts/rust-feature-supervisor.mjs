// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { fork } from "node:child_process";
import { readFileSync, writeSync } from "node:fs";
import { deserialize } from "node:v8";
import { completeReply, encode, readFrame, rejection } from "./rust-feature-receipts.mjs";

/** @typedef {import("./rust-feature-pool.mjs").Supervision} Supervision
 * @typedef {import("./rust-feature-pool.mjs").Reply} Reply */

/** @param {unknown} reply @param {number[]} assigned */
export function complete(reply, assigned) {
  return completeReply(reply) && reply.receipts.length === assigned.length &&
    reply.receipts.every((entry, i) => entry?.index === assigned[i]);
}

/** @param {Supervision} data @param {number} heartbeat */
function supervise({ lanes, work }, heartbeat) {
  /** @type {Set<NodeJS.Timeout>} */
  const starts = new Set();
  /** @type {Reply["receipts"]} */
  const receipts = [];
  let waiting = lanes.length;
  let received = 0;
  let finished = false;

  // This event loop remains responsive while every lane may be inside
  // synchronous Cargo calls. Publish only after all exited successfully.
  const pulse = setInterval(() => {
    if (process.hrtime.bigint() >= work.until || process.availableMemory() < 1024 ** 3) fail();
    else writeSync(heartbeat, ".");
  }, 100);

  /** @param {Reply | import("./rust-feature-receipts.mjs").Rejection} reply */
  function finish(reply) {
    if (finished) return;
    finished = true;
    clearInterval(pulse);
    for (const timer of starts) clearTimeout(timer);
    const data = encode(reply);
    if (!data) process.exit(1);
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(1, data, offset, data.length - offset);
      if (!written) process.exit(1);
      offset += written;
    }
    // Failure must release the guardian immediately, even if another
    // lane is blocked in Cargo and still holds its private IPC channel.
    process.exit(0);
  }

  function fail(reason = "incomplete compiler lane") {
    finish({ receipts: [], reason });
  }

  // Send only one snapshot at a time. A lane that cannot drain its IPC
  // input has no compiler command running and must fail promptly.
  /** @param {number} index */
  function launch(index) {
    const indices = lanes[index];
    if (!indices || finished) return;
    const child = fork(new URL("./rust-feature-lane.mjs", import.meta.url), [], {
      serialization: "advanced", detached: false, stdio: ["ignore", "ignore", "ignore", "ipc"],
      execArgv: ["--max-old-space-size=512"], env: process.env,
    });
    child.once("error", () => fail());
    if (!child.pid) return fail();
    /** @type {Reply|undefined} */
    let reply;
    // A compiler command has a 900s limit. Also detect a lane which
    // stopped after accepting input without waiting for the full hour.
    const idle = setTimeout(() => fail("compiler lane stopped responding"), 930_000);
    child.on("message", (/** @type {unknown} */ message) => {
      if (finished) return;
      if (message === "compiling") {
        if (reply) return fail();
        idle.refresh();
        return;
      }
      if (reply || !Buffer.isBuffer(message)) return fail();
      received += message.length;
      if (received > 64 * 1024 * 1024) return fail();
      const parsed = readFrame(message);
      if (rejection(parsed)) {
        if (!indices.includes(parsed.batch)) return fail();
        return finish(parsed);
      }
      if (!parsed || !complete(parsed, indices)) return fail();
      clearTimeout(idle);
      const closing = setTimeout(() => fail("compiler lane did not exit"), 30_000);
      child.once("close", () => clearTimeout(closing));
      reply = parsed;
    });
    child.once("disconnect", () => {
      if (!finished && !reply) fail();
    });
    child.once("close", (code, signal) => {
      if (finished) return;
      if (code !== 0 || signal || !reply) return fail();
      receipts.push(...reply.receipts);
      if (--waiting === 0) finish({ receipts, reason: null, paired: true });
    });
    const timer = setTimeout(() => fail("compiler lane did not start"), 30_000);
    starts.add(timer);
    child.send({ ...work, indices }, error => {
      starts.delete(timer);
      clearTimeout(timer);
      if (error) return fail();
      start(index + 1);
    });
  }

  /** @param {number} index */
  function start(index) {
    try {
      launch(index);
    } catch {
      fail();
    }
  }
  start(0);
}

if (import.meta.main) {
  const heartbeat = Number(process.argv[2]);
  if (!Number.isSafeInteger(heartbeat) || heartbeat < 3) process.exit(1);
  supervise(deserialize(readFileSync(0)), heartbeat);
}
