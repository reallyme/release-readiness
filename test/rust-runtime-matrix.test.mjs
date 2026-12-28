// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { openid4vp } from "../.github/actions/prepare-readiness/openid4vp.mjs";
import { wallet } from "../.github/actions/prepare-readiness/wallet.mjs";
import { featureBuilds } from "../scripts/rust-cargo-visibility.mjs";
import { runtimeDisposition } from "../scripts/rust-provider-guards.mjs";
import { missingVpRuntime, runtimeMatrix, vpHostEvidence } from "../scripts/rust-runtime-matrix.mjs";

const facade = "crates/openid4vp/Cargo.toml";
const verifier = "crates/verifier/Cargo.toml";
const http = "crates/http/Cargo.toml";
const names = ["native", "wasm", "http", "jose"];
const dir = "/repo";
const failed = { status: 101, stderr: "" };
const success = { status: 0, stderr: "" };
const crypto = { ...failed, ...runtimeDisposition("wasm", 101, names, ["wasm"], false,
  "error: could not compile `reallyme-crypto` (lib) due to 1 previous error") };
const jose = { ...failed, ...runtimeDisposition("jose", 101, names, [], false,
  "error: could not compile `reallyme-jose` (lib) due to 1 previous error") };

function plan(manifest, name, guarded, features = featureBuilds(names)) {
  const member = manifest.slice(0, -"/Cargo.toml".length);
  const files = new Map([[member + "/src/lib.rs", ""]]);
  const sources = {
    trackedFiles: new Set(["Cargo.lock", "Cargo.toml", manifest, ...files.keys()]),
    readText: () => "unreviewed",
    cargo: () => new Map([[member, { package: { name } }]]),
  };
  return runtimeMatrix(dir, files, features, {
    sources, wasmManifest: guarded ? manifest : undefined,
    tree: () => assert.fail("unreviewed packages must not get a dependency-based exclusion"),
  });
}

function graph(root, features) {
  const native = features.includes("native");
  const name = root === facade ? "reallyme-openid4vp" : "reallyme-openid4vp-verifier";
  const member = root === facade ? "openid4vp" : "verifier";
  const flags = native ? "jose-crypto,native,wire" : features.includes("jose") ? "jose-crypto" : "";
  return [
    name + " v0.6.0 (/repo/crates/" + member + ")|" + features.join(","),
    "reallyme-zk-api v0.4.2|" + (native ? "native" : ""),
    "getrandom v0.2.17|std",
    "getrandom v0.4.4|sys_rng,wasm_js",
    "reallyme-sd-jwt v0.10.0|" + (native ? "native,sd-jwt-crypto" : ""),
    "reallyme-jose v0.10.1|" + flags,
    "reallyme-jose v0.10.1|" + flags + " (*)",
    "",
  ].join("\n");
}

test("the target proof requires exact root, feature set, runtime identities and closed provider selection", () => {
  for (const manifest of [facade, verifier]) {
    for (const features of [[], ["native"], ["default", "native"]]) {
      const output = graph(manifest, features);
      assert.equal(missingVpRuntime(dir, manifest, features, output), true);
      const migrated = output.replace("0.4.2|", "0.4.3|");
      assert.equal(missingVpRuntime(dir, manifest, features, migrated), true);
      for (const other of [
        migrated.replace("0.4.3|", "0.4.3|wasm"), migrated.replace("0.4.3|", "0.4.4|"),
        migrated + "reallyme-zk-api v0.4.2|\n",
        undefined, "", output.trimEnd(), output.replace(dir, "/elsewhere"), output.replace("0.6.0", "0.6.1"),
        output.replace("0.10.1", "0.10.2"), output.replace("0.10.0", "0.11.0"),
        output.replace("v0.2.17|std", "v0.2.17|js,std"), output.replace("0.4.2|", "0.4.2|wasm"),
        output.replace("v0.10.1|", "v0.10.1 (/fork)|"), output.replace(" (*)", ""),
        output.replace(" (*)", "wasm (*)"), output.replace("getrandom v0.2.17|std\n", ""),
        output + "reallyme-jose v0.10.1|native\n", output + "getrandom v0.2.18|std\n",
        output + "malformed\n", output.replace("v0.2.17", "v0.2.17 (/local)"),
      ]) assert.equal(missingVpRuntime(dir, manifest, features, other), false);
      assert.equal(missingVpRuntime(dir, manifest, [...features, "http"], output), false);
      assert.equal(missingVpRuntime(dir, manifest === facade ? verifier : facade, features, output), false);
      assert.equal(missingVpRuntime(dir, http, features, output), false);
    }
  }
  const features = ["jose", "runtime"];
  assert.equal(missingVpRuntime(dir, facade, features, graph(facade, features)), true);
  for (const enabled of [["wasm"], ["native", "wasm"]]) {
    assert.equal(missingVpRuntime(dir, facade, enabled, graph(facade, enabled)), false);
  }
});

test("a target dependency graph alone cannot replace a successful host build or a precise JOSE rejection", () => {
  assert.equal(vpHostEvidence([], jose), true);
  assert.equal(vpHostEvidence(["native"], success), true);
  for (const result of [failed, crypto, { ...failed, unsupportedProvider: true }, { ...failed, unsupportedJose: true },
    { ...jose, requiresWasm: true }, { ...jose, status: 0 }]) {
    assert.equal(vpHostEvidence([], result), false);
    assert.equal(vpHostEvidence(["native"], result), false);
  }
  assert.equal(vpHostEvidence([], success), false);
  assert.equal(vpHostEvidence(["native"], jose), false);
  assert.equal(vpHostEvidence(["wasm"], jose), false);
  assert.equal(vpHostEvidence(["wasm", "native"], success), false);
});

test("an accepted HTTP host build cannot replace a paired Wasm invocation, and runtime redirection occurs exactly once", () => {
  const rows = featureBuilds(names);
  for (const name of ["reallyme-openid4vci", "reallyme-openid4vp-verifier", "openid4vci-issuer"]) {
    const runtime = plan("crates/example/Cargo.toml", name, false, rows);
    const selected = target => runtime.matrix.filter(row => row.wasm === target).map(row => row.enabled);
    assert.deepEqual(selected(false), rows);
    const wasmOnly = rows.filter(row => row.includes("wasm") && !row.includes("native"));
    assert.deepEqual(selected(true), wasmOnly);
    for (const row of wasmOnly) {
      assert.equal(runtime.rejected(row, false, row.includes("http") ? success : crypto), !row.includes("http"));
      assert.equal(runtime.rejected(row, true, crypto), false);
      assert.equal(runtime.rejected(row, true, jose), false);
      assert.equal(runtime.excluded(row), false);
    }
    assert.deepEqual(selected(true), wasmOnly);
  }
});

test("an explicit crypto rejection schedules the matching Wasm build even outside the paired products", () => {
  const enabled = ["wasm"];
  const runtime = plan("crates/sdk/Cargo.toml", "other", false, [[], enabled]);
  assert.equal(runtime.matrix.length, 2);
  for (const other of [failed, { ...crypto, status: 1 }, { ...crypto, unsupportedProvider: true }]) {
    assert.equal(runtime.rejected(enabled, false, other), false);
  }
  assert.equal(runtime.rejected([], false, crypto), false);
  assert.equal(runtime.rejected(enabled, false, crypto), true);
  assert.equal(runtime.rejected(enabled, false, crypto), true);
  assert.equal(runtime.matrix.length, 3);
  assert.deepEqual(runtime.matrix[2], { enabled, wasm: true });
  assert.equal(runtime.rejected(enabled, true, failed), false);
  assert.equal(runtime.rejected(enabled, true, crypto), false);
});

test("a matching member name and protected lock alone cannot authorize replacement manifests", t => {
  const keys = ["RELEASE_READINESS_CI_WASM_NATIVE", "RELEASE_READINESS_CI_CARGO_LOCKS", "RELEASE_READINESS_CI_CARGO_LOCK_SHA256"];
  const saved = new Map(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.RELEASE_READINESS_CI_CARGO_LOCKS;
  process.env.RELEASE_READINESS_CI_CARGO_LOCK_SHA256 = createHash("sha256").update("unreviewed").digest("hex");
  assert.deepEqual(openid4vp.wasmNative, { [facade]: "native", [verifier]: "native" });
  assert.deepEqual(wallet.wasmNative, { [http]: "native" });
  for (const [manifest, approval, name] of [
    [facade, openid4vp, "reallyme-openid4vp"], [verifier, openid4vp, "reallyme-openid4vp-verifier"],
    [http, wallet, "reallyme-wallet-http"],
  ]) {
    delete process.env.RELEASE_READINESS_CI_WASM_NATIVE;
    const unrestricted = plan(manifest, name, true);
    assert.equal(unrestricted.matrix.length, featureBuilds(names).length * 2);
    assert.equal(unrestricted.rejected([], false, jose), true);
    assert.equal(unrestricted.excluded([]), false);
    for (const profile of [JSON.stringify(approval.wasmNative), JSON.stringify({ [manifest]: "wasm" }), "{"]) {
      process.env.RELEASE_READINESS_CI_WASM_NATIVE = profile;
      assert.equal(plan(manifest, name, true), undefined);
    }
  }
});

test("a staged SD-JWT dependency needs the exact OpenID4VP plan and sibling directory", () => {
  const key = "RELEASE_READINESS_CI_CARGO_SIBLINGS";
  const original = process.env[key];
  const plan = {
    "consumer": "openid4vp",
    "repositories": {
      "ssi": {
        "root": "/checkout/ssi",
        "commit": "75be0cd361fe6764dcd07d1b344680d01b890dea",
        "paths": [
          "Cargo.toml",
          "crates"
        ]
      }
    },
    "patches": {
      "reallyme-credential-status": "ssi/crates/status",
      "reallyme-mdoc": "ssi/crates/envelopes/mdoc",
      "reallyme-openid4vc-profiles": "ssi/crates/profiles",
      "reallyme-sd-jwt": "ssi/crates/envelopes/sd_jwt",
      "reallyme-ssi-core": "ssi/crates/did/core/common",
      "reallyme-ssi-proto": "ssi/crates/proto",
      "reallyme-trust-x509": "ssi/crates/trust/x509"
    }
  };
  const consumer = "/scratch/openid4vp";
  const source = "/scratch/ssi/crates/envelopes/sd_jwt";
  const registry = graph(verifier, ["native"]).replaceAll(dir + "/", consumer + "/");
  const local = registry.replace("sd-jwt v0.10.0|", "sd-jwt v0.10.0 (" + source + ")|");
  const accepts = output => missingVpRuntime(consumer, verifier, ["native"], output);
  try {
    delete process.env[key];
    assert.equal(accepts(local), false);
    process.env[key] = JSON.stringify(plan);
    assert.equal(accepts(local), true);
    assert.equal(accepts(registry), false);
    assert.equal(accepts(local.replace(source, source + "/other")), false);
    assert.equal(accepts(local.replace(source, "/checkout/ssi/crates/envelopes/sd_jwt")), false);
    for (const raw of ["{", "null", JSON.stringify({ ...plan, consumer: "rmdoc" }),
      JSON.stringify({ ...plan, patches: { ...plan.patches, "reallyme-sd-jwt": "ssi/other" } })]) {
      process.env[key] = raw;
      assert.equal(accepts(local), false);
    }
  } finally {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
});

test("full host and Wasm matrices inspect the same row together without coalescing target evidence", t => {
  const prior = process.env.RELEASE_READINESS_CI_WASM_NATIVE;
  t.after(() => {
    if (prior !== undefined) process.env.RELEASE_READINESS_CI_WASM_NATIVE = prior;
  });
  delete process.env.RELEASE_READINESS_CI_WASM_NATIVE;
  const rows = featureBuilds(["native-server", "connect", "wasm"], { "native-server": ["connect"] });
  const runtime = plan("crates/application/Cargo.toml", "application", true, rows);
  assert.equal(runtime.matrix.length, 2 * rows.length);
  for (const [index, enabled] of rows.entries()) {
    const host = runtime.matrix[2 * index];
    const worker = runtime.matrix[2 * index + 1];
    assert.equal(host.enabled, enabled);
    assert.equal(worker.enabled, enabled);
    assert.equal(host.wasm, false);
    assert.equal(worker.wasm, true);
    assert.equal(runtime.excluded(enabled), false);
    assert.equal(runtime.rejected(enabled, true, failed), false);
  }
  assert.equal(runtime.rejected(rows.find(row => row.includes("wasm")), false, crypto), true);
  assert.equal(runtime.matrix.length, 2 * rows.length);
});

test("the Wasm binding still needs a positive cross-build for every implicit backend row", () => {
  const features = ["default", "identity-runtime"];
  const rows = [[], ["identity-runtime"], features];
  const member = "bindings/wasm/Cargo.toml";
  const runtime = plan(member, "reallyme-identity-wasm", false, rows);
  const unrelated = plan("crates/other/Cargo.toml", "other", false, rows);
  const summary = "error: could not compile `reallyme-crypto` (lib) due to 1 previous error";
  for (const row of rows) {
    const result = { ...failed, ...runtimeDisposition("binding", 101, features, row, false, summary) };
    assert.equal(runtime.rejected(row, false, crypto), false);
    assert.equal(unrelated.rejected(row, false, result), false);
    assert.equal(runtime.rejected(row, false, result), true);
    assert.equal(runtime.rejected(row, false, result), true);
    assert.equal(runtime.excluded(row), false);
    for (const other of [failed, crypto, result, jose]) assert.equal(runtime.rejected(row, true, other), false);
    assert.deepEqual(runtimeDisposition("binding", 101, features, row, true, summary), {});
    assert.deepEqual(runtimeDisposition("binding", 101, names, row, false, summary), {});
    assert.deepEqual(runtimeDisposition("binding", 101, features, row, false, summary + "\n" + summary), {});
  }
  assert.deepEqual(runtime.matrix.filter(entry => entry.wasm).map(entry => entry.enabled), rows);
  for (const row of [["default"], ["native"], ["wasm"], ["other"], ["identity-runtime", "default"]]) {
    assert.deepEqual(runtimeDisposition("binding", 101, features, row, false, summary), {});
  }
});
