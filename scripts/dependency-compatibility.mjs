// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cargoDeclarations, cargoManifestPaths, readCargoManifests } from "./cargo-dependencies.mjs";
import { cargoPackageValue, cargoPublicationDeclarations, isPublishedCargoPackage, readDependencyPolicy } from "./dependency-maintenance.mjs";
import { record, reject, stableVersion } from "./dependency-versions.mjs";

const npmName = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/u;
const coordinatePart = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;
const runtimeSections = ["dependencies", "optionalDependencies", "peerDependencies"];
const rangeFields = ["ecosystem", "manifest", "section", "dependency", "requirement"];
const exceptionFields = [...rangeFields, "reason", "expires"];
const ecosystems = ["cargo", "npm", "swift", "maven"];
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
  if (manifest.private !== true) npmRangeFindings(path, entries, findings);
  for (const section of ["overrides", "resolutions", "bundledDependencies", "bundleDependencies"]) {
    if (!Object.hasOwn(manifest, section)) continue;
    const value = manifest[section];
    if (value === false || ((record(value) || Array.isArray(value)) && Object.keys(value).length === 0)) continue;
    override(findings, "npm", path, section, value);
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
    ecosystem === "cargo" || (ecosystem === "npm" && !section.startsWith("packed/")), today);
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
