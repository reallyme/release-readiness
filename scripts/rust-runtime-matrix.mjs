// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { join } from "node:path";
import { approvedLock } from "./rust-cargo-visibility.mjs";
import { wasmConfigurations } from "./rust-configuration.mjs";

/** @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {ReadonlyMap<string,string>} Files
 * @typedef {NonNullable<ReturnType<import("./rust-cargo-visibility.mjs").Compile>>} Result
 * @typedef {{sources:Sources, wasmManifest:string|undefined, tree:(enabled:string[])=>string|undefined}} Runtime
 */

const facade = "crates/openid4vp/Cargo.toml";
const verifier = "crates/verifier/Cargo.toml";
const http = "crates/http/Cargo.toml";
const presentation = JSON.stringify({ [facade]: "native", [verifier]: "native" });
const wallet = JSON.stringify({ [http]: "native" });

// The routing decision belongs to the protected launcher. Bind it to the
// reviewed workspace, exact member roots and runtime forwarding edges. A
// manifest from another product can share the same path and feature names.
const vpInputs = {
  "Cargo.toml": "d38c57ee1266ce903bf2c214d40b6575dbfe0a316b12c5748778597f4caa2a1e",
  [facade]: "46b1d71623102d73fb9767a6840939e904fa30752c86e62d49f5c5e53a287de8",
  [verifier]: "86e800d7c71254ac3aa1e49899f88597072fd2dbe54596202bab102ae86f4cbb",
  "crates/formats/Cargo.toml": "4529d7156a538a8a75e537bf3de9de13505d4c11c32d594abcdd5d6ef9729153",
  "crates/openid4vp/src/lib.rs": "8ce8ceca15d9e9003a325d954e3c341a907f3696e931494797a0a3a8ed217f0f",
  "crates/openid4vp/src/sdk.rs": "fbc06179a97fff3bf1f54d236d4c547d39287c022b3ba6c46f003295c0e90510",
  "crates/verifier/src/lib.rs": "2da8ad95db51521b4ff67a60cc188912c70505f4cb6b0132729c37d9435ccea1",
  "crates/verifier/src/response.rs": "9519f93d2b6666561ad5c934e6dbfa2ff41724ee1043295e67f7a6da7af82395",
};
const httpInputs = {
  "Cargo.toml": "ca846ccb85c024d7adafe3fd9feaa05347e0205657bf6349b053fa1acb31a4d4",
  [http]: "2d6eedd8fb90c3711040fe6892a794607b65bca6f657cd28ada55e0c0a206111",
  "crates/http/src/lib.rs": "a18810304374d8808936f416015cde67066aae1fa9e6d3192bd991f7cca64bf5",
};

/** @param {Sources} sources @param {Record<string,string>} inputs */
function reviewed(sources, inputs) {
  /** @param {string} file */
  const digest = file => createHash("sha256").update(sources.readText(file)).digest("hex");
  return sources.trackedFiles.has("Cargo.lock") && approvedLock("Cargo.lock", digest("Cargo.lock"), process.env) &&
    Object.entries(inputs).every(([file, expected]) => sources.trackedFiles.has(file) && digest(file) === expected);
}

// The Wallet crate explicitly rejects its native feature on wasm32. Its
// remaining configurations must still be built, even if the host rejects a
// provider-free dependency that is absent from the target graph.
/** @param {Files} files @param {Sources} sources */
function nativeHttp(files, sources) {
  const root = "crates/http/src/lib.rs";
  return files.has(root) && reviewed(sources, httpInputs) && sources.readText(root).includes([
    '#[cfg(all(target_arch = "wasm32", feature = "native"))]',
    "compile_error!(",
    '    "reallyme-wallet-http is native-only and cannot enable its native feature on wasm32"',
    ");",
  ].join("\n"));
}

// A host build can succeed because an HTTP dependency independently enables
// the native backend. It cannot prove that the advertised Wasm backend works.
// These rows are additive. Never infer a native-only dependency from a label.
/** @param {Files} files @param {Sources} sources */
function openIdPackage(files, sources) {
  for (const [dir, manifest] of sources.cargo()) {
    if (!files.has(dir + "/src/lib.rs")) continue;
    const pkg = manifest.package;
    if (!pkg || typeof pkg !== "object" || !("name" in pkg) || typeof pkg.name !== "string") continue;
    if (/^(?:reallyme-)?openid4v(?:ci|p)(?:-|$)/u.test(pkg.name)) return true;
  }
  return false;
}

// Cargo formats a repeated entry with " (*)". Every occurrence must agree,
// including the source (registry versions have no path suffix). A second
// version, provider union or an ambiguous local package invalidates proof.
/** @param {string[]} lines @param {string} name @param {string} expected */
function uniqueDependency(lines, name, expected) {
  const matches = lines.filter(line => line.startsWith(name + " "));
  return matches[0] === expected && matches.slice(1).every(line => line === expected + " (*)");
}

/** @param {string} dir @param {string} manifest @param {string[]} enabled @param {string|undefined} output */
export function missingVpRuntime(dir, manifest, enabled, output) {
  if (!output || !output.endsWith("\n") || enabled.includes("wasm")) return false;
  if (manifest !== facade && manifest !== verifier) return false;
  const name = manifest === facade ? "reallyme-openid4vp" : "reallyme-openid4vp-verifier";
  const path = join(dir, "crates", manifest === facade ? "openid4vp" : "verifier");
  const lines = output.slice(0, -1).split("\n");
  const root = name + " v0.6.0 (" + path + ")|" + enabled.join(",");
  if (lines[0] !== root || !uniqueDependency(lines, name, root)) return false;
  if (!lines.every(line => /^[-\w]+ v[^ |]+(?: \([^|]+\))?\|[-\w+,.]*(?: \(\*\))?$/u.test(line))) return false;
  const native = enabled.includes("native");
  const jose = native ? "jose-crypto,native,wire" : enabled.includes("jose") ? "jose-crypto" : "";
  // The native backend lacks the JS entropy feature on this target. The
  // provider-free graph also cannot compile JOSE. Neither condition grants
  // authority to discard a failed Wasm build or a generic rustc error.
  const random = lines.filter(line => line.startsWith("getrandom v0.2."));
  return uniqueDependency(random, "getrandom", "getrandom v0.2.17|std") &&
    uniqueDependency(lines, "reallyme-jose", "reallyme-jose v0.10.1|" + jose) &&
    uniqueDependency(lines, "reallyme-sd-jwt", "reallyme-sd-jwt v0.10.0|" + (native ? "native,sd-jwt-crypto" : "")) &&
    ["0.4.2", "0.4.3"].some(version => uniqueDependency(lines, "reallyme-zk-api",
      "reallyme-zk-api v" + version + "|" + (native ? "native" : "")));
}

/** @param {Files} files @param {string[][]} features @param {Runtime} [runtime] */
function targetRows(files, features, runtime) {
  if (!runtime) return { workers: [] };
  const raw = process.env.RELEASE_READINESS_CI_WASM_NATIVE;
  const { sources, wasmManifest } = runtime;
  // The verifier selects a local expression with cfg!, while the facade
  // gates a public re-export. Cover both target selections independently.
  const manifest = wasmManifest ?? (raw === presentation && files.has("crates/verifier/src/lib.rs") ? verifier : undefined);
  if (!manifest) {
    const paired = features.some(row => row.includes("native")) && openIdPackage(files, sources);
    return { workers: paired ? features.filter(row => row.includes("wasm") && !row.includes("native")) : [] };
  }
  const workers = wasmConfigurations(features, manifest, raw);
  if (!workers) return;
  if (workers.length === features.length) return { workers };
  if (manifest === http) return raw === wallet && nativeHttp(files, sources) ? { workers } : undefined;
  if (manifest !== verifier && manifest !== facade) return { workers };
  const member = manifest === facade ? "openid4vp" : "verifier";
  if (raw !== presentation || !files.has("crates/" + member + "/src/lib.rs") || !reviewed(sources, vpInputs)) return;
  // Restore every dual-provider row. Even native-only rows remain scheduled
  // until both the host build and matching target dependency proof exist.
  return { workers: features, manifest };
}

// A provider-free rejection in a different library says nothing about JOSE
// on Wasm. Native-only coverage separately requires an actual host success.
/** @param {string[]} enabled @param {Result} result */
export function vpHostEvidence(enabled, result) {
  if (enabled.includes("wasm") || result.requiresWasm) return false;
  if (enabled.includes("native")) return result.status === 0 && !result.unsupportedProvider && !result.unsupportedJose;
  return result.status === 101 && result.unsupportedJose === true && result.unsupportedProvider === true;
}

/** @param {string} dir @param {Files} files @param {string[][]} features @param {Runtime} [runtime] */
export function runtimeMatrix(dir, files, features, runtime) {
  const plan = targetRows(files, features, runtime);
  if (!plan) return;
  const { workers, manifest } = plan;
  const scheduled = new Set(workers);
  /** @type {Set<string[]>} */
  const candidates = new Set();
  const matrix = [...features.map(enabled => ({ enabled, wasm: false })), ...workers.map(enabled => ({ enabled, wasm: true }))];
  return {
    matrix,
    /** @param {string[]} enabled */
    excluded(enabled) {
      return !!manifest && candidates.has(enabled) && missingVpRuntime(dir, manifest, enabled, runtime?.tree(enabled));
    },
    // Only an authenticated host rejection can redirect a requested build.
    // The corresponding target must then produce its own positive evidence.
    /** @param {string[]} enabled @param {boolean} wasm @param {Result} result */
    rejected(enabled, wasm, result) {
      if (manifest && !wasm && vpHostEvidence(enabled, result)) candidates.add(enabled);
      if (result.status !== 101 || enabled.includes("native")) return false;
      if (result.requiresWasm) {
        if (wasm || result.unsupportedProvider || result.unsupportedJose || !enabled.includes("wasm")) return false;
        if (!scheduled.has(enabled)) {
          scheduled.add(enabled);
          matrix.push({ enabled, wasm: true });
        }
        return true;
      }
      return result.unsupportedProvider === true && !enabled.includes("wasm");
    },
  };
}
