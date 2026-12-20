// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

// Machine-readable architectural dependency direction, cycle detection,
// framework isolation, fan-out, public exposure, and forwarding-layer checks.

export const DEFAULT_LAYER_RULES = Object.freeze({
  proto: Object.freeze([]),
  codec: Object.freeze(["proto"]),
  crypto: Object.freeze(["proto"]),
  protocol: Object.freeze(["proto", "codec", "crypto", "support"]),
  domain: Object.freeze(["proto", "codec", "crypto", "protocol", "support"]),
  "runtime-adapter": Object.freeze(["proto", "codec", "crypto", "protocol", "domain", "support", "storage", "transport", "provider"]),
  adapter: Object.freeze(["proto", "codec", "crypto", "protocol", "domain", "support", "storage", "transport", "provider"]),
  sdk: Object.freeze(["proto", "codec", "crypto", "protocol", "domain", "runtime-adapter", "adapter", "support"]),
  facade: Object.freeze(["proto", "codec", "crypto", "protocol", "domain", "runtime-adapter", "adapter", "sdk", "support"]),
  storage: Object.freeze(["proto", "codec", "crypto", "support"]),
  transport: Object.freeze(["proto", "codec", "crypto", "support"]),
  provider: Object.freeze(["proto", "codec", "crypto", "support"]),
  support: Object.freeze([]),
  "test-support": Object.freeze(["proto", "codec", "crypto", "protocol", "domain", "runtime-adapter", "adapter", "sdk", "facade", "storage", "transport", "provider", "support"]),
});

/** @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Report deterministic back edges without relying on the call stack. A
// workspace may contain a long acyclic prefix before the offending edge.
/** @param {ReadonlyMap<string, ReadonlySet<string>>} adjacency */
export function detectDependencyCycles(adjacency) {
  const visited = new Set();
  /** @type {Map<string, number>} */
  const active = new Map();
  /** @type {{node: string, neighbors: IterableIterator<string>}[]} */
  const stack = [];
  /** @type {string[][]} */
  const cycles = [];
  /** @param {string} node */
  const enter = node => {
    visited.add(node);
    active.set(node, stack.length);
    stack.push({ node, neighbors: [...(adjacency.get(node) ?? [])].sort().values() });
  };
  for (const node of [...adjacency.keys()].sort()) {
    if (visited.has(node)) continue;
    enter(node);
    for (;;) {
      const current = stack.at(-1);
      if (!current) break;
      const { value, done } = current.neighbors.next();
      if (done) {
        active.delete(current.node);
        stack.pop();
      } else if (active.has(value)) {
        cycles.push([...stack.slice(active.get(value)).map(frame => frame.node), value]);
      } else if (!visited.has(value)) {
        enter(value);
      }
    }
  }
  return cycles;
}

/** @returns {never} */
function invalidGraph() {
  throw new PolicyError(POLICY_ERROR_CODES.INVALID_GRAPH_INPUT, "incomplete or ambiguous architecture graph");
}

/** @param {unknown} value
 * @returns {value is string}
 */
function name(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/** @param {unknown} dependencies */
function productionDependencies(dependencies) {
  if (!Array.isArray(dependencies)) invalidGraph();
  /** @type {Set<string>} */
  const names = new Set();
  for (const dep of dependencies) {
    if (!isPlainObject(dep) || !name(dep.name)) invalidGraph();
    if (dep.kind === "dev") continue;
    if (dep.kind != null && dep.kind !== "build" && dep.kind !== "normal") invalidGraph();
    // Cargo stores the original package name here, even for renamed imports.
    names.add(dep.name);
  }
  return names;
}

// Layer assignments are keyed by package name. Reject duplicate identities
// before inserting into a Map, where the last entry would hide earlier edges.
/** @param {unknown} metadata */
export function buildCargoDependencyGraph(metadata) {
  if (!isPlainObject(metadata) || !Array.isArray(metadata.packages) ||
      !Array.isArray(metadata.workspace_members) || !metadata.workspace_members.length ||
      !metadata.workspace_members.every(name)) invalidGraph();
  const remaining = new Set(metadata.workspace_members);
  if (remaining.size !== metadata.workspace_members.length) invalidGraph();
  const seen = new Set();
  /** @type {Map<string, Set<string>>} */
  const directDeps = new Map();
  for (const pkg of metadata.packages) {
    if (!isPlainObject(pkg) || !name(pkg.id) || !name(pkg.name) || seen.has(pkg.id)) invalidGraph();
    seen.add(pkg.id);
    if (!remaining.delete(pkg.id)) continue;
    if (directDeps.has(pkg.name)) invalidGraph();
    directDeps.set(pkg.name, productionDependencies(pkg.dependencies));
  }
  if (remaining.size) invalidGraph();
  const workspaceNames = new Set(directDeps.keys());
  /** @type {Map<string, Set<string>>} */
  const workspaceDeps = new Map();
  for (const [component, deps] of directDeps) {
    workspaceDeps.set(component, new Set([...deps].filter(dep => workspaceNames.has(dep))));
  }
  return { workspaceNames, directDeps, workspaceDeps };
}

// An adapter that validates, converts or reorders arguments has behavior of
// its own. Only count calls that pass the same identifiers in the same order.
/** @param {string} parameters @param {string} body */
function forwardsParameters(parameters, body) {
  const call = /^(?:return\s+)?(?:await\s+)?[A-Za-z_][\w.:]*(?:::<[^>]+>)?\s*\(([^();{}]*)\)\s*(?:\.await)?\??$/u.exec(body);
  if (!call || call[1] === undefined) return false;
  const args = call[1].trim().replace(/,$/u, "").trim();
  if (!parameters.trim()) return !args;
  const inputs = parameters.trim().replace(/,$/u, "").split(",");
  const outputs = args.split(",");
  if (inputs.length !== outputs.length) return false;
  return inputs.every((param, i) => {
    const id = /^\s*(?:mut\s+)?([a-zA-Z_]\w*)\s*(?::[^,]+)?$/u.exec(param)?.[1];
    return id !== undefined && outputs[i]?.trim() === id;
  });
}

/** @param {string} sourceText */
export function measureForwardingLayer(sourceText) {
  const fnPattern =
    /\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|function|func|fun)\s+[A-Za-z_]\w*\s*(?:<[^>]*>)?\s*\(([^)]*)\)[^{;]*\{([^{}]*)\}/gu;
  let totalFunctions = 0;
  let forwardingFunctions = 0;
  for (const [, params, body] of sourceText.matchAll(fnPattern)) {
    if (params === undefined || !body) continue;
    totalFunctions++;
    if (forwardsParameters(params, body.trim().replace(/;$/u, "").trim())) forwardingFunctions++;
  }
  return {
    totalFunctions,
    forwardingFunctions,
    ratio: totalFunctions === 0 ? 0 : forwardingFunctions / totalFunctions,
  };
}

/**
 * @typedef {ReturnType<typeof buildCargoDependencyGraph>} Graph
 * @typedef {Readonly<Record<string, readonly string[]>>} LayerLists
 * @typedef {Readonly<{file: string, sourceText: string, minFunctions?: number, maxForwardingRatio?: number}>} ForwardingCheck
 * @typedef {Readonly<{symbol?: string, file?: string, message: string}>} Finding
 * @typedef {(rule: string, details: Finding) => void} Report
 */

/** @param {Graph} graph */
function validateGraph(graph) {
  if (!isPlainObject(graph) || !(graph.workspaceDeps instanceof Map) || !(graph.directDeps instanceof Map) ||
      !graph.workspaceDeps.size || graph.workspaceDeps.size !== graph.directDeps.size) invalidGraph();
  for (const [component, edges] of graph.directDeps) {
    const internal = graph.workspaceDeps.get(component);
    if (!name(component) || !(edges instanceof Set) || !(internal instanceof Set)) invalidGraph();
    for (const dep of edges) {
      if (!name(dep) || graph.workspaceDeps.has(dep) !== internal.has(dep)) invalidGraph();
    }
    for (const dep of internal) if (!edges.has(dep)) invalidGraph();
  }
}

/** @param {LayerLists} lists */
function validateLists(lists) {
  if (!isPlainObject(lists)) invalidGraph();
  for (const [layer, names] of Object.entries(lists)) {
    if (!name(layer) || !Array.isArray(names) || !names.every(name)) invalidGraph();
  }
}

/** @param {Graph} graph @param {Readonly<Record<string, string>>} componentLayers
 * @param {LayerLists} layerRules @param {Report} report */
function checkDirection(graph, componentLayers, layerRules, report) {
  for (const [component, deps] of graph.workspaceDeps) {
    const sourceLayer = componentLayers[component];
    if (!Object.hasOwn(componentLayers, component) || !name(sourceLayer)) {
      report("ARCH-001", { symbol: component, message: "missing layer assignment for " + component });
      continue;
    }
    const allowedTargets = layerRules[sourceLayer];
    if (!Array.isArray(allowedTargets)) {
      report("ARCH-001", {
        symbol: component,
        message: `component ${component} declares unknown architectural layer ${String(sourceLayer)}`,
      });
      continue;
    }
    const allowedSet = new Set([...allowedTargets, sourceLayer]);
    for (const dep of deps) {
      const targetLayer = componentLayers[dep];
      if (targetLayer === undefined) continue;
      if (!allowedSet.has(targetLayer)) {
        report("ARCH-001", {
          symbol: component,
          message: `layer violation: ${component} (${sourceLayer}) must not depend on ${dep} (${targetLayer})`,
        });
      }
    }
  }
}

// Verify architectural dependency direction, cycle freedom, framework isolation,
// dependency fan-out, public exposure, and redundant forwarding layers.
/** @param {Readonly<{
 *   graph: Graph, componentLayers?: Readonly<Record<string, string>>, layerRules?: LayerLists,
 *   forbiddenFrameworksByLayer?: LayerLists, maxFanOut?: number | null,
 *   maxPublicSymbolsByComponent?: number | null, publicSymbolCounts?: Readonly<Record<string, number>>,
 *   forwardingChecks?: ReadonlyArray<ForwardingCheck>,
 *   collector?: Pick<ReturnType<typeof import("./diagnostics.mjs").createDiagnosticCollector>, "add"> | null,
 * }>} input */
export function verifyArchitectureGraph({
  graph,
  componentLayers = {},
  layerRules = DEFAULT_LAYER_RULES,
  forbiddenFrameworksByLayer = {},
  maxFanOut = null,
  maxPublicSymbolsByComponent = null,
  publicSymbolCounts = {},
  forwardingChecks = [],
  collector = null,
}) {
  /** @type {Array<Finding & {rule: string}>} */
  const diagnostics = [];
  /** @type {Report} */
  const report = (rule, details) => {
    const entry = { rule, ...details };
    diagnostics.push(entry);
    collector?.add(entry);
  };

  validateGraph(graph);
  validateLists(layerRules);
  validateLists(forbiddenFrameworksByLayer);
  for (const limit of [maxFanOut, maxPublicSymbolsByComponent]) {
    if (limit !== null && (!Number.isSafeInteger(limit) || limit < 0)) invalidGraph();
  }
  if (!isPlainObject(componentLayers) || !isPlainObject(publicSymbolCounts) || !Array.isArray(forwardingChecks)) invalidGraph();

  const cycles = detectDependencyCycles(graph.workspaceDeps);
  for (const cycle of cycles) {
    report("ARCH-002", {
      symbol: cycle[0],
      message: `circular component dependency detected: ${cycle.join(" -> ")}`,
    });
  }

  checkDirection(graph, componentLayers, layerRules, report);

  for (const [component, allDeps] of graph.directDeps) {
    const layer = componentLayers[component];
    if (name(layer) && Array.isArray(forbiddenFrameworksByLayer[layer])) {
      const forbidden = new Set(forbiddenFrameworksByLayer[layer]);
      for (const dep of allDeps) {
        if (forbidden.has(dep)) {
          report("ARCH-003", {
            symbol: component,
            message: `component ${component} in layer ${layer} depends on forbidden framework crate ${dep}`,
          });
        }
      }
    }
    if (maxFanOut !== null && allDeps.size > maxFanOut) {
      report("ARCH-004", {
        symbol: component,
        message: `component ${component} has ${allDeps.size} direct dependencies, exceeding maxFanOut ${maxFanOut}`,
      });
    }
  }

  checkExposure({ graph, maxPublicSymbolsByComponent, publicSymbolCounts, forwardingChecks, report });
  return { ok: diagnostics.length === 0, diagnostics };
}

/** @param {{graph: Graph, maxPublicSymbolsByComponent: number | null,
 * publicSymbolCounts: Readonly<Record<string, number>>, forwardingChecks: ReadonlyArray<ForwardingCheck>, report: Report}} input */
function checkExposure({ graph, maxPublicSymbolsByComponent, publicSymbolCounts, forwardingChecks, report }) {
  if (maxPublicSymbolsByComponent !== null) {
    for (const component of graph.workspaceDeps.keys()) {
      const count = publicSymbolCounts[component];
      if (count === undefined || !Object.hasOwn(publicSymbolCounts, component) || !Number.isSafeInteger(count) || count < 0) {
        report("ARCH-005", { symbol: component, message: "missing public symbol inventory for " + component });
        continue;
      }
      if (count > maxPublicSymbolsByComponent) {
        report("ARCH-005", {
          symbol: component,
          message: `component ${component} exposes ${count} public symbols, exceeding limit ${maxPublicSymbolsByComponent}`,
        });
      }
    }
  }

  for (const check of forwardingChecks) {
    if (!isPlainObject(check)) invalidGraph();
    const { file, sourceText, minFunctions = 4, maxForwardingRatio = 0.8 } = check;
    if (!name(file) || typeof sourceText !== "string" || !Number.isSafeInteger(minFunctions) || minFunctions < 1 ||
        !Number.isFinite(maxForwardingRatio) || maxForwardingRatio < 0 || maxForwardingRatio > 1) invalidGraph();
    const stats = measureForwardingLayer(sourceText);
    if (stats.totalFunctions >= minFunctions && stats.ratio > maxForwardingRatio) {
      report("ARCH-006", {
        file,
        message: `${file} is a redundant forwarding layer (${stats.forwardingFunctions}/${stats.totalFunctions} functions are trivial pass-through calls)`,
      });
    }
  }

}
