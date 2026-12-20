// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

/** @typedef {Readonly<Record<string, unknown>>} NodeRecord
 * @typedef {{id: string, access: "public" | "implicit" | "reexport", alias?: string}} Visit
 */

const DECLARATIONS = new Set([
  "struct", "enum", "trait", "trait_alias", "function", "type_alias", "constant",
  "union", "static", "assoc_type", "assoc_const", "macro", "proc_macro", "variant",
  "extern_crate", "primitive", "extern_type",
]);

/** @returns {never} */
function invalid() {
  throw new PolicyError(POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY, "invalid or unresolved rustdoc export graph");
}

/** @param {unknown} value @returns {value is NodeRecord} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value */
function identifier(value) {
  if (typeof value !== "string" || !value.trim()) invalid();
  return value;
}

/** @param {unknown} value */
function itemId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return identifier(value);
}

/** @param {unknown} value */
function references(value) {
  if (!Array.isArray(value)) invalid();
  return value.map(itemId);
}

/** @param {NodeRecord} index @param {string} id */
function declaration(index, id) {
  const item = index[id];
  if (!Object.hasOwn(index, id) || !record(item) || !record(item.inner)) invalid();
  const keys = Object.keys(item.inner);
  const kind = keys[0];
  if (!kind || keys.length !== 1) invalid();
  return { item, kind, body: item.inner[kind] };
}

/** @param {NodeRecord} item */
function location(item) {
  if (item.span == null) return { file: null, line: null };
  if (!record(item.span)) invalid();
  const begin = item.span.begin;
  /** @type {unknown} */
  const line = Array.isArray(begin) ? begin[0] : null;
  if (line !== null && (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1)) invalid();
  return { file: identifier(item.span.filename), line };
}

/** @param {unknown} visibility */
function publicVisibility(visibility) {
  if (visibility === "public") return true;
  if (visibility === "default" || visibility === "crate") return false;
  if (record(visibility) && record(visibility.restricted)) return false;
  return invalid();
}

/** @param {NodeRecord} index @param {unknown} body */
function publicFields(index, body) {
  if (!record(body)) invalid();
  if (body.kind === "unit") return [];
  if (!record(body.kind)) invalid();
  if (Array.isArray(body.kind.tuple)) return [];
  if (!record(body.kind.plain)) invalid();
  const fields = [];
  for (const id of references(body.kind.plain.fields)) {
    const { item, kind } = declaration(index, id);
    if (kind !== "struct_field") invalid();
    if (publicVisibility(item.visibility)) fields.push(identifier(item.name));
  }
  return fields;
}

/** @param {Visit[]} work @param {NodeRecord} index @param {unknown} body */
function addImplementations(work, index, body) {
  if (!record(body)) invalid();
  if (body.impls === undefined) return;
  for (const implId of references(body.impls)) {
    const impl = declaration(index, implId);
    if (impl.kind !== "impl" || !record(impl.body)) invalid();
    // Trait implementations fulfil someone else's interface. Inherent
    // implementations introduce methods directly on the exported type.
    if (impl.body.trait != null) continue;
    for (const id of references(impl.body.items)) work.push({ id, access: "public" });
  }
}

/** @param {unknown} value */
function crateNumber(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}

/** @param {NodeRecord} index @param {unknown} paths @param {string} id @param {number} crateId */
function bindingOwner(index, paths, id, crateId) {
  const target = index[id];
  const path = record(paths) && Object.hasOwn(paths, id) ? paths[id] : undefined;
  const owner = Object.hasOwn(index, id) && record(target) ? crateNumber(target.crate_id ?? crateId) : null;
  if (!record(path)) {
    if (owner !== crateId) invalid();
    return null;
  }
  const pathOwner = crateNumber(path.crate_id);
  if (owner !== null && pathOwner !== owner) invalid();
  return pathOwner === crateId ? null : path;
}

/** @param {Visit[]} work @param {NodeRecord} index @param {unknown} paths
 * @param {NodeRecord} item @param {unknown} binding @param {number} crateId
 */
function followBinding(work, index, paths, item, binding, crateId) {
  if (!record(binding) || (binding.is_glob !== undefined && typeof binding.is_glob !== "boolean")) invalid();
  const id = itemId(binding.id);
  const path = bindingOwner(index, paths, id, crateId);
  if (path !== null) {
    // Paths in another crate are relative to its own source root. Matching
    // them against local generated paths would transfer trust across crates.
    if (binding.is_glob) invalid();
    return {
      name: identifier(binding.name), kind: identifier(path.kind), ...location(item),
      reexport: true, unresolvedExternal: true,
    };
  }
  const { kind, body } = declaration(index, id);
  if (binding.is_glob && kind === "enum" && record(body)) {
    for (const variant of references(body.variants)) work.push({ id: variant, access: "implicit" });
  } else if (binding.is_glob && kind === "module") {
    work.push({ id, access: "reexport" });
  } else {
    if (binding.is_glob || kind === "use" || kind === "import") invalid();
    work.push({ id, access: "reexport", alias: identifier(binding.name) });
  }
  return null;
}

/** @param {Visit[]} work @param {NodeRecord} index @param {string} kind @param {unknown} body */
function addMembers(work, index, kind, body) {
  if (kind === "trait" || kind === "module") {
    if (!record(body)) invalid();
    // Trait members inherit visibility from their trait and appear as
    // "default" in rustdoc. Module members have independent visibility.
    for (const id of references(body.items)) {
      work.push({ id, access: kind === "trait" ? "implicit" : "public" });
    }
  } else if (["struct", "union", "enum", "type_alias"].includes(kind)) {
    addImplementations(work, index, body);
  }
}

/**
 * Walk only the public surface reachable from the crate root. The index
 * also contains dependencies and declarations inside private modules.
 * @param {unknown} input
 */
export function extractRustdocPublicApi(input) {
  if (!record(input) || !record(input.index)) invalid();
  const index = input.index;
  const rootId = itemId(input.root);
  const root = declaration(index, rootId);
  const crateName = identifier(root.item.name);
  const crateId = crateNumber(root.item.crate_id ?? 0);
  if (root.kind !== "module") invalid();

  /** @type {Visit[]} */
  const work = [{ id: rootId, access: "implicit" }];
  const symbols = [];
  // Different aliases count as distinct exports. Expanding children just
  // once per declaration bounds traversal even with cyclic module globs.
  /** @type {Set<string>} */
  const expanded = new Set();
  /** @type {Map<string, Set<string>>} */
  const emitted = new Map();
  while (work.length) {
    const visit = work.pop();
    if (!visit) invalid();
    const { id, access, alias } = visit;
    const { item, kind, body } = declaration(index, id);
    if (access === "public" && !publicVisibility(item.visibility)) continue;
    if (crateNumber(item.crate_id ?? crateId) !== crateId) invalid();
    if (!expanded.has(id)) {
      expanded.add(id);
      addMembers(work, index, kind, body);
      if (kind === "use" || kind === "import") {
        const external = followBinding(work, index, input.paths, item, body, crateId);
        if (external) symbols.push(external);
      }
    }
    if (kind === "module" || kind === "use" || kind === "import") continue;
    if (!DECLARATIONS.has(kind)) invalid();
    const originalName = identifier(item.name);
    const name = alias ?? originalName;
    /** @type {Set<string>} */
    const names = emitted.get(id) ?? new Set();
    if (names.has(name)) continue;
    names.add(name);
    emitted.set(id, names);
    symbols.push({
      crateName, name, originalName, kind, ...location(item),
      reexport: access === "reexport",
      fields: kind === "struct" ? publicFields(index, body) : [],
    });
  }
  return { crateName, symbols };
}
