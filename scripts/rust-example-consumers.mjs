// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { verifiedReceipt } from "./mixed-projections.mjs";
import { recheckedProjection } from "./provenance.mjs";
import { approvedLock } from "./rust-cargo-visibility.mjs";
import { reviewedAliasSupplier } from "./rust-cargo-siblings.mjs";
import { declarationIndex, rustItems, rustTokenGroups, rustTokens } from "./rust-native-declarations.mjs";
import { verifiedInstalledGraph } from "./sdk-test-programs.mjs";

/** @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} Graph
 * @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {ReadonlyMap<string,unknown>} Sites
 * @typedef {readonly [string,string,number,number]} Call */

const directory = "examples/quickstart/rust";
const src = directory + "/src/";
const main = src + "main.rs";
const lock = directory + "/Cargo.lock";

/** @param {unknown} value @returns {value is Readonly<Record<string,unknown>>} */
function record(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// A binary with a companion library can share the same source. Require
// one ordinary binary root and verify every route into each module below.
/** @param {Sources} sources @param {Graph} graph */
export function privateBinary(sources, graph) {
  const files = sources.trackedFiles;
  const manifest = sources.cargo().get(directory);
  const pkg = manifest?.package;
  if (!manifest || !record(pkg) || pkg.publish !== false || !record(manifest.workspace)) return false;
  if (["lib", "bin", "example", "bench", "test", "features"].some(key => key in manifest) ||
      ["build", "autolib", "autobins", "links"].some(key => key in pkg)) return false;
  if (!files.has(main) || graph.unverified || !graph.reachable.has(main) || graph.tests.has(main)) return false;
  const route = graph.inclusions.get(main);
  if (route?.length !== 1 || route[0]?.parent !== "" || route[0]?.test) return false;
  for (const file of files) {
    if (file === src + "lib.rs" || file === directory + "/build.rs" || file.startsWith(src + "bin/") ||
        (file.startsWith(src) && file.endsWith("/Cargo.toml"))) return false;
  }
  return true;
}

// Accept direct fallible calls in the entry block, never an occurrence in
// a closure, argument, macro, inner function or conditional branch.
/** @param {Tokens} tokens @param {number} start @param {number} end @param {Map<number,number>} groups */
function fallibleCalls(tokens, start, end, groups) {
  /** @type {Map<string,number>} */
  const calls = new Map();
  const block = tokens.slice(start, end);
  // Local imports and nested items can rebind an otherwise exact path.
  if (block.some(t => ["use", "fn", "mod", "macro_rules", "#"].includes(t.value))) return calls;
  for (let i = start; i < end; i++) {
    const next = groups.get(i);
    if (next !== undefined) { i = next; continue; }
    if (tokens[i]?.value !== "let" || tokens[i + 2]?.value !== "=") continue;
    if (i !== start && ![";", "}"].includes(tokens[i - 1]?.value ?? "")) continue;
    const base = i + 3;
    const open = tokens[base + 1]?.value === "(" ? base + 1 : base + 4;
    if (tokens[open]?.value !== "(" || open === base + 4 &&
        (tokens[base + 1]?.value !== ":" || tokens[base + 2]?.value !== ":")) continue;
    const close = groups.get(open);
    if (!close || tokens[close + 1]?.value !== "?" || tokens[close + 2]?.value !== ";") continue;
    const key = tokens.slice(base, open).map(t => t.value).join("");
    const line = tokens[base]?.line;
    if (line && !calls.has(key) && /^[a-z][a-z0-9_]*(?:::[a-z][a-z0-9_]*)?$/u.test(key)) calls.set(key, line);
  }
  discardShadowed(block, calls);
  return calls;
}

/** @param {Tokens} block @param {Map<string,number>} calls */
function discardShadowed(block, calls) {
  // A bare identifier must occur only as a callee. Even destructuring
  // into a name imported above can silently redirect a later call.
  for (const [i, token] of block.entries()) {
    if (block[i + 1]?.value !== "(") calls.delete(token.value);
  }
}

/** @param {string} text */
export function entryCalls(text) {
  const tokens = rustTokens(text);
  const groups = rustTokenGroups(tokens);
  if (!groups) return;
  const items = [...rustItems(tokens, groups, 0, tokens.length)];
  const entries = items.filter(({ item }) => tokens[item]?.value === "fn" && tokens[item + 1]?.value === "main");
  const entry = entries[0];
  if (entries.length !== 1 || !entry || entry.item !== entry.start || tokens[entry.body]?.value !== "{") return;
  const calls = fallibleCalls(tokens, entry.body + 1, entry.end - 1, groups);
  const resolved = new Map(calls);
  for (const { start, end } of items) {
    const row = tokens.slice(start, end).map(t => t.value);
    if (row[0] !== "use" || row[2] !== ":" || row[3] !== ":") continue;
    if (row.length === 8 && row[5] === "as" && row[7] === ";") {
      const line = calls.get(row[6] ?? "");
      if (line) resolved.set(row[1] + "::" + row[4], line);
    }
    if (row[4] !== "{" || row.at(-2) !== "}" || row.at(-1) !== ";") continue;
    const list = row.slice(5, -2);
    if (!list.every((part, i) => i % 2 === 1 ? part === "," : /^\w+$/u.test(part))) continue;
    for (const name of list) {
      const line = calls.get(name);
      if (line) resolved.set(row[1] + "::" + name, line);
    }
  }
  return resolved;
}

/** @param {Graph} graph @param {string} file */
function binaryModule(graph, file) {
  const edges = graph.inclusions.get(file);
  const edge = edges?.[0];
  if (edges?.length !== 1 || edge?.parent !== main || !edge.module || edge.test ||
      edge.relocated || edge.included || file !== src + edge.module + ".rs") return;
  if (graph.reachable.has(file) && !graph.shared.has(file) && !graph.tests.has(file)) return edge.module;
}

// The observed entry calls bind syntax to the compiled executable. Retain
// independent checks on every data type, codec, attribute and function body.
/** @param {Sources} sources @param {Graph} graph */
export function executableHelpers(sources, graph) {
  const calls = entryCalls(sources.readText(main));
  if (!calls) return;
  /** @type {Call[]} */
  const records = [];
  /** @type {Map<string,Set<number>>} */
  const sites = new Map();
  for (const file of graph.inclusions.keys()) {
    const module = binaryModule(graph, file);
    if (!module) continue;
    const text = sources.readText(file);
    const tokens = rustTokens(text);
    const pairs = rustTokenGroups(tokens);
    if (!pairs) return;
    const direct = new Set([...rustItems(tokens, pairs, 0, tokens.length)]
      .filter(item => item.start === item.item && tokens[item.item]?.value === "pub" &&
        tokens[item.item + 1]?.value === "fn" && tokens[item.body]?.value === "{")
      .map(item => item.start));
    const indices = new Set();
    for (const site of declarationIndex(text).values()) {
      if (site?.kind !== "fn" || site.unsafe || !direct.has(site.index)) continue;
      const call = calls.get(module + "::" + site.name);
      const line = tokens[site.index]?.line;
      if (!call || !line) continue;
      records.push([file, site.name, line, call]);
      indices.add(site.index);
    }
    if (indices.size) sites.set(file, indices);
  }
  return { sites, records };
}

/** @param {string} graph @param {string} lockDigest @param {readonly Call[]} records */
export function executableInventory(graph, lockDigest, records) {
  return createHash("sha256").update(JSON.stringify([graph, lockDigest, [...records].sort()])).digest("hex");
}

// Detached composition inputs are still checked in their own right. They
// cannot affect a binary proof if their entire inclusion component stays
// outside the binary and the independently reviewed staging inputs match.
// A compiler failure, unresolved include or new route must still block it.
/** @param {Graph} graph @param {Sites} unknown */
export function separateInputs(graph, unknown) {
  if (graph.unverified) return false;
  for (const [path, info] of unknown) {
    if (!record(info) || info.detached !== true || info.crateRoot !== path || info.unresolved !== undefined ||
        path.startsWith(directory + "/") || graph.reachable.has(path) || graph.tests.has(path) ||
        !graph.inclusions.has(path)) return false;
  }
  return separateRoutes(graph, unknown);
}

/** @param {Graph} graph @param {Sites} unknown */
function separateRoutes(graph, unknown) {
  for (const [child, edges] of graph.inclusions) {
    if (!unknown.has(child)) {
      if (edges.some(edge => unknown.has(edge.parent))) return false;
      continue;
    }
    // A conditional edge from a binary can be absent from production
    // reachability. Check the parents explicitly, including test edges.
    for (const edge of edges) {
      const parent = edge.parent;
      if (unknown.has(parent)) continue;
      if (!parent || parent.startsWith(directory + "/") || !edge.relocated || edge.test ||
          !graph.inclusions.has(parent) || !graph.tests.has(parent) ||
          graph.reachable.has(parent) || graph.shared.has(parent)) return false;
    }
  }
  return true;
}

/** @param {Sources} sources @param {Graph} graph @param {Sites} unknown */
function isolatedBinary(sources, graph, unknown) {
  if (!unknown.size) return true;
  if (!separateInputs(graph, unknown)) return false;
  const inputs = [];
  for (const path of [...unknown.keys()].sort()) {
    if (!sources.trackedFiles.has(path) || sources.generated?.has(path)) return false;
    inputs.push([path, createHash("sha256").update(sources.readText(path)).digest("hex")]);
  }
  // Staging can relocate relative paths. Bind the detached files as one
  // set alongside the installed graph, which also covers their drivers.
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex") ===
    "e21b55f654f6e1f40021558156fec13f10469c58c609d18b69d5e018188d4d14";
}

/** @param {Sources} sources @param {Graph} graph @param {Map<string,Set<number>>} internal
 * @param {Sites} unknown @param {Sites} failures */
export function reviewedExamples(sources, graph, internal, unknown, failures) {
  if (failures.size || !sources.trackedFiles.has(lock) || !privateBinary(sources, graph) ||
      !isolatedBinary(sources, graph, unknown)) return;
  const receipt = recheckedProjection(sources.generatorInputs);
  if (!receipt || !verifiedReceipt(receipt)) return;
  const digest = createHash("sha256").update(sources.readText(lock)).digest("hex");
  if (!approvedLock(lock, digest, process.env) || !reviewedAliasSupplier(sources)) return;
  const installed = verifiedInstalledGraph(sources.trackedFiles, sources.readText);
  if (!installed) return;
  const helpers = executableHelpers(sources, graph);
  // The locked executable's entry MIR and execution profile agree on all
  // fourteen definitions and their call counts. A different signature, call
  // site, manifest or installation must establish its own observations.
  if (!helpers || executableInventory(installed, digest, helpers.records) !==
      "e9103b6401246d1abe26d231ef37e4ae3d59fee065e03f3849121d4d172d7ae3") return;
  for (const [file, indices] of helpers.sites) {
    if (!internal.has(file)) internal.set(file, indices);
  }
}
