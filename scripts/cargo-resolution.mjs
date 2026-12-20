// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

/** @typedef {Readonly<Record<string, unknown>>} CargoRecord
 * @typedef {CargoRecord & {readonly id: string, readonly name: string}} CargoPackage
 * @typedef {() => never} Reject
 */

/** @param {unknown} value
 * @returns {value is CargoRecord}
 */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value
 * @returns {value is string}
 */
function identifier(value) {
  return typeof value === "string" && value.trim().length > 0 && value.trim() === value;
}

/** @param {unknown} value
 * @returns {value is CargoPackage}
 */
function validPackage(value) {
  if (!record(value) || !identifier(value.id) || !identifier(value.name)) return false;
  if (value.repository != null && typeof value.repository !== "string") return false;
  if (value.dependencies !== undefined &&
      (!Array.isArray(value.dependencies) || !value.dependencies.every(record))) return false;
  return value.targets === undefined || (Array.isArray(value.targets) && value.targets.every(target =>
    record(target) && (target.kind === undefined || (Array.isArray(target.kind) && target.kind.every(identifier)))));
}

/** @param {unknown} value @param {Reject} invalid */
function identifiers(value, invalid) {
  if (!Array.isArray(value) || !value.every(identifier)) invalid();
  const result = new Set(value);
  if (result.size !== value.length) invalid();
  return result;
}

/** @param {unknown} kinds @param {Reject} invalid */
function developmentOnly(kinds, invalid) {
  // Older inventories do not always carry kind information. Without
  // positive evidence of a dev-only edge it remains a production path.
  if (kinds === undefined) return false;
  if (!Array.isArray(kinds)) invalid();
  let dev = kinds.length > 0;
  for (const edge of kinds) {
    if (!record(edge)) invalid();
    const kind = edge.kind;
    if (kind !== null && kind !== "normal" && kind !== "build" && kind !== "dev") invalid();
    if (kind !== "dev") dev = false;
  }
  return dev;
}

/** @param {CargoRecord} node @param {ReadonlyMap<string, CargoRecord>} nodes @param {Reject} invalid */
function productionEdges(node, nodes, invalid) {
  const flat = node.dependencies === undefined ? null : identifiers(node.dependencies, invalid);
  if (flat && [...flat].some(id => !nodes.has(id))) invalid();
  if (node.deps === undefined && flat) return flat;
  if (!Array.isArray(node.deps)) invalid();

  // Cargo's flat list and renamed edges describe the same package IDs.
  // Compare before pruning dev dependencies, including every alias.
  /** @type {Set<string>} */
  const all = new Set();
  /** @type {Set<string>} */
  const production = new Set();
  for (const dep of node.deps) {
    if (!record(dep) || !identifier(dep.pkg) || !nodes.has(dep.pkg)) invalid();
    all.add(dep.pkg);
    if (!developmentOnly(dep.dep_kinds, invalid)) production.add(dep.pkg);
  }
  if (flat && (all.size !== flat.size || [...all].some(id => !flat.has(id)))) invalid();
  return production;
}

/** @param {unknown} metadata @param {Reject} invalid */
export function readCargoResolution(metadata, invalid) {
  if (!record(metadata) || !Array.isArray(metadata.packages) ||
      !record(metadata.resolve) || !Array.isArray(metadata.resolve.nodes)) invalid();
  /** @type {Map<string, CargoPackage>} */
  const packages = new Map();
  for (const pkg of metadata.packages) {
    if (!validPackage(pkg) || packages.has(pkg.id)) invalid();
    packages.set(pkg.id, pkg);
  }
  /** @type {Map<string, CargoRecord>} */
  const nodes = new Map();
  for (const node of metadata.resolve.nodes) {
    if (!record(node) || !identifier(node.id) || !packages.has(node.id) || nodes.has(node.id)) invalid();
    nodes.set(node.id, node);
  }
  const members = identifiers(metadata.workspace_members, invalid);
  if (!members.size || [...members].some(id => !nodes.has(id))) invalid();
  if (metadata.workspace_default_members !== undefined) {
    const defaults = identifiers(metadata.workspace_default_members, invalid);
    for (const id of defaults) if (!members.has(id)) invalid();
  }
  /** @type {Map<string, Set<string>>} */
  const edges = new Map();
  for (const [id, node] of nodes) edges.set(id, productionEdges(node, nodes, invalid));
  return { members, packages, nodes, edges };
}
