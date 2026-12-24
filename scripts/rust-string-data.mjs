// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";
import { metadataDepth } from "./rust-targets.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} Modules
 * @typedef {Readonly<{index: number, namespace?: string}>} Binding
 * @typedef {(path: string, module: string, namespace: string) => boolean} Resolve
 */

/** @param {Tokens} tokens @param {number} i @param {string[]} parts */
function matches(tokens, i, parts) {
  return parts.every((value, n) => tokens[i + n]?.value === value);
}

// Only a literal &str establishes the value. Its initializer still passes
// through the independent payload check, and pub still requires API proof.
/** @param {Tokens} tokens @param {number} index */
function stringDeclaration(tokens, index) {
  const literal = tokens[index + 5];
  return tokens[index - 1]?.value === "const" && literal?.quote === '"' &&
    !/[\\{}[\]]/u.test(literal.literal ?? "") &&
    matches(tokens, index + 1, [":", "&", "str", "=", "<literal>", ";"]);
}

// A flat namespace of string constants admits no conditional or imported
// alternative to the binding. Never search arbitrary nested blocks by name.
/** @param {Tokens} tokens @param {number} start */
function stringNamespace(tokens, start) {
  const namespace = tokens[start + 1]?.value;
  if (!namespace || tokens[start + 2]?.value !== "{") return;
  let index;
  let i = start + 3;
  while (tokens[i]?.value !== "}") {
    if (tokens[i]?.value !== "pub" || !stringDeclaration(tokens, i + 2)) return;
    if (tokens[i + 2]?.value === "JSON") {
      if (index !== undefined) return;
      index = i + 2;
    }
    i += 9;
  }
  if (index !== undefined) return { index, namespace };
}

/** @param {Tokens} tokens @param {Resolve} resolve @param {string} path */
function binding(tokens, resolve, path) {
  let depth = 0;
  /** @type {Binding | undefined} */
  let found;
  for (const [i, { value }] of tokens.entries()) {
    if (["(", "[", "{"].includes(value)) depth++;
    if ([")", "]", "}"].includes(value)) depth--;
    if (depth || (i && ![";", "}"].includes(tokens[i - 1]?.value ?? ""))) continue;
    const start = value === "pub" ? i + 1 : i;
    const item = tokens[start]?.value;
    let next;
    if (item === "const" && tokens[start + 1]?.value === "JSON" && stringDeclaration(tokens, start + 1)) {
      next = { index: start + 1 };
    }
    if (item === "mod") next = stringNamespace(tokens, start);
    if (value === "use") next = importedNamespace(tokens, start, resolve, path);
    if (!next) continue;
    if (found) return;
    found = next;
  }
  if (!depth) return found;
}

/** @param {Tokens} tokens @param {number} start @param {Resolve} resolve @param {string} path */
function importedNamespace(tokens, start, resolve, path) {
  const module = tokens[start + 4]?.value;
  const namespace = tokens[start + 7]?.value;
  if (module && namespace && namespace !== "JSON" &&
      matches(tokens, start, ["use", "crate", ":", ":", module, ":", ":", namespace, ";"]) &&
      resolve(path, module, namespace)) return { index: start + 7, namespace };
}

/** @param {Tokens} tokens @param {number} i @param {Binding} owner */
function dataPosition(tokens, i, owner) {
  const start = owner.namespace ? i - 3 : i;
  if (owner.namespace && !matches(tokens, start, [owner.namespace, ":", ":"])) return false;
  const before = tokens[start - 1]?.value;
  const after = tokens[i + 1]?.value;
  if ((before === "(" || before === ",") && (after === ")" || after === ",")) return true;
  if (before === "{" && after === "}") return true;
  return before === ">" && tokens[start - 2]?.value === "=" && after === ",";
}

/** @param {Tokens} tokens @param {Binding} owner @param {number} i @param {boolean} importing */
function rebound(tokens, owner, i, importing) {
  const value = tokens[i]?.value;
  const before = tokens[i - 1]?.value ?? "";
  if (value === "assert_eq") return importing || before === "!";
  if (value !== owner.namespace || i === owner.index) return false;
  if (before === "mod") return stringNamespace(tokens, i - 1)?.index !== owner.index;
  return importing || ["type", "struct", "enum", "union", "trait", "as", "<"].includes(before);
}

// A nested module starts a new name scope. Inherit the parent binding only
// through an explicit import. Other globs may bind the same name.
/** @param {Tokens} tokens @param {Binding} owner */
function unambiguous(tokens, owner) {
  const blocks = [{ used: false, shadow: false }];
  let importing = false;
  for (const [i, { value }] of tokens.entries()) {
    const block = blocks.at(-1);
    if (!block) return false;
    if (value === "use") importing = true;
    if (value === ";") importing = false;
    if (rebound(tokens, owner, i, importing)) return false;
    if (importing && value === "*" && !matches(tokens, i - 4, ["use", "super", ":", ":", "*", ";"])) block.shadow = true;
    if (value === "JSON" && i !== owner.index) block.used = true;
    if (importing) continue;
    if (value === "{") {
      const nested = tokens[i - 2]?.value === "mod";
      blocks.push({ used: false, shadow: nested && !matches(tokens, i + 1, ["use", "super", ":", ":", "*", ";"]) });
    }
    if (value === "}") {
      blocks.pop();
      if (block.shadow && block.used) return false;
      const parent = blocks.at(-1);
      if (parent && block.used) parent.used = true;
    }
  }
  return blocks.length === 1 && !blocks[0]?.shadow;
}

/** @param {Tokens} tokens @param {Binding} owner */
function stringUses(tokens, owner) {
  if (!unambiguous(tokens, owner)) return;
  const sites = new Set();
  let importing = false;
  let depth = 0;
  let assertion = false;
  for (const [i, { value }] of tokens.entries()) {
    if (!depth) assertion = value === "(" && tokens[i - 1]?.value === "!" && tokens[i - 2]?.value === "assert_eq";
    depth = metadataDepth(tokens, i, depth);
    if (value === "use") importing = true;
    if (value === ";") importing = false;
    if (value !== "JSON") continue;
    if (i !== owner.index && (importing || (depth && !(assertion && depth === 1)) || !dataPosition(tokens, i, owner))) return;
    sites.add(i);
  }
  return sites;
}

// Only a unique sibling module of the same library can establish the
// meaning of an explicit crate import. Shared files, redirects, conditional
// providers and missing sources cannot prove ownership.
/** @param {Modules} modules @param {ReadonlyMap<string, unknown>} roots
 * @param {(path: string) => string} readText @param {(path:string) => boolean} [hasMime] */
export function rustStringData({ inclusions, shared }, roots, readText, hasMime) {
  /** @type {Map<string, string>} */
  const providers = new Map();
  for (const [path, edges] of inclusions) {
    const edge = edges[0];
    if (edges.length !== 1 || !edge?.module || edge.test || shared.has(path) || !roots.has(edge.parent)) continue;
    providers.set(edge.parent + "\0" + edge.module, path);
  }
  /** @type {Map<string, string | undefined>} */
  const cache = new Map();
  /** @type {Resolve} */
  const resolve = (path, module, namespace) => {
    const edges = inclusions.get(path);
    if (edges?.length !== 1 || !edges[0] || shared.has(path)) return false;
    const target = providers.get(edges[0].parent + "\0" + module);
    if (!target || target === path) return false;
    if (!cache.has(target)) {
      const source = readText(target);
      if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return false;
      const tokens = tokenize(source, "rs", () => {});
      const local = binding(tokens, () => false, target);
      cache.set(target, local && stringUses(tokens, local) ? local.namespace : undefined);
    }
    return cache.get(target) === namespace;
  };
  /** @param {string} path @param {Tokens} tokens */
  return (path, tokens) => {
    if (!tokens.some(t => t.value === "JSON")) return;
    if (tokens.some((t, i) => t.value === "JSON" && matches(tokens, i - 3, ["mime", ":", ":"])) &&
        hasMime?.(path)) return mimeComparisons(tokens);
    const owner = binding(tokens, resolve, path);
    return owner && stringUses(tokens, owner);
  };
}

// An external MIME subtype constant is data only in a direct comparison.
// An import, local module or macro could change the meaning of that path.
/** @param {Tokens} tokens */
function mimeComparisons(tokens) {
  const sites = new Set();
  let depth = 0;
  let importing = false;
  for (const [i, { value }] of tokens.entries()) {
    depth = metadataDepth(tokens, i, depth);
    if (value === "use") importing = true;
    if (value === ";") importing = false;
    if (["macro_rules", "include", "macro"].includes(value) || importing && value === "*") return;
    if (value === "mime" && (importing || !matches(tokens, i + 1, [":", ":"]) ||
        [":", "as", "mod", "crate"].includes(tokens[i - 1]?.value ?? ""))) return;
    if (value !== "JSON" || depth || !matches(tokens, i - 3, ["mime", ":", ":"])) continue;
    if (matches(tokens, i - 9, [".", "subtype", "(", ")"]) &&
        ["!", "="].includes(tokens[i - 5]?.value ?? "") && tokens[i - 4]?.value === "=" &&
        ["{", ";", ")", ",", "&", "|"].includes(tokens[i + 1]?.value ?? "")) sites.add(i);
  }
  return sites;
}
