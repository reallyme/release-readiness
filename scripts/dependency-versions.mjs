// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { fileURLToPath } from "node:url";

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

export function createVersionLookup(run, { fetchRegistry = fetch, dependencies = [] } = {}) {
  const lockedMaven = new Map();
  for (const { kind, name, current } of dependencies) {
    if (kind !== "maven") continue;
    if (!validStableVersion(current)) reject("INVALID_DEPENDENCY_INVENTORY");
    if (!lockedMaven.has(name)) lockedMaven.set(name, new Set());
    lockedMaven.get(name).add(current);
  }
  const requests = new Map();
  return async (kind, name) => {
    if (!["crate", "action", "git", ...secondaryKinds].includes(kind)) reject("INVALID_DEPENDENCY_KIND");
    const pattern = {
      crate: crateName,
      npm: npmPackageName,
      maven: mavenPackageName,
      nuget: nugetPackageName,
      go: goModuleName,
      pypi: pypiPackageName,
    }[kind] ?? actionName;
    if (typeof name !== "string" || name.length > 256 || /[\x00-\x20\x7f]/u.test(name) || !pattern.test(name)) reject("INVALID_DEPENDENCY_NAME");
    const key = registryKey(kind, name);
    if (!requests.has(key)) {
      requests.set(key, (async () => {
        if (kind === "npm") {
          const operation = "NPM_REGISTRY";
          const data = dependencyJson(await readDependencyResponse(fetchRegistry, `https://registry.npmjs.org/${encodeURIComponent(name)}`, {
            headers: { accept: "application/vnd.npm.install-v1+json" },
          }, operation), operation);
          if (!record(data) || data.name !== name || !record(data.versions)) reject("INVALID_NPM_REGISTRY_RESPONSE");
          const stable = [];
          const published = [];
          for (const [version, entry] of Object.entries(data.versions)) {
            if (!validStableVersion(version)) continue;
            if (!record(entry) || entry.version !== version || (entry.deprecated !== undefined && typeof entry.deprecated !== "string")) {
              reject("INVALID_NPM_REGISTRY_RESPONSE");
            }
            published.push(version);
            if (!entry.deprecated) stable.push(version);
          }
          if (published.length === 0) reject("INVALID_NPM_REGISTRY_RESPONSE");
          return { stable, published };
        }
        if (kind === "maven") {
          const [group, artifact] = name.split(":");
          const { base, operation } = mavenRegistry(group, artifact);
          const directory = `${base}/${group.replaceAll(".", "/")}/${artifact}`;
          const input = await readDependencyResponse(fetchRegistry, `${directory}/maven-metadata.xml`, {}, operation);
          const parser = fileURLToPath(new URL("./dependency-metadata.py", import.meta.url));
          const data = dependencyJson(run("python3", ["-I", parser, "--registry-versions", name], { input, operation }).stdout, operation);
          if (!Array.isArray(data) || data.length === 0 || data.some((version) => typeof version !== "string")) {
            reject("INVALID_MAVEN_REGISTRY_RESPONSE");
          }
          // The Plugin Portal lists some historical releases more than once.
          // Only collapse identical versions after validating the XML coordinate.
          const versions = data.filter(validStableVersion);
          const stable = [...new Set(versions)];
          if (stable.length === 0 || (operation !== "GRADLE_PLUGIN_PORTAL" && stable.length !== versions.length)) {
            reject("INVALID_MAVEN_REGISTRY_RESPONSE");
          }
          // Central's index omits some legacy versions. Require an exact POM
          // from the same origin before including an unlisted locked release.
          if (operation === "MAVEN_CENTRAL") {
            for (const version of lockedMaven.get(name) ?? []) {
              if (stable.includes(version)) continue;
              const url = `${directory}/${version}/${artifact}-${version}.pom`;
              const pom = await readDependencyResponse(fetchRegistry, url, {}, operation);
              const verified = run("python3", ["-I", parser, "--registry-pom", `${name}:${version}`],
                { input: pom, operation }).stdout;
              if (verified !== version) reject("INVALID_MAVEN_REGISTRY_RESPONSE");
              stable.push(version);
            }
          }
          return { stable, published: stable };
        }
        if (kind === "nuget") {
          const operation = "NUGET_REGISTRY";
          const id = name.toLowerCase();
          const data = dependencyJson(await readDependencyResponse(fetchRegistry,
            `https://api.nuget.org/v3-flatcontainer/${encodeURIComponent(id)}/index.json`, {}, operation), operation);
          if (!record(data) || !Array.isArray(data.versions) || data.versions.length === 0) {
            reject("INVALID_NUGET_REGISTRY_RESPONSE");
          }
          const stable = data.versions.filter(validStableVersion);
          if (stable.length === 0) reject("INVALID_NUGET_REGISTRY_RESPONSE");
          return { stable, published: stable };
        }
        if (kind === "go") {
          const operation = "GO_PROXY";
          const escaped = name.replace(/[A-Z]/gu, (ch) => `!${ch.toLowerCase()}`);
          const text = await readDependencyResponse(fetchRegistry,
            `https://proxy.golang.org/${escaped}/@v/list`, {}, operation);
          const stable = text.split(/\r?\n/u).map((line) => line.trim().replace(/^v/u, "")).filter(validStableVersion);
          if (stable.length === 0) reject("INVALID_GO_PROXY_RESPONSE");
          return { stable, published: stable };
        }
        if (kind === "pypi") {
          const operation = "PYPI_REGISTRY";
          const data = dependencyJson(await readDependencyResponse(fetchRegistry,
            `https://pypi.org/pypi/${encodeURIComponent(name)}/json`, {}, operation), operation);
          if (!record(data) || !record(data.releases)) reject("INVALID_PYPI_REGISTRY_RESPONSE");
          const stable = Object.entries(data.releases)
            .filter(([version, files]) => validStableVersion(version) && Array.isArray(files) && files.length > 0 && files.some((f) => !f?.yanked))
            .map(([version]) => version);
          if (stable.length === 0) reject("INVALID_PYPI_REGISTRY_RESPONSE");
          return { stable, published: stable };
        }
        if (kind !== "crate") {
          const result = run("git", ["ls-remote", "--tags", `https://github.com/${name}.git`]);
          if (kind === "swift") {
            const releases = new Map();
            for (const { version, sha } of stableTaggedReleases(result.stdout, false)) {
              if (releases.has(version) && releases.get(version) !== sha) reject("AMBIGUOUS_SWIFT_RELEASE");
              releases.set(version, sha);
            }
            if (releases.size === 0) reject("NO_STABLE_SWIFT_RELEASE");
            const stable = [...releases.keys()];
            return { stable, published: stable, revisions: releases };
          }
          return selectStableAction(result.stdout, { allowPartial: kind === "action" });
        }
        let response;
        try {
          response = await fetchRegistry(`https://crates.io/api/v1/crates/${encodeURIComponent(name)}`, {
            signal: AbortSignal.timeout(30_000),
            headers: { "User-Agent": "reallyme-release-readiness (https://github.com/reallyme/release-readiness)" },
          });
          if (!response.ok || response.body === null) reject("CRATE_REGISTRY_UNAVAILABLE");
          const chunks = [];
          let size = 0;
          for await (const chunk of response.body) {
            size += chunk.byteLength;
            if (size > maxResponseBytes) reject("CRATE_REGISTRY_RESPONSE_TOO_LARGE");
            chunks.push(Buffer.from(chunk));
          }
          const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const version = selectStableCrate(data);
          return { version, stable: data.versions.filter((entry) => !entry.yanked && stableVersion.test(entry.num)).map((entry) => entry.num),
            yanked: data.versions.filter((entry) => entry.yanked).map((entry) => entry.num) };
        } catch (error) {
          if (error instanceof DependencyMaintenanceError) throw error;
          reject("CRATE_REGISTRY_UNAVAILABLE");
        }
      })());
    }
    return requests.get(key);
  };
}

function installedCargoDependency(command, environment, path, trackedFiles) {
  const words = [];
  // Adjacent quoted and unquoted fragments form one shell word, as in
  // --version="=0.21.0". Parse that syntax without evaluating shell input.
  const token = /(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'\\`;&|<>()])+/gu;
  let end = 0;
  for (const match of command.matchAll(token)) {
    if (command.slice(end, match.index).trim().length !== 0) reject("UNPINNED_WORKFLOW_TOOL");
    if (match[0].startsWith("#")) { end = command.length; break; }
    if (/[`\\]|\$\(|\$\{/u.test(match[0]) || /'[^']*\$[^']*'/u.test(match[0])) reject("UNPINNED_WORKFLOW_TOOL");
    words.push(match[0].replace(/"([^"\r\n]*)"|'([^'\r\n]*)'/gu, (_fragment, double, single) => double ?? single));
    end = match.index + match[0].length;
  }
  if (command.slice(end).trim().length !== 0 || words.shift() !== "cargo") reject("UNPINNED_WORKFLOW_TOOL");
  if (words[0]?.startsWith("+")) words.shift();
  if (words.shift() !== "install") reject("UNPINNED_WORKFLOW_TOOL");
  const options = new Map();
  const flags = new Set(["--locked", "--force", "--no-default-features", "--all-features", "--debug", "--offline", "--quiet", "--verbose", "-q", "-v"]);
  const values = new Set(["--version", "--git", "--rev", "--path", "--features", "--target", "--root", "--bin", "--jobs", "--target-dir", "--profile"]);
  let name;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (flags.has(word)) { options.set(word, true); continue; }
    const equals = word.indexOf("=");
    const key = equals < 0 ? word : word.slice(0, equals);
    if (values.has(key)) {
      const value = equals < 0 ? words[++index] : word.slice(equals + 1);
      if ((options.has(key) && !["--features", "--bin"].includes(key)) ||
          value === undefined || value.length === 0 || value.startsWith("--")) reject("UNPINNED_WORKFLOW_TOOL");
      options.set(key, value);
    } else {
      if (!crateName.test(word) || name !== undefined) reject("UNPINNED_WORKFLOW_TOOL");
      name = word;
    }
  }
  if (!options.has("--locked")) reject("UNPINNED_WORKFLOW_TOOL");
  if (options.has("--path")) {
    const directory = options.get("--path").replace(/\/$/u, "");
    const manifest = directory === "." ? "Cargo.toml" : `${directory}/Cargo.toml`;
    if (options.has("--git") || options.has("--version") || !trackedFiles?.has(manifest) ||
        directory.split("/").includes("..")) reject("UNPINNED_WORKFLOW_TOOL");
    return null;
  }
  if (name === undefined) reject("UNPINNED_WORKFLOW_TOOL");
  if (options.has("--git")) {
    if (options.has("--version") || !sha.test(options.get("--rev") ?? "")) reject("UNPINNED_WORKFLOW_TOOL");
    return gitDependency(`${options.get("--git")}#${options.get("--rev")}`, path);
  }
  let version = options.get("--version")?.replace(/^=/u, "");
  const variable = /^\$([A-Z][A-Z0-9_]*)$/u.exec(version ?? "");
  if (variable !== null) version = environment(variable[1]);
  if (version === undefined || !stableVersion.test(version) || options.has("--rev")) reject("UNPINNED_WORKFLOW_TOOL");
  return { kind: "crate", path, name, current: version };
}

export function workflowDependencies(context, path, { trackedFiles } = {}) {
  const dependencies = [];
  const workflow = context.readPublicWorkflow(path);
  const source = context.readText(path);
  const steps = context.extractWorkflowSteps(path, { includeUnnamed: true });
  // Unsupported YAML must fail instead of silently dropping dependency
  // installs. The public workflow policy already uses explicit block syntax.
  for (const [name, job] of workflow.jobs) {
    const field = job.get("steps");
    if (field === undefined) continue;
    if (field.value !== "") reject("UNSUPPORTED_WORKFLOW_STEPS");
    const headers = [];
    for (let index = field.index + 1; index < field.end; index += 1) {
      const line = workflow.lines[index];
      if (/^\s*(?:#|$)/u.test(line)) continue;
      if (/^ {6}- [A-Za-z][A-Za-z0-9-]*:/u.test(line)) headers.push(index);
      else if (/^ {0,6}\S/u.test(line)) reject("UNSUPPORTED_WORKFLOW_STEPS");
    }
    const found = steps.filter((step) => step.job === name);
    if (headers.length === 0 || headers.length !== found.length ||
        headers.some((index, position) => index !== found[position].index)) reject("UNSUPPORTED_WORKFLOW_STEPS");
    for (const step of found) {
      const fields = workflow.block({ value: "", index: step.index, end: step.end }, step.indent + 2);
      if (["uses", "run"].some((key) => fields.has(key) && step[key] === null)) reject("UNSUPPORTED_WORKFLOW_STEPS");
      const firstKey = /^ {6}- ([A-Za-z][A-Za-z0-9-]*):/u.exec(workflow.lines[step.index])[1];
      if (fields.has(firstKey)) reject("UNSUPPORTED_WORKFLOW_STEPS");
    }
  }
  const add = (kind, name, current) => dependencies.push({ kind, path, name, current });
  const action = (uses) => {
    if (uses.startsWith("./")) return null;
    const match = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/[A-Za-z0-9_./-]+)?@([a-f0-9]{40})$/u.exec(uses);
    if (match === null) reject("UNPINNED_WORKFLOW_ACTION");
    add("action", match[1], match[2]);
    return match[1];
  };
  for (const job of workflow.jobs.values()) {
    const uses = workflow.value(job.get("uses"));
    if (typeof uses === "string") action(uses);
  }
  const environment = (name) => {
    const matches = [...source.matchAll(new RegExp(`^ +${name}: +["']?([0-9]+\\.[0-9]+\\.[0-9]+)["']? *(?:#.*)?$`, "gmu"))];
    if (matches.length !== 1 || !stableVersion.test(matches[0][1])) reject("AMBIGUOUS_TOOL_VERSION");
    return matches[0][1];
  };
  for (const step of steps) {
    if (step.uses !== null && !step.uses.startsWith("./")) {
      if (action(step.uses) === "taiki-e/install-action") {
        const properties = workflow.block({ value: "", index: step.index, end: step.end }, step.indent + 2);
        const tools = workflow.value(workflow.block(properties.get("with"), step.indent + 4).get("tool"));
        if (typeof tools !== "string") reject("UNPINNED_WORKFLOW_TOOL");
        for (const tool of tools.split(/[ ,]+/u).filter(Boolean)) {
          const pin = /^(cargo-[A-Za-z0-9_-]+)@(\d+\.\d+\.\d+)$/u.exec(tool);
          if (pin !== null) add("crate", pin[1], pin[2]);
          else if (tool.startsWith("cargo-")) reject("UNPINNED_WORKFLOW_TOOL");
        }
      }
    }
    const script = (step.run ?? "").replace(/\\\r?\n[ \t]*/gu, " ");
    for (const command of script.split(/\r?\n/u).map((line) => line.trim())) {
      if (command.startsWith("#") || !/\bcargo(?: +\+[^ ]+)? +install\b/u.test(command)) continue;
      const dependency = installedCargoDependency(command, environment, path, trackedFiles);
      if (dependency !== null) dependencies.push(dependency);
    }
  }
  if (/^ +BUF_VERSION:/mu.test(source)) add("action-version", "bufbuild/buf", environment("BUF_VERSION"));
  // These values may feed scripts rather than a literal cargo-install step.
  for (const [name, crates] of [
    ["CARGO_DENY_VERSION", ["cargo-deny"]], ["CARGO_AUDIT_VERSION", ["cargo-audit"]],
    ["CARGO_OUTDATED_VERSION", ["cargo-outdated"]], ["CARGO_FUZZ_VERSION", ["cargo-fuzz"]],
    ["BUFFA_VERSION", ["reallyme-buffa", "reallyme-protoc-gen-buffa", "reallyme-protoc-gen-buffa-packaging"]],
  ]) {
    if (new RegExp(`^ +${name}:`, "mu").test(source)) {
      for (const crate of crates) add("crate", crate, environment(name));
    }
  }
  return dependencies;
}

export function validDependency(value) {
  if (!record(value) || !["crate", "requirement", "git", "action", "action-version", "cargo-resolution", ...secondaryKinds].includes(value.kind) ||
      typeof value.name !== "string" || typeof value.current !== "string" || value.current.length > 256) return false;
  const name = {
    npm: npmPackageName,
    maven: mavenPackageName,
    nuget: nugetPackageName,
    go: goModuleName,
    pypi: pypiPackageName,
  }[value.kind] ??
    (["crate", "requirement", "cargo-resolution"].includes(value.kind) ? crateName : actionName);
  if (!name.test(value.name)) return false;
  if (value.kind === "cargo-resolution") {
    return value.name === "workspace" && /^[a-f0-9]{64}$/u.test(value.current) && /^[a-f0-9]{64}$/u.test(value.latest ?? "");
  }
  const version = ["action", "git"].includes(value.kind) ? sha : value.kind === "requirement"
    ? /^[0-9A-Za-z.,<>=~^*+ -]{1,160}$/u : value.kind === "crate" ? crateVersion : stableVersion;
  return version.test(value.current);
}
