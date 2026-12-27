// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

/** @typedef {Readonly<Record<string, unknown>>} NodeRecord
 * @typedef {{id: string, access: "public" | "implicit" | "reexport", alias?: string, owner?: string, moduleItem?: boolean}} Visit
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

/** @typedef {{index: NodeRecord, paths: unknown, crateId: number, work: Visit[]}} Graph */

// A public signature can expose an otherwise unnameable type. Follow local
// rustdoc IDs, including generic arguments, without guessing by short name.
/** @param {Graph} graph @param {unknown} value */
function followTypes(graph, value) {
  const pending = [value];
  const seen = new Set();
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    if (seen.size > 100_000) invalid();
    if (record(node) && Object.hasOwn(node, "resolved_path")) {
      if (!record(node.resolved_path)) invalid();
      const id = itemId(node.resolved_path.id);
      if (!bindingOwner(graph.index, graph.paths, id, graph.crateId)) graph.work.push({ id, access: "implicit" });
    }
    for (const child of Object.values(node)) pending.push(child);
  }
}

/** @param {Graph} graph @param {string} kind @param {NodeRecord} body */
function fieldTypes(graph, kind, body) {
  const shape = body.kind;
  const fields = record(shape) && record(shape.plain) ? shape.plain.fields
    : record(shape) && record(shape.struct) ? shape.struct.fields
    : record(shape) ? shape.tuple : body.fields;
  if (!Array.isArray(fields)) return;
  for (const entry of fields) {
    if (entry == null) continue;
    const field = declaration(graph.index, itemId(entry));
    if (field.kind !== "struct_field") invalid();
    if (kind === "variant" || publicVisibility(field.item.visibility)) followTypes(graph, field.body);
  }
}

/** @param {Graph} graph @param {unknown} body @param {string | undefined} owner */
function addImplementations(graph, body, owner) {
  const { work, index } = graph;
  if (!record(body)) invalid();
  if (body.impls === undefined) return;
  for (const implId of references(body.impls)) {
    const impl = declaration(index, implId);
    if (impl.kind !== "impl" || !record(impl.body)) invalid();
    // A trait method implements an existing interface, but its associated
    // type assignment can expose a new local type through that interface.
    if (impl.body.trait != null) {
      if (impl.body.is_synthetic || impl.body.blanket_impl != null) continue;
      for (const id of references(impl.body.items)) {
        const member = declaration(index, id);
        if (member.kind === "assoc_type") followTypes(graph, member.body);
      }
      continue;
    }
    for (const id of references(impl.body.items)) work.push({ id, access: "public", owner });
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
      reexport: true, unresolvedExternal: true, origin: canonicalPath(path), externalCrate: path.crate_id,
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

/** @param {Graph} graph @param {string} kind @param {unknown} body @param {unknown} name */
function addMembers(graph, kind, body, name) {
  const { work } = graph;
  if (record(body)) {
    if (["struct", "union", "variant"].includes(kind)) fieldTypes(graph, kind, body);
    if (kind === "enum" && body.variants !== undefined) {
      for (const id of references(body.variants)) work.push({ id, access: "implicit" });
    }
    if (kind !== "module" && kind !== "macro") followTypes(graph, body);
  }
  if (kind === "trait" || kind === "module") {
    if (!record(body)) invalid();
    // Trait members inherit visibility from their trait and appear as
    // "default" in rustdoc. Module members have independent visibility.
    for (const id of references(body.items)) {
      work.push({ id, access: kind === "trait" ? "implicit" : "public", moduleItem: kind === "module" });
    }
  } else if (["struct", "union", "enum", "type_alias"].includes(kind)) {
    addImplementations(graph, body, kind === "struct" ? identifier(name) : undefined);
  }
}

// A missing receiver can indicate a trait item or re-export. Require
// both a direct origin and a safe Rust ABI before matching a review.
/** @param {Visit} visit @param {string} kind @param {unknown} body */
function rustFunctionOrigin(visit, kind, body) {
  if (kind !== "function" || !record(body) || !record(body.header)) return {};
  const header = body.header;
  if (header.abi !== "Rust" || header.is_unsafe !== false || header.is_async !== false) return {};
  if (visit.owner) return { inherentOwner: visit.owner };
  return visit.moduleItem ? { moduleFunction: true } : {};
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
      addMembers({ work, index, paths: input.paths, crateId }, kind, body, item.name);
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
      ...rustFunctionOrigin(visit, kind, body),
      reexport: access === "reexport",
      fields: kind === "struct" ? publicFields(index, body) : [],
    });
  }
  return { crateName, symbols, linkage: indexPublicPaths(input, crateId, crateName, expanded) };
}

// A rustdoc item id is meaningful only within one invocation. Across
// crates the compiler provides the original path, including private modules
// whose public types are exposed under a different name at the crate root.
/** @param {NodeRecord} path */
function canonicalPath(path) {
  if (!Array.isArray(path.path) || !path.path.length) return null;
  const parts = path.path.map(identifier);
  if (parts.some(part => part.includes("::"))) return null;
  return { crate: identifier(parts[0]), name: identifier(parts.at(-1)), qualified: parts.join("::") };
}

/** @param {unknown} crates */
function uniqueOwners(crates) {
  /** @type {Map<string, string | null>} */
  const owners = new Map();
  if (!record(crates)) return owners;
  for (const [id, meta] of Object.entries(crates)) {
    if (!record(meta)) invalid();
    const name = identifier(meta.name);
    owners.set(name, owners.has(name) ? null : id);
  }
  return owners;
}

// rustdoc assigns the exported derive a path id distinct from the
// proc-macro function's item id. Only a unique public derive directly
// declared at the crate root can own such a path.
/** @param {NodeRecord} index @param {string} rootId @param {ReadonlySet<string>} reachable */
function rootDerives(index, rootId, reachable) {
  const root = declaration(index, rootId);
  if (!record(root.body)) invalid();
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const id of references(root.body.items)) {
    if (!reachable.has(id)) continue;
    const { kind, item, body } = declaration(index, id);
    if (kind !== "proc_macro" || !record(body) || body.kind !== "derive" || item.visibility !== "public") continue;
    const name = identifier(item.name);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

/** @param {NodeRecord} paths @param {number} crateId @param {string} crateName
 * @param {ReadonlyMap<string, number>} derives @param {Map<string, string | null>} declarations
 */
function linkDerives(paths, crateId, crateName, derives, declarations) {
  if (!derives.size) return;
  for (const path of Object.values(paths)) {
    if (!record(path) || path.crate_id !== crateId || path.kind !== "proc_derive") continue;
    const origin = canonicalPath(path);
    if (!origin || origin.qualified !== crateName + "::" + origin.name || derives.get(origin.name) !== 1) continue;
    const key = "proc_derive#" + origin.qualified;
    declarations.set(key, declarations.has(key) ? null : origin.name);
  }
}

/** @param {NodeRecord} input @param {number} crateId @param {string} crateName
 * @param {ReadonlySet<string>} reachable
 */
function indexPublicPaths(input, crateId, crateName, reachable) {
  const format = input.format_version;
  if (typeof format !== "number" || !Number.isSafeInteger(format) || format < 1 ||
      !record(input.index) || !record(input.paths) || !record(input.target) ||
      typeof input.target.triple !== "string" || !input.target.triple || input.includes_private !== false) return null;
  /** @type {Map<string, string | null>} */
  const declarations = new Map();
  for (const id of reachable) {
    const path = input.paths[id];
    if (!record(path) || path.crate_id !== crateId) continue;
    const { item, kind } = declaration(input.index, id);
    const origin = canonicalPath(path);
    if (!origin || origin.crate !== crateName || origin.name !== item.name || path.kind !== kind) continue;
    const key = kind + "#" + origin.qualified;
    declarations.set(key, declarations.has(key) ? null : origin.name);
  }
  const derives = rootDerives(input.index, itemId(input.root), reachable);
  linkDerives(input.paths, crateId, crateName, derives, declarations);
  return { declarations, owners: uniqueOwners(input.external_crates), format, target: input.target.triple };
}

/** @typedef {ReturnType<typeof extractRustdocPublicApi>} RustApi */

/**
 * The owner inventory must participate in the same policy check. A match
 * identifies the defining item. Its caller still checks that declaration
 * and any aliases. Two versions of a crate cannot be guessed apart.
 * @param {ReadonlyArray<RustApi>} inventories
 */
export function resolveRustdocReexports(inventories) {
  /** @type {Map<string, RustApi["linkage"]>} */
  const owners = new Map();
  for (const api of inventories) {
    owners.set(api.crateName, owners.has(api.crateName) ? null : api.linkage);
  }
  /** @type {Map<object, string>} */
  const resolved = new Map();
  for (const { linkage, symbols } of inventories) {
    if (!linkage) continue;
    for (const symbol of symbols) {
      if (!("origin" in symbol) || !symbol.origin?.crate) continue;
      const { crate, qualified } = symbol.origin;
      const owner = owners.get(crate);
      if (!owner || owner === linkage || owner.target !== linkage.target || owner.format !== linkage.format) continue;
      if (linkage.owners.get(crate) !== String(symbol.externalCrate)) continue;
      const declaration = owner.declarations.get(symbol.kind + "#" + qualified);
      if (declaration) resolved.set(symbol, declaration);
    }
  }
  return resolved;
}
