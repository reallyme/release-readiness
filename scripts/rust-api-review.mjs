// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { cargoManifestReader } from "./cargo-manifests.mjs";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";
import { CONTRACT_SUFFIX, MAX_DEPTH, MAX_SOURCE_BYTES, nameKey } from "./protobuf-lex.mjs";
import { libraryRoots } from "./rust-cargo-visibility.mjs";
import { rustDeclaration, rustItems, rustTokenGroups, rustTokens } from "./rust-native-declarations.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {import("./rust-native-declarations.mjs").Item} Item
 * @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} Graph
 * @typedef {Readonly<{names: ReadonlyMap<string, unknown>, operations: ReadonlySet<string>}>} Schema
 * @typedef {Readonly<{identity: string, index: number, name: string, line: number, kind: string}>} Entry
 * @typedef {Readonly<{owner?: Entry, declaration: Entry}>} Callable
 * @typedef {Readonly<{root: string, file: string, crate: string, owner: string, entry: Entry}>} Match
 */

// The trusted launcher selects a read-only snapshot of reviewed sources.
// The candidate cannot opt in by adding a file or mutating the environment
// when its checker loads. No code from the reference tree is executed.
const reference = process.env.RELEASE_READINESS_CI_RUST_API_ROOT;
export const rustReviewEnabled = reference !== undefined;
const MAX_REVIEW_BYTES = 64 * 1024 * 1024;

/** @param {string} dir @param {string} path */
function separate(dir, path) {
  const rel = relative(dir, path);
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel);
}

/** @param {string} path */
function readSource(path) {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return;
  if (realpathSync(path) !== path) return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_SOURCE_BYTES) return;
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) return;
      offset += count;
    }
    if (fstatSync(fd).size !== bytes.length) return;
    const text = bytes.toString("utf8");
    if (!/[\0\uFFFD]/u.test(text)) return text;
  } finally {
    closeSync(fd);
  }
}

/** @param {string | undefined} root @param {ReadonlySet<string>} tracked @param {ReadonlySet<string>} authored */
function approvedSources(root, tracked, authored) {
  if (!root || !reference || !isAbsolute(reference)) return;
  const checkout = realpathSync(root);
  const directory = realpathSync(reference);
  if (!separate(checkout, directory) || !separate(directory, checkout) || !statSync(directory).isDirectory()) return;
  /** @type {Map<string,string>} */
  const files = new Map();
  let bytes = 0;
  for (const path of tracked) {
    if (!/(?:^|\/)Cargo\.toml$/u.test(path) && !(path.endsWith(".rs") && authored.has(path))) continue;
    if (!isSafeRepoPath(path)) return;
    const source = readSource(join(directory, path));
    if (source === undefined) continue;
    bytes += Buffer.byteLength(source);
    if (bytes > MAX_REVIEW_BYTES) return;
    files.set(path, source);
  }
  const trackedFiles = new Set(files.keys());
  /** @param {string} file */
  const readText = file => files.get(file) ?? "";
  return { trackedFiles, readText, cargo: cargoManifestReader(trackedFiles, readText) };
}

const primitive = /^(?:bool|char|str|[iu](?:8|16|32|64|128|size)|f32|f64)$/u;
const identifier = /^[a-zA-Z_]\w*$/u;
const punctuation = new Set(["&", "(", ")", "[", "]", ",", ":", ";", "<", ">", "-", "'"]);
const boundary = /^(?:ffi|abi|wasm|extern|wasm_bindgen|export_name|no_mangle|link_name|serde|prost|buffa|Serialize|Deserialize|Message)$/u;
const codec = /(?:^|_)(?:serialize|deserialize|encode|decode|json|protobuf|wire|ffi|abi|wasm|impl)(?:_|$)/iu;

// Accept a closed set of Rust types. An imported type, associated type,
// pointer, const expression or macro could introduce a wire or ABI type even
// when its spelling was unchanged in the reviewed revision.
/** @param {Tokens} tokens @param {boolean} method */
function localTypes(tokens, method) {
  return tokens.every(({ value }, i) => {
    if (value === ":" && tokens[i + 1]?.value === ":") return false;
    if (primitive.test(value) || punctuation.has(value) || /^\d$/u.test(value)) return true;
    if (value === "mut" || (method && ["self", "Self"].includes(value))) return true;
    if (!identifier.test(value)) return false;
    if (tokens[i - 1]?.value === "'") return true;
    return tokens[i + 1]?.value === ":" && tokens[i + 2]?.value !== ":";
  });
}

/** @param {Tokens} tokens */
function hasShadowing(tokens) {
  let importing = false;
  for (const [i, { value }] of tokens.entries()) {
    if (value === "use") importing = true;
    if (value === ";") importing = false;
    if (importing && (value === "*" || primitive.test(value))) return true;
    if (!primitive.test(value)) continue;
    const raw = tokens[i - 1]?.value === "#" && tokens[i - 2]?.value === "r";
    if (/^(?:type|struct|enum|union|mod|trait)$/u.test(tokens[i - (raw ? 3 : 1)]?.value ?? "")) return true;
  }
  return false;
}

/** @param {Tokens} tokens */
function closedModule(tokens) {
  // An item macro could introduce a same-spelled type, even when the
  // method itself contains no macro invocation or type alias.
  let depth = 0;
  for (const [i, { value }] of tokens.entries()) {
    if (value === "{") depth++;
    if (value === "}") depth--;
    if (boundary.test(value) || value === "macro_rules" || value === "include") return false;
    if (depth === 0 && value === "!" && tokens[i - 1]?.value !== "#") return false;
    if (value === "#" && tokens[i + 1]?.value === "!" && !["allow", "deny", "warn", "forbid"].includes(tokens[i + 3]?.value ?? "")) return false;
  }
  return !hasShadowing(tokens);
}

/** @param {Tokens} tokens @param {Item} item @param {Item | undefined} outer */
function entry(tokens, item, outer) {
  const matched = rustDeclaration(tokens, item, outer, false);
  const line = tokens[item.item]?.line;
  if (!matched || !line) return;
  const { name, index, kind } = matched.site;
  return { name, index, kind: kind === "fn" ? "function" : kind, identity: matched.identity, line };
}

/** @param {Tokens} tokens @param {Item} item @param {Schema} schema */
function handle(tokens, item, schema) {
  if (item.start !== item.item) return;
  const start = item.item + 3;
  const tuple = tokens[start]?.value === "(" && tokens[item.body - 1]?.value === ")";
  if (!tuple && (item.body !== start || tokens[item.body]?.value !== "{")) return;
  const owner = entry(tokens, item, undefined);
  if (!owner || owner.kind !== "struct") return;
  if (CONTRACT_SUFFIX.test(owner.name) && !/(?:Options|Policy|Request|Response)$/u.test(owner.name)) return;
  const key = nameKey(owner.name);
  if (schema.names.has(key) || schema.names.has(key.replace(/(?:model|wire|record|data)$/u, ""))) return;
  if (!localTypes(tokens.slice(start + 1, tuple ? item.body - 1 : item.end - 1), false)) return;
  return owner;
}

/** @param {Tokens} tokens @param {Item} item @param {Item | undefined} outer @param {Schema} schema */
function callable(tokens, item, outer, schema) {
  const attrs = tokens.slice(item.start, item.item);
  if (attrs.some(t => !["#", "[", "]", "must_use", "inline"].includes(t.value))) return;
  const fn = item.item + (tokens[item.item + 1]?.value === "const" ? 2 : 1);
  if (tokens[fn]?.value !== "fn") return;
  const name = tokens[fn + 1]?.value;
  if (!name || schema.operations.has(nameKey(name)) || codec.test(name)) return;
  const signature = tokens.slice(fn + 2, item.body);
  if (!localTypes(signature, outer !== undefined)) return;
  // Only lifetime parameters are closed over the approved Rust types.
  if (signature[0]?.value === "<") {
    const end = signature.findIndex(t => t.value === ">");
    if (end < 0 || signature.slice(1, end).some((t, i) =>
      !["'", ",", ":"].includes(t.value) && signature[i]?.value !== "'")) return;
  }
  const body = tokens.slice(item.body + 1, item.end - 1);
  if (body.some(t => codec.test(t.value) || schema.names.has(nameKey(t.value)))) return;
  return entry(tokens, item, outer);
}

// A module function and a same-named inherent function are separate APIs.
// Only the latter can use Self, bound to a same-module opaque owner.
// Keep duplicate identities ambiguous in both trees.
/** @param {Tokens} tokens @param {Schema} schema */
function callables(tokens, schema) {
  /** @type {Map<string, Callable | undefined>} */
  const result = new Map();
  const pairs = rustTokenGroups(tokens);
  if (!pairs || !closedModule(tokens)) return result;
  const items = [...rustItems(tokens, pairs, 0, tokens.length)];
  /** @type {Map<string,Entry | undefined>} */
  const owners = new Map();
  for (const item of items) {
    if (tokens[item.item + 1]?.value !== "struct") {
      const declaration = callable(tokens, item, undefined, schema);
      if (declaration) {
        const key = declaration.name;
        result.set(key, result.has(key) ? undefined : { declaration });
      }
      continue;
    }
    const name = tokens[item.item + 2]?.value ?? "";
    owners.set(name, owners.has(name) ? undefined : handle(tokens, item, schema));
  }
  for (const outer of items) {
    if (outer.start !== outer.item || tokens[outer.item]?.value !== "impl" || outer.body !== outer.item + 2) continue;
    const owner = owners.get(tokens[outer.item + 1]?.value ?? "");
    if (!owner) continue;
    for (const item of rustItems(tokens, pairs, outer.body + 1, outer.end - 1)) {
      const declaration = callable(tokens, item, outer, schema);
      if (!declaration) continue;
      const key = owner.name + "::" + declaration.name;
      result.set(key, result.has(key) ? undefined : { owner, declaration });
    }
  }
  return result;
}

/** @param {Sources} sources @param {string} file @param {string} name */
function publicModule(sources, file, name) {
  const source = sources.readText(file);
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return false;
  const tokens = rustTokens(source);
  const pairs = rustTokenGroups(tokens);
  if (!pairs) return false;
  let matches = 0;
  for (const { start, item, body } of rustItems(tokens, pairs, 0, tokens.length)) {
    if (start === item && body === item + 3 && tokens[body]?.value === ";" &&
        tokens[item]?.value === "pub" && tokens[item + 1]?.value === "mod" && tokens[item + 2]?.value === name) matches++;
  }
  return matches === 1;
}

// Require one unchanged public module route. A path attribute, include,
// re-export or second target cannot establish which owner is being approved.
/** @param {Sources} sources @param {Sources} approved @param {Graph} graph @param {string} file
 * @param {ReturnType<typeof libraryRoots>} roots */
function library(sources, approved, graph, file, roots) {
  let current = file;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    if (!graph.reachable.has(current) || graph.shared.has(current) || !approved.trackedFiles.has(current)) return;
    if (roots.has(current)) return current;
    const edges = graph.inclusions.get(current);
    const edge = edges?.[0];
    if (edges?.length !== 1 || !edge?.module || !edge.parent || edge.test ||
        !approved.trackedFiles.has(edge.parent) || !publicModule(sources, edge.parent, edge.module) ||
        !publicModule(approved, edge.parent, edge.module)) return;
    current = edge.parent;
  }
}

/** @param {Sources} sources @param {Sources} approved */
function matchingRoots(sources, approved) {
  const roots = libraryRoots(sources);
  const original = libraryRoots(approved);
  for (const [root, item] of roots) {
    const dir = posix.dirname(item.manifest ?? root);
    const lib = sources.cargo().get(dir)?.lib;
    if (!item.manifest || !item.edition || item.crateName === root || !isDeepStrictEqual(item, original.get(root)) ||
        !isDeepStrictEqual(lib, approved.cargo().get(dir)?.lib) ||
        (lib && typeof lib === "object" && ("crate-type" in lib || "proc-macro" in lib))) roots.delete(root);
  }
  return roots;
}

/** @param {string} file @param {string} root @param {string} crate
 * @param {ReturnType<typeof callables>} candidate @param {ReturnType<typeof callables>} approved
 * @param {Match[]} matches @param {Set<string>} drift */
function compare(file, root, crate, candidate, approved, matches, drift) {
  const added = new Set();
  for (const [key, expected] of approved) {
    if (!expected) continue;
    const actual = candidate.get(key);
    if (!actual || actual.owner?.identity !== expected.owner?.identity ||
        actual.declaration.identity !== expected.declaration.identity) {
      drift.add(file);
      continue;
    }
    if (actual.owner && !added.has(actual.owner.index)) {
      matches.push({ file, root, crate, owner: "", entry: actual.owner });
      added.add(actual.owner.index);
    }
    matches.push({ file, root, crate, owner: actual.owner?.name ?? "", entry: actual.declaration });
  }
}

/** @param {Sources} sources @param {Sources} approved @param {Graph} graph
 * @param {ReadonlySet<string>} authored @param {Schema} schema @param {Match[]} matches @param {Set<string>} drift */
function collect(sources, approved, graph, authored, schema, matches, drift) {
  const roots = matchingRoots(sources, approved);
  for (const file of authored) {
    if (!file.endsWith(".rs") || !approved.trackedFiles.has(file)) continue;
    const previous = approved.readText(file);
    if (!/\bfn\b/u.test(previous)) continue;
    const expected = callables(rustTokens(previous), schema);
    if (!expected.size) continue;
    const root = library(sources, approved, graph, file, roots);
    const crate = root && roots.get(root)?.crateName;
    if (!root || !crate) continue;
    const source = sources.readText(file);
    if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) continue;
    compare(file, root, crate.replaceAll("-", "_"), callables(rustTokens(source), schema), expected, matches, drift);
  }
}

/** @param {Sources} sources @param {Graph} graph @param {ReadonlySet<string>} authored
 * @param {Schema} schema @param {string | undefined} root */
export function reviewRustApi(sources, graph, authored, schema, root) {
  /** @type {Match[]} */
  const matches = [];
  /** @type {Set<string>} */
  const drift = new Set();
  let invalid = false;
  if (rustReviewEnabled && !graph.unverified) {
    try {
      const approved = approvedSources(root, sources.trackedFiles, authored);
      if (!approved) invalid = true;
      else collect(sources, approved, graph, authored, schema, matches, drift);
    } catch {
      // A partial read cannot confer approval. Do not expose host paths.
      invalid = true;
      matches.length = 0;
    }
  }
  return {
    invalid, drift, required: new Set(matches.map(match => match.root)),
    /** @param {Pick<ReturnType<typeof import("./rust-visibility.mjs").rustVisibility>, "unknown" | "internal">} visibility */
    finish({ unknown, internal }) {
      /** @type {Map<string,Set<number>>} */
      const sites = new Map();
      /** @type {Set<string>} */
      const symbols = new Set();
      for (const { file, root, crate, owner, entry } of matches) {
        const privateSites = internal.get(file);
        if (unknown.has(file) || unknown.has(root) || !privateSites || privateSites.has(entry.index)) continue;
        const indices = sites.get(file) ?? new Set();
        indices.add(entry.index);
        sites.set(file, indices);
        symbols.add([crate, file, entry.line, entry.kind, owner, entry.name].join("\0"));
      }
      const proof = Object.freeze({});
      receipts.set(proof, symbols);
      return { sites, proof };
    },
  };
}

// Only the exact source declarations that passed the compiler gate can
// authorize a rustdoc item. A name supplied by a consumer is not evidence.
/** @type {WeakMap<object,ReadonlySet<string>>} */
const receipts = new WeakMap();

/** @param {object | undefined} proof @param {import("./semantic-analysis.mjs").PublicSymbol} symbol
 * @param {string | undefined} owner */
export function reviewedRustSymbol(proof, symbol, owner) {
  if (!proof || !symbol.crateName || !symbol.file || !symbol.line || symbol.name !== symbol.originalName) return false;
  if (symbol.kind === "function") {
    if (!owner && !symbol.moduleFunction) return false;
  } else if (symbol.kind !== "struct" || symbol.fields?.length !== 0) return false;
  const key = [symbol.crateName, symbol.file, symbol.line, symbol.kind, owner ?? "", symbol.name];
  return key.every(part => !String(part).includes("\0")) && receipts.get(proof)?.has(key.join("\0")) === true;
}
