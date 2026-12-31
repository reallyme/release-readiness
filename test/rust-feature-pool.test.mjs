// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { serialize } from "node:v8";
import { setTimeout as delay } from "node:timers/promises";
import { complete } from "../scripts/rust-feature-supervisor.mjs";
import test from "node:test";
import { schedule } from "../scripts/rust-feature-batches.mjs";
import { activeMarkerLines, completeReply, encode, decode, rejection, readFrame } from "../scripts/rust-feature-receipts.mjs";
import { aggregate, allocate, rejectedRow, laneLimit, planDigest, compilerEnvironment } from "../scripts/rust-feature-pool.mjs";

const manifest = "crates/application/Cargo.toml";
const digest = "a5cbfc4640765ddca3256e0b9f378fb40e2b9e5befe83909230540bf4e1c7f8d";
const features = JSON.parse(readFileSync(new URL("./fixtures/feature-graphs/cloud.json", import.meta.url)));
const plan = schedule(manifest, digest, features, true);

test("feature scheduling preserves every complete Cloud partition including both targets", () => {
  const expected = planDigest(plan);
  assert.equal(plan.count, 8088);
  for (const width of [1, 4, 6, 7, 11, 32]) {
    const lanes = allocate(plan.jobs, features, width);
    assert.equal(lanes.length, width);
    assert.deepEqual(lanes.flat().sort((a, b) => a-b), [...plan.jobs.keys()]);
    assert.equal(planDigest(plan), expected);
    assert(lanes.every(lane => lane.length > 0));
    if (width === 11) {
      const maximum = Math.max(...lanes.map(list => list.reduce((n, i) => n+plan.jobs[i].length, 0)));
      assert(maximum <= 768);
    }
  }
  assert.equal(schedule(manifest, digest, features, false), undefined);
  assert.equal(schedule(manifest, digest, { ...features, extra: [] }, true), undefined);
  assert.equal(schedule(manifest, "f".repeat(64), features, true), undefined);
});

test("worker count is bounded by CPU, memory, capacity and partitions", () => {
  const unit = 1024 ** 3;
  const size = (cpu, disk, ram, length) => laneLimit(cpu, disk * unit, ram * unit, length);
  assert.equal(size(12, 1024, 96, 32), 7);
  assert.equal(size(800, 1024, 1024, 32), 7);
  assert.equal(size(800, 1024, 1024, 4), 4);
  assert.equal(size(12, 1024, 46, 32), 7);
  assert.equal(size(12, 1024, 45, 32), 6);
  assert.equal(size(12, 40, 96, 32), 2);
  assert.equal(size(12, 39, 96, 32), 1);
  assert.equal(size(12, 1024, 17, 32), 2);
  for (const cpu of [0, 1, 2, NaN, -1]) assert.equal(size(cpu, 1024, 96, 32), 1);
});

const sources = new Map([["src/lib.rs", "pub struct Local;"]]);

function fixture() {
  const jobs = [[[], ["a"]], [["b"], ["a", "b"]]];
  const receipts = jobs.map((rows, index) => ({
    index, observed: rows.flatMap(row => [[row, false], [row, true]]),
    proof: {sites: new Set(["src/lib.rs:0", "src/lib.rs:"+(index+1)]), reason: null},
    successes:4, markers: rows.flatMap(row => ["host: "+row, "wasm: "+row]),
  }));
  return { receipts, schedule: {jobs, deadline: performance.now()+60_000, count:4} };
}

test("out-of-order results intersect privacy and deliver every marker", () => {
  const {schedule, receipts} = fixture();
  const observed = [];
  const result = aggregate(schedule, receipts.reverse(), (_, marker) => observed.push(marker), sources);
  assert.deepEqual(result, {sites: new Set(["src/lib.rs:0"]), reason: null, paired: true});
  assert.deepEqual(observed, fixture().receipts.flatMap(item => item.markers));
});

test("missing, duplicated, wrong-target, late or invalid results cannot grant evidence", () => {
  for (const corrupt of [
    ({receipts}) => receipts.pop(),
    ({receipts}) => receipts.push(receipts[0]),
    ({receipts}) => receipts[1].index=0,
    ({receipts}) => receipts[1].index=-1,
    ({receipts}) => receipts[1].index=2,
    ({receipts}) => receipts[1].observed[0][1]=true,
    ({receipts}) => receipts[1].observed[0][0]=["wrong"],
    ({receipts}) => receipts[0].observed.pop(),
    ({receipts}) => receipts[1].proof.reason="compiler failed",
    ({receipts}) => receipts[1].proof.sites=null,
    ({receipts}) => receipts[0].markers.pop(),
    ({receipts}) => receipts[0].successes=0,
    ({receipts}) => receipts[0].proof.sites.add("src/lib.rs:17"),
    ({receipts}) => receipts[0].proof.sites.add("removed.rs:0"),
    ({receipts}) => receipts[0].proof.sites.add("../src/lib.rs:0"),
    ({receipts}) => receipts[0].proof.sites.add("src/lib.rs:01"),
    ({receipts}) => receipts[1].observed[0][1] = 0,
    ({receipts}) => receipts[0].observed[1].push(0),
    ({receipts}) => receipts[0].observed[1] = null,
    ({receipts}) => receipts[0].observed[1][0] = [null],
    ({receipts}) => receipts[1].observed[0][0] = Array(769).fill("a"),
    ({receipts}) => { receipts[0].markers.pop(); receipts[0].successes--; },
    ({receipts}) => receipts[0].markers[0] = {},
    ({receipts}) => receipts[0].markers[0] = "a".repeat(16 * 1024 * 1024 + 1),
    ({receipts}) => receipts[0].proof.extra = true,
    ({receipts}) => receipts[0].proof.sites.add(false),
    ({receipts}) => receipts[0].proof.sites = ["src/lib.rs:0"],
    ({receipts}) => delete receipts[1].observed[2],
    ({schedule}) => schedule.count++,
    ({schedule}) => schedule.deadline=0,
    ({schedule}) => schedule.jobs[0][1].push("changed"),
  ]) {
    const example = fixture();
    // Worker payloads are copied across a private port, never aliases of the plan.
    example.receipts = structuredClone(example.receipts);
    corrupt(example);
    const result = aggregate(example.schedule, example.receipts, () => assert.fail("premature marker"), sources);
    assert.equal(result.sites, null);
    assert.ok(result.reason);
  }
});

test("a worker must return exactly its assigned batches in order", () => {
  const reply = { paired: true, reason: null, receipts: fixture().receipts };
  assert.equal(complete(reply, [0, 1]), true);
  for (const indices of [[1], [0, 0], [1, 0], [0, 1, 2]]) assert.equal(complete(reply, indices), false);
  assert.equal(complete({ ...reply, paired: false }, [0, 1]), false);
  assert.equal(complete({ ...reply, reason: "failed" }, [0, 1]), false);
  assert.equal(complete(undefined, [0, 1]), false);
});

test("isolated observation preserves the entire native diagnostic stream in order", () => {
  const messages = [
    JSON.stringify({ code: { code: "unknown_lints" }, message: "other" }),
    JSON.stringify({ code: { code: "deprecated" }, message: "binding: native_" + "a".repeat(32) }),
    "malformed native_",
  ];
  const mixed = ["noise", ...messages, "other", messages[0]].join("\n");
  const selected = activeMarkerLines(mixed);
  assert.deepEqual(selected, [...messages, messages[0]]);
  assert.deepEqual(activeMarkerLines(selected.join("\n")), selected);
});

test("compiler lanes receive only the reviewed environment", () => {
  const env = compilerEnvironment();
  assert.equal(env.CARGO_BUILD_JOBS, "1");
  assert.equal(env.CARGO_NET_OFFLINE, "true");
  for (const key of ["RUSTC_WRAPPER", "NODE_OPTIONS", "PYTHONPATH", "RUSTFLAGS", "GIT_DIR"]) {
    assert.equal(Object.hasOwn(env, key), false);
  }
});

test("receipt framing rejects truncated, appended, corrupted and malformed messages", () => {
  const reply = { paired: true, reason: null, receipts: fixture().receipts };
  const frame = encode(reply);
  assert.deepEqual(decode(frame), reply);
  for (const other of [frame.subarray(0, 3), frame.subarray(0, -1), Buffer.concat([frame, frame])]) {
    assert.equal(decode(other), undefined);
  }
  const joined = Buffer.concat([frame, serialize(reply)]);
  joined.writeUInt32BE(joined.length - 36);
  createHash("sha256").update(joined.subarray(36)).digest().copy(joined, 4);
  assert.equal(decode(joined), undefined);
  const damaged = Buffer.from(frame);
  damaged[damaged.length - 1] ^= 1;
  assert.equal(decode(damaged), undefined);
  for (const other of [null, {}, [[[]]], { ...reply, receipts: [] }, { ...reply, receipts: Array(33).fill(reply.receipts[0]) },
    { ...reply, unknown: 1 }, { ...reply, paired: 1 }, { ...reply, receipts: [null] }]) {
    assert.equal(completeReply(other), false);
    assert.equal(decode(encode(other)), undefined);
  }
});

test("failed configurations carry bounded coordinates but can never be counted", () => {
  const value = { batch: 0, row: 263, wasm: false, probe: true, rejection: "visibility" };
  const bytes = encode(value);
  assert.equal(decode(bytes), undefined);
  assert.equal(completeReply(value), false);
  assert.deepEqual(readFrame(bytes), value);
  assert.deepEqual(rejectedRow(plan, value), {
    sites: null, reason: "feature batch 1, row 264, native visibility probe failed (visibility)",
  });
  for (const rejection of ["unavailable", "compiler", "observation", "marker-limit"]) {
    const raw = encode({ ...value, rejection });
    assert.equal(decode(raw), undefined);
    assert.equal(readFrame(raw).rejection, rejection);
  }
  for (const change of [
    { batch: -1 }, { batch: 32 }, { batch: "1" }, { row: 384 }, { row: 0.5 }, { row: NaN },
    { wasm: 1 }, { probe: "false" }, { rejection: "private text" }, { receipts: [] }, { paired: true },
  ]) {
    const malformed = { ...value, ...change };
    assert.equal(rejection(malformed), false);
    assert.equal(readFrame(encode(malformed)), undefined);
    assert.deepEqual(rejectedRow(plan, malformed), { sites: null, reason: "incomplete parallel feature evidence" });
  }
  assert.equal(rejectedRow(plan, { ...value, row: 264 }).reason, "incomplete parallel feature evidence");
  bytes[0] ^= 1;
  assert.equal(readFrame(bytes), undefined);
});

// Use the actual supervisor beside a disposable child. Production code
// never takes an executable path or a receipt from the consumer.
async function exercise(mode, lanes = [[0]]) {
  const base = mkdtempSync(join(tmpdir(), "feature-lifetime-"));
  const guard = join(base, "rust-feature-guardian.py");
  copyFileSync(new URL("../scripts/rust-feature-guardian.py", import.meta.url), guard);
  const supervisor = join(base, "rust-feature-supervisor.mjs");
  copyFileSync(new URL("../scripts/rust-feature-supervisor.mjs", import.meta.url), supervisor);
  copyFileSync(new URL("../scripts/rust-feature-receipts.mjs", import.meta.url), join(base, "rust-feature-receipts.mjs"));
  if (mode === "orphan") {
    const source = readFileSync(guard, "utf8");
    const trigger = "        event = owned_status(child)";
    assert.equal(source.split(trigger).length, 2);
    writeFileSync(guard, source.replace(trigger,
      '        if Path(__file__).with_name("started").exists(): os._exit(74)\n' + trigger));
  }
  if (mode === "abort") {
    const source = readFileSync(supervisor, "utf8");
    const trigger = 'if (message === "compiling") {';
    assert.equal(source.split(trigger).length, 2);
    writeFileSync(supervisor, source.replace(trigger, trigger + " process.exit(1);"));
  }
  writeFileSync(join(base, "rust-feature-lane.mjs"), `
    import { existsSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { spawn } from "node:child_process";
    import { encode } from "./rust-feature-receipts.mjs";
    const record = join(import.meta.dirname, "started");
    process.once("message", ({ mode, indices }) => {
      if (mode === "rejected" || mode === "wrong-batch") {
        process.send(encode({ batch: 1, row: 3, wasm: true, probe: false, rejection: "compiler" }));
        return;
      }
      if (mode === "missing") process.exit(0);
      if (["timeout", "abort", "orphan"].includes(mode)) {
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"]);
        writeFileSync(record, JSON.stringify([process.pid, child.pid]));
        if (mode === "abort") process.send("compiling");
        return;
      }
      if (mode === "crash") {
        if (indices[0] === 0) {
          const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"]);
          writeFileSync(record, JSON.stringify([process.pid, child.pid]));
        } else {
          setInterval(() => { if (existsSync(record)) process.exit(1); }, 10);
        }
        return;
      }
      const value = { receipts: indices.map(index => ({ index, proof: { sites: new Set(), reason: null },
        observed: [[[], false], [[], true]], successes: 2, markers: ["", ""] })), paired: true, reason: null };
      const reply = mode === "malformed" ? Buffer.from([0, 1]) : encode(value);
      process.send(reply);
      if (mode === "duplicate") process.send(reply);
      if (mode === "late-failure") process.exitCode = 1;
      process.disconnect();
    });
  `);
  const work = { mode, until: process.hrtime.bigint() + 10_000_000_000n };
  try {
    const limit = mode === "timeout" ? "2500" : "10000";
    const result = spawnSync("python3", ["-I", "-B", "-S", guard, process.execPath, String(process.pid), limit, "0"], {
      input: serialize({ lanes, work }), env: { ...compilerEnvironment(), TMPDIR: base }, timeout: 20000,
    });
    assert.ifError(result.error);
    if (["abort", "timeout", "orphan"].includes(mode)) assert.equal(result.status, 74);
    else assert.equal(result.status, 0, result.stderr.toString());
    if (["abort", "timeout", "crash", "orphan"].includes(mode)) {
      const pids = JSON.parse(readFileSync(join(base, "started"), "utf8"));
      for (const pid of pids) {
        const stopped = () => {
          try { process.kill(pid, 0); return false; }
          catch (error) { assert.equal(error.code, "ESRCH"); return true; }
        };
        for (let i = 0; i < 100 && !stopped(); i++) await delay(20);
        assert(stopped());
      }
    }
    if (result.status !== 0) return null;
    if (mode === "rejected") {
      assert.equal(decode(result.stdout), undefined);
      return readFrame(result.stdout);
    }
    if (mode === "wrong-batch") assert.equal(readFrame(result.stdout), undefined);
    return decode(result.stdout);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

if (process.platform !== "win32") {
  test("a single reply followed by clean exit completes the worker", async () => {
    assert.equal((await exercise("normal")).paired, true);
  });
  test("a lane can identify a rejected row only in an assigned batch", async () => {
    const reply = await exercise("rejected", [[1]]);
    assert.equal(rejection(reply), true);
    assert.deepEqual(rejectedRow(plan, reply), {
      sites: null, reason: "feature batch 2, row 4, Wasm build failed (compiler)",
    });
    assert.equal(await exercise("wrong-batch"), undefined);
  });
  for (const mode of ["missing", "duplicate", "late-failure", "crash", "malformed"]) {
    test("blocking coordinator rejects " + mode + " and cancels outstanding descendants", async () => {
      const result = await exercise(mode, mode === "crash" ? [[0], [1]] : [[0]]);
      assert.equal(result, undefined);
    });
  }
  for (const mode of ["abort", "timeout", "orphan"]) {
    test("unreaped supervisor retains process group ownership on " + mode, async () => {
      assert.equal(await exercise(mode), null);
    });
  }
}
