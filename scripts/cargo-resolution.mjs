// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

/** @typedef {Readonly<Record<string, unknown>>} CargoRecord
 * @typedef {CargoRecord & Readonly<{
 *   id: string, name: string, repository?: string | null,
 *   dependencies?: readonly CargoRecord[], targets?: readonly CargoRecord[]
 * }>} CargoPackage
 * @typedef {CargoRecord & Readonly<{pkg: string, dep_kinds?: readonly CargoRecord[]}>} CargoDependency
 * @typedef {CargoRecord & Readonly<{id: string, deps?: readonly CargoDependency[]}>} CargoNode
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

/** @param {unknown} value
 * @returns {value is CargoDependency}
 */
function validDependency(value) {
  if (!record(value) || !identifier(value.pkg)) return false;
  return value.dep_kinds === undefined || (Array.isArray(value.dep_kinds) && value.dep_kinds.every(edge =>
    record(edge) && (edge.kind === null || edge.kind === "normal" || edge.kind === "build" || edge.kind === "dev")));
}

/** @param {unknown} value
 * @returns {value is CargoNode}
 */
function validNode(value) {
  if (!record(value) || !identifier(value.id)) return false;
  return value.deps === undefined || (Array.isArray(value.deps) && value.deps.every(validDependency));
}

/** @param {CargoDependency} dependency */
function developmentOnly(dependency) {
  // Older inventories do not always carry kind information. Without
  // positive evidence of a dev-only edge it remains a production path.
  const kinds = dependency.dep_kinds;
  return kinds !== undefined && kinds.length > 0 && kinds.every(edge => edge.kind === "dev");
}

/** @param {CargoNode} node @param {ReadonlyMap<string, CargoNode>} nodes @param {Reject} invalid */
function productionEdges(node, nodes, invalid) {
  const flat = node.dependencies === undefined ? null : identifiers(node.dependencies, invalid);
  if (flat && [...flat].some(id => !nodes.has(id))) invalid();
  if (node.deps === undefined && flat) return flat;
  if (!node.deps) invalid();

  // Cargo's flat list and renamed edges describe the same package IDs.
  // Compare before pruning dev dependencies, including every alias.
  /** @type {Set<string>} */
  const all = new Set();
  /** @type {Set<string>} */
  const production = new Set();
  for (const dep of node.deps) {
    if (!nodes.has(dep.pkg)) invalid();
    all.add(dep.pkg);
    if (!developmentOnly(dep)) production.add(dep.pkg);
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
  /** @type {Map<string, CargoNode>} */
  const nodes = new Map();
  for (const node of metadata.resolve.nodes) {
    if (!validNode(node) || !packages.has(node.id) || nodes.has(node.id)) invalid();
    nodes.set(node.id, node);
  }
  const members = identifiers(metadata.workspace_members, invalid);
  if (!members.size || [...members].some(id => !nodes.has(id))) invalid();
  const defaults = identifiers(metadata.workspace_default_members === undefined ? [] : metadata.workspace_default_members, invalid);
  for (const id of defaults) if (!members.has(id)) invalid();
  const workspace = metadata.workspace_root;
  if (workspace !== undefined && !identifier(workspace)) invalid();
  /** @type {Map<string, Set<string>>} */
  const edges = new Map();
  for (const [id, node] of nodes) edges.set(id, productionEdges(node, nodes, invalid));
  return { members, packages, nodes, edges, workspace, defaults };
}
