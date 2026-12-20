// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import {
  dependencyJson,
  goModuleName,
  mavenPackageName,
  npmPackageName,
  nugetPackageName,
  pypiPackageName,
  readDependencyResponse,
  record,
  reject,
  validStableVersion,
} from "./dependency-versions.mjs";
import {
  dependencySections,
  npmDependencyPath,
  firstParty,
  addRelease,
  getJson,
  revision,
  versionText,
  hasVersions,
  workflowAdvisoryId,
  secondaryDependencyInput,
  npmLock,
  gradleLock,
  swiftLock,
  goLock,
  nugetLock,
  pythonLock,
  scannerInput,
} from "./secondary-inputs.mjs";
import { isAbsolute, posix, relative, resolve } from "node:path";
import { devNull } from "node:os";
import { dependencyUpdateProjects } from "./dependency-updates.mjs";
import {
  localMavenPublications,
  resolveVerifiedEmbeddedKotlin,
  inventoryGradle,
  collectGradleParentConstraints,
} from "./gradle-inventory.mjs";
export { secondaryDependencyInput } from "./secondary-inputs.mjs";

function validateNpmRegistryEntry(entry, name, path) {
  if (!validStableVersion(entry.version)) reject("UNVERIFIED_NPM_DEPENDENCY", path);
  const tarball = name.split("/").at(-1);
  const expected = `https://registry.npmjs.org/${name}/-/${tarball}-${entry.version}.tgz`;
  if (typeof entry.integrity !== "string" ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(entry.integrity) ||
      /[\r\n]/u.test(entry.integrity) || entry.resolved !== expected) {
    reject("UNVERIFIED_NPM_DEPENDENCY", path);
  }
}

function resolveNpmTargetKey(packages, ownerKey, depName) {
  let prefix = ownerKey;
  while (true) {
    const candidate = prefix === "" ? `node_modules/${depName}` : `${prefix}/node_modules/${depName}`;
    if (Object.hasOwn(packages, candidate)) return candidate;
    if (prefix === "") return undefined;
    const marker = prefix.lastIndexOf("/node_modules/");
    prefix = marker < 0 ? "" : prefix.slice(0, marker);
  }
}

function collectNpmParentConstraints(packages) {
  const constraints = new Map();
  for (const [ownerKey, owner] of Object.entries(packages)) {
    if (!record(owner)) continue;
    const sections = ownerKey === "" ? dependencySections : ["dependencies", "optionalDependencies", "peerDependencies"];
    for (const section of sections) {
      const map = owner[section];
      if (!record(map)) continue;
      for (const [depName, rawRange] of Object.entries(map)) {
        if (typeof rawRange !== "string") continue;
        const targetKey = resolveNpmTargetKey(packages, ownerKey, depName);
        if (!targetKey) continue;
        const cleaned = rawRange.replace(/^workspace:/u, "").replace(/^npm:(?:@[^@]+\/)?[^@]+@/u, "").trim();
        if (!cleaned) continue;
        if (!constraints.has(targetKey)) constraints.set(targetKey, new Set());
        constraints.get(targetKey).add(cleaned);
      }
    }
  }
  return constraints;
}

function auditNpmLocks(context, trackedFiles, paths, root, run, dependencies) {
  const directories = new Set();
  for (const path of paths) {
    const directory = posix.dirname(path);
    if (directories.has(directory) || !trackedFiles.has(posix.join(directory, "package.json"))) {
      reject("AMBIGUOUS_NPM_LOCKFILE", path);
    }
    directories.add(directory);
  }
  for (const path of paths) {
    const directory = posix.dirname(path);
    const pkg = context.readJson(posix.join(directory, "package.json"));
    const lock = context.readJson(path);
    if (!record(lock) || ![2, 3].includes(lock.lockfileVersion) ||
        !record(lock.packages) || !record(lock.packages[""]) || !record(pkg)) reject("INVALID_NPM_LOCKFILE", path);
    const parentConstraints = collectNpmParentConstraints(lock.packages);
    for (const [key, entry] of Object.entries(lock.packages)) {
      if (key === "") continue;
      if (!record(entry) || (entry.link !== undefined && typeof entry.link !== "boolean")) reject("INVALID_NPM_LOCKFILE", path);
      const module = npmDependencyPath.exec(key)?.[1];
      if (module === undefined || entry.link === true) continue;
      const name = entry.name ?? module;
      if (typeof name !== "string" || !npmPackageName.test(name)) reject("INVALID_NPM_LOCKFILE", path);
      if (firstParty.npm(name)) validateNpmRegistryEntry(entry, name, path);
      const ranges = [...(parentConstraints.get(key) ?? [])].sort();
      addRelease(dependencies, {
        kind: "npm", path, name, current: entry.version,
        ...(ranges.length > 0 ? { constraints: { kind: "npm", ranges } } : {}),
      });
    }
    // A stale root manifest can change a dependency without changing the graph
    // handed to npm audit. Verify both agree even when the advisory report is clean.
    const sorted = (value) => JSON.stringify(Object.entries(value ?? {}).sort(([left], [right]) => left.localeCompare(right)));
    if (dependencySections.some((section) =>
      (pkg[section] !== undefined && !record(pkg[section])) ||
      (lock.packages[""][section] !== undefined && !record(lock.packages[""][section])) ||
      sorted(pkg[section]) !== sorted(lock.packages[""][section]))) reject("NPM_LOCKFILE_MANIFEST_MISMATCH", path);
    const workspaces = pkg.workspaces === undefined ? ["--workspaces=false"] : ["--workspaces", "--include-workspace-root"];
    const result = getJson(run("npm", ["audit", "--json", "--audit-level=info", "--package-lock-only",
      "--include=prod", "--include=dev", "--include=optional", "--include=peer", "--ignore-scripts", ...workspaces],
    { cwd: resolve(root, directory), operation: "NPM_AUDIT" }), "NPM_AUDIT");
    if (!record(result) || result.auditReportVersion !== 2 || !record(result.vulnerabilities) ||
        Object.keys(result.vulnerabilities).length !== 0 || !record(result.metadata?.vulnerabilities) ||
        !["info", "low", "moderate", "high", "critical", "total"].every((level) => result.metadata.vulnerabilities[level] === 0)) {
      reject("SECURITY_AUDIT_FAILED", "NPM_AUDIT");
    }
  }
}

function githubRepository(location) {
  if (typeof location !== "string" || location.length > 2048) return undefined;
  return /^https:\/\/github\.com\/([A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/iu.exec(location)?.[1];
}

function inventorySwift(lock, path, dependencies, queries) {
  if (!record(lock) || ![1, 2, 3].includes(lock.version)) reject("INVALID_SWIFT_LOCKFILE", path);
  const pins = lock.version === 1 ? lock.object?.pins : lock.pins;
  if (!Array.isArray(pins)) reject("INVALID_SWIFT_LOCKFILE", path);
  const seen = new Set();
  for (const pin of pins) {
    if (!record(pin) || !record(pin.state) || typeof pin.state.revision !== "string" ||
        !revision.test(pin.state.revision) || /[\r\n]/u.test(pin.state.revision)) reject("UNSUPPORTED_SWIFT_LOCK_PIN", path);
    const identity = lock.version === 1 ? pin.package : pin.identity;
    const location = lock.version === 1 ? pin.repositoryURL : pin.location;
    if (typeof identity !== "string" || !versionText.test(identity) || seen.has(identity.toLowerCase()) ||
        typeof location !== "string" || location.length > 2048 || /[\x00-\x20\x7f]/u.test(location) ||
        (lock.version !== 1 && pin.kind !== "remoteSourceControl")) reject("UNSUPPORTED_SWIFT_LOCK_PIN", path);
    seen.add(identity.toLowerCase());
    queries.push({ path, query: { commit: pin.state.revision } });
    const name = githubRepository(location);
    if (name === undefined) continue;
    if (hasVersions(pin.state.version)) {
      // Some Swift advisories describe version ranges without commit ranges.
      // The Swift package URL lets OSV match those as well as Git advisories.
      for (const identity of new Set([name.toLowerCase(), name])) {
        queries.push({ path, query: { package: { purl: `pkg:swift/github.com/${identity}@${pin.state.version}` } } });
      }
    }
    addRelease(dependencies, { kind: "swift", path, name, current: pin.state.version, revision: pin.state.revision });
  }
}

function checkScannerInventory(paths, root, run, dependencies) {
  for (const path of paths) {
    // An explicit empty config prevents a project-local ignore from changing
    // the release's security result. Pass one input at a time to bind the report
    // to its requested lock or Maven project's resolved graph.
    const operation = "OSV_SCANNER";
    const result = getJson(run("osv-scanner", ["scan", "source", "--config", devNull, "--all-packages", "--format", "json",
      "--lockfile", path], { timeout: 300_000, operation }), operation);
    if (!record(result) || !Array.isArray(result.results) || result.results.length === 0) reject("UNVERIFIED_OSV_SCAN", path);
    const kind = path.endsWith("pom.xml") ? "maven" : "npm";
    let covered = false;
    for (const source of result.results) {
      if (!record(source) || !record(source.source) || typeof source.source.path !== "string" ||
          !Array.isArray(source.packages)) reject("UNVERIFIED_OSV_SCAN", path);
      // The Maven resolver reports direct and enriched transitive inventories
      // under the same POM, with distinct source types in the scanner schema.
      if (source.source.type !== "lockfile" && (kind !== "maven" || source.source.type !== "unknown")) {
        reject("UNVERIFIED_OSV_SCAN", path);
      }
      const sourcePath = isAbsolute(source.source.path) ? relative(root, source.source.path) : source.source.path;
      if (sourcePath.replaceAll("\\", "/").replace(/^\.\//u, "") !== path) reject("UNVERIFIED_OSV_SCAN", path);
      for (const entry of source.packages) {
        if (!record(entry) || !record(entry.package) ||
            (entry.vulnerabilities !== undefined && !Array.isArray(entry.vulnerabilities))) reject("UNVERIFIED_OSV_SCAN", path);
        if (entry.vulnerabilities?.length) reject("SECURITY_AUDIT_FAILED", path);
        const { ecosystem, name, version } = entry.package;
        if (typeof name !== "string" || !hasVersions(version) || (kind === "maven"
          ? ecosystem !== "Maven" || !mavenPackageName.test(name) : ecosystem !== "npm" || !npmPackageName.test(name))) {
          reject("UNVERIFIED_OSV_SCAN", path);
        }
        covered ||= source.source.type === "lockfile";
        addRelease(dependencies, { kind, path, name, current: version });
      }
    }
    if (!covered) reject("UNVERIFIED_OSV_SCAN", path);
  }
}

async function auditResolvedPackages(entries, fetchAdvisories) {
  const distinct = [...new Map(entries.map((entry) => [JSON.stringify(entry.query), entry])).values()];
  for (let offset = 0; offset < distinct.length; offset += 100) {
    const batch = distinct.slice(offset, offset + 100);
    const operation = "OSV_QUERY_BATCH";
    const data = dependencyJson(await readDependencyResponse(fetchAdvisories, "https://api.osv.dev/v1/querybatch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ queries: batch.map(({ query }) => query) }),
    }, operation), operation);
    if (!record(data) || !Array.isArray(data.results) || data.results.length !== batch.length) reject("INVALID_OSV_RESULT", operation);
    for (const [index, result] of data.results.entries()) {
      if (!record(result) || Object.keys(result).some((key) => !["vulns", "next_page_token"].includes(key)) ||
          (Object.hasOwn(result, "vulns") && (!Array.isArray(result.vulns) ||
            result.vulns.some((entry) => !record(entry) || typeof entry.id !== "string" ||
              !workflowAdvisoryId.test(entry.id) || /[\r\n]/u.test(entry.id))))) reject("INVALID_OSV_RESULT", operation);
      if (result.vulns?.length) {
        reject("SECURITY_AUDIT_FAILED", JSON.stringify({ path: batch[index].path, ids: result.vulns.map(({ id }) => id) }));
      }
      // A partial clean result does not establish that a lock entry is clean.
      if (Object.hasOwn(result, "next_page_token")) reject("INCOMPLETE_OSV_RESULT", operation);
    }
  }
}

function checkResolutionCoverage(context, trackedFiles, npm, gradle, scanner) {
  const projects = dependencyUpdateProjects(context, trackedFiles);
  const javascriptLocks = new Set([...npm, ...scanner.filter((path) => !path.endsWith("pom.xml"))].map(posix.dirname));
  for (const ecosystem of ["npm", "bun"]) {
    for (const directory of projects.get(ecosystem) ?? []) {
      const project = directory.slice(1) || ".";
      let owner = project;
      while (owner !== "." && !trackedFiles.has(posix.join(owner, "pnpm-workspace.yaml"))) owner = posix.dirname(owner);
      if (!javascriptLocks.has(project) && !(trackedFiles.has(posix.join(owner, "pnpm-workspace.yaml")) &&
          javascriptLocks.has(owner))) reject("UNREVIEWED_JAVASCRIPT_PROJECT", project);
    }
  }
  const runtimeLocks = gradle.filter((path) => !path.endsWith("buildscript-gradle.lockfile"));
  for (const directory of projects.get("gradle") ?? []) {
    const project = directory.slice(1) || ".";
    const inProject = (path) => project === "." || path.startsWith(`${project}/`);
    if (runtimeLocks.some(inProject)) continue;
    // A settings-only or no-dependency project does not have a graph to lock.
    // Dependencies declared by executable build logic still need native CI
    // verification because a textual policy cannot evaluate Gradle's model.
    if ([...trackedFiles].some((path) => inProject(path) && /(?:^|\/)build\.gradle(?:\.kts)?$/u.test(path) &&
        /\b(?:dependencies|dependencyLocking)\s*\{/u.test(context.readText(path)))) reject("UNREVIEWED_GRADLE_PROJECT", project);
  }
}

function inventoryGo(text, path, dependencies, queries) {
  let inRequire = false;
  const seen = new Set();
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.replace(/\/\/.*$/u, "").trim();
    if (line.length === 0) continue;
    if (/^require\s*\($/u.test(line)) { inRequire = true; continue; }
    if (inRequire && line === ")") { inRequire = false; continue; }
    const candidate = inRequire ? line : line.startsWith("require ") ? line.slice("require ".length).trim() : null;
    if (candidate === null) continue;
    const match = /^(\S+)\s+v([A-Za-z0-9][-A-Za-z0-9_.+]{0,255})$/u.exec(candidate);
    if (match === null) continue;
    const [, name, current] = match;
    if (!goModuleName.test(name) || seen.has(`${name}@${current}`)) continue;
    seen.add(`${name}@${current}`);
    addRelease(dependencies, { kind: "go", path, name, current });
    queries.push({ path, query: { package: { ecosystem: "Go", name }, version: current } });
  }
}

function inventoryNuget(lock, path, dependencies, queries) {
  if (!record(lock) || !record(lock.dependencies)) reject("INVALID_NUGET_LOCKFILE", path);
  const seen = new Set();
  for (const packages of Object.values(lock.dependencies)) {
    if (!record(packages)) reject("INVALID_NUGET_LOCKFILE", path);
    for (const [name, entry] of Object.entries(packages)) {
      if (!record(entry)) reject("INVALID_NUGET_LOCKFILE", path);
      if (entry.type === "Project") continue;
      const current = entry.resolved;
      if (!nugetPackageName.test(name) || !hasVersions(current)) reject("INVALID_NUGET_LOCKFILE", path);
      const key = `${name.toLowerCase()}@${current}`;
      if (seen.has(key)) continue;
      seen.add(key);
      addRelease(dependencies, { kind: "nuget", path, name, current });
      queries.push({ path, query: { package: { ecosystem: "NuGet", name }, version: current } });
    }
  }
}

function inventoryPython(text, path, dependencies, queries) {
  const seen = new Set();
  const recordPkg = (name, current) => {
    if (!pypiPackageName.test(name) || !hasVersions(current)) return;
    const key = `${name.toLowerCase()}@${current}`;
    if (seen.has(key)) return;
    seen.add(key);
    addRelease(dependencies, { kind: "pypi", path, name, current });
    queries.push({ path, query: { package: { ecosystem: "PyPI", name }, version: current } });
  };
  if (path.endsWith(".lock")) {
    for (const block of text.split(/^\[\[package\]\]\s*$/mu).slice(1)) {
      const name = /^name\s*=\s*"([^"\r\n]+)"/mu.exec(block)?.[1];
      const version = /^version\s*=\s*"([^"\r\n]+)"/mu.exec(block)?.[1];
      if (name && version) recordPkg(name, version);
    }
    return;
  }
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, "").trim();
    if (line.length === 0 || line.startsWith("-")) continue;
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*==\s*([A-Za-z0-9][-A-Za-z0-9_.+]*)/u.exec(line);
    if (match !== null) recordPkg(match[1], match[2]);
  }
}

export async function secondaryInventory(context, trackedFiles, root, run, fetchAdvisories = fetch) {
  const paths = [...trackedFiles].filter(secondaryDependencyInput).sort();
  const npm = paths.filter((path) => npmLock.test(path));
  const gradle = paths.filter((path) => gradleLock.test(path));
  const swift = paths.filter((path) => swiftLock.test(path));
  const go = paths.filter((path) => goLock.test(path));
  const nuget = paths.filter((path) => nugetLock.test(path));
  const python = paths.filter((path) => pythonLock.test(path));
  const scanner = paths.filter((path) => scannerInput.test(path));
  const dependencies = [];
  const queries = [];
  checkResolutionCoverage(context, trackedFiles, npm, gradle, scanner);
  auditNpmLocks(context, trackedFiles, npm, root, run, dependencies);
  const publications = gradle.length === 0 ? new Set() : localMavenPublications(context, trackedFiles);
  for (const path of gradle) {
    const expectedEmbeddedKotlin = /(?:^|\/)buildscript-gradle\.lockfile$/u.test(path)
      ? resolveVerifiedEmbeddedKotlin(context, trackedFiles, path)
      : null;
    inventoryGradle(
      context.readText(path), path, dependencies, queries, publications,
      collectGradleParentConstraints(context, trackedFiles, path), expectedEmbeddedKotlin,
    );
  }
  for (const path of swift) inventorySwift(context.readJson(path), path, dependencies, queries);
  for (const path of go) inventoryGo(context.readText(path), path, dependencies, queries);
  for (const path of nuget) inventoryNuget(context.readJson(path), path, dependencies, queries);
  for (const path of python) inventoryPython(context.readText(path), path, dependencies, queries);
  checkScannerInventory(scanner, root, run, dependencies);
  await auditResolvedPackages(queries, fetchAdvisories);
  const unique = new Map(dependencies.map((entry) => [JSON.stringify(entry), entry]));
  return { dependencies: [...unique.values()], npmAudits: npm.length, gradleAudits: gradle.length,
    swiftAudits: swift.length, scannerAudits: scanner.length + go.length + nuget.length + python.length };
}
