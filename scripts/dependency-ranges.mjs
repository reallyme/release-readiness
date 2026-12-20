// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { record, reject, stableVersion } from "./dependency-versions.mjs";
import { createHash } from "node:crypto";
import { readDependencyPolicy } from "./dependency-maintenance.mjs";
import { scrubSlashCommentsPreservingStrings } from "./core-scrub.mjs";

const npmName = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/u;
const coordinatePart = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;
const runtimeSections = ["dependencies", "optionalDependencies", "peerDependencies"];
const rangeFields = ["ecosystem", "manifest", "section", "dependency", "requirement"];
const exceptionFields = [...rangeFields, "reason", "expires"];
const ecosystems = ["cargo", "npm", "swift", "maven", "nuget", "go", "pypi"];
const auditKey = (entry) => JSON.stringify(rangeFields.map((field) => entry[field]));
const bounded = (value, limit) => typeof value === "string" && value.length > 0 &&
  value.length <= limit && !/[\x00-\x1f\x7f]/u.test(value);
const stable = (value) => bounded(value, 256) && stableVersion.test(value) && !value.includes("+");
const reportableRequirement = (value) => /^[A-Za-z0-9_@.*^~<>=+,:[\]() -]+$/u.test(value)
  ? value : `sha256:${createHash("sha256").update(value).digest("hex")}`;
const coordinate = (group, name) => {
  if (!bounded(group, 256) || !bounded(name, 256) || !coordinatePart.test(group) || !coordinatePart.test(name)) {
    reject("INVALID_MAVEN_COORDINATE");
  }
  return `${group}:${name}`;
};

function upperBound(version) {
  if (!stable(version)) return null;
  const parts = version.split(".").map(BigInt);
  const index = parts[0] !== 0n ? 0 : parts[1] !== 0n ? 1 : 2;
  return parts.map((part, offset) => offset < index ? part : offset === index ? part + 1n : 0n).join(".");
}

function isCompatibleInterval(requirement) {
  if (!bounded(requirement, 512)) return false;
  const match = /^\[([^,]+),[ \t]*([^,]+)[)\[]$/u.exec(requirement);
  return match !== null && stable(match[1]) && upperBound(match[1]) === match[2];
}

function validDate(date) {
  return typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(date) &&
    Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
}

function reviewRanges(context, trackedFiles, findings, selected, today) {
  const { rangeExceptions = [] } = readDependencyPolicy(context, trackedFiles);
  const exceptions = new Map();
  for (const entry of rangeExceptions) {
    if (!record(entry) || Object.keys(entry).length !== exceptionFields.length ||
        !exceptionFields.every((key) => Object.hasOwn(entry, key)) || !ecosystems.includes(entry.ecosystem) ||
        !bounded(entry.manifest, 512) || !bounded(entry.section, 256) || !bounded(entry.dependency, 512) ||
        !bounded(entry.requirement, 512) || !bounded(entry.reason, 1000) || entry.reason.trim().length < 12 || !validDate(entry.expires) ||
        (entry.ecosystem === "maven" ? !entry.manifest.split(":").every((part) => coordinatePart.test(part)) ||
          entry.manifest.split(":").length !== 2 : !trackedFiles.has(entry.manifest))) reject("INVALID_RANGE_EXCEPTION");
    const key = auditKey(entry);
    if (exceptions.has(key)) reject("DUPLICATE_RANGE_EXCEPTION");
    if (entry.expires < today) reject("EXPIRED_RANGE_EXCEPTION");
    exceptions.set(key, entry);
  }
  const accepted = [];
  const violations = [];
  for (const [key, finding] of new Map(findings.map((entry) => [auditKey(entry), entry]))) {
    const exception = exceptions.get(key);
    if (exception === undefined) violations.push(finding);
    else accepted.push(exception);
    exceptions.delete(key);
  }
  if (violations.length === 0 && [...exceptions.values()].some((entry) => selected(entry))) reject("UNUSED_RANGE_EXCEPTION");
  return { accepted, violations };
}

// Hash development-only overrides so the exception binds the actual setting
// without printing repository URLs or other opaque resolver input.
function override(findings, ecosystem, manifest, section, value) {
  const requirement = createHash("sha256").update(JSON.stringify(value)).digest("hex");
  findings.push({ ecosystem, manifest, section, dependency: section, requirement });
}

function npmRuntime(manifest, { source = false } = {}) {
  if (!record(manifest) || (manifest.private !== undefined && typeof manifest.private !== "boolean")) {
    reject("INVALID_NPM_MANIFEST");
  }
  const entries = [];
  for (const section of runtimeSections) {
    if (!Object.hasOwn(manifest, section)) continue;
    if (!record(manifest[section])) reject("INVALID_NPM_MANIFEST");
    for (const [dependency, value] of Object.entries(manifest[section]).sort(([left], [right]) => left.localeCompare(right))) {
      if (!npmName.test(dependency) || !bounded(value, 512)) reject("INVALID_NPM_MANIFEST");
      const requirement = source ? value.replace(/^workspace:/u, "") : value;
      entries.push({ section, dependency, requirement });
    }
  }
  return entries;
}

function npmRangeFindings(path, entries, findings) {
  for (const entry of entries) {
    const { requirement } = entry;
    const alias = /^npm:((?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+)@(.+)$/u.exec(requirement);
    const version = alias?.[2] ?? requirement;
    if (version[0] !== "^" || !stable(version.slice(1))) {
      findings.push({ ecosystem: "npm", manifest: path, ...entry, requirement: reportableRequirement(requirement) });
    }
  }
}

function npmFindings(path, manifest, findings) {
  const entries = npmRuntime(manifest, { source: true });
  if (manifest.private !== true) {
    npmRangeFindings(path, entries, findings);
  } else {
    // Even in private packages, ReallyMe dependencies must use ^ to avoid cascading updates.
    npmRangeFindings(path, entries.filter(({ dependency }) => dependency.startsWith("@reallyme/")), findings);
  }
  if (Object.hasOwn(manifest, "devDependencies")) {
    if (!record(manifest.devDependencies)) reject("INVALID_NPM_MANIFEST");
    const devReallyMe = [];
    for (const [dependency, value] of Object.entries(manifest.devDependencies).sort(([left], [right]) => left.localeCompare(right))) {
      if (!npmName.test(dependency) || !bounded(value, 512)) reject("INVALID_NPM_MANIFEST");
      if (dependency.startsWith("@reallyme/")) {
        devReallyMe.push({ section: "devDependencies", dependency, requirement: value.replace(/^workspace:/u, "") });
      }
    }
    npmRangeFindings(path, devReallyMe, findings);
  }
  for (const section of ["overrides", "resolutions", "bundledDependencies", "bundleDependencies"]) {
    if (!Object.hasOwn(manifest, section)) continue;
    const value = manifest[section];
    if (value === false || ((record(value) || Array.isArray(value)) && Object.keys(value).length === 0)) continue;
    override(findings, "npm", path, section, value);
  }
}

function swiftPackageCalls(scrubbed) {
  const calls = [];
  const pattern = /\.package\s*\(/gu;
  for (const match of scrubbed.matchAll(pattern)) {
    const start = match.index + match[0].length;
    let depth = 1;
    let inString = false;
    let cursor = start;
    while (cursor < scrubbed.length && depth > 0) {
      const ch = scrubbed[cursor];
      if (inString) {
        if (ch === "\\") cursor++;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        depth--;
      }
      cursor++;
    }
    if (depth === 0) calls.push(scrubbed.slice(start, cursor - 1));
  }
  return calls;
}

function swiftReallyMeFindings(path, source, findings) {
  const scrubbed = scrubSlashCommentsPreservingStrings(source);
  for (const body of swiftPackageCalls(scrubbed)) {
    const urlMatch = /url\s*:\s*"https:\/\/github\.com\/(reallyme\/[A-Za-z0-9_.-]+?)(?:\.git)?"/iu.exec(body);
    if (urlMatch === null) continue;
    const dependency = urlMatch[1].toLowerCase();
    const rangeMatch = /"([^"]+)"\s*\.\.<\s*"([^"]+)"/u.exec(body);
    if (rangeMatch !== null && stable(rangeMatch[1]) && upperBound(rangeMatch[1]) === rangeMatch[2]) {
      continue;
    }
    const minorMatch = /\.upToNextMinor\s*\(\s*from\s*:\s*"([^"]+)"\s*\)/u.exec(body);
    if (minorMatch !== null && stable(minorMatch[1])) {
      const [major, minor] = minorMatch[1].split(".").map(BigInt);
      if (major === 0n && minor > 0n) continue;
    }
    const majorMatch = /\.upToNextMajor\s*\(\s*from\s*:\s*"([^"]+)"\s*\)/u.exec(body);
    if (majorMatch !== null && stable(majorMatch[1]) && !majorMatch[1].startsWith("0.")) {
      continue;
    }
    const fromMatch = /\bfrom\s*:\s*"([^"]+)"/u.exec(body);
    if (minorMatch === null && majorMatch === null &&
        fromMatch !== null && stable(fromMatch[1]) && !fromMatch[1].startsWith("0.")) {
      continue;
    }
    const reqMatch = /\.(upToNext(?:Minor|Major))\s*\(\s*from\s*:\s*"([^"]+)"\s*\)|\b(?:exact|revision|branch|from)\s*:\s*"([^"]+)"|"([^"]+)"\s*\.\.[.<]\s*"([^"]+)"/u.exec(body);
    const requirement = reqMatch === null ? "unbounded" : (reqMatch[1] ? `${reqMatch[1]}:${reqMatch[2]}` : (reqMatch[3] ?? `${reqMatch[4]}..${reqMatch[5]}`));
    findings.push({
      ecosystem: "swift",
      manifest: path,
      section: "source/package",
      dependency,
      requirement: reportableRequirement(requirement),
    });
  }
}

function gradleReallyMeFindings(path, source, findings) {
  const scrubbed = scrubSlashCommentsPreservingStrings(source);
  for (const match of scrubbed.matchAll(/["'](me\.really(?:\.[A-Za-z0-9_-]+)*):([A-Za-z0-9_.-]+):([^"'\r\n]+)["']/gu)) {
    const [, group, artifact, version] = match;
    if (version.includes("$") || isCompatibleInterval(version)) continue;
    findings.push({
      ecosystem: "maven",
      manifest: coordinate(group, artifact),
      section: `source/${path}`,
      dependency: coordinate(group, artifact),
      requirement: reportableRequirement(version),
    });
  }
}

function pomReallyMeFindings(path, source, findings) {
  const scrubbed = source.replace(/<!--[\s\S]*?-->/gu, "");
  for (const match of scrubbed.matchAll(/<dependency>([\s\S]*?)<\/dependency>/gu)) {
    const body = match[1];
    const group = /<groupId>\s*(me\.really(?:\.[A-Za-z0-9_-]+)*)\s*<\/groupId>/u.exec(body)?.[1];
    const artifact = /<artifactId>\s*([A-Za-z0-9_.-]+)\s*<\/artifactId>/u.exec(body)?.[1];
    const version = /<version>\s*([^<\s]+)\s*<\/version>/u.exec(body)?.[1];
    if (group === undefined || artifact === undefined || version === undefined) continue;
    if (version.startsWith("${") || isCompatibleInterval(version)) continue;
    findings.push({
      ecosystem: "maven",
      manifest: coordinate(group, artifact),
      section: `source/${path}`,
      dependency: coordinate(group, artifact),
      requirement: reportableRequirement(version),
    });
  }
}

function nugetReallyMeFindings(path, source, findings) {
  const scrubbed = source.replace(/<!--[\s\S]*?-->/gu, "");
  for (const match of scrubbed.matchAll(/<Package(?:Reference|Version)\b[^>]*Include="(ReallyMe\.[A-Za-z0-9_.-]+)"[^>]*Version="([^"]+)"/giu)) {
    const [, name, version] = match;
    if (isCompatibleInterval(version) || (!version.startsWith("[") && stable(version))) continue;
    findings.push({
      ecosystem: "nuget",
      manifest: path,
      section: `source/${path}`,
      dependency: name,
      requirement: reportableRequirement(version),
    });
  }
}

function goModFindings(path, source, findings) {
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.replace(/\/\/.*$/u, "").trim();
    if (line.startsWith("replace ")) {
      override(findings, "go", path, `source/replace`, line);
    }
  }
}

function pythonReallyMeFindings(path, source, findings) {
  for (const match of source.matchAll(/["'](reallyme[-_][A-Za-z0-9._-]+)\s*==\s*([0-9][A-Za-z0-9._+-]*)["']/giu)) {
    const [, name, version] = match;
    findings.push({
      ecosystem: "pypi",
      manifest: path,
      section: `source/${path}`,
      dependency: name.toLowerCase(),
      requirement: reportableRequirement(`==${version}`),
    });
  }
}

export {
  npmFindings,
  override,
  swiftReallyMeFindings,
  gradleReallyMeFindings,
  pomReallyMeFindings,
  nugetReallyMeFindings,
  goModFindings,
  pythonReallyMeFindings,
  reviewRanges,
  bounded,
  stable,
  npmRuntime,
  npmName,
  npmRangeFindings,
  coordinatePart,
  isCompatibleInterval,
  reportableRequirement,
  coordinate,
};
