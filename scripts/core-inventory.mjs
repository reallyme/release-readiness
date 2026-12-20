// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { extname, relative, resolve } from "node:path";
import { lstatSync, readdirSync } from "node:fs";

export function createInventory({
  fail,
  resolveRepositoryPath,
  root,
  loadTrackedFiles,
  readText,
  assertRepositoryDirectory,
  fingerprintFile,
  requireTrackedFiles,
  listFiles,
  loadUntrackedFiles,
  isUpstreamBuffaPackage,
}) {
  const assertSpdxHeaders = (policy = {}) => {
    const {
      extensions = [
        ".cjs",
        ".cts",
        ".js",
        ".jsx",
        ".kt",
        ".kts",
        ".mjs",
        ".mts",
        ".proto",
        ".py",
        ".rs",
        ".sh",
        ".swift",
        ".toml",
        ".ts",
        ".tsx",
        ".yaml",
        ".yml",
      ],
      names = [".gitignore"],
      excludedPrefixes = [],
      exclusions = [],
      requireExclusionsMatched = false,
      requireExclusionReasons = false,
      copyright = "SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited",
      license = "SPDX-License-Identifier: MIT OR Apache-2.0",
    } = policy;
    for (const [policyName, values] of [
      ["extensions", extensions],
      ["names", names],
      ["excluded prefixes", excludedPrefixes],
    ]) {
      if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
        fail(`SPDX ${policyName} policy must be an array of strings`);
      }
    }
    if (!Array.isArray(exclusions)) {
      fail("SPDX exclusions policy must be an array");
    }
    if (typeof requireExclusionsMatched !== "boolean") {
      fail("SPDX requireExclusionsMatched policy must be a boolean");
    }
    if (typeof requireExclusionReasons !== "boolean") {
      fail("SPDX requireExclusionReasons policy must be a boolean");
    }
    if (typeof copyright !== "string" || copyright.length === 0) {
      fail("SPDX copyright policy must be a non-empty string");
    }
    if (typeof license !== "string" || license.length === 0) {
      fail("SPDX license policy must be a non-empty string");
    }
    const allowedReasons = new Set(["generated", "third-party", "vendored"]);
    const normalizedExclusions = excludedPrefixes.map((path) => ({ path, reason: null }));
    for (const [index, exclusion] of exclusions.entries()) {
      if (
        exclusion === null ||
        typeof exclusion !== "object" ||
        Array.isArray(exclusion) ||
        typeof exclusion.path !== "string" ||
        exclusion.path.length === 0 ||
        typeof exclusion.reason !== "string" ||
        !allowedReasons.has(exclusion.reason)
      ) {
        fail(
          `SPDX exclusions[${index}] must define a path and a generated, third-party, or vendored reason`,
        );
      }
      normalizedExclusions.push({ path: exclusion.path, reason: exclusion.reason });
    }
    const exclusionPaths = new Set();
    for (const exclusion of normalizedExclusions) {
      const absolute = resolveRepositoryPath(exclusion.path, "SPDX exclusion path");
      const path = relative(root, absolute).replaceAll("\\", "/").replace(/\/+$/u, "");
      if (path.length === 0) {
        fail("SPDX exclusion path must not be the repository root");
      }
      if (exclusionPaths.has(path)) {
        fail(`SPDX exclusion path ${path} is duplicated`);
      }
      if (requireExclusionReasons && exclusion.reason === null) {
        fail(`SPDX exclusion path ${path} requires a typed reason`);
      }
      exclusionPaths.add(path);
    }
    const extensionSet = new Set(extensions);
    const nameSet = new Set(names);
    const trackedFiles = [...loadTrackedFiles()];
    const requiresSpdxHeader = (path) => {
      const fileName = path.slice(path.lastIndexOf("/") + 1);
      return nameSet.has(fileName) || extensionSet.has(extname(fileName));
    };
    if (requireExclusionsMatched) {
      for (const path of exclusionPaths) {
        if (
          !trackedFiles.some(
            (trackedPath) => pathIsInside(trackedPath, path) && requiresSpdxHeader(trackedPath),
          )
        ) {
          fail(`SPDX exclusion path ${path} does not match a governed tracked file`);
        }
      }
    }
    for (const path of trackedFiles) {
      if ([...exclusionPaths].some((prefix) => pathIsInside(path, prefix))) {
        continue;
      }
      if (!requiresSpdxHeader(path)) {
        continue;
      }
      const text = readText(path);
      if (!text.includes(copyright)) {
        fail(`${path} is missing the configured SPDX copyright header`);
      }
      if (!text.includes(license)) {
        fail(`${path} is missing the configured SPDX license header`);
      }
    }
  };

  const snapshotDirectory = (path) => {
    const directory = assertRepositoryDirectory(path);
    const snapshot = new Map();
    const visit = (current) => {
      let entries;
      try {
        entries = readdirSync(current).sort();
      } catch {
        fail(`${relative(root, current)} is missing or inaccessible`);
      }
      for (const entry of entries) {
        const absolute = resolve(current, entry);
        const status = lstatSync(absolute);
        if (status.isSymbolicLink()) {
          fail(`${relative(root, absolute)} must not be a symbolic link`);
        }
        if (status.isDirectory()) {
          visit(absolute);
        } else if (status.isFile()) {
          const file = relative(directory, absolute);
          snapshot.set(file, fingerprintFile(`${path}/${file}`));
        } else {
          fail(`${relative(root, absolute)} is not a regular file`);
        }
      }
    };
    visit(directory);

    if (requireTrackedFiles) {
      const prefix = `${path}/`;
      const tracked = new Set(
        listFiles(path).map((file) => file.slice(prefix.length)),
      );
      for (const file of snapshot.keys()) {
        if (!tracked.has(file)) {
          fail(`${path}/${file} is not tracked by Git`);
        }
      }
      for (const file of tracked) {
        if (!snapshot.has(file)) {
          fail(`${path}/${file} is tracked by Git but missing from the worktree`);
        }
      }
    }

    return snapshot;
  };

  const assertSnapshotsEqual = (path, before, after) => {
    if (before.size !== after.size) {
      fail(`${path} changed file count after regeneration`);
    }

    for (const [file, contents] of before) {
      const regenerated = after.get(file);
      if (regenerated === undefined || contents !== regenerated) {
        fail(`${path}/${file} is stale; run the configured protobuf regeneration steps`);
      }
    }
  };

  const pathIsInside = (path, directory) =>
    path === directory || path.startsWith(`${directory}/`);

  const snapshotRepositoryFilesOutside = (excludedPaths) => {
    const excluded = excludedPaths.map((path) => {
      resolveRepositoryPath(path);
      return path.replace(/\/+$/u, "");
    });
    const files = new Set([...loadTrackedFiles(), ...loadUntrackedFiles()]);
    const snapshot = new Map();
    for (const file of files) {
      if (excluded.some((path) => pathIsInside(file, path))) {
        continue;
      }
      snapshot.set(file, fingerprintFile(file));
    }
    return snapshot;
  };

  const assertRepositorySnapshotsEqual = (before, after) => {
    if (before.size !== after.size) {
      fail("protobuf regeneration changed files outside the declared generated paths");
    }
    for (const [file, contents] of before) {
      const regenerated = after.get(file);
      if (regenerated === undefined || contents !== regenerated) {
        fail(`protobuf regeneration modified ${file} outside the declared generated paths`);
      }
    }
  };


  const assertNoUpstreamBuffaDependencies = (packages) => {
    for (const cargoPackage of packages) {
      for (const dependency of cargoPackage.dependencies ?? []) {
        if (isUpstreamBuffaPackage(dependency.name)) {
          fail(`Cargo package ${cargoPackage.name} depends on upstream ${dependency.name}; use its ReallyMe Buffa counterpart`);
        }
      }
    }
  };

  return {
    pathIsInside,
    snapshotDirectory,
    assertNoUpstreamBuffaDependencies,
    assertSnapshotsEqual,
    snapshotRepositoryFilesOutside,
    assertRepositorySnapshotsEqual,
    assertSpdxHeaders,
  };
}
