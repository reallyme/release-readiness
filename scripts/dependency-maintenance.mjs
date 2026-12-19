// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, posix, relative, resolve } from "node:path";
import {
  actionVersion, compareVersions, crateVersion, createVersionLookup, DependencyMaintenanceError, gitDependency,
  record, registryKey, reject, secondaryKinds, selectSecondaryUpdates, stableVersion, validDependency, validStableVersion, workflowDependencies,
} from "./dependency-versions.mjs";
import {
  cargoDeclarations, cargoGraph, cargoKey, cargoManifestPaths, cargoUpdates, classifyCargoDependency,
  compatibleCargoRequirement, explicitCargoCaret, readCargoLock, readCargoManifests, readCargoOutdated, reallyMePackage,
} from "./cargo-dependencies.mjs";
import { DEPENDABOT_PATH } from "./dependency-updates.mjs";
import { secondaryDependencyInput, secondaryInventory } from "./secondary-dependencies.mjs";

export { DependencyMaintenanceError } from "./dependency-versions.mjs";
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

export function checkReallyMeCargoCarets(context, trackedFiles, run, today = new Date().toISOString().slice(0, 10)) {
  const paths = cargoManifestPaths(trackedFiles);
  const manifests = paths.length === 0 ? new Map() : readCargoManifests(paths, context.readText, run);
  const exceptions = readCargoCaretExceptions(context, trackedFiles, manifests, today);
  const violations = [];
  const accepted = [];
  const published = new Set();
  for (const [path, manifest] of manifests) {
    if (!isPublishedCargoPackage(path, manifest, manifests)) continue;
    for (const { origin, originTable, dependency } of cargoPublicationDeclarations(path, manifest, manifests)) {
      published.add(caretLocation({ path: origin, table: originTable, dependency }));
    }
  }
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

export function dependencyCommand(root) {
  return (command, args, { cwd = root, timeout = 120_000, input, operation } = {}) => {
    const result = spawnSync(command, args, {
      cwd, input, encoding: "utf8", timeout, maxBuffer: 33_554_432,
    });
    if (result.error !== undefined || result.status !== 0) {
      const failedOperation = operation ?? (command === "cargo" ? {
        metadata: "CARGO_METADATA", update: "CARGO_UPDATE", outdated: "CARGO_OUTDATED", audit: "CARGO_AUDIT",
        fmt: "CARGO_FMT", clippy: "CARGO_CLIPPY", test: "CARGO_TEST",
      }[args[0]] : command === "python3" ? "CARGO_LOCKFILE" : command === "git" ? "GIT_TAGS" : "NATIVE_MAINTENANCE");
      if (((command === "cargo" || command === "npm") && args[0] === "audit") ||
          (command === "osv-scanner" && result.status === 1)) reject("SECURITY_AUDIT_FAILED", failedOperation);
      reject("DEPENDENCY_COMMAND_FAILED", failedOperation);
    }
    return { stdout: result.stdout, stderr: result.stderr };
  };
}

const jsonResult = (result) => {
  try { return JSON.parse(result.stdout); } catch { reject("INVALID_DEPENDENCY_COMMAND_JSON"); }
};

function repositoryPath(root, absolute, trackedFiles) {
  if (typeof absolute !== "string" || !isAbsolute(absolute)) reject("INVALID_CARGO_METADATA");
  let canonical;
  try { canonical = realpathSync(absolute); } catch { reject("UNTRACKED_CARGO_INPUT"); }
  const path = relative(root, canonical).replaceAll("\\", "/");
  if (!safePath(path) || !trackedFiles.has(path)) reject("UNTRACKED_CARGO_INPUT");
  return path;
}

function cargoInventory(context, trackedFiles, root, run, { validate }) {
  const manifests = cargoManifestPaths(trackedFiles);
  const covered = new Set();
  const workspaces = new Map();
  const dependencies = [];
  const notices = [];
  for (const manifest of manifests) {
    if (covered.has(manifest)) continue;
    const metadata = jsonResult(run("cargo", ["metadata", "--locked", "--all-features", "--format-version", "1", "--manifest-path", manifest]));
    if (!record(metadata) || !Array.isArray(metadata.packages) || !Array.isArray(metadata.workspace_members) ||
        metadata.workspace_members.length === 0 || typeof metadata.workspace_root !== "string") reject("INVALID_CARGO_METADATA");
    const workspace = repositoryPath(root, resolve(metadata.workspace_root, "Cargo.toml"), trackedFiles);
    const lock = repositoryPath(root, resolve(metadata.workspace_root, "Cargo.lock"), trackedFiles);
    if (workspaces.has(workspace)) continue;
    const before = context.readText(lock);
    const locked = readCargoLock(before, run);
    const graph = cargoGraph(metadata, locked);
    const resolution = cargoUpdates(run("cargo", ["update", "--dry-run", "--verbose", "--color", "never", "--manifest-path", workspace]), locked);
    const resolvable = resolution.updates;
    readCargoOutdated(run("cargo", ["outdated", "--workspace", "--format", "json", "--manifest-path", workspace]),
      new Set(metadata.packages.filter((pkg) => metadata.workspace_members.includes(pkg.id)).map((pkg) => pkg.name)));
    covered.add(workspace);
    const members = new Set(metadata.workspace_members);
    for (const pkg of metadata.packages) {
      if (!record(pkg) || typeof pkg.id !== "string" || typeof pkg.name !== "string" || typeof pkg.version !== "string") reject("INVALID_CARGO_METADATA");
      if (members.has(pkg.id)) {
        const path = repositoryPath(root, pkg.manifest_path, trackedFiles);
        covered.add(path);
        if (!Array.isArray(pkg.dependencies)) reject("INVALID_CARGO_METADATA");
        for (const dependency of pkg.dependencies) {
          if (!record(dependency)) reject("INVALID_CARGO_METADATA");
          if (dependency.source === null) continue;
          if (typeof dependency.source === "string" && dependency.source.startsWith("git+")) continue;
          if (typeof dependency.name !== "string" || typeof dependency.req !== "string") reject("INVALID_CARGO_METADATA");
          dependencies.push({ kind: "requirement", path, name: dependency.name, current: dependency.req,
            scope: dependency.kind === "dev" ? "test-only" : dependency.target === null ? "active" : "target-specific",
            dependencyKind: dependency.kind ?? "normal", target: dependency.target });
        }
      }
    }
    for (const pkg of locked) {
      if (pkg.source === undefined) continue;
      const usage = graph.get(JSON.stringify([pkg.name, pkg.version, pkg.source])) ??
        { scope: "lockfile-only", testOnly: false, targetSpecific: false, parents: [] };
      if (pkg.source.startsWith("git+")) {
        dependencies.push({ ...gitDependency(pkg.source, lock), ...usage });
        continue;
      }
      if (typeof pkg.source !== "string" || !/^(?:registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index|sparse\+https:\/\/index\.crates\.io\/)$/u.test(pkg.source)) {
        reject("UNSUPPORTED_CARGO_SOURCE");
      }
      if (pkg.version.length > 256 || !crateVersion.test(pkg.version)) reject("INVALID_CARGO_VERSION");
      dependencies.push({ kind: "crate", path: lock, name: pkg.name, current: pkg.version, ...usage,
        ...(resolvable.has(cargoKey(pkg.name, pkg.version)) ? { resolvable: resolvable.get(cargoKey(pkg.name, pkg.version)) } : {}) });
    }
    if (resolution.unpaired.length > 0) {
      // Cargo cannot pair these versions unambiguously. Require the actual
      // resolution change as a whole rather than claiming a particular crate
      // can take an incompatible version. A hold binds both this lockfile
      // and this exact plan; a new candidate invalidates it.
      const active = dependencies.some((entry) => entry.path === lock && resolution.affected.has(cargoKey(entry.name, entry.current)) &&
        !["inactive", "lockfile-only"].includes(entry.scope));
      dependencies.push({ kind: "cargo-resolution", path: lock, name: "workspace", classification: "lockfile-resolution",
        current: createHash("sha256").update(before).digest("hex"),
        latest: createHash("sha256").update(JSON.stringify({ updates: [...resolvable].sort(), unpaired: resolution.unpaired })).digest("hex"),
        scope: active ? "active" : "lockfile-only", changes: resolution.unpaired });
    }
    if (members.size !== metadata.packages.filter((pkg) => members.has(pkg.id)).length) reject("INVALID_CARGO_METADATA");
    workspaces.set(workspace, lock);
    // Overrides apply only to version freshness. A real audit failure can never
    // be converted into a successful release by a dependency exception.
    const audit = jsonResult(run("cargo", ["audit", "--json", "--file", lock]));
    if (!record(audit?.vulnerabilities) || audit.vulnerabilities.found !== false ||
        !Array.isArray(audit.vulnerabilities.list) || audit.vulnerabilities.list.length !== 0 ||
        !record(audit.settings) || audit.settings.severity !== null ||
        !["ignore", "target_arch", "target_os"].every((key) => Array.isArray(audit.settings[key]) && audit.settings[key].length === 0) ||
        !Array.isArray(audit.settings.informational_warnings) ||
        ["unmaintained", "unsound", "notice"].some((kind) => !audit.settings.informational_warnings.includes(kind)) ||
        !record(audit.warnings) || Object.values(audit.warnings).some((warnings) => !Array.isArray(warnings))) {
      reject("SECURITY_AUDIT_FAILED");
    }
    for (const [kind, warnings] of Object.entries(audit.warnings)) {
      if (warnings.length === 0) continue;
      if (!["unmaintained", "notice"].includes(kind)) reject("SECURITY_AUDIT_FAILED");
      for (const warning of warnings) {
        if (!record(warning) || !/^RUSTSEC-\d{4}-\d{4}$/u.test(warning.advisory?.id ?? "") ||
            !/^[A-Za-z0-9_-]+$/u.test(warning.package?.name ?? "") ||
            typeof warning.package?.version !== "string" || warning.package.version.length > 256 ||
            !crateVersion.test(warning.package.version)) {
          reject("SECURITY_AUDIT_FAILED");
        }
        notices.push({ path: lock, kind, id: warning.advisory.id, name: warning.package.name, version: warning.package.version });
      }
    }
    if (context.readText(lock) !== before) reject("DEPENDENCY_CHECK_CHANGED_LOCKFILE");
    if (validate) {
      const cwd = resolve(root, dirname(workspace));
      const options = { cwd, timeout: 1_800_000 };
      run("cargo", ["fmt", "--all", "--check"], options);
      run("cargo", ["clippy", "--locked", "--workspace", "--all-targets", "--all-features", "--", "-D", "warnings"], options);
      run("cargo", ["test", "--locked", "--workspace", "--all-features"], options);
    }
  }
  if ([...trackedFiles].some((path) => /(?:^|\/)Cargo\.lock$/u.test(path) && ![...workspaces.values()].includes(path))) {
    reject("UNREVIEWED_CARGO_LOCKFILE");
  }
  return { dependencies, workspaces: [...workspaces.keys()], notices };
}

function validateSecondaryProjects(context, trackedFiles, root, run) {
  const options = (directory, operation) => ({
    cwd: resolve(root, directory),
    timeout: 1_800_000,
    operation,
  });
  const npmDirectories = new Set(
    [...trackedFiles]
      .filter((path) => /(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/u.test(path))
      .map((path) => posix.dirname(path)),
  );
  for (const directory of [...npmDirectories].sort()) {
    const manifestPath = directory === "." ? "package.json" : `${directory}/package.json`;
    if (!trackedFiles.has(manifestPath)) continue;
    const pkg = context.readJson(manifestPath);
    const scripts = record(pkg?.scripts) ? pkg.scripts : {};
    if (typeof scripts.check === "string" && scripts.check.trim().length > 0) {
      run("npm", ["run", "check"], options(directory, "NPM_VALIDATE"));
      continue;
    }
    const candidates = ["format:check", "lint", "typecheck", "test"].filter(
      (name) => typeof scripts[name] === "string" && scripts[name].trim().length > 0,
    );
    if (candidates.length === 0) {
      reject("MISSING_NPM_VALIDATION_SCRIPT", manifestPath);
    }
    for (const script of candidates) {
      run("npm", ["run", script], options(directory, "NPM_VALIDATE"));
    }
  }
  const swiftDirectories = new Set(
    [...trackedFiles]
      .filter((path) => /(?:^|\/)Package\.resolved$/u.test(path))
      .map((path) => posix.dirname(path))
      .filter((dir) => trackedFiles.has(dir === "." ? "Package.swift" : `${dir}/Package.swift`)),
  );
  for (const directory of [...swiftDirectories].sort()) {
    run("swift", ["test"], options(directory, "SWIFT_VALIDATE"));
  }
  const gradleWrappers = [...trackedFiles]
    .filter((path) => /(?:^|\/)gradlew$/u.test(path))
    .map((path) => posix.dirname(path))
    .sort();
  for (const directory of gradleWrappers) {
    const inProject = (path) => directory === "." || path.startsWith(`${directory}/`);
    const hasLock = [...trackedFiles].some(
      (path) => inProject(path) && /(?:^|\/)(?:gradle\.lockfile|gradle\/dependency-locks\/[^/]+\.lockfile)$/u.test(path),
    );
    if (!hasLock) continue;
    run("./gradlew", ["check"], options(directory, "GRADLE_VALIDATE"));
  }
  const mavenDirectories = [...trackedFiles]
    .filter((path) => /(?:^|\/)pom\.xml$/u.test(path))
    .map((path) => posix.dirname(path))
    .sort();
  for (const directory of mavenDirectories) {
    run("mvn", ["-B", "test"], options(directory, "MAVEN_VALIDATE"));
  }
  const goDirectories = [...trackedFiles]
    .filter((path) => /(?:^|\/)go\.mod$/u.test(path))
    .map((path) => posix.dirname(path))
    .sort();
  for (const directory of goDirectories) {
    run("go", ["test", "./..."], options(directory, "GO_VALIDATE"));
  }
  const pythonDirectories = [...trackedFiles]
    .filter((path) => /(?:^|\/)pyproject\.toml$/u.test(path))
    .map((path) => posix.dirname(path))
    .sort();
  for (const directory of pythonDirectories) {
    const hasUvLock = trackedFiles.has(directory === "." ? "uv.lock" : `${directory}/uv.lock`);
    if (hasUvLock) run("uv", ["run", "pytest"], options(directory, "PYTHON_VALIDATE"));
    else run("pytest", [], options(directory, "PYTHON_VALIDATE"));
  }
  const dotnetDirectories = new Set(
    [...trackedFiles]
      .filter((path) => /(?:^|\/)[^/]+\.(?:sln|csproj|fsproj|vbproj)$/u.test(path))
      .map((path) => posix.dirname(path)),
  );
  for (const directory of [...dotnetDirectories].sort()) {
    run("dotnet", ["test"], options(directory, "DOTNET_VALIDATE"));
  }
}

export async function checkDependencyMaintenance(options = {}) {
  const exceptions = readDependencyExceptions(options.context, options.trackedFiles, options.today);
  return scanDependencies(options, exceptions);
}

// The editor needs a fresh inventory even when a hold has expired. Never
// treat these results as a gate decision or apply an expired exception.
export async function collectHoldCandidates({ context, trackedFiles, root, run, lookup, fetchAdvisories }) {
  const policy = readDependencyPolicy(context, trackedFiles);
  validateVersionHolds(policy.exceptions, trackedFiles);
  const { updates, observations, notices } = await scanDependencies({
    context, trackedFiles, root, run, lookup, fetchAdvisories,
  }, []);
  // Cargo constraints can turn an existing hold into an observation. Its
  // expiry still matters, but a new observation never needs an exception.
  const prior = new Map(policy.exceptions.map((entry) => [holdKey(entry), entry.latest]));
  const renewals = observations.filter((entry) => !secondaryKinds.includes(entry.kind) &&
    prior.has(holdKey(entry)) && prior.get(holdKey(entry)) === entry.latest);
  const candidates = new Map();
  for (const update of [...updates, ...renewals]) {
    const key = holdKey(update);
    if (candidates.has(key) && candidates.get(key).latest !== update.latest) reject("AMBIGUOUS_DEPENDENCY_HOLD");
    candidates.set(key, Object.fromEntries(policyKeys.slice(0, 5).map((field) => [field, update[field]])));
  }
  return { policy, candidates: [...candidates.values()], notices, renewals };
}

const holdKey = ({ kind, path, name, current }) => JSON.stringify([kind, path, name, current]);

export function approveVersionHolds(policy, selected, reason, trackedFiles, today) {
  if (!validExpiry(today) || !validReason(reason) || selected.length === 0) reject("INVALID_HOLD_APPROVAL");
  const expiry = new Date(today);
  expiry.setUTCDate(expiry.getUTCDate() + approvalDays);
  const expires = expiry.toISOString().slice(0, 10);
  const replacements = new Map();
  for (const candidate of selected) {
    const key = holdKey(candidate);
    if (replacements.has(key)) reject("DUPLICATE_DEPENDENCY_EXCEPTION");
    replacements.set(key, { ...candidate, reason, expires });
  }
  validateVersionHolds([...replacements.values()], trackedFiles, today);
  const exceptions = policy.exceptions.map((entry) => {
    const key = holdKey(entry);
    const replacement = replacements.get(key);
    if (!replacement) return entry;
    replacements.delete(key);
    return replacement;
  });
  exceptions.push(...replacements.values());
  validateVersionHolds(exceptions, trackedFiles);
  return { ...policy, exceptions };
}

async function scanDependencies({ context, trackedFiles, root, validate = false, releaseEcosystem,
  run = dependencyCommand(root), lookup, fetchAdvisories }, exceptions) {
  const inputs = [...trackedFiles].filter((path) => secondaryDependencyInput(path) || /(?:^|\/)(?:Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|\.cargo\/config(?:\.toml)?|package-lock\.json|npm-shrinkwrap\.json|\.npmrc|go\.sum|pyproject\.toml|Directory\.Packages\.props|[^/]+\.(?:csproj|fsproj|vbproj))$/u.test(path) ||
    path === DEPENDENCY_POLICY || path === DEPENDABOT_PATH || path === ".github/release-readiness.json" ||
    /(?:^|\/)(?:package\.json|Package\.swift|(?:build|settings)\.gradle(?:\.kts)?|pnpm-workspace\.yaml)$/u.test(path) ||
    /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(path));
  const fingerprint = () => createHash("sha256").update(JSON.stringify(inputs.map((path) => [path, context.readText(path)]))).digest("hex");
  const before = fingerprint();
  const { dependencies, workspaces, notices } = cargoInventory(context, trackedFiles, root, run, { validate });
  const { dependencies: resolvedSecondary, ...audits } = await secondaryInventory(context, trackedFiles, root, run, fetchAdvisories);
  if (validate) {
    validateSecondaryProjects(context, trackedFiles, root, run);
  }
  dependencies.push(...resolvedSecondary);
  for (const path of inputs.filter((path) => /^\.github\/workflows\/.+\.ya?ml$/u.test(path))) {
    dependencies.push(...workflowDependencies(context, path, { trackedFiles }));
  }
  const resolveVersion = lookup ?? createVersionLookup(run, { dependencies: resolvedSecondary });
  const latest = new Map();
  const requests = [...new Map(dependencies.filter(({ kind }) => kind !== "cargo-resolution").map(({ kind, name }) =>
    [registryKey(versionLookupKind(kind), name),
      { kind: versionLookupKind(kind), name }])).entries()];
  // Limit concurrency for crates.io's rate limits; deduplicate every lookup
  // across all workspaces and CI installation lanes in this invocation.
  // Git tag advertisements use synchronous subprocesses. Finish those before
  // starting HTTP requests so they cannot stall the registry timeout clock.
  for (const kind of ["action", "git", "swift", "crate", "npm", "maven", "nuget", "go", "pypi"]) {
    const selected = requests.filter(([, request]) => request.kind === kind);
    for (let offset = 0; offset < selected.length; offset += 4) {
      await Promise.all(selected.slice(offset, offset + 4).map(async ([key, request]) => latest.set(key, await resolveVersion(request.kind, request.name))));
    }
  }
  const result = reviewDependencyVersions(dependencies, latest, exceptions, { releaseEcosystem });
  if (fingerprint() !== before) reject("DEPENDENCY_CHECK_CHANGED_INPUTS");
  return { ...result, workspaces, ...audits, checked: requests.length, notices };
}
