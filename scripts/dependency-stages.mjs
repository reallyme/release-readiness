// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

// Separate dependency freshness from reproducible CI/release verification.
// Reproducible stages (`ci`, `release`) must produce identical results for the
// exact same source, tools, and recorded dependency resolution without mutable
// external registry lookups.

export const DEPENDENCY_STAGES = Object.freeze({
  development: Object.freeze({
    allowLiveRegistryLookups: true,
    requireRecordedResolution: false,
    description: "Identify and test dependency updates locally.",
  }),
  ci: Object.freeze({
    allowLiveRegistryLookups: false,
    requireRecordedResolution: true,
    description: "Verify the reviewed, locked dependency graph reproducibly offline.",
  }),
  "security-monitoring": Object.freeze({
    allowLiveRegistryLookups: true,
    requireRecordedResolution: false,
    description: "Identify newly disclosed vulnerabilities and advisories.",
  }),
  release: Object.freeze({
    allowLiveRegistryLookups: false,
    requireRecordedResolution: true,
    description: "Verify the exact approved dependency resolution and release artifacts.",
  }),
  "scheduled-freshness": Object.freeze({
    allowLiveRegistryLookups: true,
    requireRecordedResolution: false,
    description: "Enforce latest-stable ecosystem freshness and compatibility on a schedule.",
  }),
});

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const SEMVER = /^\d+\.\d+\.\d+$/u;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function resolveEnforcementStage(explicitStage = null, env = process.env) {
  const candidate = explicitStage ?? env.RELEASE_READINESS_STAGE ?? null;
  if (candidate === null) return null;
  const inherited = env.RELEASE_READINESS_STAGE;
  if (typeof candidate !== "string" || !Object.hasOwn(DEPENDENCY_STAGES, candidate) ||
      (inherited !== undefined && !stageAllowsLiveRegistryLookup(inherited) && candidate !== inherited)) {
    throw new PolicyError(
      POLICY_ERROR_CODES.INVALID_STAGE,
      `unsupported enforcement stage "${candidate}"; expected one of ${Object.keys(DEPENDENCY_STAGES).join(", ")}`,
      { stage: candidate },
    );
  }
  return candidate;
}

export function stageAllowsLiveRegistryLookup(stage) {
  if (stage === null || stage === undefined) return true;
  return Object.hasOwn(DEPENDENCY_STAGES, stage) && DEPENDENCY_STAGES[stage].allowLiveRegistryLookups;
}

// Create a reproducible dependency resolution snapshot from tracked lockfiles
// and approved dependency versions for release evidence.
export function createDependencyResolutionSnapshot({
  lockfiles,
  approvedVersions = {},
  readText,
}) {
  const sortedLockfiles = [...lockfiles].sort().map((path) => ({
    path,
    sha256: sha256Text(readText(path)),
  }));
  const sortedVersions = Object.fromEntries(
    Object.entries(approvedVersions).sort(([a], [b]) => a.localeCompare(b)),
  );
  return {
    schema: 1,
    lockfiles: sortedLockfiles,
    approvedVersions: sortedVersions,
  };
}

function verifySnapshotLockfiles(lockfiles, snapshotPath, trackedFiles, readText, add) {
  const lockfile = /(?:^|\/)(?:Cargo\.lock|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Package\.resolved|gradle\.lockfile|go\.sum|uv\.lock|poetry\.lock|packages\.lock\.json)$/u;
  const remaining = new Set([...trackedFiles].filter(file => lockfile.test(file)));
  for (const [index, entry] of lockfiles.entries()) {
    if (!isPlainObject(entry) || typeof entry.path !== "string" || !SHA256_HEX.test(entry.sha256 ?? "")) {
      add("DEPS-002", `${snapshotPath} lockfiles[${index}] requires path and sha256`);
      continue;
    }
    if (!remaining.delete(entry.path)) {
      add("DEPS-002", `duplicate, unsupported or untracked lockfile ${entry.path}`, { file: entry.path });
      continue;
    }
    if (sha256Text(readText(entry.path)) !== entry.sha256) {
      add("DEPS-002", `lockfile ${entry.path} digest differs from approved resolution snapshot`, {
        file: entry.path,
      });
    }
  }
  for (const file of remaining) add("DEPS-002", "missing tracked lockfile in snapshot", { file });
}

function verifySnapshotVersions(declaredVersions, observedVersions, add) {
  const approvedVersions = Object.create(null);
  if (!isPlainObject(observedVersions)) {
    add("DEPS-002", "invalid observed versions");
    return approvedVersions;
  }
  for (const pkg of Object.keys(observedVersions)) {
    if (!Object.hasOwn(declaredVersions, pkg)) add("DEPS-002", "unapproved observed version", { symbol: pkg });
  }
  for (const [pkg, version] of Object.entries(declaredVersions)) {
    if (!pkg || Object.hasOwn(Object.prototype, pkg) || typeof version !== "string" || !SEMVER.test(version)) {
      add("DEPS-002", `approvedVersions.${pkg} must be an exact semantic version`);
      continue;
    }
    approvedVersions[pkg] = version;
    if (!Object.hasOwn(observedVersions, pkg) || observedVersions[pkg] !== version) {
      add(
        "DEPS-002",
        `resolved dependency ${pkg} is ${observedVersions[pkg]}, expected approved ${version}`,
        { symbol: pkg },
      );
    }
  }
  return approvedVersions;
}

// Verify a recorded dependency resolution snapshot offline without touching any
// external registry. Guarantees deterministic, independently auditable releases.
export function verifyDependencyResolutionSnapshot({
  snapshotPath = ".github/dependency-resolution.json",
  stage = "release",
  observedVersions = {},
  trackedFiles,
  readText,
  collector = null,
}) {
  const diagnostics = [];
  const add = (rule, message, extra = {}) => {
    const entry = { rule, file: snapshotPath, message, ...extra };
    diagnostics.push(entry);
    collector?.add(entry);
  };

  if (typeof stage !== "string" || !Object.hasOwn(DEPENDENCY_STAGES, stage)) {
    add("DEPS-001", `unsupported dependency stage "${String(stage)}"`);
    return { ok: false, approvedVersions: {}, diagnostics };
  }
  if (!trackedFiles.has(snapshotPath)) {
    add("DEPS-002", `recorded dependency resolution snapshot ${snapshotPath} is not tracked`);
    return { ok: false, approvedVersions: {}, diagnostics };
  }
  let snapshot;
  try {
    snapshot = JSON.parse(readText(snapshotPath));
  } catch {
    add("DEPS-002", `dependency resolution snapshot ${snapshotPath} is not valid JSON`);
    return { ok: false, approvedVersions: {}, diagnostics };
  }
  if (!isPlainObject(snapshot) || snapshot.schema !== 1 ||
      !Array.isArray(snapshot.lockfiles) || snapshot.lockfiles.length === 0 ||
      !isPlainObject(snapshot.approvedVersions)) {
    add("DEPS-002", `${snapshotPath} must contain schema: 1, non-empty lockfiles, and approvedVersions`);
    return { ok: false, approvedVersions: {}, diagnostics };
  }
  verifySnapshotLockfiles(snapshot.lockfiles, snapshotPath, trackedFiles, readText, add);
  const approvedVersions = verifySnapshotVersions(snapshot.approvedVersions, observedVersions, add);
  return { ok: diagnostics.length === 0, approvedVersions, diagnostics };
}
