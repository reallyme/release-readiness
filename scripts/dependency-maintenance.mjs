// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import {
  crateVersion,
  createVersionLookup,
  gitDependency,
  record,
  registryKey,
  reject,
  secondaryKinds,
  workflowDependencies,
} from "./dependency-versions.mjs";
import { dirname, isAbsolute, posix, relative, resolve } from "node:path";
import { realpathSync } from "node:fs";
import {
  safePath,
  readDependencyExceptions,
  readDependencyPolicy,
  validateVersionHolds,
  holdKey,
  policyKeys,
  validExpiry,
  validReason,
  approvalDays,
  DEPENDENCY_POLICY,
  versionLookupKind,
  reviewDependencyVersions,
} from "./dependency-holds.mjs";
import {
  cargoGraph,
  cargoKey,
  cargoManifestPaths,
  cargoUpdates,
  readCargoLock,
  readCargoOutdated,
} from "./cargo-dependencies.mjs";
import { createHash } from "node:crypto";
import { secondaryDependencyInput, secondaryInventory } from "./secondary-dependencies.mjs";
import { DEPENDABOT_PATH } from "./dependency-updates.mjs";
export {
  DEPENDENCY_POLICY,
  readDependencyPolicy,
  readDependencyExceptions,
  cargoPackageValue,
  isPublishedCargoPackage,
  cargoPublicationDeclarations,
  checkReallyMeCargoCarets,
  reviewDependencyVersions,
} from "./dependency-holds.mjs";

export { DependencyMaintenanceError } from "./dependency-versions.mjs";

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
