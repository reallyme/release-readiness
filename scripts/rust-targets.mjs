// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";

import { MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {Readonly<{parent: string, test: boolean}>} Edge
 * @typedef {Map<string, Edge[]>} Graph
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: (path:string) => string,
 * cargo: ReturnType<typeof import("./cargo-manifests.mjs").cargoManifestReader>}>} Sources
 */

/** @param {Graph} graph @param {string} path @param {string} parent @param {boolean} test */
function connect(graph, path, parent, test) {
  graph.get(path)?.push({ parent, test });
}

// Only an unconditional test guard proves that this edge is absent in
// production. cfg(any(test, feature = ...)) and cfg_attr cannot do so.
/** @param {Tokens} tokens @param {number} index */
function attributes(tokens, index) {
  let cursor = index - 1;
  if (tokens[cursor]?.value === ")") {
    while (cursor >= 0 && tokens[cursor]?.value !== "(") cursor--;
    cursor--;
  }
  if (tokens[cursor]?.value === "pub") cursor--;
  let test = false;
  const conditional = [];
  /** @type {string | undefined} */
  let path;
  while (cursor >= 0 && tokens[cursor]?.value === "]") {
    const end = cursor;
    while (cursor >= 0 && tokens[cursor]?.value !== "[") cursor--;
    if (tokens[cursor - 1]?.value !== "#") break;
    const attr = tokens.slice(cursor + 1, end);
    if (attr.map(t => t.value).join(" ") === "cfg ( test )") test = true;
    if (attr[0]?.value === "path" && attr[1]?.value === "=") path = attr[2]?.literal;
    if (attr[0]?.value === "cfg_attr") {
      for (const [i, part] of attr.entries()) {
        const target = attr[i + 2]?.literal;
        if (part.value === "path" && attr[i + 1]?.value === "=" && target) conditional.push(target);
      }
    }
    cursor -= 2;
  }
  return { test, path, conditional };
}

// Track inline modules as well as file modules. The base for a path
// attribute changes at an inline module boundary, while include! remains
// relative to the file containing the invocation.
/** @param {Graph} graph @param {string} file @param {Tokens} tokens @param {boolean} root */
function collectEdges(graph, file, tokens, root) {
  const dir = posix.dirname(file);
  const base = root || /(?:^|\/)(?:main|lib|mod)\.rs$/u.test(file) ? dir : file.slice(0, -3);
  const outer = { base, dir, test: false };
  const scopes = [outer];
  let child;
  for (const [i, token] of tokens.entries()) {
    const scope = scopes.at(-1) ?? outer;
    if (token.value === "{") {
      scopes.push(child ?? scope);
      child = undefined;
    }
    if (token.value === "}") scopes.pop();
    if (token.value === "include" && tokens[i + 1]?.value === "!") {
      const target = tokens[i + 3]?.literal;
      if (!target || target.includes("\\")) return false;
      connect(graph, posix.join(dir, target), file, scope.test);
    }
    if (token.value !== "mod") continue;
    const name = tokens[i + 1]?.value;
    const delimiter = tokens[i + 2]?.value;
    if (!name || (delimiter !== ";" && delimiter !== "{")) continue;
    const attr = attributes(tokens, i);
    const guarded = scope.test || attr.test;
    if (delimiter === "{") {
      if (attr.conditional.length) return false;
      const location = attr.path ? posix.join(scope.dir, attr.path) : posix.join(scope.base, name);
      child = { base: location, dir: location, test: guarded };
    } else {
      for (const path of attr.conditional) connect(graph, posix.join(scope.dir, path), file, guarded);
      if (attr.path) connect(graph, posix.join(scope.dir, attr.path), file, guarded);
      else {
        connect(graph, posix.join(scope.base, name + ".rs"), file, guarded);
        connect(graph, posix.join(scope.base, name, "mod.rs"), file, guarded);
      }
    }
  }
  return true;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** @param {Graph} graph @param {Sources} sources */
function targets(graph, { cargo, trackedFiles }) {
  const roots = new Set();
  for (const [dir, manifest] of cargo()) {
    if (!record(manifest.package)) continue;
    for (const key of ["test", "lib", "bin", "example", "bench"]) {
      const targets = key === "lib" ? [manifest.lib] : manifest[key];
      if (!Array.isArray(targets)) continue;
      for (const item of targets) {
        if (!record(item) || typeof item.path !== "string") continue;
        const path = posix.join(dir, item.path);
        roots.add(path);
        connect(graph, path, "", key === "test");
      }
    }
    const build = manifest.package.build;
    if (typeof build === "string") connect(graph, posix.join(dir, build), "", false);
    if (manifest.package.autotests === false) continue;
    const prefix = posix.join(dir, "tests") + "/";
    for (const path of trackedFiles) {
      if (!path.startsWith(prefix) || !/^[^/]+(?:\/main)?\.rs$/u.test(path.slice(prefix.length))) continue;
      roots.add(path);
      connect(graph, path, "", true);
    }
  }
  return roots;
}

// A helper is test-only if every incoming edge is guarded or originates
// in another test-only file. Unattached files and cycles default to governed.
/** @param {Sources} sources */
export function rustTestTargets(sources) {
  /** @type {Graph} */
  const graph = new Map();
  for (const path of sources.trackedFiles) if (path.endsWith(".rs")) graph.set(path, []);
  if (!graph.size) return new Set();
  const roots = targets(graph, sources);
  for (const path of graph.keys()) {
    if (/(?:^|\/)(?:src\/(?:lib|main|bin\/[^/]+(?:\/main)?)|build)\.rs$/u.test(path)) connect(graph, path, "", false);
    const text = sources.readText(path);
    if (!/\b(?:mod|include)\b/u.test(text)) continue;
    if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return new Set();
    let valid = true;
    const tokens = tokenize(text, "rs", () => { valid = false; });
    // A dynamic include may refer to an otherwise test-only file. Without
    // a complete graph there is no basis for relaxing production checks.
    if (!valid || !collectEdges(graph, path, tokens, roots.has(path))) return new Set();
  }
  /** @type {Map<string, string[]>} */
  const children = new Map();
  /** @type {Map<string, number>} */
  const pending = new Map();
  const queue = [];
  for (const [file, parents] of graph) {
    if (!parents.length) continue;
    let dependencies = 0;
    for (const edge of parents) {
      if (edge.test) continue;
      dependencies++;
      if (!children.has(edge.parent)) children.set(edge.parent, []);
      children.get(edge.parent)?.push(file);
    }
    if (dependencies) pending.set(file, dependencies);
    else queue.push(file);
  }
  const tests = new Set(queue);
  for (const parent of queue) {
    for (const child of children.get(parent) ?? []) {
      const remaining = (pending.get(child) ?? 0) - 1;
      pending.set(child, remaining);
      if (remaining === 0) {
        tests.add(child);
        queue.push(child);
      }
    }
  }
  return tests;
}
