// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { featureBuilds } from "../scripts/rust-cargo-visibility.mjs";
import { verifyPartition } from "../scripts/rust-feature-batches.mjs";

// Brute-force the exact powerset, without using the compiler planner.
function combinations(graph) {
  const keys = Object.keys(graph);
  const expected = new Set();
  for (let mask = 0; mask < 2 ** keys.length; mask++) {
    const closure = new Set(keys.filter((_, i) => mask & (1 << i)));
    for (const name of closure) {
      for (const edge of graph[name]) if (keys.includes(edge)) closure.add(edge);
    }
    expected.add(JSON.stringify([...closure].sort()));
  }
  return expected;
}

for (const [fixture, crate, digest, count, batches] of [
  ["cloud", "application", "a5cbfc4640765ddca3256e0b9f378fb40e2b9e5befe83909230540bf4e1c7f8d", 8088, 32],
  ["crypto-signer", "crypto/signer", "02e30ffea467c85e7cdee7906ab83daa2f43c8cf1a06fed22752e535d94000f7", 2048, 8],
  ["identity", "runtime", "320a39576aacb2ca8c92f8fd5749e283ed40a7bc898196237a92a1789a4c6722", 1443, 16],
  ["identity", "runtime", "f8439a0743e2fdbdd280086ee3c885b6daa4e0216569f168ce7d09b5ca2d4f20", 2884, 16],
  ["identity", "runtime", "6449cfbd5ff3720e5f8043d399d88c003c76da0860f2e85cd8b63618b3f17fc3", 2884, 16],
]) {
  const name = fixture + " " + digest.slice(0, 8);
  const path = "crates/" + crate + "/Cargo.toml";
  const graph = JSON.parse(readFileSync(new URL("./fixtures/feature-graphs/" + fixture + ".json", import.meta.url)));
  if (count === 1443) {
    graph["reallyme-trust"] = ["dep:reallyme-trust-core"];
    for (const lane of ["native", "wasm"]) {
      const edges = graph[lane];
      const start = edges.indexOf("reallyme-trust/" + lane);
      assert.ok(start >= 0);
      assert.equal(edges[start + 1], "dep:reallyme-trust-core");
      edges.splice(start, 2, "reallyme-trust", "dep:reallyme-trust", edges[start]);
    }
  }
  const verify = run => verifyPartition(path, digest, graph, run, true);
  const refuses = (path, digest, graph, authorized = true) =>
    assert.equal(verifyPartition(path, digest, graph, () => assert.fail("unauthorized build"), authorized).sites, null);

  test(name + " covers the exact closure twice, once on each target", () => {
    assert.equal(featureBuilds(Object.keys(graph), graph), null);
    const expected = combinations(graph);
    assert.equal(expected.size, count);
    let seen = 0;
    const result = verify((rows, { observe }) => {
      assert.ok(rows.length && 2 * rows.length <= 768);
      for (const row of rows) {
        assert.ok(expected.delete(JSON.stringify(row)));
        observe(row, false);
        observe(row, true);
      }
      seen++;
      return { sites: new Set(["private", seen === batches ? "late" : "early"]), reason: null };
    });
    assert.equal(expected.size, 0);
    assert.equal(seen, batches);
    assert.deepEqual(result, { sites: new Set(["private"]), reason: null });
  });

  test(name + " requires exact feature edges, manifest, path and complete compiler evidence", () => {
    refuses(path, digest, graph, false);
    refuses(path, digest, { ...graph, default: [null] });
    refuses(path, digest, { ...graph, default: undefined });
    refuses(path, digest, { ...graph, "extra-feature": [] });
    refuses(path, "unknown", graph);
    refuses("other/" + path, digest, graph);
    for (const key of Object.keys(graph)) {
      const changed = { ...graph, [key]: [...graph[key], "other"] };
      refuses(path, digest, changed);
    }
    for (const fault of ["omit", "repeat", "wrong", "failure", "late"]) {
      let index = 0;
      const result = verify((rows, { observe }) => {
        for (const row of rows) {
          observe(row, false);
          if (fault !== "omit") observe(fault === "wrong" ? ["invalid"] : row, true);
          if (fault === "repeat") observe(row, true);
        }
        index++;
        if (fault === "failure" || (fault === "late" && index === batches)) {
          return { sites: null, reason: "failed compiler" };
        }
        return { sites: new Set(["private"]), reason: null };
      });
      assert.equal(result.sites, null, fault);
    }
  });

  test(name + " keeps a single deadline and rejects an overrun in the final batch", t => {
    let now = 10;
    t.mock.method(performance, "now", () => now);
    let index = 0;
    const result = verify((rows, { observe, deadline }) => {
      assert.equal(deadline, 3_600_010);
      for (const row of rows) {
        observe(row, true);
        observe(row, false);
      }
      now = ++index === batches ? deadline + 1 : now + 1;
      return { sites: new Set(["private"]), reason: null };
    });
    assert.equal(index, batches);
    assert.equal(result.sites, null);
  });
}
