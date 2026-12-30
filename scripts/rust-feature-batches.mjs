// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { runtimeManifests } from "./rust-identity-builds.mjs";
import { createHash } from "node:crypto";

/** @typedef {Record<string,unknown>} Definitions
 * @typedef {{deadline:number, observe:(row:string[], wasm:boolean)=>void}} Batch
 * @typedef {{sites:Set<string>|null, reason:string|null}} Evidence
 * @typedef {{manifests:readonly string[], features:string, switches:string[], count:number}} Partition */

const limit = 768;

// Only exact, local Cargo feature implications merge configurations.
// Dependency features and weak activation stay in Cargo's own resolver.
/** @param {string[]} names @param {Definitions} [definitions] @returns {string[][] | null} */
export function featureBuilds(names, definitions = {}) {
  // Allow space for provider-free negative checks as well as supported builds.
  // Independent toggles still stop short of a ten-dimensional power set.
  if (names.length >= limit) return null;
  const local = new Set(names);
  /** @type {Map<string, string[]>} */
  const builds = new Map([["[]", []]]);
  for (const name of names) {
    const enabled = new Set([name]);
    for (const feature of enabled) {
      const edges = definitions[feature];
      if (!Array.isArray(edges)) continue;
      for (const edge of edges) if (local.has(edge)) enabled.add(edge);
    }
    for (const previous of [...builds.values()]) {
      if (previous.includes(name)) continue;
      const next = [...new Set([...previous, ...enabled])].sort();
      builds.set(JSON.stringify(next), next);
      if (builds.size > limit) return null;
    }
  }
  return [...builds.values()];
}

// These decisions concern only the iteration order. No feature or target is
// unsupported merely because it was absent from one of the other batches.
/** @type {Map<string,Partition>} */
const plans = new Map([
  ["crates/application/Cargo.toml", {
    manifests: ["a5cbfc4640765ddca3256e0b9f378fb40e2b9e5befe83909230540bf4e1c7f8d"],
    features: "58a43efcc5541ef482ab2abd55e2b0b1bdbb43e4125931b5257658a5a91f43d6",
    switches: ["default", "eudi-registrar-read", "tenant-read", "verifier-read", "wallet-session"],
    count: 8088,
  }],
  ["crates/crypto/signer/Cargo.toml", {
    manifests: ["02e30ffea467c85e7cdee7906ab83daa2f43c8cf1a06fed22752e535d94000f7"],
    features: "1fc24c3406b81f539d370d46b987988f91e2628a79334a233966aff8a62c84fd",
    switches: ["default", "native", "wasm"],
    count: 2048,
  }],
  ["crates/runtime/Cargo.toml", {
    manifests: [runtimeManifests.original, runtimeManifests.wasmEntropy],
    features: "85a33570bb179c8e461bae871e0dd259e72c52471dac9fa9ee0f01bfe1e44fb5",
    switches: ["default", "native-zk-verifier", "sqlite-did-updates", "sqlite-trust-list"],
    count: 2884,
  }],
]);

// Explicit provider activation now implies the local Trust feature.
// The raw selections are unchanged but more resolve to the same closure.
const optionalRuntime = {
  manifests: [runtimeManifests.optional],
  features: "896c5613423370a42265086cd0f9c58ccc25dc1cdc8865aa4508a6734a0a90cd",
  switches: ["default", "native-zk-verifier", "sqlite-did-updates", "sqlite-trust-list"],
  count: 1443,
};

/** @param {string} text */
const digest = text => createHash("sha256").update(text).digest("hex");

/** @param {string} path @param {string} manifestDigest @param {Definitions} definitions */
function featurePartition(path, manifestDigest, definitions) {
  const plan = path === "crates/runtime/Cargo.toml" && manifestDigest === runtimeManifests.optional
    ? optionalRuntime : plans.get(path);
  if (!plan || !plan.manifests.includes(manifestDigest)) return;
  const names = Object.keys(definitions).sort();
  if (names.length >= limit) return;
  /** @type {Record<string,string[]>} */
  const edges = Object.create(null);
  // No feature may imply a split variable. This makes assignments disjoint,
  // and removing the split variables leaves a closed local implication graph.
  const { switches, count } = plan;
  for (const name of names) {
    const values = definitions[name];
    if (!Array.isArray(values) || values.some(dep => typeof dep !== "string" || switches.includes(dep))) return;
    edges[name] = [...values];
  }
  if (digest(JSON.stringify(names.map(name => [name, edges[name]]))) !== plan.features) return;
  const remaining = featureBuilds(names.filter(name => !switches.includes(name)), edges);
  const assignments = featureBuilds(switches);
  if (!remaining || assignments?.length !== 2 ** switches.length) return;
  return { count, remaining, assignments, definitions: edges };
}

/** @param {string[]} assignment @param {Definitions} definitions @param {string[][]} remaining */
function closeBatch(assignment, definitions, remaining) {
  const fixed = new Set(assignment);
  for (const name of fixed) {
    const deps = definitions[name];
    if (!Array.isArray(deps)) return;
    for (const dependency of deps) if (Object.hasOwn(definitions, dependency)) fixed.add(dependency);
  }
  /** @type {Map<string,string[]>} */
  const rows = new Map();
  for (const partial of remaining) {
    const row = [...new Set([...partial, ...fixed])].sort();
    rows.set(JSON.stringify(row), row);
  }
  return [...rows.values()];
}

/** @typedef {{jobs:string[][][], count:number, deadline:number}} Schedule
 * @typedef {(rows:string[][], batch:Batch)=>Evidence} Run */

/** @param {string} path @param {string} manifestDigest @param {Definitions} definitions @param {boolean} authorized */
export function schedule(path, manifestDigest, definitions, authorized) {
  const plan = authorized && featurePartition(path, manifestDigest, definitions);
  if (!plan) return;
  const deadline = performance.now() + 3_600_000;
  const jobs = [];
  for (const assignment of plan.assignments) {
    const rows = closeBatch(assignment, plan.definitions, plan.remaining);
    if (!rows?.length || rows.length * 2 > limit) return;
    jobs.push(rows);
  }
  if (jobs.reduce((sum, rows) => sum + rows.length, 0) !== plan.count) return;
  return { jobs, deadline, count: plan.count };
}

/** @param {Schedule} plan @param {Run} run */
export function consume(plan, run) {
  const incomplete = { sites: null, reason: "incomplete feature partition" };
  const { deadline } = plan;
  let seen = 0;
  let common;
  for (const rows of plan.jobs) {
    if (!rows?.length || rows.length * 2 > limit || performance.now() >= deadline) return incomplete;
    const count = rows.length;
    const expected = new Set(rows.flatMap(row => [JSON.stringify([row, false]), JSON.stringify([row, true])]));
    let valid = true;
    const evidence = run(rows, {
      deadline,
      observe(row, wasm) {
        if (!expected.delete(JSON.stringify([row, wasm]))) valid = false;
      },
    });
    if (!evidence.sites || evidence.reason !== null) return evidence.sites ? incomplete : evidence;
    if (!valid || expected.size || count !== rows.length) return incomplete;
    seen += count;
    // Only a proof for *every* assignment can establish privacy. In particular,
    // an inactive declaration in a batch cannot create a new private site.
    if (!common) common = new Set(evidence.sites);
    else for (const site of common) if (!evidence.sites.has(site)) common.delete(site);
  }
  return common && seen === plan.count && performance.now() < deadline ? { sites: common, reason: null } : incomplete;
}

/** @param {string} path @param {string} manifestDigest @param {Definitions} definitions
 * @param {(rows:string[][], batch:Batch) => Evidence} run @param {boolean} authorized @returns {Evidence} */
export function verifyPartition(path, manifestDigest, definitions, run, authorized) {
  const plan = schedule(path, manifestDigest, definitions, authorized);
  if (!plan) return { sites: null, reason: "distinct feature configurations exceed the verification budget" };
  return consume(plan, run);
}
