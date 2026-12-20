// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

export const stableVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const prereleaseIdentifier = "(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)";
export const crateVersion = new RegExp(
  `^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(?:-${prereleaseIdentifier}(?:\\.${prereleaseIdentifier})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`, "u",
);
export const actionVersion = /^(0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){0,2}$/u;
const sha = /^[a-f0-9]{40}$/u;
const crateName = /^[A-Za-z0-9_-]+$/u;
const actionName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
export const npmPackageName = /^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/u;
export const mavenPackageName = /^[A-Za-z0-9_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_][A-Za-z0-9_-]*)*:[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;
export const nugetPackageName = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;
export const goModuleName = /^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_.-]+)+$/u;
export const pypiPackageName = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/u;
export const secondaryKinds = ["npm", "maven", "swift", "nuget", "go", "pypi"];
const maxResponseBytes = 16_777_216;

export class DependencyMaintenanceError extends Error {
  constructor(code, operation) {
    super(code);
    this.name = "DependencyMaintenanceError";
    this.code = code;
    this.operation = operation;
  }
}

export const reject = (code, operation) => { throw new DependencyMaintenanceError(code, operation); };
export const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
export const validStableVersion = (value) => typeof value === "string" && value.length <= 256 &&
  !/[\r\n]/u.test(value) && stableVersion.test(value);

function parsePartialSemver(text) {
  const match = /^v?(\d+)(?:\.(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?)?$/u.exec(text.trim());
  if (!match) return null;
  const major = BigInt(match[1]);
  const minor = match[2] === undefined || /^[xX*]$/u.test(match[2]) ? null : BigInt(match[2]);
  const patch = match[3] === undefined || /^[xX*]$/u.test(match[3]) ? null : BigInt(match[3]);
  return { major, minor, patch };
}

function compareToTuple(version, major, minor, patch) {
  const [, vMaj, vMin, vPat] = stableVersion.exec(version);
  const a = [BigInt(vMaj), BigInt(vMin), BigInt(vPat)];
  const b = [major, minor, patch];
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function satisfiesNpmComparator(version, token) {
  const trimmed = token.trim();
  if (!trimmed || trimmed === "*" || trimmed === "x" || trimmed === "X") return true;
  if (trimmed.startsWith("^")) {
    const p = parsePartialSemver(trimmed.slice(1));
    if (!p) return true;
    const min = [p.major, p.minor ?? 0n, p.patch ?? 0n];
    if (compareToTuple(version, min[0], min[1], min[2]) < 0) return false;
    if (p.major > 0n) return compareToTuple(version, p.major + 1n, 0n, 0n) < 0;
    if (p.minor === null) return compareToTuple(version, 1n, 0n, 0n) < 0;
    if (p.minor > 0n) return compareToTuple(version, 0n, p.minor + 1n, 0n) < 0;
    if (p.patch === null) return compareToTuple(version, 0n, 1n, 0n) < 0;
    return compareToTuple(version, 0n, 0n, p.patch + 1n) < 0;
  }
  if (trimmed.startsWith("~")) {
    const p = parsePartialSemver(trimmed.slice(1));
    if (!p) return true;
    const min = [p.major, p.minor ?? 0n, p.patch ?? 0n];
    if (compareToTuple(version, min[0], min[1], min[2]) < 0) return false;
    if (p.minor === null) return compareToTuple(version, p.major + 1n, 0n, 0n) < 0;
    return compareToTuple(version, p.major, p.minor + 1n, 0n) < 0;
  }
  const opMatch = /^(>=|<=|>|<|=)(.+)$/u.exec(trimmed);
  if (opMatch) {
    const [, op, rest] = opMatch;
    const p = parsePartialSemver(rest);
    if (!p) return true;
    if (op === ">=") return compareToTuple(version, p.major, p.minor ?? 0n, p.patch ?? 0n) >= 0;
    if (op === "<") return compareToTuple(version, p.major, p.minor ?? 0n, p.patch ?? 0n) < 0;
    if (op === ">") {
      if (p.minor === null) return compareToTuple(version, p.major + 1n, 0n, 0n) >= 0;
      if (p.patch === null) return compareToTuple(version, p.major, p.minor + 1n, 0n) >= 0;
      return compareToTuple(version, p.major, p.minor, p.patch) > 0;
    }
    if (op === "<=") {
      if (p.minor === null) return compareToTuple(version, p.major + 1n, 0n, 0n) < 0;
      if (p.patch === null) return compareToTuple(version, p.major, p.minor + 1n, 0n) < 0;
      return compareToTuple(version, p.major, p.minor, p.patch) <= 0;
    }
    if (op === "=") {
      if (p.minor === null) return compareToTuple(version, p.major, 0n, 0n) >= 0 && compareToTuple(version, p.major + 1n, 0n, 0n) < 0;
      if (p.patch === null) return compareToTuple(version, p.major, p.minor, 0n) >= 0 && compareToTuple(version, p.major, p.minor + 1n, 0n) < 0;
      return compareToTuple(version, p.major, p.minor, p.patch) === 0;
    }
  }
  const p = parsePartialSemver(trimmed);
  if (!p) return true;
  if (p.minor === null) return compareToTuple(version, p.major, 0n, 0n) >= 0 && compareToTuple(version, p.major + 1n, 0n, 0n) < 0;
  if (p.patch === null) return compareToTuple(version, p.major, p.minor, 0n) >= 0 && compareToTuple(version, p.major, p.minor + 1n, 0n) < 0;
  return compareToTuple(version, p.major, p.minor, p.patch) === 0;
}

export function satisfiesNpmRange(version, range) {
  if (!validStableVersion(version) || typeof range !== "string") return true;
  const trimmed = range.trim();
  if (!trimmed || trimmed === "*" || trimmed === "latest") return true;
  return trimmed.split("||").some((branch) => {
    const part = branch.trim();
    if (!part) return false;
    const hyphen = /^(\S+)\s+-\s+(\S+)$/u.exec(part);
    if (hyphen) {
      return satisfiesNpmComparator(version, `>=${hyphen[1]}`) && satisfiesNpmComparator(version, `<=${hyphen[2]}`);
    }
    const normalized = part.replace(/([<>]=?|=|\^|~)\s+/gu, "$1");
    return normalized.split(/\s+/u).every((token) => satisfiesNpmComparator(version, token));
  });
}

export function satisfiesGradleConstraint(version, constraint) {
  if (!validStableVersion(version) || typeof constraint !== "string") return true;
  const trimmed = constraint.trim();
  if (!trimmed) return true;
  if (trimmed.endsWith("!!")) {
    const exact = trimmed.slice(0, -2).trim();
    return validStableVersion(exact) ? compareVersions(version, exact) === 0 : true;
  }
  const exactBracket = /^\[([^,\]]+)\]$/u.exec(trimmed);
  if (exactBracket) {
    return validStableVersion(exactBracket[1].trim()) ? compareVersions(version, exactBracket[1].trim()) === 0 : true;
  }
  const interval = /^([[(])([^,]*),([^,\]()]+)([\])])$/u.exec(trimmed);
  if (interval) {
    const [, open, low, high, close] = interval;
    const lowStr = low.trim();
    const highStr = high.trim();
    if (lowStr && validStableVersion(lowStr)) {
      const cmp = compareVersions(version, lowStr);
      if (open === "[" ? cmp < 0 : cmp <= 0) return false;
    }
    if (highStr && validStableVersion(highStr)) {
      const cmp = compareVersions(version, highStr);
      if (close === "]" ? cmp > 0 : cmp >= 0) return false;
    }
    return true;
  }
  const prefix = /^(\d+)\.(\d+)\.\+$/u.exec(trimmed);
  if (prefix) {
    const maj = BigInt(prefix[1]);
    const min = BigInt(prefix[2]);
    return compareToTuple(version, maj, min, 0n) >= 0 && compareToTuple(version, maj, min + 1n, 0n) < 0;
  }
  const majorPrefix = /^(\d+)\.\+$/u.exec(trimmed);
  if (majorPrefix) {
    const maj = BigInt(majorPrefix[1]);
    return compareToTuple(version, maj, 0n, 0n) >= 0 && compareToTuple(version, maj + 1n, 0n, 0n) < 0;
  }
  return true;
}

export function selectSecondaryUpdates(current, releases, constraints = null) {
  if (!validStableVersion(current) || !Array.isArray(releases)) reject("INVALID_RELEASE_INVENTORY");
  const [, currentMajor, currentMinor, currentPatch] = stableVersion.exec(current);
  const currentMajorNumber = BigInt(currentMajor);
  const currentMinorNumber = BigInt(currentMinor);
  const checkConstraint = constraints?.kind === "npm" ? satisfiesNpmRange
    : constraints?.kind === "maven" ? satisfiesGradleConstraint
    : null;
  const ranges = Array.isArray(constraints?.ranges) && constraints.ranges.length > 0 ? constraints.ranges : null;
  const allowedByParents = (version) => !checkConstraint || !ranges ||
    ranges.every((range) => checkConstraint(version, range));

  let compatible = current;
  let constrained = null;
  let nextMinor = null;
  let nextMinorNumber = null;
  let nextMajor = null;
  for (const version of releases) {
    if (!validStableVersion(version)) reject("INVALID_RELEASE_INVENTORY");
    const [, major, minor, patch] = stableVersion.exec(version);
    const majorNumber = BigInt(major);
    if (majorNumber !== currentMajorNumber) {
      if (majorNumber > currentMajorNumber && (nextMajor === null || compareVersions(version, nextMajor) > 0)) {
        nextMajor = version;
      }
      continue;
    }
    const sameLine = major !== "0" || (minor === currentMinor && (minor !== "0" || patch === currentPatch));
    if (sameLine) {
      if (allowedByParents(version)) {
        if (compareVersions(version, compatible) > 0) compatible = version;
      } else if (compareVersions(version, current) > 0 &&
          (constrained === null || compareVersions(version, constrained) > 0)) {
        constrained = version;
      }
      continue;
    }
    // Show the nearest migration separately so newer minor or major releases
    // cannot hide it, and suggest its latest patch for compatibility testing.
    const minorNumber = BigInt(minor);
    if (minorNumber <= currentMinorNumber) continue;
    if (nextMinorNumber === null || minorNumber < nextMinorNumber ||
        (minorNumber === nextMinorNumber && compareVersions(version, nextMinor) > 0)) {
      nextMinor = version;
      nextMinorNumber = minorNumber;
    }
  }
  return { compatible, constrained, nextMinor, nextMajor };
}

export async function readDependencyResponse(request, url, options, operation) {
  try {
    const response = await request(url, { ...options, redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok || response.body === null) reject("DEPENDENCY_SERVICE_UNAVAILABLE", operation);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxResponseBytes) reject("DEPENDENCY_SERVICE_RESPONSE_TOO_LARGE", operation);
      chunks.push(Buffer.from(chunk));
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch (error) {
    if (error instanceof DependencyMaintenanceError) throw error;
    reject("DEPENDENCY_SERVICE_UNAVAILABLE", operation);
  }
}

export function dependencyJson(source, operation) {
  try { return JSON.parse(source); } catch { reject("INVALID_DEPENDENCY_JSON", operation); }
}

export function gitDependency(source, path) {
  let url;
  try { url = new URL(source.replace(/^git\+/u, "")); } catch { reject("UNSUPPORTED_CARGO_SOURCE"); }
  const name = url.pathname.replace(/^\//u, "").replace(/\.git$/u, "");
  if (url.origin !== "https://github.com" || url.username !== "" || url.password !== "" ||
      !actionName.test(name) || !sha.test(url.hash.slice(1))) reject("UNSUPPORTED_CARGO_SOURCE");
  return { kind: "git", path, name, current: url.hash.slice(1) };
}

export function compareVersions(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length > 256 || right.length > 256 ||
      !stableVersion.test(left) || !stableVersion.test(right)) reject("INVALID_STABLE_VERSION");
  const first = left.split("+")[0].split(".").map(BigInt);
  const second = right.split("+")[0].split(".").map(BigInt);
  for (let index = 0; index < first.length; index += 1) {
    if (first[index] !== second[index]) return first[index] > second[index] ? 1 : -1;
  }
  return 0;
}

export function selectStableCrate(value) {
  if (!record(value) || !Array.isArray(value.versions) || value.versions.length === 0 ||
      value.versions.some((entry) => !record(entry) || typeof entry.num !== "string" || entry.num.length > 256 || typeof entry.yanked !== "boolean")) {
    reject("INVALID_CRATE_REGISTRY_RESPONSE");
  }
  const versions = value.versions.filter((entry) => !entry.yanked && stableVersion.test(entry.num));
  if (versions.length === 0) reject("NO_STABLE_CRATE_RELEASE");
  return versions.map((entry) => entry.num).reduce((best, version) => compareVersions(version, best) > 0 ? version : best);
}

function compareActionVersions(left, right) {
  const normalize = (value) => {
    if (typeof value !== "string" || value.length > 256 || !actionVersion.test(value)) reject("INVALID_ACTION_VERSION");
    return [...value.split("."), "0", "0"].slice(0, 3).join(".");
  };
  return compareVersions(normalize(left), normalize(right));
}

// Tags include projects that publish stable versions without creating GitHub
// releases. A single advertisement also avoids paginating thousands of tags.
function stableTaggedReleases(output, allowPartial) {
  if (typeof output !== "string") reject("INVALID_ACTION_TAGS");
  const refs = new Map();
  for (const line of output.trim().split(/\r?\n/u)) {
    const match = /^([a-f0-9]{40})\trefs\/tags\/(v?(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){0,2})(\^\{\})?$/u.exec(line);
    if (match === null) continue;
    const entry = refs.get(match[2]) ?? {};
    const field = match[3] === undefined ? "object" : "commit";
    if (entry[field] !== undefined) reject("INVALID_ACTION_TAGS");
    entry[field] = match[1];
    refs.set(match[2], entry);
  }
  return [...refs].filter(([, entry]) => entry.object !== undefined)
    .map(([tag, entry]) => ({ version: tag.replace(/^v/u, ""), sha: entry.commit ?? entry.object }))
    .filter((entry) => allowPartial || stableVersion.test(entry.version));
}

export function selectStableAction(output, { allowPartial = true } = {}) {
  const versions = stableTaggedReleases(output, allowPartial);
  if (versions.length === 0) reject("NO_STABLE_ACTION_RELEASE");
  // Major/minor aliases are valid action releases. Prefer the more precise
  // tag at the same version so a moving alias cannot override a full release.
  versions.sort((left, right) => compareActionVersions(left.version, right.version) ||
    left.version.split(".").length - right.version.split(".").length);
  const latest = versions.at(-1);
  if (versions.some((entry) => entry.version === latest.version && entry.sha !== latest.sha)) reject("AMBIGUOUS_ACTION_RELEASE");
  return latest;
}

// Maven repository paths are case-sensitive, including the group used for routing.
export function registryKey(kind, name) {
  return `${kind}:${kind === "maven" ? name : name.toLowerCase()}`;
}

// Select one trusted origin before fetching. A registry failure must never
// redirect a coordinate to a different publisher with the same name.
function mavenRegistry(group, artifact) {
  if (/^(?:androidx|com\.android)(?:\.|$)/u.test(group)) {
    return { base: "https://dl.google.com/dl/android/maven2", operation: "GOOGLE_MAVEN" };
  }
  if ((group === "org.jlleitschuh.gradle" && artifact === "ktlint-gradle") ||
      (group === "org.jlleitschuh.gradle.ktlint" && artifact === "org.jlleitschuh.gradle.ktlint.gradle.plugin")) {
    return { base: "https://plugins.gradle.org/m2", operation: "GRADLE_PLUGIN_PORTAL" };
  }
  return { base: "https://repo.maven.apache.org/maven2", operation: "MAVEN_CENTRAL" };
}

export {
  crateName,
  actionName,
  mavenRegistry,
  stableTaggedReleases,
  maxResponseBytes,
  sha,
};
