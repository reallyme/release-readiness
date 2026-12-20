// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { releaseConfig, hasVersions, addRelease } from "./secondary-inputs.mjs";
import { compareVersions, mavenPackageName, reject, validStableVersion } from "./dependency-versions.mjs";
import { posix } from "node:path";

function localMavenPublications(context, trackedFiles) {
  if (!trackedFiles.has(releaseConfig)) return new Set();
  const manifests = context.readJson(releaseConfig)?.release?.maven?.manifests;
  if (manifests === undefined) return new Set();
  if (!Array.isArray(manifests)) reject("INVALID_MAVEN_RELEASE_MANIFESTS");
  const publications = new Set();
  for (const path of manifests) {
    if (typeof path !== "string" || !trackedFiles.has(path) || !/(?:^|\/)build\.gradle\.kts$/u.test(path)) {
      reject("INVALID_MAVEN_RELEASE_MANIFESTS");
    }
    const build = context.readText(path);
    const groups = [...build.matchAll(/^group\s*=\s*"([A-Za-z0-9_.-]+)"[ \t]*(?:\/\/[^\r\n]*)?$/gmu)];
    const versions = [...build.matchAll(/^version\s*=\s*"([^"\r\n]+)"[ \t]*(?:\/\/[^\r\n]*)?$/gmu)];
    if (groups.length !== 1 || versions.length !== 1 || !validStableVersion(versions[0][1])) continue;
    for (const match of build.matchAll(/^[ \t]+artifactId\s*=\s*"([A-Za-z0-9_.-]+)"[ \t]*(?:\/\/[^\r\n]*)?$/gmu)) {
      publications.add(`${groups[0][1]}:${match[1]}:${versions[0][1]}`);
    }
  }
  return publications;
}

function isBoundedGradleConstraint(version) {
  return version.endsWith("!!") || /^[[(].*[\])]$/.test(version) || /\.\+$/u.test(version);
}

function collectGradleParentConstraints(context, trackedFiles, lockPath) {
  const constraints = new Map();
  const add = (coord, range) => {
    if (!mavenPackageName.test(coord) || !isBoundedGradleConstraint(range)) return;
    if (!constraints.has(coord)) constraints.set(coord, new Set());
    constraints.get(coord).add(range);
  };
  const lockDir = lockPath.includes("/dependency-locks/")
    ? posix.dirname(posix.dirname(posix.dirname(lockPath)))
    : posix.dirname(lockPath);
  const inScope = (p) => lockDir === "." ? !p.includes("/") || p.startsWith("gradle/") : (p === lockDir || p.startsWith(`${lockDir}/`));

  for (const path of trackedFiles) {
    if (!inScope(path)) continue;
    if (/(?:^|\/)build\.gradle(?:\.kts)?$/u.test(path)) {
      const text = context.readText(path);
      for (const match of text.matchAll(/["']([A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+):([^"'\r\n$]+)["']/gu)) {
        add(match[1], match[2].trim());
      }
      for (const match of text.matchAll(/["']([A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+)["']\s*\)\s*\{\s*version\s*\{\s*strictly\s*\(\s*["']([^"'\r\n$]+)["']\s*\)/gu)) {
        const version = match[2].trim();
        add(match[1], isBoundedGradleConstraint(version) ? version : `${version}!!`);
      }
    } else if (/(?:^|\/)libs\.versions\.toml$/u.test(path)) {
      const text = context.readText(path);
      const versions = new Map();
      let section = "";
      for (const rawLine of text.split(/\r?\n/u)) {
        const line = rawLine.replace(/#.*$/u, "").trim();
        if (!line) continue;
        if (line.startsWith("[")) { section = line; continue; }
        if (section === "[versions]") {
          const simple = /^([A-Za-z0-9_.-]+)\s*=\s*"([^"]+)"$/u.exec(line);
          if (simple) versions.set(simple[1], simple[2]);
          const strict = /^([A-Za-z0-9_.-]+)\s*=\s*\{[^}]*\bstrictly\s*=\s*"([^"]+)"/u.exec(line);
          if (strict) versions.set(strict[1], isBoundedGradleConstraint(strict[2]) ? strict[2] : `${strict[2]}!!`);
        } else if (section === "[libraries]") {
          const mod = /\bmodule\s*=\s*"([A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+)"/u.exec(line)?.[1];
          const grp = /\bgroup\s*=\s*"([A-Za-z0-9_.-]+)"/u.exec(line)?.[1];
          const nm = /\bname\s*=\s*"([A-Za-z0-9_.-]+)"/u.exec(line)?.[1];
          const coord = mod ?? (grp && nm ? `${grp}:${nm}` : undefined);
          if (!coord) continue;
          const ref = /\bversion\.ref\s*=\s*"([^"]+)"/u.exec(line)?.[1];
          const direct = /\bversion\s*=\s*"([^"]+)"/u.exec(line)?.[1];
          const version = ref ? versions.get(ref) : direct;
          if (version) add(coord, version);
        }
      }
    }
  }
  return constraints;
}

const kotlinAbiCompatibilityModules = new Set([
  "org.jetbrains.kotlin:kotlin-build-tools-api",
  "org.jetbrains.kotlin:kotlin-build-tools-cri-impl",
  "org.jetbrains.kotlin:kotlin-build-tools-impl",
  "org.jetbrains.kotlin:kotlin-compiler-embeddable",
  "org.jetbrains.kotlin:kotlin-compiler-runner",
  "org.jetbrains.kotlin:kotlin-daemon-client",
  "org.jetbrains.kotlin:kotlin-daemon-embeddable",
  "org.jetbrains.kotlin:kotlin-script-runtime",
  "org.jetbrains.kotlin:kotlin-stdlib",
]);

const embeddedBuildscriptKotlin = new Set([
  "org.jetbrains.kotlin:kotlin-reflect",
  "org.jetbrains.kotlin:kotlin-stdlib",
  "org.jetbrains.kotlin:kotlin-stdlib-jdk7",
  "org.jetbrains.kotlin:kotlin-stdlib-jdk8",
]);

// Reviewed mapping from active Kotlin compiler major.minor series to the exact
// compatibility compiler version pinned by Kotlin's ABI Validation plugin.
// Unknown compiler series fail closed rather than accepting arbitrary downgrades.
const verifiedKotlinAbiCompat = new Map([
  ["2.5", "2.4.0"],
]);

const verifiedGradleDistributions = new Map([
  ["https://services.gradle.org/distributions/gradle-9.9.4-bin.zip", {
    sha256: "b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b",
    embeddedKotlin: "2.4.21",
  }],
  ["https://services.gradle.org/distributions/gradle-9.9.3-bin.zip", {
    sha256: "4f2135b741f272acc88c168a52202a0a63fceee0cd61ee753da79694cd2b1e4b",
    embeddedKotlin: "2.4.21",
  }],
]);

function resolveVerifiedEmbeddedKotlin(context, trackedFiles, lockPath) {
  let dir = posix.dirname(lockPath);
  let wrapperPath;
  while (true) {
    const candidate = dir === "." ? "gradle/wrapper/gradle-wrapper.properties" : `${dir}/gradle/wrapper/gradle-wrapper.properties`;
    if (trackedFiles.has(candidate)) {
      wrapperPath = candidate;
      break;
    }
    if (dir === ".") break;
    dir = posix.dirname(dir);
  }
  if (!wrapperPath) return null;
  let distributionUrl;
  let distributionSha256Sum;
  for (const rawLine of context.readText(wrapperPath).split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/\\:/gu, ":");
    if (key === "distributionUrl") {
      if (distributionUrl !== undefined) return null;
      distributionUrl = value;
    } else if (key === "distributionSha256Sum") {
      if (distributionSha256Sum !== undefined) return null;
      distributionSha256Sum = value.toLowerCase();
    }
  }
  if (!distributionUrl || !distributionSha256Sum) return null;
  const known = verifiedGradleDistributions.get(distributionUrl);
  if (!known || known.sha256 !== distributionSha256Sum) return null;
  return known.embeddedKotlin;
}

function inventoryGradle(text, path, dependencies, queries, publications, parentConstraints = new Map(), expectedEmbeddedKotlin = null) {
  const seen = new Set();
  const legacy = path.includes("/dependency-locks/");
  const isBuildscript = /(?:^|\/)buildscript-gradle\.lockfile$/u.test(path);
  const parsed = [];
  const activeCompilerVersions = new Set();
  const compatBuildToolsImplVersions = new Set();
  const compatCompilerVersions = new Set();
  const buildscriptPluginVersions = new Set();
  const observedEmbeddedVersions = new Set();

  for (const line of text.split(/\r?\n/u)) {
    if (line === "" || line.startsWith("#")) continue;
    const marker = line.indexOf("=");
    if (!legacy && (marker < 0 || !/^[A-Za-z0-9_.:,\-]*$/u.test(line.slice(marker + 1)))) {
      reject("INVALID_GRADLE_LOCKFILE", path);
    }
    const coordinate = legacy ? line : line.slice(0, marker);
    if (coordinate === "empty") continue;
    const configs = legacy ? "" : line.slice(marker + 1);
    const separator = coordinate.lastIndexOf(":");
    const name = coordinate.slice(0, separator);
    const current = coordinate.slice(separator + 1);
    if (!mavenPackageName.test(name) || !hasVersions(current) || seen.has(coordinate) ||
        (!legacy && marker === line.length - 1)) reject("INVALID_GRADLE_LOCKFILE", path);
    seen.add(coordinate);
    const configSet = new Set(configs.split(",").filter(Boolean));
    if (!isBuildscript) {
      if (name === "org.jetbrains.kotlin:kotlin-compiler-embeddable" && configSet.has("kotlinCompilerClasspath")) {
        activeCompilerVersions.add(current);
      }
      if (name === "org.jetbrains.kotlin:kotlin-build-tools-impl" && configs === "kotlinAbiValidationCompatClasspath") {
        compatBuildToolsImplVersions.add(current);
      }
      if (name === "org.jetbrains.kotlin:kotlin-compiler-embeddable" && configs === "kotlinAbiValidationCompatClasspath") {
        compatCompilerVersions.add(current);
      }
    } else if (configs === "classpath") {
      if (name === "org.jetbrains.kotlin:kotlin-gradle-plugin-api" ||
          name === "org.jetbrains.kotlin:kotlin-compiler-runner") {
        buildscriptPluginVersions.add(current);
      }
      if (embeddedBuildscriptKotlin.has(name)) {
        observedEmbeddedVersions.add(current);
      }
    }
    parsed.push({ coordinate, name, current, configs });
  }

  let verifiedAbiCompatVersion = null;
  if (!isBuildscript && activeCompilerVersions.size === 1 &&
      compatBuildToolsImplVersions.size === 1 && compatCompilerVersions.size === 1) {
    const [activeCompiler] = activeCompilerVersions;
    const [compatImpl] = compatBuildToolsImplVersions;
    const [compatCompiler] = compatCompilerVersions;
    if (validStableVersion(activeCompiler) && validStableVersion(compatCompiler) &&
        compatImpl === compatCompiler && compareVersions(compatCompiler, activeCompiler) < 0) {
      const [activeMajor, activeMinor] = activeCompiler.split(".");
      const expectedCompat = verifiedKotlinAbiCompat.get(`${activeMajor}.${activeMinor}`);
      if (expectedCompat !== undefined && compatCompiler === expectedCompat) {
        verifiedAbiCompatVersion = compatCompiler;
      }
    }
  }

  let verifiedEmbeddedKotlin = null;
  if (isBuildscript && expectedEmbeddedKotlin !== null && buildscriptPluginVersions.size === 1 &&
      observedEmbeddedVersions.has(expectedEmbeddedKotlin)) {
    const [pluginVersion] = buildscriptPluginVersions;
    // Gradle pins stdlib strictly on the plugin classpath. Android builds
    // can resolve reflect and both JDK bridges at the compiler version.
    // Require the whole split graph so a stale bridge cannot claim that pin.
    const pinnedStdlib = "org.jetbrains.kotlin:kotlin-stdlib";
    const splitClasspath = observedEmbeddedVersions.size === 2 &&
      ["org.jetbrains.kotlin:kotlin-gradle-plugin-api", "org.jetbrains.kotlin:kotlin-compiler-runner",
        ...embeddedBuildscriptKotlin].every(name => {
        const rows = parsed.filter(item => item.name === name);
        return rows.length === 1 && rows[0].configs === "classpath" &&
          rows[0].current === (name === pinnedStdlib ? expectedEmbeddedKotlin : pluginVersion);
      });
    if ((observedEmbeddedVersions.size === 1 || splitClasspath) &&
        validStableVersion(pluginVersion) && compareVersions(expectedEmbeddedKotlin, pluginVersion) < 0) {
      verifiedEmbeddedKotlin = expectedEmbeddedKotlin;
    }
  }

  for (const { coordinate, name, current, configs } of parsed) {
    // The consumer smoke test can lock an artifact built from this candidate
    // before publication. Its upstream dependencies still use Central's graph.
    const ranges = new Set(parentConstraints.get(name) ?? []);
    if (!isBuildscript && verifiedAbiCompatVersion !== null &&
        configs === "kotlinAbiValidationCompatClasspath" &&
        kotlinAbiCompatibilityModules.has(name) && current === verifiedAbiCompatVersion) {
      ranges.add(`${current}!!`);
    }
    if (isBuildscript && verifiedEmbeddedKotlin !== null &&
        configs === "classpath" &&
        embeddedBuildscriptKotlin.has(name) && current === verifiedEmbeddedKotlin) {
      ranges.add(`${current}!!`);
    }
    const sortedRanges = [...ranges].sort();
    if (!publications.has(coordinate)) {
      addRelease(dependencies, {
        kind: "maven", path, name, current,
        ...(sortedRanges.length > 0 ? { constraints: { kind: "maven", ranges: sortedRanges } } : {}),
      });
    }
    queries.push({ path, query: { package: { ecosystem: "Maven", name }, version: current } });
  }
}

export {
  localMavenPublications,
  resolveVerifiedEmbeddedKotlin,
  inventoryGradle,
  collectGradleParentConstraints,
};
