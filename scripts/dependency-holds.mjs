// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { BUFFA_REQUIREMENT, supportedBuffaVersion } from "./protobuf-buffa.mjs";
import {
  actionVersion,
  compareVersions,
  crateVersion,
  record,
  registryKey,
  reject,
  secondaryKinds,
  selectSecondaryUpdates,
  stableVersion,
  validDependency,
  validStableVersion,
} from "./dependency-versions.mjs";
import { isAbsolute, posix } from "node:path";
import {
  cargoDeclarations,
  cargoManifestPaths,
  classifyCargoDependency,
  compatibleCargoRequirement,
  explicitCargoCaret,
  readCargoManifests,
  reallyMePackage,
} from "./cargo-dependencies.mjs";

export const DEPENDENCY_POLICY = ".github/dependency-maintenance.json";
const approvalDays = 30;
const DAY_MS = 86_400_000;
const policyKeys = ["kind", "path", "name", "current", "latest", "reason", "expires"];
const approvedHoldKeys = [...policyKeys, "approvedBy", "approvedOn"];
const validApprover = (approver) => typeof approver === "string" && approver.trim().length >= 2 &&
  approver.length <= 120 && !/[\x00-\x1f\x7f]/u.test(approver);
const commitSha = /^[a-f0-9]{40}$/u;
const versionLookupKind = (kind) => {
  if (kind === "crate" || kind === "requirement") return "crate";
  if (secondaryKinds.includes(kind)) return kind;
  // Moving major/minor tags describe actions, not installable tool versions.
  // Tools and Cargo Git sources both need the full stable release selector.
  return kind === "git" || kind === "action-version" ? "git" : "action";
};
const onlyKeys = (value, keys) => record(value) && Object.keys(value).every((key) => keys.includes(key));
const safePath = (path) => typeof path === "string" && path.length > 0 && !path.includes("\\") &&
  !isAbsolute(path) && !path.split("/").some((part) => ["", ".", ".."].includes(part));
const validReason = (reason) => typeof reason === "string" && reason.trim().length >= 12 &&
  reason.length <= 1000 && !/[\x00-\x1f\x7f]/u.test(reason);
const validExpiry = (expires) => typeof expires === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(expires) &&
  Number.isFinite(Date.parse(expires)) && new Date(expires).toISOString().slice(0, 10) === expires;

export function readDependencyPolicy(context, trackedFiles) {
  if (!trackedFiles.has(DEPENDENCY_POLICY)) return { exceptions: [], cargoCaretExceptions: [] };
  const policy = context.readJson(DEPENDENCY_POLICY);
  if (!onlyKeys(policy, ["schema", "exceptions", "approvedHolds", "cargoCaretExceptions", "rangeExceptions"]) || policy.schema !== 1 ||
      !Array.isArray(policy.exceptions) ||
      (Object.hasOwn(policy, "approvedHolds") && !Array.isArray(policy.approvedHolds)) ||
      (Object.hasOwn(policy, "rangeExceptions") && !Array.isArray(policy.rangeExceptions)) ||
      (Object.hasOwn(policy, "cargoCaretExceptions") && !Array.isArray(policy.cargoCaretExceptions))) {
    reject("INVALID_DEPENDENCY_POLICY");
  }
  return policy;
}

export function readDependencyExceptions(context, trackedFiles, today = new Date().toISOString().slice(0, 10)) {
  const policy = readDependencyPolicy(context, trackedFiles);
  const approvedHolds = policy.approvedHolds ?? [];
  const keys = new Set();
  validateVersionHolds(policy.exceptions, trackedFiles, today, { keys });
  validateVersionHolds(approvedHolds, trackedFiles, today, { keys, requireApproval: true });
  return [...policy.exceptions, ...approvedHolds];
}

function validateVersionHolds(exceptions, trackedFiles, today, { keys = new Set(), requireApproval = false } = {}) {
  for (const entry of exceptions) {
    const hasApproval = requireApproval || Object.hasOwn(entry, "approvedBy") || Object.hasOwn(entry, "approvedOn");
    const allowed = hasApproval ? approvedHoldKeys : policyKeys;
    if (!onlyKeys(entry, allowed) || allowed.some((key) => !Object.hasOwn(entry, key)) || !validDependency(entry) ||
        !safePath(entry.path) || !trackedFiles.has(entry.path) ||
        typeof entry.latest !== "string" || !(stableVersion.test(entry.latest) ||
          (entry.kind === "action" && commitSha.test(entry.latest)) ||
          (entry.kind === "cargo-resolution" && /^[a-f0-9]{64}$/u.test(entry.latest))) ||
        !validReason(entry.reason) || !validExpiry(entry.expires)) {
      reject("INVALID_DEPENDENCY_EXCEPTION");
    }
    if (hasApproval) {
      if (!validApprover(entry.approvedBy) || !validExpiry(entry.approvedOn)) {
        reject("INVALID_DEPENDENCY_EXCEPTION");
      }
      const span = Date.parse(entry.expires) - Date.parse(entry.approvedOn);
      if (span < 0 || span > approvalDays * DAY_MS) {
        reject("HOLD_EXTENSION_EXCEEDS_30_DAYS");
      }
    }
    if (today !== undefined && entry.expires < today) reject("EXPIRED_DEPENDENCY_EXCEPTION");
    const key = holdKey(entry);
    if (keys.has(key)) reject("DUPLICATE_DEPENDENCY_EXCEPTION");
    keys.add(key);
  }
}

const caretExceptionKeys = ["path", "table", "dependency", "package", "requirement", "reason", "expires"];
const caretKey = ({ path, table, dependency, package: name, requirement }) =>
  JSON.stringify([path, table, dependency, name, requirement]);
const caretLocation = ({ path, table, dependency }) => JSON.stringify({ path, table, dependency });

function readCargoCaretExceptions(context, trackedFiles, manifests, today) {
  const result = new Map();
  const { cargoCaretExceptions = [] } = readDependencyPolicy(context, trackedFiles);
  for (const entry of cargoCaretExceptions) {
    if (!onlyKeys(entry, caretExceptionKeys) || caretExceptionKeys.some((key) => !Object.hasOwn(entry, key)) ||
        !safePath(entry.path) || !manifests.has(entry.path) || !Array.isArray(entry.table) ||
        entry.table.length === 0 || entry.table.length > 3 || entry.table.some((part) =>
          typeof part !== "string" || part.length === 0 || part.length > 4096 || /[\x00-\x1f\x7f]/u.test(part)) ||
        typeof entry.dependency !== "string" || !/^[A-Za-z0-9_-]+$/u.test(entry.dependency) ||
        typeof entry.package !== "string" || !/^[A-Za-z0-9_-]+$/u.test(entry.package) || (entry.requirement !== null &&
          (typeof entry.requirement !== "string" || entry.requirement.length > 256 || /[\x00-\x1f\x7f]/u.test(entry.requirement))) ||
        !validReason(entry.reason) || !validExpiry(entry.expires)) {
      reject("INVALID_CARGO_CARET_EXCEPTION");
    }
    if (entry.expires < today) reject("EXPIRED_CARGO_CARET_EXCEPTION", caretLocation(entry));
    const key = caretKey(entry);
    if (result.has(key)) reject("DUPLICATE_CARGO_CARET_EXCEPTION", caretLocation(entry));
    result.set(key, entry);
  }
  return result;
}

function workspaceManifestPath(path, manifest, manifests) {
  const directory = posix.dirname(path);
  if (manifest.package?.workspace !== undefined) {
    const workspace = manifest.package.workspace;
    return typeof workspace === "string" && !posix.isAbsolute(workspace) && !workspace.includes("\\")
      ? posix.join(directory, workspace, "Cargo.toml") : undefined;
  }
  let ancestor = directory;
  for (;;) {
    const candidate = manifests.get(posix.join(ancestor, "Cargo.toml"));
    if (record(candidate?.workspace)) return posix.join(ancestor, "Cargo.toml");
    if (ancestor === ".") return undefined;
    ancestor = posix.dirname(ancestor);
  }
}

export function cargoPackageValue(path, manifest, manifests, field) {
  const value = manifest.package?.[field];
  if (value?.workspace === true) {
    const inherited = manifests.get(workspaceManifestPath(path, manifest, manifests))?.workspace?.package?.[field];
    if (inherited === undefined) reject("UNRESOLVED_CARGO_WORKSPACE_PUBLICATION", path);
    return inherited;
  }
  return value;
}

export function isPublishedCargoPackage(path, manifest, manifests) {
  if (!record(manifest.package)) return false;
  const publish = cargoPackageValue(path, manifest, manifests, "publish");
  return publish !== false && !(Array.isArray(publish) && publish.length === 0);
}
const publishedCargoTable = (table) => table[0] !== "workspace" && !/^dev[-_]/u.test(table.at(-1));

export function cargoPublicationDeclarations(path, manifest, manifests) {
  const workspacePath = workspaceManifestPath(path, manifest, manifests);
  const inherited = manifests.get(workspacePath)?.workspace?.dependencies;
  return cargoDeclarations(manifest, path).filter(({ table }) => publishedCargoTable(table)).map((declaration) => {
    const { fields, dependency } = declaration;
    if (fields.workspace !== true) return { ...declaration, origin: path, originTable: declaration.table };
    if (!record(inherited) || !Object.hasOwn(inherited, dependency)) {
      reject("UNRESOLVED_CARGO_WORKSPACE_DEPENDENCY", caretLocation({ path, ...declaration }));
    }
    const value = inherited[dependency];
    return { ...declaration, fields: typeof value === "string" ? { version: value } : value,
      origin: workspacePath, originTable: ["workspace", "dependencies"] };
  });
}

// An older transitive runtime may coexist with the direct one. Check all
// tracked locks, including standalone tools and fuzz workspaces, offline.
function buffaLockViolations(trackedFiles, readText, run) {
  const paths = [...trackedFiles].filter(path => /(?:^|\/)Cargo\.lock$/u.test(path)).sort();
  if (!paths.length) return [];
  const violations = [];
  for (const [path, lock] of readCargoManifests(paths, readText, run)) {
    if (!Object.hasOwn(lock, "package")) continue;
    if (!Array.isArray(lock.package) || !lock.package.every(record)) reject("INVALID_CARGO_LOCKFILE", path);
    for (const pkg of lock.package) {
      if (pkg.name !== "reallyme-buffa") continue;
      if (!supportedBuffaVersion(pkg.version)) {
        violations.push({ path, package: pkg.name, required: BUFFA_REQUIREMENT,
          locked: validStableVersion(pkg.version) ? pkg.version : null });
      }
    }
  }
  return violations;
}

function publishedCargoLocations(manifests) {
  const published = new Set();
  for (const [path, manifest] of manifests) {
    if (!isPublishedCargoPackage(path, manifest, manifests)) continue;
    for (const { origin, originTable, dependency } of cargoPublicationDeclarations(path, manifest, manifests)) {
      published.add(caretLocation({ path: origin, table: originTable, dependency }));
    }
  }
  return published;
}

export function checkReallyMeCargoCarets(context, trackedFiles, run, today = new Date().toISOString().slice(0, 10)) {
  const paths = cargoManifestPaths(trackedFiles);
  const manifests = paths.length === 0 ? new Map() : readCargoManifests(paths, context.readText, run);
  const exceptions = readCargoCaretExceptions(context, trackedFiles, manifests, today);
  const violations = buffaLockViolations(trackedFiles, context.readText, run);
  const accepted = [];
  const published = publishedCargoLocations(manifests);
  for (const [path, manifest] of manifests) {
    for (const { table, dependency, fields } of cargoDeclarations(manifest, path)) {
      if (fields.workspace === true) {
        const inherited = manifests.get(workspaceManifestPath(path, manifest, manifests))?.workspace?.dependencies;
        // Check the actual requirement once at its tracked declaration.
        if (table[0] === "workspace" || !record(inherited) || !Object.hasOwn(inherited, dependency) ||
            ["package", "version", "path", "git", "registry"].some((key) => Object.hasOwn(fields, key))) {
          reject("UNRESOLVED_CARGO_WORKSPACE_DEPENDENCY", caretLocation({ path, table, dependency }));
        }
        continue;
      }
      const name = fields.package ?? dependency;
      const requirement = fields.version ?? null;
      if (name === "reallyme-buffa") {
        // Newer generators can require APIs added in a later patch. Permit
        // a stricter lower bound only within the shared compatibility range.
        const range = requirement?.trim();
        if (!range?.startsWith("^") || !supportedBuffaVersion(range.slice(1))) {
          violations.push({ path, table, dependency, package: name, requirement, required: BUFFA_REQUIREMENT });
          continue;
        }
      }
      const publication = published.has(caretLocation({ path, table, dependency }));
      if (publication ? compatibleCargoRequirement(requirement) && fields.git === undefined
        : !reallyMePackage(name) || explicitCargoCaret(requirement)) continue;
      const declaration = { path, table, dependency, package: name, requirement };
      const key = caretKey(declaration);
      const exception = exceptions.get(key);
      if (exception === undefined) violations.push(declaration);
      else {
        exceptions.delete(key);
        accepted.push(exception);
      }
    }
  }
  if (exceptions.size !== 0 && violations.length === 0) {
    reject("UNUSED_CARGO_CARET_EXCEPTION", caretLocation(exceptions.values().next().value));
  }
  return { violations, accepted };
}

export function reviewDependencyVersions(dependencies, latest, exceptions, { releaseEcosystem } = {}) {
  const used = new Set();
  const updates = [];
  const held = [];
  const observations = [];
  for (const dependency of dependencies) {
    if (!validDependency(dependency) || !safePath(dependency.path)) reject("INVALID_DEPENDENCY_INVENTORY");
    if (dependency.kind === "cargo-resolution") {
      const hold = exceptions.find((entry) => policyKeys.slice(0, 5).every((key) => entry[key] === dependency[key]));
      if (dependency.scope === "lockfile-only") {
        if (hold !== undefined) used.add(hold);
        observations.push(dependency);
      } else if (hold === undefined) updates.push(dependency);
      else { used.add(hold); held.push({ ...dependency, reason: hold.reason, expires: hold.expires }); }
      continue;
    }
    const release = latest.get(registryKey(versionLookupKind(dependency.kind), dependency.name));
    if (secondaryKinds.includes(dependency.kind)) {
      if (!record(release) || !Array.isArray(release.published) || release.published.some((version) => !validStableVersion(version))) {
        reject("INVALID_RELEASE_INVENTORY");
      }
      if (!release.published.includes(dependency.current)) reject("SECONDARY_RELEASE_NOT_PUBLISHED", dependency.path);
      if (dependency.kind === "swift" && (!(release.revisions instanceof Map) || release.revisions.get(dependency.current) !== dependency.revision)) {
        reject("SWIFT_RELEASE_REVISION_MISMATCH", dependency.path);
      }
      const { constraints, ...reported } = dependency;
      const { compatible, constrained, nextMinor, nextMajor } = selectSecondaryUpdates(
        dependency.current, release.stable, constraints,
      );
      if (constrained !== null && constrained !== compatible) {
        observations.push({ ...reported, latest: constrained, classification: "parent-constrained-update" });
      }
      if (nextMinor !== null) {
        observations.push({ ...reported, latest: nextMinor, classification: "pre-1.0-minor-upgrade" });
      }
      if (nextMajor !== null) {
        observations.push({ ...reported, latest: nextMajor, classification: "major-upgrade" });
      }
      if (compatible === dependency.current) continue;
      const issue = { ...reported, latest: compatible, classification: "compatible-lockfile-update" };
      const hold = exceptions.find((entry) => policyKeys.slice(0, 5).every((key) => entry[key] === issue[key]));
      if (hold !== undefined) { used.add(hold); held.push({ ...issue, reason: hold.reason, expires: hold.expires }); }
      else if (releaseEcosystem === undefined || releaseEcosystem === dependency.kind) updates.push(issue);
      else observations.push({ ...issue, classification: "compatible-update-other-channel" });
      continue;
    }
    if (!record(release) || !(dependency.kind === "action" ? actionVersion : stableVersion).test(release.version) ||
        (["action", "git"].includes(dependency.kind) && !/^[a-f0-9]{40}$/u.test(release.sha ?? ""))) reject("INVALID_RELEASE_INVENTORY");
    if (dependency.kind === "crate" && release.yanked?.includes(dependency.current)) reject("YANKED_CARGO_DEPENDENCY");
    const lowerBound = dependency.current.replace(/^[=^]/u, "");
    // Cargo supplies normalized comparators. Inspect each one before build
    // metadata: a metadata identifier may contain a hyphen without making
    // the version a prerelease, and a later comparator may introduce one.
    const prerelease = dependency.kind === "crate" ? !stableVersion.test(dependency.current) :
      dependency.kind === "requirement" && dependency.current.split(",").some((comparator) =>
        comparator.split("+", 1)[0].includes("-"));
    if (prerelease && dependency.kind === "requirement" &&
        (dependency.current !== `=${lowerBound}` || !crateVersion.test(lowerBound))) {
      reject("UNPINNED_CARGO_PRERELEASE");
    }
    if (release.stable !== undefined && (!Array.isArray(release.stable) || release.stable.some((version) =>
      typeof version !== "string" || version.length > 256 || !stableVersion.test(version)))) reject("INVALID_RELEASE_INVENTORY");
    const classification = prerelease ? { classification: "prerelease-review", blocking: true } :
      classifyCargoDependency(dependency, release.version, release.stable);
    if (classification?.classification === "current-requirement") continue;
    // A prerelease can sort above the registry's newest stable version. It
    // still needs an explicit hold; version ordering cannot approve its use.
    if (["action", "git"].includes(dependency.kind) ? dependency.current === release.sha : dependency.kind === "requirement"
      ? stableVersion.test(lowerBound) && compareVersions(lowerBound, release.version) === 0
      : !prerelease && compareVersions(dependency.current, release.version) >= 0 && dependency.resolvable === undefined) continue;
    // Partial action tags move between releases. A hold must identify the
    // exact advertised commit, not waive every future update of that alias.
    const target = classification?.latest ?? (dependency.kind === "action" && !stableVersion.test(release.version) ? release.sha : release.version);
    const hold = exceptions.find((entry) => policyKeys.slice(0, 4).every((key) => entry[key] === dependency[key]) &&
      entry.latest === target);
    const issue = { ...dependency, latest: target, ...(classification === null ? {} : { classification: classification.classification }),
      ...(classification?.constraints === undefined ? {} : { constraints: classification.constraints }),
      ...(classification?.registryLatest === undefined ? {} : { registryLatest: classification.registryLatest }) };
    if (classification?.blocking === false) {
      if (hold !== undefined) used.add(hold);
      observations.push(issue);
    } else if (hold === undefined) updates.push(issue);
    else { used.add(hold); held.push({ ...issue, reason: hold.reason, expires: hold.expires }); }
  }
  if (exceptions.some((entry) => !used.has(entry))) reject("UNUSED_DEPENDENCY_EXCEPTION");
  return { updates, held, observations };
}

const holdKey = ({ kind, path, name, current }) => JSON.stringify([kind, path, name, current]);

export {
  safePath,
  validateVersionHolds,
  holdKey,
  policyKeys,
  validExpiry,
  validReason,
  approvalDays,
  versionLookupKind,
};
