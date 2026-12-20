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

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Report deterministic back edges without relying on the call stack. A
// workspace may contain a long acyclic prefix before the offending edge.
export function detectDependencyCycles(adjacency) {
  const visited = new Set();
  const active = new Map();
  const stack = [];
  const cycles = [];
  const enter = node => {
    visited.add(node);
    active.set(node, stack.length);
    stack.push({ node, neighbors: [...(adjacency.get(node) ?? [])].sort().values() });
  };
  for (const node of [...adjacency.keys()].sort()) {
    if (visited.has(node)) continue;
    enter(node);
    while (stack.length) {
      const { value, done } = stack.at(-1).neighbors.next();
      if (done) {
        active.delete(stack.pop().node);
      } else if (active.has(value)) {
        cycles.push([...stack.slice(active.get(value)).map(frame => frame.node), value]);
      } else if (!visited.has(value)) {
        enter(value);
      }
    }
  }
  return cycles;
}

// Build a workspace dependency graph from `cargo metadata --format-version 1` output.
export function buildCargoDependencyGraph(metadata) {
  if (!isPlainObject(metadata) || !Array.isArray(metadata.packages)) {
    throw new PolicyError(
      POLICY_ERROR_CODES.INVALID_GRAPH_INPUT,
      "cargo metadata must include a packages array",
    );
  }
  const workspaceIds = new Set(Array.isArray(metadata.workspace_members) ? metadata.workspace_members : []);
  const workspaceNames = new Set();
  const directDeps = new Map();
  const workspaceDeps = new Map();

  for (const pkg of metadata.packages) {
    if (!isPlainObject(pkg) || typeof pkg.name !== "string") continue;
    if (workspaceIds.size === 0 || workspaceIds.has(pkg.id)) {
      workspaceNames.add(pkg.name);
    }
  }
  for (const pkg of metadata.packages) {
    if (!isPlainObject(pkg) || typeof pkg.name !== "string" || (!workspaceNames.has(pkg.name) || (workspaceIds.size && !workspaceIds.has(pkg.id)))) continue;
    const allDeps = new Set();
    const internalDeps = new Set();
    for (const dep of pkg.dependencies ?? []) {
      if (!isPlainObject(dep) || typeof dep.name !== "string") continue;
      if (dep.kind === "dev") continue;
      allDeps.add(dep.name);
      if (workspaceNames.has(dep.name)) internalDeps.add(dep.name);
    }
    directDeps.set(pkg.name, allDeps);
    workspaceDeps.set(pkg.name, internalDeps);
  }
  return { workspaceNames, directDeps, workspaceDeps };
}

// Detect trivial pass-through forwarding functions in Rust/TS/JS/Swift/Kotlin source
// (e.g. `pub fn foo(a: T) -> R { inner::foo(a) }` with a single forwarding expression).
export function measureForwardingLayer(sourceText) {
  const fnPattern =
    /\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|function|func|fun)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\([^)]*\)[^{;]*\{([^{}]*)\}/gu;
  let totalFunctions = 0;
  let forwardingFunctions = 0;
  for (const match of sourceText.matchAll(fnPattern)) {
    totalFunctions += 1;
    const body = match[2].trim().replace(/;$/u, "").trim();
    const isSingleCall =
      /^(?:return\s+)?(?:await\s+)?[A-Za-z_][A-Za-z0-9_.:]*(?:::<[^>]+>)?\s*\([^;{}]*\)\s*(?:\.await)?\??$/u.test(body);
    if (isSingleCall) forwardingFunctions += 1;
  }
  return {
    totalFunctions,
    forwardingFunctions,
    ratio: totalFunctions === 0 ? 0 : forwardingFunctions / totalFunctions,
  };
}

// Verify architectural dependency direction, cycle freedom, framework isolation,
// dependency fan-out, public exposure, and redundant forwarding layers.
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
  const diagnostics = [];
  const report = (rule, details) => {
    const entry = { rule, ...details };
    diagnostics.push(entry);
    collector?.add(entry);
  };

  if (!isPlainObject(graph) || !(graph.workspaceDeps instanceof Map) || !(graph.directDeps instanceof Map)) {
    throw new PolicyError(
      POLICY_ERROR_CODES.INVALID_GRAPH_INPUT,
      "architecture graph must provide workspaceDeps and directDeps Maps",
    );
  }

  // 1. Cycle detection across workspace components.
  const cycles = detectDependencyCycles(graph.workspaceDeps);
  for (const cycle of cycles) {
    report("ARCH-002", {
      symbol: cycle[0],
      message: `circular component dependency detected: ${cycle.join(" -> ")}`,
    });
  }

  // 2. Layer direction enforcement.
  for (const [component, deps] of graph.workspaceDeps) {
    const sourceLayer = componentLayers[component];
    if (!Object.hasOwn(componentLayers, component)) {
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

  // 3. Framework isolation & dependency fan-out limits.
  for (const [component, allDeps] of graph.directDeps) {
    const layer = componentLayers[component];
    if (layer !== undefined && Array.isArray(forbiddenFrameworksByLayer[layer])) {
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
    if (Number.isSafeInteger(maxFanOut) && maxFanOut > 0 && allDeps.size > maxFanOut) {
      report("ARCH-004", {
        symbol: component,
        message: `component ${component} has ${allDeps.size} direct dependencies, exceeding maxFanOut ${maxFanOut}`,
      });
    }
  }

  checkExposure({ graph, maxPublicSymbolsByComponent, publicSymbolCounts, forwardingChecks, report });
  return { ok: diagnostics.length === 0, diagnostics };
}

function checkExposure({ graph, maxPublicSymbolsByComponent, publicSymbolCounts, forwardingChecks, report }) {
  // 4. Public surface growth check.
  if (Number.isSafeInteger(maxPublicSymbolsByComponent) && maxPublicSymbolsByComponent > 0) {
    for (const component of graph.workspaceDeps.keys()) {
      const count = publicSymbolCounts[component];
      if (!Number.isSafeInteger(count) || count < 0) {
        report("ARCH-005", { symbol: component, message: "missing public symbol inventory for " + component });
        continue;
      }
      if (Number.isSafeInteger(count) && count > maxPublicSymbolsByComponent) {
        report("ARCH-005", {
          symbol: component,
          message: `component ${component} exposes ${count} public symbols, exceeding limit ${maxPublicSymbolsByComponent}`,
        });
      }
    }
  }

  // 5. Redundant forwarding-layer check.
  for (const check of forwardingChecks) {
    const { file, sourceText, minFunctions = 4, maxForwardingRatio = 0.8 } = check;
    const stats = measureForwardingLayer(sourceText);
    if (stats.totalFunctions >= minFunctions && stats.ratio > maxForwardingRatio) {
      report("ARCH-006", {
        file,
        message: `${file} is a redundant forwarding layer (${stats.forwardingFunctions}/${stats.totalFunctions} functions are trivial pass-through calls)`,
      });
    }
  }

}
