// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { dependencyJson, reject, validStableVersion } from "./dependency-versions.mjs";

const npmLock = /(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/u;
const gradleLock = /(?:^|\/)(?:(?:buildscript-)?gradle\.lockfile|gradle\/dependency-locks\/[^/]+\.lockfile)$/u;
const swiftLock = /(?:^|\/)Package\.resolved$/u;
const goLock = /(?:^|\/)go\.mod$/u;
const nugetLock = /(?:^|\/)packages\.lock\.json$/u;
const pythonLock = /(?:^|\/)(?:requirements(?:-[A-Za-z0-9_.-]+)?\.txt|uv\.lock|poetry\.lock)$/u;
const scannerInput = /(?:^|\/)(?:pom\.xml|pnpm-lock\.yaml|yarn\.lock|bun\.lock)$/u;
const versionText = /^[A-Za-z0-9][-A-Za-z0-9_.+]{0,255}$/u;
const revision = /^[a-f0-9]{40}$/u;
const workflowAdvisoryId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const npmDependencyPath = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/u;
const releaseConfig = ".github/release-readiness.json";
const dependencySections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const getJson = (result, operation) => dependencyJson(result.stdout, operation);

export const secondaryDependencyInput = (path) => npmLock.test(path) || gradleLock.test(path) ||
  swiftLock.test(path) || goLock.test(path) || nugetLock.test(path) || pythonLock.test(path) || scannerInput.test(path);

const hasVersions = (value) => typeof value === "string" && !/[\r\n]/u.test(value) && versionText.test(value);
const firstParty = {
  npm: (name) => name.startsWith("@reallyme/"),
  maven: (name) => name.startsWith("me.really:") || name.startsWith("me.really."),
  swift: (name) => name.toLowerCase().startsWith("reallyme/"),
  nuget: (name) => name.toLowerCase().startsWith("reallyme."),
  go: (name) => name.toLowerCase().startsWith("github.com/reallyme/"),
  pypi: (name) => /^reallyme[-_]/iu.test(name),
};

function addRelease(dependencies, entry) {
  const isFirstParty = firstParty[entry.kind](entry.name);
  if (!validStableVersion(entry.current)) {
    if (isFirstParty) reject("UNSTABLE_SECONDARY_DEPENDENCY", entry.path);
    return;
  }
  dependencies.push(entry);
}

export {
  dependencySections,
  npmDependencyPath,
  firstParty,
  addRelease,
  getJson,
  releaseConfig,
  hasVersions,
  revision,
  versionText,
  workflowAdvisoryId,
  npmLock,
  gradleLock,
  swiftLock,
  goLock,
  nugetLock,
  pythonLock,
  scannerInput,
};
