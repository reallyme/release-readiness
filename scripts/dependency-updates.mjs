// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { dirname, matchesGlob, posix } from "node:path";
import { record, reject } from "./dependency-versions.mjs";

export const DEPENDABOT_PATH = ".github/dependabot.yml";
const parent = (path) => dirname(path).replaceAll("\\", "/");
const contains = (directory, path) => directory === "." || path.startsWith(`${directory}/`);
const rootDirectory = (path, roots) => roots.filter((directory) => contains(directory, path)).sort((a, b) => b.length - a.length)[0] ?? parent(path);

export function dependencyUpdateProjects(context, trackedFiles) {
  for (const path of trackedFiles) {
    if (typeof path !== "string" || path.split("/").some((part) => ["", ".", ".."].includes(part)) ||
        /[\\\x00-\x1f\x7f]/u.test(path)) reject("INVALID_DEPENDENCY_PROJECT_PATH");
  }
  const projects = new Map();
  const add = (ecosystem, path) => {
    // Dependabot interprets directory globs. Literal project directories with
    // these characters are ambiguous, but unrelated source paths are valid.
    if (/[*?{}\[\]]/u.test(path)) reject("INVALID_DEPENDENCY_PROJECT_PATH");
    if (!projects.has(ecosystem)) projects.set(ecosystem, new Set());
    projects.get(ecosystem).add(path === "." ? "/" : `/${path}`);
  };
  const cargoRoots = [...trackedFiles].filter((path) => /(?:^|\/)Cargo\.lock$/u.test(path)).map(parent);
  const npmLocks = [...trackedFiles].filter((path) => /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/u.test(path)).map(parent);
  const npmManifests = new Map();
  for (const path of trackedFiles) {
    if (!/(?:^|\/)package\.json$/u.test(path)) continue;
    const manifest = context.readJson(path);
    if (!record(manifest)) reject("INVALID_NPM_MANIFEST");
    if (manifest.workspaces !== undefined && !Array.isArray(manifest.workspaces) && !record(manifest.workspaces)) reject("INVALID_NPM_WORKSPACES");
    if (record(manifest.workspaces) && !Array.isArray(manifest.workspaces.packages)) reject("INVALID_NPM_WORKSPACES");
    const workspaces = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages ?? [];
    if (!Array.isArray(workspaces) || workspaces.some((pattern) => typeof pattern !== "string" || pattern.length === 0 ||
        pattern.startsWith("/") || /[\\\x00-\x1f\x7f]/u.test(pattern) || pattern.split("/").includes(".."))) reject("INVALID_NPM_WORKSPACES");
    npmManifests.set(parent(path), { manifest, workspaces });
  }
  const gradleRoots = [...trackedFiles].filter((path) => /(?:^|\/)settings\.gradle(?:\.kts)?$/u.test(path)).map(parent);
  const nugetDirectories = new Set();
  for (const path of [...trackedFiles].sort()) {
    if (/(?:^|\/)Cargo\.toml$/u.test(path)) add("cargo", rootDirectory(path, cargoRoots));
    else if (/(?:^|\/)Package\.swift$/u.test(path)) add("swift", parent(path));
    else if (/(?:^|\/)[^/]+\.(?:xcodeproj|xcworkspace)\/.*\/Package\.resolved$/u.test(path)) {
      add("swift", path.slice(0, path.search(/[^/]+\.(?:xcodeproj|xcworkspace)\//u)).replace(/\/$/u, "") || ".");
    }
    else if (/(?:^|\/)(?:settings|build)\.gradle(?:\.kts)?$/u.test(path)) add("gradle", rootDirectory(path, gradleRoots));
    else if (/(?:^|\/)pom\.xml$/u.test(path)) add("maven", parent(path));
    else if (/(?:^|\/)go\.mod$/u.test(path)) add("gomod", parent(path));
    else if (/(?:^|\/)(?:pyproject\.toml|requirements(?:-[A-Za-z0-9_.-]+)?\.txt|Pipfile\.lock|poetry\.lock|uv\.lock)$/u.test(path)) {
      const directory = parent(path);
      add(trackedFiles.has(posix.join(directory, "uv.lock")) ? "uv" : "pip", directory);
    }
    else if (/(?:^|\/)(?:[^/]+\.(?:csproj|fsproj|vbproj)|Directory\.Packages\.props|packages\.lock\.json)$/u.test(path)) {
      const directory = parent(path);
      if (!nugetDirectories.has(directory)) {
        nugetDirectories.add(directory);
        add("nuget", directory);
      }
    }
    else if (/(?:^|\/)package\.json$/u.test(path)) {
      const directory = parent(path);
      const { manifest, workspaces } = npmManifests.get(directory);
      let hasDependencies = false;
      for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
        if (manifest[key] === undefined) continue;
        if (!record(manifest[key]) || Object.values(manifest[key]).some((value) => typeof value !== "string")) reject("INVALID_NPM_MANIFEST");
        hasDependencies ||= Object.keys(manifest[key]).length > 0;
      }
      if (hasDependencies || npmLocks.includes(directory) || workspaces.length > 0) {
        const owners = [...npmManifests].filter(([root, owner]) => root !== directory && contains(root, path) &&
          owner.workspaces.some((pattern) => !pattern.startsWith("!") && matchesGlob(posix.relative(root, directory), pattern)) &&
          !owner.workspaces.some((pattern) => pattern.startsWith("!") && matchesGlob(posix.relative(root, directory), pattern.slice(1))));
        const owner = owners.sort(([a], [b]) => b.length - a.length)[0]?.[0];
        const project = owner ?? directory;
        const bun = ["bun.lock", "bun.lockb"].some((file) => trackedFiles.has(posix.join(project, file)));
        add(bun ? "bun" : "npm", project);
      }
    }
    if (/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(path) || /^action\.ya?ml$/u.test(path)) add("github-actions", ".");
  }
  return new Map([...projects].sort(([a], [b]) => a.localeCompare(b)).map(([ecosystem, directories]) => [ecosystem, [...directories].sort()]));
}

export function renderDependencyUpdates(context, trackedFiles) {
  const lines = ["# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited", "#", "# SPDX-License-Identifier: MIT OR Apache-2.0", "#",
    "# Generated by release-readiness --render-dependency-updates.", "", "version: 2", "updates:"];
  const projects = dependencyUpdateProjects(context, trackedFiles);
  if (projects.size === 0) return `${lines.slice(0, -1).join("\n")}\nupdates: []\n`;
  for (const [ecosystem, directories] of projects) {
    lines.push(`  - package-ecosystem: ${JSON.stringify(ecosystem)}`, "    directories:",
      ...directories.map((directory) => `      - ${JSON.stringify(directory)}`), "    schedule:", "      interval: weekly",
      "    open-pull-requests-limit: 3", "    rebase-strategy: disabled");
    if (ecosystem === "cargo") {
      // Cargo supports auto or lockfile-only; auto permits manifest updates.
      lines.push("    versioning-strategy: auto");
    } else if (ecosystem === "npm") {
      // Let compatible releases update the resolved graph without raising
      // the minimum carried by every downstream publication.
      lines.push("    versioning-strategy: increase-if-necessary");
    }
    lines.push("    allow:", "      - dependency-type: all", "    groups:",
      "      routine:", "        applies-to: version-updates", '        patterns: ["*"]', "        update-types: [minor, patch]",
      "      security:", "        applies-to: security-updates", '        patterns: ["*"]');
  }
  return `${lines.join("\n")}\n`;
}

export function assertDependencyUpdates(context, trackedFiles) {
  if (trackedFiles.has(".github/dependabot.yaml")) reject("DEPENDENCY_AUTOMATION_ALTERNATE_PATH");
  if (!trackedFiles.has(DEPENDABOT_PATH)) reject("DEPENDENCY_AUTOMATION_REQUIRED");
  if (context.readText(DEPENDABOT_PATH).replaceAll("\r\n", "\n") !== renderDependencyUpdates(context, trackedFiles)) {
    reject("DEPENDENCY_AUTOMATION_CHANGED", "RENDER_DEPENDENCY_UPDATES");
  }
}
