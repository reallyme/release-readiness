// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { reviewedSdkConfig } from "./rust-cargo-siblings.mjs";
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
  "crates/openid4vp/src/lib.rs": "9ea8581d487f80b54ec8aa8a5be4103960654974feb583bf7c0e79bad8594757",
  "crates/openid4vp/src/sdk.rs": "dc02ea8cf2925abd7392f29d83bf9940bb80141842b92c308d3b874d745852df",
  "crates/verifier/src/lib.rs": "0fe753990b6d61b33aec3f36cb19b3392f888b578f5caa4afb211c5cb371978d",
};
// The callback moved into its consumer without changing the target
// conditions. The older layout also needs the exact included declaration.
const response = "crates/verifier/src/response.rs";
const callback = "crates/verifier/src/response_policy_projection.rs";
const inlinedVp = { ...vpInputs, [response]: "897370fb7badabcde3dc1e66d9bdd0b9401b1c07f96c835915f2ddda6fa3638e" };
const projectedVp = {
  ...vpInputs,
  [response]: "9519f93d2b6666561ad5c934e6dbfa2ff41724ee1043295e67f7a6da7af82395",
  [callback]: "1717cda0ace1e0b73d46e0c7cf221e65e023f85bc3897f03140924fc2ff13a1a",
};
const httpInputs = {
  "Cargo.toml": "ca846ccb85c024d7adafe3fd9feaa05347e0205657bf6349b053fa1acb31a4d4",
  [http]: "2d6eedd8fb90c3711040fe6892a794607b65bca6f657cd28ada55e0c0a206111",
  "crates/http/src/lib.rs": "c2d6ce287edbd3d40b844fe28e157bf81d288dd056a8fb7caf712089eb35ab0c",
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

// Cargo includes a source path for packages materialized by the launcher.
// Only accept that path for the reviewed SDK plan. A registry build must
// still reject a path substitution, even one with the same package version.
/** @param {string} dir @param {string | undefined} raw */
function sdJwtSource(dir, raw) {
  if (raw === undefined) return "";
  if (basename(dir) !== "openid4vp") return;
  try {
    /** @type {unknown} */
    const input = JSON.parse(raw);
    if (!input || typeof input !== "object" || !("consumer" in input) ||
        input.consumer !== "openid4vp" || !reviewedSdkConfig(input)) return;
    return " (" + join(dirname(dir), "ssi/crates/envelopes/sd_jwt") + ")";
  } catch {
    return;
  }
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
  const source = sdJwtSource(dir, process.env.RELEASE_READINESS_CI_CARGO_SIBLINGS);
  if (source === undefined) return false;
  const random = lines.filter(line => line.startsWith("getrandom v0.2."));
  return uniqueDependency(random, "getrandom", "getrandom v0.2.17|std") &&
    uniqueDependency(lines, "reallyme-jose", "reallyme-jose v0.10.1|" + jose) &&
    uniqueDependency(lines, "reallyme-sd-jwt", "reallyme-sd-jwt v0.10.0" + source + "|" + (native ? "native,sd-jwt-crypto" : "")) &&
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
  if (raw !== presentation || !files.has("crates/" + member + "/src/lib.rs") || !reviewed(sources, sources.trackedFiles.has(callback) ? projectedVp : inlinedVp)) return;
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
  // Once the host defers to Wasm, a second refusal cannot prove the row.
  /** @type {Set<string[]>} */
  const redirected = new Set();
  /** @type {Set<string[]>} */
  const candidates = new Set();
  // When every row needs both targets, surface a cross-build failure
  // before spending the whole deadline on one host. Keep the host first
  // for every pair and leave conditional target selection in its own order.
  const matrix = workers === features
    ? features.flatMap(enabled => [{ enabled, wasm: false }, { enabled, wasm: true }])
    : [...features.map(enabled => ({ enabled, wasm: false })), ...workers.map(enabled => ({ enabled, wasm: true }))];
  return {
    matrix,
    /** @param {string[]} enabled */
    excluded(enabled) {
      return !redirected.has(enabled) && !!manifest && candidates.has(enabled) && missingVpRuntime(dir, manifest, enabled, runtime?.tree(enabled));
    },
    // Only an authenticated host rejection can redirect a requested build.
    // The corresponding target must then produce its own positive evidence.
    /** @param {string[]} enabled @param {boolean} wasm @param {Result} result */
    rejected(enabled, wasm, result) {
      if (wasm && redirected.has(enabled)) return false;
      if (manifest && !wasm && vpHostEvidence(enabled, result)) candidates.add(enabled);
      if (result.status !== 101 || enabled.includes("native")) return false;
      if (result.requiresWasm) {
        if (wasm || result.unsupportedProvider || result.unsupportedJose) return false;
        if (result.requiresWasm === "binding" ? !files.has("bindings/wasm/src/lib.rs") : !enabled.includes("wasm")) return false;
        redirected.add(enabled);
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

/** @typedef {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} Graph */

// An included file may declare the entire module tree. This edge only
// schedules compilation. Privacy still needs an unambiguous rustc site
// in every supported configuration, just as for an inline module.
/** @param {Graph} graph @param {string} root @param {Files} files */
export function moduleRoot(graph, root, files) {
  if (/\bmod\b/u.test(files.get(root) ?? "")) return true;
  for (const [path, text] of files) {
    if (graph.inclusions.get(path)?.some(edge => edge.parent === root && edge.included && !edge.test) &&
        /\bmod\b/u.test(text)) return true;
  }
  return false;
}

// A line shared by two active modules is ambiguous even if one instance
// is private. Trace each path back to one file module at the library root.
// Reject cycles, conditional relocation, macro expansion and alternate roots.
/** @param {Graph} graph @param {string} root @param {string} path */
function uniqueTarget(graph, root, path) {
  const visited = new Set();
  while (path !== root && !visited.has(path)) {
    visited.add(path);
    const routes = graph.inclusions.get(path);
    if (!routes || graph.shared.has(path) || graph.tests.has(path)) return;
    const active = routes.filter(edge => !edge.test);
    const edge = active[0];
    if (!edge || active.length !== 1 || edge.proof) return;
    if (edge.parent === root && edge.stem && edge.target) {
      if (routes.every(e => e.parent === root && e.stem === edge.stem)) return edge.target;
      return;
    }
    if (routes.length !== 1 || !(edge.module || edge.relocated)) return;
    path = edge.parent;
  }
}

/** @param {Graph} graph @param {string} root @param {string} path */
function separateTargets(graph, root, path) {
  const routes = graph.inclusions.get(path);
  if (routes?.length !== 2 || !routes.every(edge => edge.relocated && !edge.test && !edge.proof)) return false;
  const owners = new Set(routes.map(edge => uniqueTarget(graph, root, edge.parent)));
  return owners.has("host") && owners.has("wasm");
}

// Never change test, serialization or ownership reachability. Only the
// visibility intersection of a complete paired compiler run can use this.
/** @param {Graph} graph @param {string} root
 * @param {{sites:ReadonlySet<string>|null, reason:string|null, paired?:boolean}} evidence */
export function ambiguousSites(graph, root, evidence) {
  if (!evidence.sites || evidence.reason !== null || evidence.paired !== true) return graph.shared;
  const owners = graph.inclusions.get(root);
  if (graph.unverified || owners?.length !== 1 || owners[0]?.parent !== "" || owners[0]?.test) return graph.shared;
  const separate = new Set([...graph.shared].filter(path => separateTargets(graph, root, path)));
  return remainingShared(graph, separate);
}

// A file reached through a single explicit sibling module cannot have
// more active instances than its parent. Propagate only from proven
// host/Wasm splits. An extra route, including a test route, breaks the
// chain. Starting at those splits leaves cycles without a proof.
/** @param {Graph} graph @param {Set<string>} separate */
function remainingShared(graph, separate) {
  /** @type {Map<string,string[]>} */
  const children = new Map();
  for (const path of graph.shared) {
    const routes = graph.inclusions.get(path);
    const edge = routes?.[0];
    if (!edge || routes?.length !== 1 || !edge.relocated || edge.test || edge.proof || edge.included ||
        dirname(path) !== dirname(edge.parent) || !graph.shared.has(edge.parent) ||
        !graph.reachable.has(path) || graph.tests.has(path)) continue;
    const list = children.get(edge.parent) ?? [];
    list.push(path);
    children.set(edge.parent, list);
  }
  const remaining = new Set(graph.shared);
  for (const parent of separate) {
    remaining.delete(parent);
    for (const child of children.get(parent) ?? []) separate.add(child);
  }
  return remaining;
}

/** @param {string} file @param {string} source @param {ReadonlySet<string>} tracked */
function crossesPackage(file, source, tracked) {
  let directory = source;
  if (tracked.has(directory + "Cargo.toml")) return true;
  for (const part of file.slice(source.length).split("/").slice(0, -1)) {
    directory += part + "/";
    if (tracked.has(directory + "Cargo.toml")) return true;
  }
  return false;
}

/** @param {Graph} graph @param {string} source @param {ReadonlySet<string>} tracked */
function productionChildren(graph, source, tracked) {
  /** @type {Map<string, string[]>} */
  const children = new Map();
  for (const [file, edges] of graph.inclusions) {
    if (!file.startsWith(source) || !tracked.has(file) || !file.endsWith(".rs") ||
        edges.length !== 1 || graph.shared.has(file) || graph.tests.has(file)) continue;
    const edge = edges[0];
    if (!edge || edge.test || edge.proof || !edge.parent) continue;
    const group = children.get(edge.parent) ?? [];
    group.push(file);
    children.set(edge.parent, group);
  }
  return children;
}

// A nested library root can import handwritten siblings via #[path].
// Extend staging along unique production routes in the same Cargo package.
// Neighbouring files and test-only imports cannot supply compiler evidence.
/** @param {Graph} graph @param {string} root @param {string|undefined} manifest
 * @param {ReadonlySet<string>} tracked */
export function siblingModules(graph, root, manifest, tracked) {
  const result = new Set();
  if (!manifest || graph.unverified || graph.shared.has(root)) return result;
  const source = manifest.slice(0, -"Cargo.toml".length) + "src/";
  if (!root.startsWith(source) || root.indexOf("/", source.length) === -1) return result;
  const children = productionChildren(graph, source, tracked);
  const pending = new Set([root]);
  for (const parent of pending) {
    for (const file of children.get(parent) ?? []) {
      if (crossesPackage(file, source, tracked)) continue;
      pending.add(file);
      result.add(file);
    }
  }
  return result;
}
