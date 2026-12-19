// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cargoDeclarations, cargoManifestPaths, readCargoManifests } from "./cargo-dependencies.mjs";
import { scrubSlashCommentsPreservingStrings } from "./core-scrub.mjs";
import { cargoPackageValue, cargoPublicationDeclarations, isPublishedCargoPackage, readDependencyPolicy } from "./dependency-maintenance.mjs";
import { record, reject, stableVersion } from "./dependency-versions.mjs";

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

export function checkDependencySources(context, trackedFiles, run, today = new Date().toISOString().slice(0, 10)) {
  const findings = [];
  for (const path of [...trackedFiles].sort()) {
    if (/(?:^|\/)package\.json$/u.test(path)) npmFindings(path, context.readJson(path), findings);
    if (/(?:^|\/)(?:pnpm-workspace\.yaml|\.pnpmfile\.(?:cjs|js|mjs))$/u.test(path)) {
      const source = context.readText(path);
      if (!path.endsWith(".yaml") || /\b(?:overrides|patchedDependencies|packageExtensions|catalogs?)\b/u.test(source)) {
        override(findings, "npm", path, "pnpm-resolution", source);
      }
    }
    if (/(?:^|\/)Package\.swift$/u.test(path)) swiftReallyMeFindings(path, context.readText(path), findings);
    if (/(?:^|\/)build\.gradle(?:\.kts)?$/u.test(path)) gradleReallyMeFindings(path, context.readText(path), findings);
    if (/(?:^|\/)pom\.xml$/u.test(path)) pomReallyMeFindings(path, context.readText(path), findings);
    if (/(?:^|\/)(?:[^/]+\.(?:csproj|fsproj|vbproj)|Directory\.Packages\.props)$/u.test(path)) {
      nugetReallyMeFindings(path, context.readText(path), findings);
    }
    if (/(?:^|\/)go\.mod$/u.test(path)) goModFindings(path, context.readText(path), findings);
    if (/(?:^|\/)pyproject\.toml$/u.test(path)) pythonReallyMeFindings(path, context.readText(path), findings);
  }
  const cargoPaths = [...cargoManifestPaths(trackedFiles), ...[...trackedFiles].filter((path) =>
    /(?:^|\/)\.cargo\/config(?:\.toml)?$/u.test(path)).sort()];
  if (cargoPaths.length !== 0) {
    const manifests = readCargoManifests(cargoPaths, context.readText, run);
    for (const [path, source] of manifests) {
      for (const section of ["patch", "replace", "source", "paths"]) {
        if (Object.hasOwn(source, section)) override(findings, "cargo", path, section, source[section]);
      }
      if (!isPublishedCargoPackage(path, source, manifests)) continue;
      for (const { origin, originTable, dependency, fields } of cargoPublicationDeclarations(path, source, manifests)) {
        if (Object.hasOwn(fields, "git")) {
          override(findings, "cargo", origin, `git:${originTable.join(".")}:${dependency}`, fields);
        }
      }
    }
  }
  return reviewRanges(context, trackedFiles, findings, ({ ecosystem, section }) =>
    ecosystem === "cargo" || (ecosystem === "npm" && !section.startsWith("packed/")) || section.startsWith("source/"), today);
}

function cargoRuntime(entries) {
  return entries.map(({ table, dependency, fields }) => {
    const requirement = (fields.version ?? "").trim().replace(/^\^[ \t]*/u, "");
    return JSON.stringify([table.map((segment, index) => index === table.length - 1 ? segment.replaceAll("_", "-") : segment),
      dependency, fields.package ?? dependency, requirement, fields.registry ?? null]);
  }).sort();
}

function checkCargoArchives(context, trackedFiles, run, artifacts) {
  const manifests = readCargoManifests(cargoManifestPaths(trackedFiles), context.readText, run);
  for (const { metadata } of artifacts) {
    const name = metadata.package?.name;
    if (!bounded(name, 256) || !stable(metadata.package?.version)) reject("INVALID_PACKAGED_CARGO_MANIFEST");
    const candidates = [...manifests].filter(([path, manifest]) =>
      manifest.package?.name === name && isPublishedCargoPackage(path, manifest, manifests));
    if (candidates.length !== 1 || metadata.patch !== undefined || metadata.replace !== undefined) {
      reject("UNMATCHED_PACKAGED_CARGO_MANIFEST", name);
    }
    const [[path, manifest]] = candidates;
    if (metadata.package.version !== cargoPackageValue(path, manifest, manifests, "version")) {
      reject("PACKAGED_CARGO_VERSION_CHANGED", path);
    }
    const entries = cargoDeclarations(metadata, path).filter(({ table }) => table[0] !== "workspace" && !/^dev[-_]/u.test(table.at(-1)));
    if (entries.some(({ fields }) => fields.path !== undefined || fields.git !== undefined || fields.workspace !== undefined) ||
        JSON.stringify(cargoRuntime(entries)) !== JSON.stringify(cargoRuntime(cargoPublicationDeclarations(path, manifest, manifests)))) {
      reject("PACKAGED_CARGO_REQUIREMENTS_CHANGED", path);
    }
  }
}

function checkNpmArchives(context, trackedFiles, artifacts, findings, checked) {
  const manifests = [...trackedFiles].filter((path) => /(?:^|\/)package\.json$/u.test(path))
    .map((path) => [path, context.readJson(path)]);
  for (const { metadata, nested } of artifacts) {
    const entries = npmRuntime(metadata);
    if (!bounded(metadata.name, 256) || !npmName.test(metadata.name) || !stable(metadata.version) || metadata.private === true ||
        entries.some(({ requirement }) => requirement.startsWith("workspace:")) ||
        ["bundledDependencies", "bundleDependencies"].some((section) => metadata[section] === true || metadata[section]?.length > 0)) {
      reject("INVALID_PACKAGED_NPM_MANIFEST");
    }
    const candidates = manifests.filter(([, manifest]) => manifest.name === metadata.name && manifest.version === metadata.version &&
      manifest.private !== true);
    if (candidates.length !== 1 || JSON.stringify(entries) !== JSON.stringify(npmRuntime(candidates[0][1], { source: true }))) {
      reject("PACKAGED_NPM_REQUIREMENTS_CHANGED", metadata.name);
    }
    const [[path]] = candidates;
    checked.add(path);
    if (!Array.isArray(nested)) reject("INVALID_PACKAGED_NPM_MANIFEST");
    for (const entry of nested) {
      if (!record(entry) || !bounded(entry.path, 220)) reject("INVALID_PACKAGED_NPM_MANIFEST");
      const packaged = npmRuntime(entry.metadata).map((dependency) => ({
        ...dependency, section: `packed/${entry.path}:${dependency.section}`,
      }));
      npmRangeFindings(path, packaged, findings);
    }
  }
}

function swiftFindings(trackedFiles, root, run, path, findings) {
  if (path !== "Package.swift" || !trackedFiles.has(path) || !lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile() ||
      readdirSync(root).some((file) => /^Package@swift-.*\.swift$/u.test(file))) {
    reject("UNSUPPORTED_SWIFT_MANIFEST_LAYOUT");
  }
  const metadata = readCommandJson(run("swift", ["package", "--manifest-cache", "none", "dump-package"], { operation: "SWIFT_PACKAGE_METADATA" }));
  if (!record(metadata) || !Array.isArray(metadata.dependencies) || !Array.isArray(metadata.targets) ||
      metadata.targets.some((target) => !record(target) || !bounded(target.type, 64))) reject("INVALID_SWIFT_PACKAGE_METADATA");
  if (metadata.dependencies.length > 0 && !trackedFiles.has("Package.resolved")) reject("UNREVIEWED_SWIFT_PROJECT", path);
  for (const entry of metadata.dependencies) {
    if (!record(entry) || Object.keys(entry).length !== 1) reject("INVALID_SWIFT_PACKAGE_DEPENDENCY");
    const [kind, values] = Object.entries(entry)[0];
    if (!Array.isArray(values) || values.length !== 1 || !record(values[0]) || !bounded(values[0].identity, 256) ||
        !coordinatePart.test(values[0].identity)) {
      reject("INVALID_SWIFT_PACKAGE_DEPENDENCY");
    }
    const { identity: dependency, requirement: bounds } = values[0];
    if (!["sourceControl", "registry"].includes(kind)) reject("UNPUBLISHABLE_SWIFT_DEPENDENCY", dependency);
    if (!record(bounds) || Object.keys(bounds).length !== 1) reject("INVALID_SWIFT_PACKAGE_DEPENDENCY");
    const [form, range] = Object.entries(bounds)[0];
    if (!Array.isArray(range) || range.length !== 1) reject("INVALID_SWIFT_PACKAGE_DEPENDENCY");
    let requirement;
    if (form === "range" && record(range[0]) && bounded(range[0].lowerBound, 256) && bounded(range[0].upperBound, 256)) {
      requirement = `[${range[0].lowerBound},${range[0].upperBound})`;
      if (isCompatibleInterval(requirement)) continue;
    } else if (["exact", "branch", "revision"].includes(form) && bounded(range[0], 256)) {
      requirement = `${form}:${range[0]}`;
    } else reject("INVALID_SWIFT_PACKAGE_DEPENDENCY");
    findings.push({ ecosystem: "swift", manifest: path, section: kind, dependency, requirement: reportableRequirement(requirement) });
  }
  const binaries = metadata.targets.filter(({ type }) => type === "binary");
  // SwiftPM omits the unused local path when it encodes a remote binary target.
  if (binaries.some((target) => typeof target.url !== "string" || !target.url.startsWith("https://") ||
      typeof target.checksum !== "string" || !/^[a-f0-9]{64}$/u.test(target.checksum) ||
      (target.path !== undefined && target.path !== null))) reject("UNPUBLISHABLE_SWIFT_BINARY_TARGET");
  return binaries.length > 0;
}

function mavenFindings(artifacts, findings) {
  const modules = new Map(artifacts.filter(({ kind }) => kind === "module").map((entry) => [entry.path, entry]));
  const poms = artifacts.filter(({ kind }) => kind === "pom");
  if (poms.length === 0) reject("MAVEN_POM_REQUIRED");
  const add = (manifest, section, dependency, requirement) => {
    if (!bounded(requirement, 512)) reject("UNRESOLVED_MAVEN_DEPENDENCY_VERSION", dependency);
    findings.push({ ecosystem: "maven", manifest, section, dependency, requirement: reportableRequirement(requirement) });
  };
  const redirects = [];
  const published = new Set();
  for (const { path, metadata: pom } of poms) {
    const manifest = coordinate(pom.group, pom.name);
    if (!stable(pom.version)) reject("INVALID_MAVEN_PACKAGE_VERSION");
    if (pom.parent !== null) {
      add(manifest, "parent", coordinate(pom.parent.groupId, pom.parent.artifactId), pom.parent.version);
    }
    const declared = new Map();
    for (const entry of pom.dependencies) {
      const dependency = coordinate(entry.group, entry.name);
      if (!isCompatibleInterval(entry.version)) add(manifest, entry.section, dependency, entry.version);
      if (entry.section === "dependencies") {
        if (!declared.has(dependency)) declared.set(dependency, new Set());
        declared.get(dependency).add(entry.version);
      }
    }
    const modulePath = path.replace(/\.pom$/u, ".module");
    const module = modules.get(modulePath)?.metadata;
    if (module === undefined) {
      if (pom.moduleMarker) reject("GRADLE_MODULE_METADATA_REQUIRED", manifest);
      continue;
    }
    modules.delete(modulePath);
    if (!record(module) || module.formatVersion !== "1.1" || !record(module.component) ||
        coordinate(module.component.group, module.component.module) !== manifest || module.component.version !== pom.version ||
        !Array.isArray(module.variants) || module.variants.length === 0) reject("INVALID_GRADLE_MODULE_METADATA", manifest);
    published.add(JSON.stringify([manifest, pom.version, modulePath]));
    for (const variant of module.variants) {
      if (!record(variant) || !bounded(variant.name, 256)) reject("INVALID_GRADLE_MODULE_VARIANT");
      if (Object.hasOwn(variant, "available-at")) {
        const target = variant["available-at"];
        if (!record(target) || !stable(target.version) || !bounded(target.url, 512) ||
            !/^(?:\.\.\/)*(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.module$/u.test(target.url)) {
          reject("INVALID_GRADLE_MODULE_REDIRECTION");
        }
        const targetPath = new URL(target.url, `https://publication.invalid/${modulePath}`).pathname.slice(1);
        redirects.push(JSON.stringify([coordinate(target.group, target.module), target.version, targetPath]));
      }
      for (const section of ["dependencies", "dependencyConstraints"]) {
        if (!Object.hasOwn(variant, section)) continue;
        if (!Array.isArray(variant[section])) reject("INVALID_GRADLE_MODULE_VARIANT");
        for (const entry of variant[section]) {
          if (!record(entry) || !record(entry.version)) reject("UNRESOLVED_GRADLE_DEPENDENCY_VERSION");
          const dependency = coordinate(entry.group, entry.module);
          const { strictly, requires, prefers, rejects } = entry.version;
          if (Object.keys(entry.version).some((key) => !["strictly", "requires", "prefers", "rejects"].includes(key)) ||
              (requires !== undefined && !bounded(requires, 512)) ||
              (prefers !== undefined && !bounded(prefers, 512)) ||
              (rejects !== undefined && (!Array.isArray(rejects) || rejects.some((item) => !bounded(item, 512))))) {
            reject("INVALID_GRADLE_DEPENDENCY_VERSION");
          }
          const requirement = strictly ?? requires;
          if (section === "dependencies" && declared.has(dependency) && !declared.get(dependency).has(requirement)) {
            reject("PUBLISHED_JVM_REQUIREMENTS_DISAGREE", dependency);
          }
          // A plain Gradle requires range can be exceeded during conflict
          // resolution. Strict bounds must survive in module metadata.
          if (!isCompatibleInterval(strictly) || (requires !== undefined && requires !== strictly) || (rejects?.length ?? 0) !== 0) {
            const version = JSON.stringify(entry.version);
            add(manifest, `gradle:${section}`, dependency, version);
          }
        }
      }
    }
  }
  if (modules.size !== 0 || redirects.some((target) => !published.has(target))) reject("UNMATCHED_GRADLE_MODULE_METADATA");
}

function readCommandJson(result) {
  try { return JSON.parse(result.stdout); } catch { reject("INVALID_PACKAGE_METADATA"); }
}

export function checkPackageDependencies({ context, trackedFiles, root, run, ecosystem, input,
  today = new Date().toISOString().slice(0, 10) }) {
  const findings = [];
  const checked = new Set();
  let native = false;
  if (ecosystem === "swift") {
    native = swiftFindings(trackedFiles, root, run, input, findings);
    checked.add(input);
  } else {
    const worker = fileURLToPath(new URL("./dependency-metadata.py", import.meta.url));
    const result = readCommandJson(run("python3", ["-I", worker, ecosystem, input], { operation: "PACKAGE_DEPENDENCY_METADATA" }));
    if (!record(result) || typeof result.native !== "boolean" || !Array.isArray(result.artifacts) ||
        result.artifacts.length === 0 || result.artifacts.some((entry) =>
      !record(entry) || !bounded(entry.path, 4096) || !record(entry.metadata) ||
      !(ecosystem === "maven" ? ["pom", "module"].includes(entry.kind) : entry.kind === ecosystem))) {
      reject("INVALID_PACKAGE_METADATA");
    }
    const { artifacts } = result;
    if (ecosystem === "crates") checkCargoArchives(context, trackedFiles, run, artifacts);
    if (ecosystem === "npm") {
      checkNpmArchives(context, trackedFiles, artifacts, findings, checked);
      native = artifacts.some((entry) => entry.native);
    }
    if (ecosystem === "maven") {
      mavenFindings(artifacts, findings);
      for (const { metadata } of artifacts.filter(({ kind }) => kind === "pom")) checked.add(coordinate(metadata.group, metadata.name));
      native = result.native;
    }
  }
  return { ...reviewRanges(context, trackedFiles, findings,
    (entry) => entry.ecosystem === ecosystem && checked.has(entry.manifest) &&
      (ecosystem !== "npm" || entry.section.startsWith("packed/")), today), native };
}
