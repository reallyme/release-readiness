// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

const ecosystems = ["crates", "npm", "swift", "maven"];
const stableVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;
const workflowFile = /^[a-z0-9][a-z0-9_-]*\.ya?ml$/u;
const manifestFile = /^(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/u;
const shaPattern = /^[0-9a-f]{40}$/u;
const packageWorkflowName = /^(crates|npm|swift|kotlin-android|maven(?:-central)?)-(?:package-)?(preflight|release)\.ya?ml$/u;
const standaloneReleaseName = /^(?:release(?:-[a-z0-9_-]+)?|[a-z0-9_-]+-release(?:-[a-z0-9_-]+)?)\.ya?ml$/u;
const mavenBundleEntry = "scripts/maven-central-bundle.local.sh";
const receiptPrefix = "release-readiness-ci-";
const receiptFile = "release-readiness-ci.json";
const receiptName = /^release-readiness-ci-([1-9][0-9]*)-([1-9][0-9]*)$/u;
const positiveId = (value) => Number.isSafeInteger(value) && value > 0;

const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const onlyKeys = (value, keys) =>
  record(value) && Object.keys(value).every((key) => keys.includes(key));

function packageArtifactName(template, version, sha) {
  return template.replaceAll("{version}", version).replaceAll("{sha}", sha);
}

export {
  packageWorkflowName,
  standaloneReleaseName,
  onlyKeys,
  workflowFile,
  ecosystems,
  receiptPrefix,
  manifestFile,
  mavenBundleEntry,
  receiptFile,
  record,
  stableVersion,
  shaPattern,
  positiveId,
  receiptName,
  packageArtifactName,
};
