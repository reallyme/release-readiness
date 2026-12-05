// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { assertDependencyUpdates, dependencyUpdateProjects, renderDependencyUpdates } from "../scripts/dependency-updates.mjs";
import { DependencyMaintenanceError } from "../scripts/dependency-versions.mjs";

const errorCode = (code) => (error) => error instanceof DependencyMaintenanceError && error.code === code;
const context = { readJson: () => ({ dependencies: { example: "^1.0.0" } }) };

test("automatic update coverage includes every workspace, tooling project and SDK package manager", () => {
  const paths = new Set([
    "Cargo.toml", "Cargo.lock", "crates/first/Cargo.toml", "crates/second/Cargo.toml", "fuzz/Cargo.toml", "fuzz/Cargo.lock",
    "packages/ts/package.json", "packages/ts/package-lock.json", "packages/ts/workspace/package.json", "tools/package.json",
    "packages/swift/Package.swift", "examples/swift/Package.swift", "packages/android/settings.gradle.kts", "packages/android/build.gradle.kts",
    "packages/android/library/build.gradle.kts", "java/pom.xml", ".github/workflows/ci.yml",
  ]);
  const workspaceContext = { readJson: (path) => ({ ...context.readJson(path),
    ...(path === "packages/ts/package.json" ? { workspaces: ["workspace"] } : {}) }) };
  assert.deepEqual([...dependencyUpdateProjects(workspaceContext, paths)], [
    ["cargo", ["/", "/fuzz"]], ["github-actions", ["/"]], ["gradle", ["/packages/android"]],
    ["maven", ["/java"]], ["npm", ["/packages/ts", "/tools"]], ["swift", ["/examples/swift", "/packages/swift"]],
  ]);
  assert.equal(dependencyUpdateProjects({ readJson: () => ({ private: true }) }, new Set(["package.json"])).size, 0);
  assert.deepEqual([...dependencyUpdateProjects({ readJson: () => ({}) }, new Set(["package.json", "package-lock.json"]))], [["npm", ["/"]]]);
  assert.deepEqual([...dependencyUpdateProjects(context, new Set(["package.json", "package-lock.json", "independent/package.json"]))],
    [["npm", ["/", "/independent"]]]);
  assert.equal(dependencyUpdateProjects(context, new Set(["app/[id]/page.tsx", "docs/{example}.md"])).size, 0);
  assert.deepEqual([...dependencyUpdateProjects(context, new Set([
    "ios/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved",
    "web/package.json", "web/bun.lock",
  ]))], [["bun", ["/web"]], ["swift", ["/ios"]]]);
});

test("routine changes are batched, majors remain enabled and security updates are independently grouped", () => {
  const config = renderDependencyUpdates(context, new Set(["Cargo.toml", "Cargo.lock", "package.json", "Package.swift", "build.gradle"]));
  assert.equal((config.match(/interval: weekly/gu) ?? []).length, 4);
  assert.equal((config.match(/applies-to: security-updates/gu) ?? []).length, 4);
  assert.equal((config.match(/rebase-strategy: disabled/gu) ?? []).length, 4);
  assert.equal((config.match(/versioning-strategy: increase-if-necessary/gu) ?? []).length, 1);
  assert.equal((config.match(/versioning-strategy: auto/gu) ?? []).length, 1);
  assert.match(config, /update-types: \[minor, patch\]/u);
  assert.doesNotMatch(config, /ignore:|target-branch:|semver-major|lockfile-only|cooldown:/u);
  for (const security of config.split("      security:\n").slice(1)) {
    assert.match(security, /^        applies-to: security-updates\n        patterns: \["\*"\]/u);
    assert.doesNotMatch(security.split("  - package-ecosystem:")[0], /update-types:/u);
  }
});

test("versioning strategies respect each package manager's supported capabilities", () => {
  const cargo = renderDependencyUpdates(context, new Set(["Cargo.toml", "Cargo.lock"]));
  assert.match(cargo, /versioning-strategy: auto\n/u);
  assert.doesNotMatch(cargo, /versioning-strategy: (?:increase|increase-if-necessary|widen|lockfile-only)/u);
  const npm = renderDependencyUpdates(context, new Set(["package.json"]));
  assert.match(npm, /versioning-strategy: increase-if-necessary\n/u);
  for (const manifest of ["Package.swift", "build.gradle", "pom.xml", ".github/workflows/ci.yml"]) {
    assert.doesNotMatch(renderDependencyUpdates(context, new Set([manifest])), /versioning-strategy:/u);
  }
});

test("missing, narrowed, stale and disabled automation fails through existing policy checks", () => {
  const paths = new Set(["Cargo.toml", "Cargo.lock", ".github/dependabot.yml"]);
  const expected = renderDependencyUpdates(context, paths);
  assert.doesNotThrow(() => assertDependencyUpdates({ ...context, readText: () => expected }, paths));
  assert.throws(() => assertDependencyUpdates(context, new Set()), errorCode("DEPENDENCY_AUTOMATION_REQUIRED"));
  assert.throws(() => assertDependencyUpdates(context, new Set([...paths, ".github/dependabot.yaml"])), errorCode("DEPENDENCY_AUTOMATION_ALTERNATE_PATH"));
  for (const text of [expected.replace("versioning-strategy: auto", "versioning-strategy: increase"),
    expected.replace("interval: weekly", "interval: yearly"), expected.replace("dependency-type: all", "dependency-type: direct"),
    expected.replace('patterns: ["*"]', 'patterns: ["one-package"]'), expected + "    ignore: []\n"]) {
    assert.throws(() => assertDependencyUpdates({ ...context, readText: () => text }, paths), errorCode("DEPENDENCY_AUTOMATION_CHANGED"));
  }
  assert.throws(() => assertDependencyUpdates({ ...context, readText: () => expected }, new Set([...paths, "fuzz/Cargo.toml", "fuzz/Cargo.lock"])),
    errorCode("DEPENDENCY_AUTOMATION_CHANGED"));
});

test("project paths and native manifests are validated before rendering", () => {
  for (const path of ["../Cargo.toml", "/Package.swift", "bad\\name/package.json", "bad\nname/pom.xml", "bad*/Cargo.toml"]) {
    assert.throws(() => dependencyUpdateProjects(context, new Set([path])), errorCode("INVALID_DEPENDENCY_PROJECT_PATH"));
  }
  for (const manifest of [null, [], { dependencies: [] }, { devDependencies: { example: 123 } }]) {
    assert.throws(() => dependencyUpdateProjects({ readJson: () => manifest }, new Set(["package.json"])), errorCode("INVALID_NPM_MANIFEST"));
  }
});
