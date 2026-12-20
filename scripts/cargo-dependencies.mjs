// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { readCargoResolution } from "./cargo-resolution.mjs";
import { CARGO_TOML_ARGUMENTS } from "./cargo-manifests.mjs";
import { compareVersions, crateVersion, record, reject, stableVersion } from "./dependency-versions.mjs";

const registrySource = /^(?:registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index|sparse\+https:\/\/index\.crates\.io\/)$/u;
const namePattern = /^[A-Za-z0-9_-]+$/u;
const partialCargoVersion = /^(0|[1-9][0-9]*)(?:\.(0|[1-9][0-9]*))?$/u;
const validVersion = (value) => typeof value === "string" && value.length <= 256 && crateVersion.test(value);
const validTarget = (value) => value === null || (typeof value === "string" && value.length <= 4096 && !/[\x00-\x1f\x7f]/u.test(value));
const dependencyKind = (value) => value === null || ["normal", "build", "dev"].includes(value);
export const cargoKey = (name, version) => `${name}@${version}`;
export const cargoManifestPaths = (files) => [...files].filter((path) => /(?:^|\/)Cargo\.toml$/u.test(path)).sort();
export const reallyMePackage = (name) => typeof name === "string" && namePattern.test(name) && /^reallyme(?:[-_]|$)/iu.test(name);

const dependencyTables = ["dependencies", "build-dependencies", "dev-dependencies", "build_dependencies", "dev_dependencies"];

export function readCargoManifests(paths, readText, run) {
  // Cargo metadata expands implicit carets. Parse the tracked declarations
  // before Cargo normalizes them so a bare requirement cannot pass this rule.
  const input = JSON.stringify(paths.map((path) => readText(path)));
  const result = run("python3", CARGO_TOML_ARGUMENTS, { input, operation: "CARGO_MANIFEST" });
  let manifests;
  try { manifests = JSON.parse(result.stdout); } catch { reject("INVALID_CARGO_MANIFEST"); }
  if (!Array.isArray(manifests) || manifests.length !== paths.length || !manifests.every(record)) {
    reject("INVALID_CARGO_MANIFEST");
  }
  return new Map(paths.map((path, index) => [path, manifests[index]]));
}

export function cargoDeclarations(manifest, path) {
  const entries = [];
  const visit = (owner, prefix, names) => {
    if (!record(owner)) reject("INVALID_CARGO_MANIFEST", JSON.stringify(path));
    for (const table of names) {
      if (!Object.hasOwn(owner, table)) continue;
      if (!record(owner[table])) reject("INVALID_CARGO_MANIFEST", JSON.stringify(path));
      for (const [dependency, value] of Object.entries(owner[table])) {
        const fields = typeof value === "string" ? { version: value } : value;
        if (!namePattern.test(dependency) || !record(fields) ||
            (Object.hasOwn(fields, "package") && (typeof fields.package !== "string" || !namePattern.test(fields.package))) ||
            (Object.hasOwn(fields, "version") && typeof fields.version !== "string")) {
          reject("INVALID_CARGO_MANIFEST", JSON.stringify(path));
        }
        entries.push({ table: [...prefix, table], dependency, fields });
      }
    }
  };
  visit(manifest, [], dependencyTables);
  if (Object.hasOwn(manifest, "workspace")) visit(manifest.workspace, ["workspace"], ["dependencies"]);
  if (Object.hasOwn(manifest, "target")) {
    if (!record(manifest.target)) reject("INVALID_CARGO_MANIFEST", JSON.stringify(path));
    for (const [target, owner] of Object.entries(manifest.target)) visit(owner, ["target", target], dependencyTables);
  }
  return entries;
}

export function explicitCargoCaret(requirement) {
  if (typeof requirement !== "string" || requirement.length > 256) return false;
  const match = /^[ \t]*\^[ \t]*(\S+)[ \t]*$/u.exec(requirement);
  return match !== null && (partialCargoVersion.test(match[1]) || validVersion(match[1]));
}

export function compatibleCargoRequirement(requirement) {
  return explicitCargoCaret(requirement) && stableVersion.test(requirement.trim().slice(1).trim());
}

export function readCargoLock(text, run) {
  // Use the standard TOML parser: a lockfile can contain source strings and
  // metadata that a line-based package scanner would silently misinterpret.
  const result = run("python3", ["-c", "import json,sys,tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))"], { input: text });
  let lock;
  try { lock = JSON.parse(result.stdout); } catch { reject("INVALID_CARGO_LOCKFILE"); }
  if (!record(lock) || ![1, 2, 3, 4].includes(lock.version ?? 1) || !Array.isArray(lock.package)) reject("INVALID_CARGO_LOCKFILE");
  const seen = new Set();
  for (const pkg of lock.package) {
    if (!record(pkg) || !namePattern.test(pkg.name ?? "") || !validVersion(pkg.version) ||
        (pkg.source !== undefined && typeof pkg.source !== "string")) reject("INVALID_CARGO_LOCKFILE");
    const key = JSON.stringify([pkg.name, pkg.version, pkg.source ?? null]);
    if (seen.has(key)) reject("INVALID_CARGO_LOCKFILE");
    seen.add(key);
    if (pkg.source !== undefined && !registrySource.test(pkg.source) && !pkg.source.startsWith("git+")) reject("UNSUPPORTED_CARGO_SOURCE");
  }
  return lock.package;
}

/** @typedef {import("./cargo-resolution.mjs").CargoPackage} CargoPackage
 * @typedef {import("./cargo-resolution.mjs").CargoRecord} CargoRecord
 * @typedef {ReturnType<typeof readCargoResolution>} Resolution
 */

/** @param {CargoPackage} pkg @param {ReadonlyArray<CargoRecord>} locked */
function validateCargoPackage(pkg, locked) {
  if (!namePattern.test(pkg.name) || !validVersion(pkg.version) ||
      !pkg.dependencies) return reject("INVALID_CARGO_METADATA");
  if (pkg.source !== null && (typeof pkg.source !== "string" || !locked.some((entry) =>
    entry.name === pkg.name && entry.version === pkg.version && entry.source === pkg.source))) reject("INVALID_CARGO_METADATA");
  for (const dep of pkg.dependencies) {
    if (typeof dep.name !== "string" || !namePattern.test(dep.name) || typeof dep.req !== "string" || dep.req.length > 160 ||
        !dependencyKind(dep.kind) || !validTarget(dep.target) ||
        (dep.rename !== null && (typeof dep.rename !== "string" || !namePattern.test(dep.rename)))) reject("INVALID_CARGO_METADATA");
  }
}

/** @param {CargoPackage} pkg @param {CargoPackage} child @param {string} name
 * @param {CargoRecord} edge @param {boolean} workspace
 */
function parentEvidence(pkg, child, name, edge, workspace) {
  if (!pkg.dependencies || !validTarget(edge.target)) return reject("INVALID_CARGO_METADATA");
  const declarations = pkg.dependencies.filter(entry => {
    if (entry.name !== child.name || entry.kind !== edge.kind || entry.target !== edge.target) return false;
    const alias = entry.rename ?? entry.name;
    return (typeof alias === "string" && alias.replaceAll("-", "_") === name) ||
      (entry.rename === null && child.targets?.some(target => target.name === name));
  });
  const declaration = declarations[0];
  if (declarations.length !== 1 || !declaration) return reject("INVALID_CARGO_METADATA");
  return { name: pkg.name, version: pkg.version, requirement: declaration.req,
    kind: edge.kind ?? "normal", target: edge.target, workspace };
}

/** @param {Resolution} graph @param {ReadonlyArray<CargoRecord>} locked */
function cargoParents({ members, packages, nodes }, locked) {
  const parents = new Map();
  for (const pkg of packages.values()) {
    validateCargoPackage(pkg, locked);
    parents.set(pkg.id, []);
  }
  for (const [id, node] of nodes) {
    const pkg = packages.get(id);
    if (!pkg || !node.deps) return reject("INVALID_CARGO_METADATA");
    for (const dep of node.deps) {
      const child = packages.get(dep.pkg);
      if (!child || typeof dep.name !== "string" || !dep.name || !dep.dep_kinds?.length) {
        return reject("INVALID_CARGO_METADATA");
      }
      for (const edge of dep.dep_kinds) {
        const evidence = parentEvidence(pkg, child, dep.name, edge, members.has(id));
        parents.get(dep.pkg).push(evidence);
      }
    }
  }
  return parents;
}

/** @param {unknown} metadata @param {ReadonlyArray<CargoRecord>} locked */
export function cargoGraph(metadata, locked) {
  const graph = readCargoResolution(metadata, () => reject("INVALID_CARGO_METADATA"));
  const parents = cargoParents(graph, locked);
  const { members, packages, nodes } = graph;
  const states = new Map();
  for (const id of packages.keys()) states.set(id, new Set());
  // Four states retain whether a path crosses a dev edge or target condition.
  // A dependency used normally anywhere must not become test-only merely
  // because another workspace member also uses it in a test.
  /** @type {Array<[string, number]>} */
  const queue = [];
  for (const id of members) queue.push([id, 0]);
  for (const [id, state] of queue) {
    if (states.get(id).has(state)) continue;
    states.get(id).add(state);
    const dependencies = nodes.get(id)?.deps;
    if (!dependencies) return reject("INVALID_CARGO_METADATA");
    for (const dep of dependencies) {
      if (!dep.dep_kinds) return reject("INVALID_CARGO_METADATA");
      for (const edge of dep.dep_kinds) {
        const next = state | (edge.kind === "dev" ? 1 : 0) | (edge.target === null ? 0 : 2);
        queue.push([dep.pkg, next]);
      }
    }
  }
  const inventory = new Map();
  for (const pkg of packages.values()) {
    const reached = [...states.get(pkg.id)];
    const testOnly = reached.length > 0 && reached.every((state) => (state & 1) !== 0);
    const targetSpecific = reached.length > 0 && reached.every((state) => (state & 2) !== 0);
    inventory.set(JSON.stringify([pkg.name, pkg.version, pkg.source]), {
      scope: reached.length === 0 ? "inactive" : testOnly ? "test-only" : targetSpecific ? "target-specific" : "active",
      testOnly, targetSpecific, parents: parents.get(pkg.id),
    });
  }
  return inventory;
}

export function cargoUpdates(result, locked) {
  if (typeof result.stderr !== "string" || typeof result.stdout !== "string") reject("INVALID_CARGO_UPDATE_OUTPUT");
  const lines = `${result.stderr}\n${result.stdout}`.split(/\r?\n/u).map((line) => line.trim());
  const summaries = lines.filter((line) => /^Locking \d+ packages? to /u.test(line));
  if (summaries.length !== 1) reject("INVALID_CARGO_UPDATE_OUTPUT");
  const updates = new Map();
  const unpaired = [];
  const affected = new Set();
  let changes = 0;
  for (const line of lines) {
    const header = /^(Adding|Updating|Downgrading|Removing) ([A-Za-z0-9_-]+) v(\S+)(.*)$/u.exec(line);
    if (header === null) continue;
    const [, operation, name, current, rest] = header;
    if (!validVersion(current)) reject("INVALID_CARGO_UPDATE_OUTPUT");
    const matching = locked.filter((pkg) => pkg.name === name && pkg.version === current);
    if (operation !== "Removing") changes += 1;
    // Git revisions retain their separate stable-tag review. Their diagnostic
    // format includes URLs and revisions rather than a registry version pair.
    if (/^ \(/u.test(rest) && matching.some((pkg) => pkg.source?.startsWith("git+"))) continue;
    if (matching.some((pkg) => registrySource.test(pkg.source ?? ""))) affected.add(cargoKey(name, current));
    if (["Adding", "Removing"].includes(operation)) {
      if (!/^ \((?:https?:|ssh:|git:)/u.test(rest)) unpaired.push({ operation, name, version: current });
      continue;
    }
    const target = /^ -> v(\S+)(?: \([^\r\n]*\))?$/u.exec(rest)?.[1];
    if (!validVersion(target) || matching.filter((pkg) => registrySource.test(pkg.source ?? "")).length !== 1) reject("INVALID_CARGO_UPDATE_OUTPUT");
    if (operation === "Downgrading" || (stableVersion.test(current) && stableVersion.test(target) && compareVersions(target, current) < 0)) {
      reject("CARGO_RESOLUTION_DOWNGRADE");
    }
    const key = cargoKey(name, current);
    if (updates.has(key)) reject("INVALID_CARGO_UPDATE_OUTPUT");
    updates.set(key, target);
  }
  if (BigInt(/^Locking (\d+) /u.exec(summaries[0])[1]) !== BigInt(changes)) reject("INVALID_CARGO_UPDATE_OUTPUT");
  unpaired.sort((left, right) => {
    const first = JSON.stringify(left);
    const second = JSON.stringify(right);
    return first < second ? -1 : first > second ? 1 : 0;
  });
  return { updates, unpaired, affected };
}

export function readCargoOutdated(result, members) {
  if (typeof result.stdout !== "string") reject("INVALID_CARGO_OUTDATED_OUTPUT");
  const found = new Set();
  // Workspace mode emits one JSON object per member, not one JSON document.
  // Its rows are advisory: name-based deduplication can omit parallel API lines.
  for (const line of result.stdout.split(/\r?\n/u).filter((value) => value.trim().length > 0)) {
    let value;
    try { value = JSON.parse(line); } catch { reject("INVALID_CARGO_OUTDATED_OUTPUT"); }
    if (!record(value) || !members.has(value.crate_name) || found.has(value.crate_name) || !Array.isArray(value.dependencies) ||
        (value.workspace_dependencies !== undefined && !Array.isArray(value.workspace_dependencies))) reject("INVALID_CARGO_OUTDATED_OUTPUT");
    found.add(value.crate_name);
    for (const entry of [...value.dependencies, ...(value.workspace_dependencies ?? [])]) {
      if (!record(entry) || !namePattern.test(entry.name ?? "") || !validVersion(entry.project) ||
          ![entry.compat, entry.latest].every((version) => ["---", "Removed"].includes(version) || validVersion(version)) ||
          ![null, "Normal", "Development", "Build"].includes(entry.kind) || !validTarget(entry.platform)) reject("INVALID_CARGO_OUTDATED_OUTPUT");
    }
  }
  if (found.size !== members.size) reject("INVALID_CARGO_OUTDATED_OUTPUT");
}

export function requirementAccepts(requirement, version) {
  if (typeof requirement !== "string" || requirement.length > 160 || /[\x00-\x1f\x7f]/u.test(requirement) ||
      !stableVersion.test(version)) reject("INVALID_CARGO_REQUIREMENT");
  const target = version.split("+")[0].split(".").map(BigInt);
  return requirement.split(",").map((entry) => entry.trim()).every((entry) => {
    const match = /^(\^|~|>=|<=|>|<|=)? *(0|[1-9][0-9]*|\*)(?:\.(0|[1-9][0-9]*|\*))?(?:\.(0|[1-9][0-9]*|\*))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(entry);
    if (match === null) reject("INVALID_CARGO_REQUIREMENT");
    const operator = match[1] ?? "^";
    const parts = match.slice(2);
    const precision = parts.findIndex((part) => part === undefined || part === "*");
    const count = precision < 0 ? 3 : precision;
    if (parts.slice(count).some((part) => part !== undefined && part !== "*") ||
        (parts.includes("*") && match[1] !== undefined)) reject("INVALID_CARGO_REQUIREMENT");
    if (count === 0) return true;
    const lower = parts.map((part) => part === undefined || part === "*" ? 0n : BigInt(part));
    const compare = (left, right) => {
      for (let index = 0; index < 3; index += 1) if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
      return 0;
    };
    const prefix = target.slice(0, count).every((part, index) => part === lower[index]);
    if (parts.includes("*") || operator === "=") return prefix;
    if ([">", ">=", "<", "<="].includes(operator)) {
      const compared = compare(target.slice(0, count).concat(Array(3 - count).fill(0n)), lower);
      return operator === ">" ? compared > 0 : operator === ">=" ? compared >= 0 : operator === "<" ? compared < 0 : compared <= 0;
    }
    let increment = operator === "~" ? Math.min(count - 1, 1) : lower.findIndex((part, index) => index < count && part !== 0n);
    if (increment < 0) increment = count - 1;
    const upper = lower.map((part, index) => index < increment ? part : index === increment ? part + 1n : 0n);
    return compare(target, lower) >= 0 && compare(target, upper) < 0;
  });
}

export function classifyCargoDependency(dependency, latest, stableReleases = [latest]) {
  if (!Object.hasOwn(dependency, "scope")) return null;
  if (dependency.kind === "git" && ["inactive", "lockfile-only"].includes(dependency.scope)) {
    return { classification: dependency.scope, blocking: false };
  }
  if (dependency.kind === "requirement") {
    if (requirementAccepts(dependency.current, latest)) return { classification: "current-requirement", blocking: false };
    return { classification: "outside-declared-range", blocking: false, latest };
  }
  if (dependency.kind !== "crate") return null;
  if (["inactive", "lockfile-only"].includes(dependency.scope)) return { classification: dependency.scope, blocking: false };
  if (dependency.resolvable !== undefined) {
    if (!stableVersion.test(dependency.resolvable)) reject("UNREVIEWED_CARGO_RESOLUTION_PRERELEASE");
    if (dependency.resolvable !== dependency.current && compareVersions(dependency.resolvable, dependency.current) >= 0) {
      return { classification: "lockfile-update", blocking: true, latest: dependency.resolvable, registryLatest: latest };
    }
  }
  // The latest release overall can be on a different API line. Preserve the
  // compatible candidate even when Cargo cannot select it from this graph.
  const compatible = stableReleases.reduce((best, version) =>
    compareVersions(version, best) > 0 && requirementAccepts(`^${dependency.current}`, version) ? version : best,
  dependency.current);
  if (compareVersions(compatible, dependency.current) > 0) {
    const constraints = (dependency.parents ?? []).filter(({ requirement }) =>
      requirement.split("+", 1)[0].includes("-") || !requirementAccepts(requirement, compatible));
    return { classification: "compatible-update-blocked", blocking: true, latest: compatible, registryLatest: latest, constraints };
  }
  return { classification: "constrained", blocking: false };
}
