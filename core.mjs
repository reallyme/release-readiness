// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { lstatSync, readdirSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { extname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import {
  caretIncludes,
  escapeRegExpLiteral,
  scrubCommentsForAssertion,
  scrubJavaScriptCommentsAndStrings,
} from "./scripts/core-scrub.mjs";
import { createRepositoryShapePolicy } from "./scripts/core-repository-shape.mjs";
import { createSourcePolicies } from "./scripts/core-source-policies.mjs";
import { createWorkflowPolicies } from "./scripts/core-workflows.mjs";
import { createProtobufPolicies } from "./scripts/core-protobuf.mjs";
import { createV10Policies } from "./scripts/core-v10-policies.mjs";
import { resolveEnforcementStage, stageAllowsLiveRegistryLookup } from "./scripts/dependency-stages.mjs";

export { scrubCommentsForAssertion };

// This module is the release package's shared policy core. The public runner
// supplies this exact immutable module to consumers so release-critical checks
// cannot drift independently from the pinned package revision.
export const RELEASE_READINESS_VERSION = "0.10.0";

const DEFAULT_FAILURE_PREFIX = "release readiness check failed";
const MAX_CARGO_METADATA_BYTES = 16 * 1024 * 1024;
const isUpstreamBuffaPackage = (name) =>
  typeof name === "string" &&
  /^(?:buffa(?:-[a-z0-9_-]+)?|protoc-gen-buffa(?:-packaging)?)$/u.test(name);
const DEFAULT_REALLYME_LATEST_STABLE_DEPENDENCIES = [
  "reallyme-crypto",
  "reallyme-codec",
  "reallyme-jose",
  "reallyme-cose",
];


export function createReleaseReadinessContext(options) {
  const {
    scriptUrl,
    repoRoot = "..",
    requireTrackedFiles = false,
    failurePrefix = DEFAULT_FAILURE_PREFIX,
  } = options ?? {};

  if (typeof scriptUrl !== "string" || scriptUrl.length === 0) {
    console.error(`${failurePrefix}: scriptUrl is required`);
    process.exit(1);
  }

  let root;
  try {
    // Canonicalize the repository root so containment checks remain stable when
    // the caller reached the worktree through an operating-system path alias
    // such as /tmp versus /private/tmp.
    root = realpathSync(resolve(fileURLToPath(new URL(repoRoot, scriptUrl))));
  } catch {
    console.error(`${failurePrefix}: repository root is missing or inaccessible`);
    process.exit(1);
  }
  let trackedFiles = null;

  const fail = (message) => {
    console.error(`${failurePrefix}: ${message}`);
    process.exit(1);
  };

  const reportPolicy = (policy) => {
    if (
      process.env.RELEASE_READINESS_ENFORCED_VERSION !== RELEASE_READINESS_VERSION ||
      process.env.RELEASE_READINESS_SOURCE_POLICY_FD !== "3"
    ) {
      return;
    }
    try {
      writeSync(3, `${policy}\n`);
    } catch {
      fail(`could not report the enforced ${policy} policy`);
    }
  };

  const resolveRepositoryPath = (path, description = "path") => {
    if (
      typeof path !== "string" ||
      path.length === 0 ||
      path.includes("\0") ||
      isAbsolute(path)
    ) {
      fail(`${description} must be a non-empty repository-relative path`);
    }
    const absolute = resolve(root, path);
    const repositoryRelative = relative(root, absolute);
    if (
      repositoryRelative === ".." ||
      repositoryRelative.startsWith(`..${sep}`) ||
      isAbsolute(repositoryRelative)
    ) {
      fail(`${description} escapes the repository root`);
    }
    return absolute;
  };

  const assertCanonicalPathInsideRepository = (absolute, description) => {
    let canonical;
    try {
      canonical = realpathSync(absolute);
    } catch {
      fail(`${description} is missing or inaccessible`);
    }
    const repositoryRelative = relative(root, canonical);
    if (
      repositoryRelative === ".." ||
      repositoryRelative.startsWith(`..${sep}`) ||
      isAbsolute(repositoryRelative)
    ) {
      fail(`${description} resolves outside the repository root`);
    }
    return canonical;
  };

  const assertRegularFile = (path) => {
    const absolute = resolveRepositoryPath(path);
    let status;
    try {
      status = lstatSync(absolute);
    } catch {
      fail(`${path} is missing from the worktree`);
    }
    if (status.isSymbolicLink()) {
      fail(`${path} must not be a symbolic link`);
    }
    if (!status.isFile()) {
      fail(`${path} is not a regular file`);
    }
    return assertCanonicalPathInsideRepository(absolute, path);
  };

  const assertRepositoryDirectory = (path, description = path) => {
    const absolute = resolveRepositoryPath(path, description);
    let status;
    try {
      status = lstatSync(absolute);
    } catch {
      fail(`${description} is missing from the worktree`);
    }
    if (status.isSymbolicLink()) {
      fail(`${description} must not be a symbolic link`);
    }
    if (!status.isDirectory()) {
      fail(`${description} is not a directory`);
    }
    return assertCanonicalPathInsideRepository(absolute, description);
  };

  const run = (command, args, runOptions = {}) => {
    if (typeof command !== "string" || command.length === 0) {
      fail("release readiness command must be a non-empty string");
    }
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
      fail(`${command} arguments must be an array of strings`);
    }
    const cwd =
      runOptions.cwd === undefined
        ? root
        : assertRepositoryDirectory(
            runOptions.cwd,
            `${command} working directory`,
          );
    const result = spawnSync(command, args, {
      cwd,
      encoding: "utf8",
      stdio: runOptions.capture ? "pipe" : "inherit",
      env: runOptions.env ?? process.env,
      maxBuffer: runOptions.maxBuffer,
    });
    if (result.error) {
      fail(`${[command, ...args].join(" ")} failed to start: ${result.error.message}`);
    }
    if (result.status !== 0) {
      if (runOptions.capture) {
        process.stdout.write(result.stdout ?? "");
        process.stderr.write(result.stderr ?? "");
      }
      process.exit(result.status ?? 1);
    }
    return result;
  };

  const loadTrackedFiles = () => {
    if (trackedFiles !== null) {
      return trackedFiles;
    }
    const result = spawnSync("git", ["ls-files", "-z"], {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
    });
    if (result.error) {
      fail(`git ls-files -z failed to start: ${result.error.message}`);
    }
    if (result.status !== 0) {
      process.stdout.write(result.stdout ?? "");
      process.stderr.write(result.stderr ?? "");
      process.exit(result.status ?? 1);
    }
    trackedFiles = new Set(result.stdout.split("\0").filter(Boolean));
    return trackedFiles;
  };

  const requireTracked = (path) => {
    resolveRepositoryPath(path);
    if (!loadTrackedFiles().has(path)) {
      fail(`${path} is not tracked by Git`);
    }
  };

  const assertPathsAbsent = (paths) => {
    if (
      !Array.isArray(paths) ||
      paths.some((path) => typeof path !== "string" || path.length === 0)
    ) {
      fail("absent path policy must be an array of non-empty strings");
    }
    for (const path of paths) {
      const absolute = resolveRepositoryPath(path);
      try {
        // lstat observes broken symlinks as well as live files and directories.
        // existsSync would silently treat a broken compatibility symlink as
        // absent, leaving a retired entry in release artifacts.
        lstatSync(absolute);
        fail(`${path} must not exist`);
      } catch (error) {
        if (
          error === null ||
          typeof error !== "object" ||
          !("code" in error) ||
          error.code !== "ENOENT"
        ) {
          fail(`${path} absence could not be verified`);
        }
      }
      if (
        requireTrackedFiles &&
        [...loadTrackedFiles()].some(
          (trackedPath) => trackedPath === path || trackedPath.startsWith(`${path}/`),
        )
      ) {
        fail(`${path} must not remain tracked by Git`);
      }
    }
  };

  if (requireTrackedFiles) {
    const coreAbsolutePath = realpathSync(fileURLToPath(import.meta.url));
    const corePath = relative(root, coreAbsolutePath).replaceAll("\\", "/");
    const enforcedCoreUrl = process.env.RELEASE_READINESS_CORE_URL;
    if (typeof enforcedCoreUrl === "string" && enforcedCoreUrl.length > 0) {
      let enforcedCorePath;
      try {
        enforcedCorePath = realpathSync(fileURLToPath(new URL(enforcedCoreUrl)));
      } catch {
        fail("external release-readiness core is not bound to the pinned runner");
      }
      if (
        enforcedCorePath !== coreAbsolutePath ||
        process.env.RELEASE_READINESS_ENFORCED_VERSION !== RELEASE_READINESS_VERSION
      ) {
        fail("external release-readiness core is not bound to the pinned runner");
      }
    } else {
      requireTracked(corePath);
    }
  }

  const readText = (path) => {
    if (requireTrackedFiles) {
      requireTracked(path);
    }
    return readFileSync(assertRegularFile(path), "utf8");
  };

  const readJson = (path) => {
    try {
      return JSON.parse(readText(path));
    } catch {
      fail(`${path} is not valid JSON`);
    }
  };

  const fingerprintFile = (path) =>
    createHash("sha256").update(readFileSync(assertRegularFile(path))).digest("hex");

  const listFiles = (path) => {
    resolveRepositoryPath(path);
    const directory = assertRepositoryDirectory(path);
    const prefix = `${path}/`;
    if (requireTrackedFiles) {
      const files = [...loadTrackedFiles()].filter((file) => file.startsWith(prefix));
      if (files.length === 0) {
        fail(`${path} has no tracked files`);
      }
      return files;
    }

    const files = [];
    const visit = (current) => {
      for (const entry of readdirSync(current).sort()) {
        const absolute = resolve(current, entry);
        const status = lstatSync(absolute);
        if (status.isSymbolicLink()) {
          fail(`${relative(root, absolute)} must not be a symbolic link`);
        }
        if (status.isDirectory()) {
          visit(absolute);
        } else if (status.isFile()) {
          files.push(relative(root, absolute));
        } else {
          fail(`${relative(root, absolute)} is not a regular file`);
        }
      }
    };
    visit(directory);
    return files;
  };

  const loadUntrackedFiles = () => {
    const result = spawnSync(
      "git",
      ["ls-files", "--others", "--exclude-standard", "-z"],
      {
        cwd: root,
        encoding: "utf8",
        stdio: "pipe",
      },
    );
    if (result.error) {
      fail(`git ls-files --others --exclude-standard -z failed to start: ${result.error.message}`);
    }
    if (result.status !== 0) {
      process.stdout.write(result.stdout ?? "");
      process.stderr.write(result.stderr ?? "");
      process.exit(result.status ?? 1);
    }
    return result.stdout.split("\0").filter(Boolean);
  };

  const assertContains = (path, needle) => {
    if (!scrubCommentsForAssertion(path, readText(path)).includes(needle)) {
      fail(`${path} does not contain ${needle}`);
    }
  };

  const assertNotContains = (path, needle) => {
    if (readText(path).includes(needle)) {
      fail(`${path} must not contain ${needle}`);
    }
  };

  const assertMinOccurrences = (path, needle, expectedMin) => {
    const count = readText(path).split(needle).length - 1;
    if (count < expectedMin) {
      fail(`${path} contains ${needle} ${count} time(s), expected at least ${expectedMin}`);
    }
  };

  const assertTextPolicy = (policy) => {
    const files = policy?.files ?? [];
    if (!Array.isArray(files) || files.length === 0) {
      fail("text policy requires at least one file policy");
    }

    for (const filePolicy of files) {
      const {
        path,
        required = [],
        forbidden = [],
        minimumOccurrences = [],
        requiredMatches = [],
        forbiddenMatches = [],
      } = filePolicy ?? {};
      if (typeof path !== "string" || path.length === 0) {
        fail("text file policy requires a path");
      }
      for (const [policyName, needles] of [
        ["required", required],
        ["forbidden", forbidden],
      ]) {
        if (
          !Array.isArray(needles) ||
          needles.some((needle) => typeof needle !== "string")
        ) {
          fail(`${path} ${policyName} text policy must be an array of strings`);
        }
      }
      if (!Array.isArray(minimumOccurrences)) {
        fail(`${path} minimum-occurrence policy must be an array`);
      }
      if (!Array.isArray(requiredMatches) || !Array.isArray(forbiddenMatches)) {
        fail(`${path} regular-expression policies must be arrays`);
      }
      for (const needle of required) {
        assertContains(path, needle);
      }
      for (const needle of forbidden) {
        assertNotContains(path, needle);
      }
      for (const occurrence of minimumOccurrences) {
        const { needle, count } = occurrence ?? {};
        if (typeof needle !== "string" || !Number.isSafeInteger(count) || count < 0) {
          fail(`${path} has an invalid minimum-occurrence policy`);
        }
        assertMinOccurrences(path, needle, count);
      }
      for (const matchPolicy of requiredMatches) {
        const { pattern, description } = matchPolicy ?? {};
        requireMatch(path, pattern, description);
      }
      for (const matchPolicy of forbiddenMatches) {
        const { pattern, description } = matchPolicy ?? {};
        assertNotMatches(path, pattern, description);
      }
    }
  };

  const clonePattern = (pattern) => {
    if (!(pattern instanceof RegExp)) {
      fail("release readiness match assertions require a RegExp");
    }
    return new RegExp(pattern.source, pattern.flags);
  };

  const requireMatch = (path, pattern, description) => {
    // Clone caller-provided expressions so global or sticky regex state cannot
    // make a repeated release check depend on an earlier invocation.
    const match = clonePattern(pattern).exec(readText(path));
    if (match === null) {
      fail(`${path} does not contain ${description}`);
    }
    return match;
  };

  const assertNotMatches = (path, pattern, description) => {
    // Keep this assertion deterministic when a shared expression uses `g` or `y`.
    if (clonePattern(pattern).test(readText(path))) {
      fail(`${path} must not contain ${description}`);
    }
  };

  const assertLockPackageVersion = (lock, name, version, source = null) => {
    const blocks = lock.match(/\[\[package\]\]\n[\s\S]*?(?=\n\[\[package\]\]|\n*$)/g) ?? [];
    const block = blocks.find(
      (candidate) =>
        candidate.includes(`name = "${name}"\n`) && candidate.includes(`version = "${version}"\n`),
    );
    if (block === undefined) {
      fail(`Cargo.lock does not pin ${name} ${version}`);
    }
    if (source !== null && !block.includes(`source = "${source}"\n`)) {
      fail(`Cargo.lock ${name} ${version} does not use ${source}`);
    }
  };

  const runNodeCheck = (scriptPath, args = []) => {
    const result = spawnSync(process.execPath, [scriptPath, ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
    });
    if (result.error) {
      fail(`${[scriptPath, ...args].join(" ")} failed to start: ${result.error.message}`);
    }
    if (result.status !== 0) {
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
      const command = [scriptPath, ...args].join(" ");
      fail(`${command} failed${output.length === 0 ? "" : `:\n${output}`}`);
    }
  };

  const packageList = (packageName) => {
    const args = ["package", "--list", "-p", packageName];
    if (process.env.GITHUB_ACTIONS !== "true") {
      args.push("--allow-dirty");
    }
    return run("cargo", args, { capture: true }).stdout.split(/\r?\n/u).filter(Boolean);
  };

  const assertPackageFiles = (packageName, requiredFiles) => {
    const files = new Set(packageList(packageName));
    for (const file of requiredFiles) {
      if (!files.has(file)) {
        fail(`${packageName} package is missing ${file}`);
      }
    }
  };

  const runCommands = (commands) => {
    if (!Array.isArray(commands) || commands.length === 0) {
      fail("command policy requires at least one command");
    }
    for (const entry of commands) {
      if (!Array.isArray(entry) || entry.length < 2 || entry.length > 3) {
        fail("command policy entries must be [command, args, options?] tuples");
      }
      const [command, args, options] = entry;
      if (
        options !== undefined &&
        (options === null || typeof options !== "object" || Array.isArray(options))
      ) {
        fail("command policy options must be an object");
      }
      run(command, args, options ?? {});
    }
  };

  const validateLatestStableVersions = (versions = {}) => {
    if (versions === null || typeof versions !== "object" || Array.isArray(versions)) {
      fail("latest stable version overrides must be an explicit mapping");
    }
    const parsed = new Map();
    for (const [crateName, version] of Object.entries(versions)) {
      if (!/^[a-z][a-z0-9_-]*$/u.test(crateName)) {
        fail("latest stable version override names must be crate identifiers");
      }
      if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version)) {
        fail(`${crateName} latest stable override must be an exact stable version`);
      }
      parsed.set(crateName, version);
    }
    return parsed;
  };

  const loadLatestCargoRegistryVersion = (crateName, latestStableVersions, stage = null) => {
    if (!/^[a-z][a-z0-9_-]*$/u.test(crateName)) {
      fail("latest Cargo registry version lookup requires a crate identifier");
    }
    const overriddenVersion = latestStableVersions.get(crateName);
    if (overriddenVersion !== undefined) {
      return overriddenVersion;
    }
    const activeStage = resolveEnforcementStage(stage);
    if (!stageAllowsLiveRegistryLookup(activeStage)) {
      fail(
        `[DEPS-001] live Cargo registry lookup for ${crateName} is forbidden in reproducible "${activeStage}" stage; supply recorded latestStableVersions or use scheduled-freshness`,
      );
    }
    const result = run("cargo", ["search", crateName, "--limit", "20"], {
      capture: true,
    });
    const match = new RegExp(
      `^${escapeRegExpLiteral(crateName)}\\s*=\\s*"([^"]+)"`,
      "mu",
    ).exec(result.stdout);
    if (match === null) {
      fail(`cargo search did not return ${crateName}`);
    }
    if (!/^\d+\.\d+\.\d+$/u.test(match[1])) {
      fail(`${crateName} latest Cargo registry version is not stable`);
    }
    return match[1];
  };

  const expectedLatestCargoRequirement = (
    crateName,
    requirementStyle,
    latestStableVersions,
    stage = null,
  ) => {
    if (!["caret", "exact"].includes(requirementStyle)) {
      fail(`${crateName} latest stable requirement policy is invalid`);
    }
    const version = loadLatestCargoRegistryVersion(crateName, latestStableVersions, stage);
    return requirementStyle === "caret" ? `^${version}` : version;
  };

  const normalizeLatestStableDependencyPolicy = (policy) => {
    if (policy === undefined || policy === false) {
      return null;
    }
    if (policy === true) {
      return {
        names: DEFAULT_REALLYME_LATEST_STABLE_DEPENDENCIES,
        requirement: "caret",
      };
    }
    if (
      policy === null ||
      typeof policy !== "object" ||
      Array.isArray(policy) ||
      !Object.keys(policy).every((key) => ["names", "requirement"].includes(key))
    ) {
      fail("latest stable dependency policy must be true or an explicit mapping");
    }
    const names = policy.names ?? DEFAULT_REALLYME_LATEST_STABLE_DEPENDENCIES;
    const requirement = policy.requirement ?? "caret";
    if (
      !Array.isArray(names) ||
      names.length === 0 ||
      names.some((name) => typeof name !== "string" || !/^[a-z][a-z0-9_-]*$/u.test(name))
    ) {
      fail("latest stable dependency policy names must be crate identifiers");
    }
    if (!["caret", "exact"].includes(requirement)) {
      fail("latest stable dependency policy requirement must be caret or exact");
    }
    return { names, requirement };
  };

  const assertCargoMetadataDocument = (metadata, policy) => {
    const packages = policy?.packages ?? [];
    const enforcementStage = policy?.stage ?? null;
    const latestStableVersions = validateLatestStableVersions(policy?.latestStableVersions);
    const latestStableDependencyPolicy = normalizeLatestStableDependencyPolicy(
      policy?.reallyMeLatestStableDependencies,
    );
    if (
      metadata === null ||
      typeof metadata !== "object" ||
      !Array.isArray(metadata.packages)
    ) {
      fail("cargo metadata did not return a packages array");
    }
    if (
      !Array.isArray(packages) ||
      (packages.length === 0 && latestStableDependencyPolicy === null)
    ) {
      fail("cargo metadata policy requires at least one package");
    }

    const packagesByName = new Map();
    for (const cargoPackage of metadata.packages) {
      if (
        cargoPackage !== null &&
        typeof cargoPackage === "object" &&
        typeof cargoPackage.name === "string"
      ) {
        if (packagesByName.has(cargoPackage.name)) {
          fail(`cargo metadata contains duplicate package ${cargoPackage.name}`);
        }
        packagesByName.set(cargoPackage.name, cargoPackage);
      }
    }

    for (const packagePolicy of packages) {
      const {
        name,
        version,
        publish = "any",
        dependencies = [],
        packageFiles = [],
      } = packagePolicy ?? {};
      if (typeof name !== "string" || name.length === 0) {
        fail("cargo metadata package policy requires a name");
      }
      const cargoPackage = packagesByName.get(name);
      if (cargoPackage === undefined) {
        fail(`cargo metadata did not expose ${name}`);
      }
      if (version !== undefined && cargoPackage.version !== version) {
        fail(`${name} metadata version is ${cargoPackage.version}, expected ${version}`);
      }
      const isPublishable =
        cargoPackage.publish === null ||
        (Array.isArray(cargoPackage.publish) && cargoPackage.publish.length > 0);
      if (publish === "public" && !isPublishable) {
        fail(`${name} must be publishable`);
      }
      if (publish === "private" && isPublishable) {
        fail(`${name} must set publish = false`);
      }
      if (!["any", "public", "private"].includes(publish)) {
        fail(`${name} has an invalid publish policy`);
      }
      if (!Array.isArray(cargoPackage.dependencies)) {
        fail(`${name} metadata dependencies are malformed`);
      }
      if (!Array.isArray(dependencies)) {
        fail(`${name} dependency policy must be an array`);
      }
      if (
        !Array.isArray(packageFiles) ||
        packageFiles.some((file) => typeof file !== "string" || file.length === 0)
      ) {
        fail(`${name} package file policy must be an array of non-empty strings`);
      }

      for (const dependencyPolicy of dependencies) {
        const {
          name: dependencyName,
          requirement,
          source = "any",
          defaultFeatures,
          optional,
          features,
          kind,
          target,
          rename,
          latestStable = false,
        } = dependencyPolicy ?? {};
        if (typeof dependencyName !== "string" || dependencyName.length === 0) {
          fail(`${name} dependency policy requires a name`);
        }
        if (
          !(
            latestStable === false ||
            latestStable === true ||
            latestStable === "caret" ||
            latestStable === "exact"
          )
        ) {
          fail(`${name} dependency ${dependencyName} latest stable policy is invalid`);
        }
        if (requirement !== undefined && latestStable !== false) {
          fail(
            `${name} dependency ${dependencyName} must configure either an exact requirement or latest stable policy`,
          );
        }
        const candidates = cargoPackage.dependencies.filter(
          (candidate) =>
            candidate.name === dependencyName &&
            (kind === undefined || candidate.kind === kind) &&
            (target === undefined || candidate.target === target) &&
            (rename === undefined || candidate.rename === rename),
        );
        if (candidates.length === 0) {
          fail(`${name} is missing ${dependencyName}`);
        }
        if (candidates.length > 1) {
          fail(
            `${name} dependency ${dependencyName} is ambiguous; specify kind, target, or rename`,
          );
        }
        const [dependency] = candidates;
        const expectedRequirement =
          latestStable === false
            ? requirement
            : expectedLatestCargoRequirement(
                dependencyName,
                latestStable === true ? "caret" : latestStable,
                latestStableVersions,
                enforcementStage,
              );
        if (expectedRequirement !== undefined && dependency.req !== expectedRequirement) {
          fail(
            `${name} dependency ${dependencyName} requirement is ${dependency.req}, expected ${expectedRequirement}`,
          );
        }
        if (
          source === "registry" &&
          (typeof dependency.source !== "string" ||
            !dependency.source.startsWith("registry+"))
        ) {
          fail(`${name} dependency ${dependencyName} must resolve from a registry`);
        }
        if (source === "path" && dependency.source !== null) {
          fail(`${name} dependency ${dependencyName} must resolve from a path`);
        }
        if (!["any", "registry", "path"].includes(source)) {
          fail(`${name} dependency ${dependencyName} has an invalid source policy`);
        }
        if (
          defaultFeatures !== undefined &&
          dependency.uses_default_features !== defaultFeatures
        ) {
          fail(
            `${name} dependency ${dependencyName} default-features policy does not match`,
          );
        }
        if (optional !== undefined && dependency.optional !== optional) {
          fail(`${name} dependency ${dependencyName} optional policy does not match`);
        }
        if (features !== undefined) {
          if (!Array.isArray(features) || features.some((feature) => typeof feature !== "string")) {
            fail(`${name} dependency ${dependencyName} features policy is invalid`);
          }
          const actualFeatures = new Set(dependency.features ?? []);
          for (const feature of features) {
            if (!actualFeatures.has(feature)) {
              fail(`${name} dependency ${dependencyName} is missing feature ${feature}`);
            }
          }
        }
      }

      if (packageFiles.length > 0) {
        assertPackageFiles(name, packageFiles);
      }
    }

    if (latestStableDependencyPolicy !== null) {
      const dependencyNames = new Set(latestStableDependencyPolicy.names);
      for (const cargoPackage of metadata.packages) {
        if (
          cargoPackage === null ||
          typeof cargoPackage !== "object" ||
          typeof cargoPackage.name !== "string" ||
          !Array.isArray(cargoPackage.dependencies)
        ) {
          continue;
        }
        for (const dependency of cargoPackage.dependencies) {
          if (
            dependency === null ||
            typeof dependency !== "object" ||
            typeof dependency.name !== "string" ||
            !dependencyNames.has(dependency.name)
          ) {
            continue;
          }
          if (
            typeof dependency.source !== "string" ||
            !dependency.source.startsWith("registry+")
          ) {
            fail(
              `${cargoPackage.name} dependency ${dependency.name} must use a registry source for latest stable enforcement`,
            );
          }
          const expectedRequirement = expectedLatestCargoRequirement(
            dependency.name,
            latestStableDependencyPolicy.requirement,
            latestStableVersions,
            enforcementStage,
          );
          if (dependency.req !== expectedRequirement) {
            fail(
              `${cargoPackage.name} dependency ${dependency.name} requirement is ${dependency.req}, expected latest stable ${expectedRequirement}`,
            );
          }
        }
      }
    }

    return packagesByName;
  };

  const readCargoMetadata = (args) => {
    const result = run("cargo", args, { capture: true, maxBuffer: MAX_CARGO_METADATA_BYTES });
    try {
      return JSON.parse(result.stdout);
    } catch {
      fail("cargo metadata returned malformed JSON");
    }
  };

  const assertCargoMetadataPolicy = (policy) => {
    const metadata = readCargoMetadata(policy?.metadataArgs ?? [
      "metadata",
      "--format-version",
      "1",
      "--no-deps",
      "--locked",
    ]);
    return assertCargoMetadataDocument(metadata, policy);
  };

  const assertCargoWorkspacePolicy = (policy = {}) => {
    const {
      requireWorkspaceLints = true,
      requirePublishInclude = true,
      validatePublishablePathDependencies = true,
    } = policy;
    const metadata = readCargoMetadata(["metadata", "--format-version", "1", "--no-deps", "--locked"]);
    if (
      !Array.isArray(metadata?.packages) ||
      !Array.isArray(metadata?.workspace_members)
    ) {
      fail("cargo workspace metadata is malformed");
    }

    const workspaceIds = new Set(metadata.workspace_members);
    const workspacePackages = metadata.packages.filter((cargoPackage) =>
      workspaceIds.has(cargoPackage.id),
    );
    const publishableByName = new Map();
    for (const cargoPackage of workspacePackages) {
      const manifestPath = relative(root, cargoPackage.manifest_path).replaceAll("\\", "/");
      const manifest = readText(manifestPath);
      if (
        requireWorkspaceLints &&
        !/\[lints\]\s+workspace\s*=\s*true\b/u.test(manifest)
      ) {
        fail(`${manifestPath} must inherit workspace lints`);
      }
      const publishable =
        cargoPackage.publish === null ||
        (Array.isArray(cargoPackage.publish) && cargoPackage.publish.length > 0);
      if (publishable) {
        publishableByName.set(cargoPackage.name, cargoPackage);
        if (
          requirePublishInclude &&
          !/^include\s*=\s*\[/mu.test(manifest)
        ) {
          fail(`${manifestPath} publishable package must use an include allowlist`);
        }
      }
    }

    if (validatePublishablePathDependencies) {
      for (const cargoPackage of publishableByName.values()) {
        for (const dependency of cargoPackage.dependencies ?? []) {
          if (dependency.source !== null || typeof dependency.path !== "string") {
            continue;
          }
          const dependencyName = dependency.name;
          const target = publishableByName.get(dependencyName);
          if (target === undefined) {
            continue;
          }
          if (!caretIncludes(dependency.req, target.version)) {
            fail(
              `${cargoPackage.name} publishable path dependency ${dependencyName} ${dependency.req} does not match ${target.version}`,
            );
          }
        }
      }
    }
  };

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

  const { assertRepositoryShapePolicy } = createRepositoryShapePolicy({
    root,
    fail,
    requireTrackedFiles,
    loadTrackedFiles,
    loadUntrackedFiles,
    requireTracked,
    resolveRepositoryPath,
    assertRegularFile,
    assertRepositoryDirectory,
    assertPathsAbsent,
    readText,
    readJson,
    readCargoMetadata,
    assertContains,
    pathIsInside,
  });

  const {
    assertRustSourcePolicy,
    assertTypeScriptSourcePolicy,
    assertSwiftSourcePolicy,
    assertKotlinSourcePolicy,
  } = createSourcePolicies({
    root,
    fail,
    reportPolicy,
    requireTrackedFiles,
    requireTracked,
    resolveRepositoryPath,
    assertRegularFile,
    assertRepositoryDirectory,
    readText,
    readJson,
    fingerprintFile,
    listFiles,
    loadTrackedFiles,
    loadUntrackedFiles,
    assertContains,
    assertTextPolicy,
    run,
    snapshotDirectory,
    pathIsInside,
  });

  const workflows = createWorkflowPolicies({
    root,
    fail,
    coreModuleUrl: import.meta.url,
    releaseReadinessVersion: RELEASE_READINESS_VERSION,
    reportPolicy,
    requireTracked,
    resolveRepositoryPath,
    assertRegularFile,
    assertRepositoryDirectory,
    assertPathsAbsent,
    readText,
    listFiles,
    loadTrackedFiles,
    assertContains,
    assertNotContains,
    readCargoMetadata,
    assertNoUpstreamBuffaDependencies,
    isUpstreamBuffaPackage,
  });
  const {
    assertWorkflowToolVersion,
    assertNodeWorkflowJobsPinNode,
    normalizeWorkflowRunCommand,
    stripWorkflowInlineComment,
    unquoteWorkflowScalar,
    parseWorkflowInlineSequence,
    parseWorkflowBlockSequence,
    normalizeWorkflowCoveragePath,
    assertWorkflowChangePathCovered,
    extractWorkflowSteps,
    readPublicWorkflow,
    readWorkflowStepInputs,
    assertWorkflowPermissionsPolicy,
    assertWorkflowRunStep,
    assertWorkflowUsesStep,
    assertWorkflowUsesStepPinnedTo,
    assertRequiredVerificationStep,
    assertPublicPolicyWorkflow,
    assertFuzzLockfileWorkflow,
    assertRustReleasePolicy,
    trackedKaniHarnesses,
    assertFormalVerificationWorkflow,
    assertWorkflowJobs,
    assertWorkflowPrivacyWiring,
    assertWorkflowPolicy,
    assertWorkflowActionsPinned,
    assertCargoFuzzWorkflowPolicy,
  } = workflows;

  const {
    validateGeneratedArtifactsPolicy,
    assertGeneratedArtifactsFresh,
    assertGeneratedProtoHardeningPolicy,
    assertReallyMeProtobufReleasePolicy,
    assertProtobufFirstPolicy,
    stripProtoLineComments,
    extractProtoBlocks,
    assertProtoContract,
    assertReallyMeOperationBoundaryContract,
    assertGranularProviderBoundary,
  } = createProtobufPolicies({
    root,
    fail,
    requireTrackedFiles,
    requireTracked,
    resolveRepositoryPath,
    assertRegularFile,
    assertRepositoryDirectory,
    assertPathsAbsent,
    readText,
    loadTrackedFiles,
    assertContains,
    assertNotContains,
    run,
    runCommands,
    snapshotDirectory,
    assertSnapshotsEqual,
    snapshotRepositoryFilesOutside,
    assertRepositorySnapshotsEqual,
    pathIsInside,
    readCargoMetadata,
    assertCargoMetadataDocument,
    assertNoUpstreamBuffaDependencies,
    stripWorkflowInlineComment,
    unquoteWorkflowScalar,
    parseWorkflowInlineSequence,
    parseWorkflowBlockSequence,
    normalizeWorkflowCoveragePath,
    assertWorkflowChangePathCovered,
    assertWorkflowUsesStep,
    assertWorkflowUsesStepPinnedTo,
    assertWorkflowRunStep,
    assertWorkflowToolVersion,
    extractWorkflowSteps,
    assertRequiredVerificationStep,
  });

  const v10Policies = createV10Policies({
    root,
    fail,
    releaseReadinessVersion: RELEASE_READINESS_VERSION,
    assertRegularFile,
    readText,
    readJson,
    loadTrackedFiles,
    readCargoMetadata,
  });
  const {
    diagnosticCollector,
    assertGeneratedProvenancePolicy,
    assertSemanticContractPolicy,
    assertNativePrimitiveMappingsPolicy,
    assertArchitectureCapabilitiesPolicy,
    assertArchitectureGraphPolicy,
    assertCapabilityOwnershipPolicy,
    assertPanicSafetyPolicy,
    assertResourceGuaranteesPolicy,
    assertVerificationEvidencePolicy,
    assertDependencyResolutionPolicy,
    assertPublishedPackagePolicy,
    assertSelfCompliancePolicy,
    buildEcosystemDifferentialReport,
  } = v10Policies;

  const assertReallyMeVendoredCorePolicy = (policy = {}) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("vendored core policy must be an object");
    }
    if (Object.prototype.hasOwnProperty.call(policy, "contractVersion")) {
      fail("numeric release-readiness contractVersion is not supported");
    }
    const {
      scriptPath = "scripts/check_release_readiness.mjs",
      corePath = "scripts/release-readiness/core.mjs",
      version = RELEASE_READINESS_VERSION,
    } = policy;

    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version)) {
      fail("release-readiness version must be an exact semantic version");
    }

    requireTracked(scriptPath);
    requireTracked(corePath);
    const coreText = readText(corePath);
    const coreDir = posix.dirname(corePath);
    const importedSources = [...coreText.matchAll(
      /^\s*import\s+[\s\S]*?\s+from\s+["'](\.\/scripts\/core-[a-z0-9-]+\.mjs)["'];/gmu,
    )].map((match) => {
      const target = posix.join(coreDir, match[1]);
      requireTracked(target);
      return readText(target);
    });
    const executableCore = scrubJavaScriptCommentsAndStrings(
      [coreText, ...importedSources].join("\n"),
    );
    const requireCoreDeclaration = (name) => {
      const declaration = new RegExp(
        `\\b(?:const|function)\\s+${escapeRegExpLiteral(name)}\\b`,
        "u",
      );
      if (!declaration.test(executableCore)) {
        fail(`${corePath} must define ${name}`);
      }
    };
    const requireCoreExport = (name) => {
      const exportPattern = new RegExp(`\\b${escapeRegExpLiteral(name)}\\s*,`, "u");
      if (!exportPattern.test(executableCore)) {
        fail(`${corePath} must export ${name}`);
      }
    };

    assertContains(corePath, `RELEASE_READINESS_VERSION = "${version}"`);
    for (const name of [
      "assertGeneratedArtifactsFresh",
      "assertGeneratedProtoHardeningPolicy",
      "assertReallyMeProtobufReleasePolicy",
      "assertReallyMeVendoredCorePolicy",
      "assertReallyMeRustProtoRepositoryPolicy",
      "assertCargoMetadataPolicy",
      "assertCargoWorkspacePolicy",
      "assertRepositoryShapePolicy",
      "assertRustSourcePolicy",
      "assertTypeScriptSourcePolicy",
      "assertSwiftSourcePolicy",
      "assertKotlinSourcePolicy",
      "assertTextPolicy",
      "assertSpdxHeaders",
      "assertWorkflowActionsPinned",
      "assertWorkflowPolicy",
      "runCommands",
      "assertProtoContract",
      "assertReallyMeOperationBoundaryContract",
      "assertWorkflowRunStep",
      "assertWorkflowUsesStep",
    ]) {
      requireCoreDeclaration(name);
      requireCoreExport(name);
    }
    for (const identifier of [
      "scalarFieldClassifications",
      "scalarSchemaKeys",
    ]) {
      if (!new RegExp(`\\b${escapeRegExpLiteral(identifier)}\\b`, "u").test(executableCore)) {
        fail(`${corePath} must enforce ${identifier}`);
      }
    }
  };

  const assertReallyMeReleasePackagePolicy = (policy = {}) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("release package policy must be an object");
    }
    const {
      scriptPath = "scripts/check_release_readiness.mjs",
      version = RELEASE_READINESS_VERSION,
    } = policy;
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version)) {
      fail("release-readiness version must be an exact semantic version");
    }
    if (process.env.RELEASE_READINESS_ENFORCED_VERSION !== version) {
      fail(`release-readiness runner must enforce version ${version}`);
    }
    requireTracked(scriptPath);
    assertContains(scriptPath, "RELEASE_READINESS_CORE_URL");
  };

  const assertReallyMeRustProtoRepositoryPolicy = (policy) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("ReallyMe Rust protobuf repository policy must be an object");
    }
    const {
      generatedFreshnessMode,
      releasePackage,
      vendoredCore,
      workflowActions = {},
      nodeWorkflows = {},
      cargoFuzz,
      cargoWorkspace = {},
      rustRelease,
      repositoryShape,
      rustSource,
      typescriptSource,
      swiftSource,
      kotlinSource,
      spdx = {},
      protobufBoundary,
      granularProviderBoundary,
      protobufRelease,
      cargoMetadata,
      text,
      workflows = [],
      retiredPaths = [],
      generatedProvenance,
      semanticContract,
      nativePrimitiveMappings,
      architectureCapabilities,
      architectureGraph,
      capabilityOwnership,
      panicSafety,
      resourceGuarantees,
      verificationEvidence,
      dependencyResolution,
      publishedPackages,
    } = policy;
    if (typeof generatedFreshnessMode !== "boolean") {
      fail("ReallyMe Rust protobuf repository policy requires generatedFreshnessMode");
    }
    if (releasePackage !== undefined && vendoredCore !== undefined) {
      fail("ReallyMe Rust protobuf repository policy must select one release-readiness source");
    }
    const selectedVendoredCore =
      releasePackage === undefined && vendoredCore === undefined ? {} : vendoredCore;
    for (const [name, value] of [
      ["releasePackage", releasePackage],
      ["vendoredCore", selectedVendoredCore],
      ["workflowActions", workflowActions],
      ["nodeWorkflows", nodeWorkflows],
      ["cargoFuzz", cargoFuzz],
      ["cargoWorkspace", cargoWorkspace],
      ["rustRelease", rustRelease],
      ["spdx", spdx],
      ["protobufBoundary", protobufBoundary],
      ["protobufRelease", protobufRelease],
    ]) {
      if (
        value !== undefined &&
        (value === null || typeof value !== "object" || Array.isArray(value))
      ) {
        fail(`ReallyMe Rust protobuf repository policy ${name} must be an object`);
      }
    }
    if (
      rustSource !== undefined &&
      (rustSource === null || typeof rustSource !== "object" || Array.isArray(rustSource))
    ) {
      fail("ReallyMe Rust protobuf repository policy rustSource must be an object");
    }
    if (
      repositoryShape !== undefined &&
      (repositoryShape === null ||
        typeof repositoryShape !== "object" ||
        Array.isArray(repositoryShape))
    ) {
      fail("ReallyMe Rust protobuf repository policy repositoryShape must be an object");
    }
    for (const [name, value] of [
      ["typescriptSource", typescriptSource],
      ["swiftSource", swiftSource],
      ["kotlinSource", kotlinSource],
    ]) {
      if (
        value !== undefined &&
        (value === null || typeof value !== "object" || Array.isArray(value))
      ) {
        fail(`ReallyMe Rust protobuf repository policy ${name} must be an object`);
      }
    }
    if (
      cargoMetadata !== undefined &&
      (cargoMetadata === null ||
        typeof cargoMetadata !== "object" ||
        Array.isArray(cargoMetadata))
    ) {
      fail("ReallyMe Rust protobuf repository policy cargoMetadata must be an object");
    }
    if (
      granularProviderBoundary !== undefined &&
      (granularProviderBoundary === null ||
        typeof granularProviderBoundary !== "object" ||
        Array.isArray(granularProviderBoundary))
    ) {
      fail("ReallyMe Rust protobuf repository policy granularProviderBoundary must be an object");
    }
    if (
      text !== undefined &&
      (text === null || typeof text !== "object" || Array.isArray(text))
    ) {
      fail("ReallyMe Rust protobuf repository policy text must be an object");
    }
    if (
      !Array.isArray(workflows) ||
      workflows.some(
        (workflow) =>
          workflow === null ||
          typeof workflow !== "object" ||
          Array.isArray(workflow),
      )
    ) {
      fail("ReallyMe Rust protobuf repository workflows must be an array of objects");
    }
    if (
      Object.prototype.hasOwnProperty.call(
        protobufRelease,
        "generatedFreshnessMode",
      )
    ) {
      fail(
        "generatedFreshnessMode must be configured once at the repository-policy level",
      );
    }

    if (releasePackage !== undefined) {
      assertReallyMeReleasePackagePolicy(releasePackage);
    } else {
      assertReallyMeVendoredCorePolicy(selectedVendoredCore);
    }
    assertWorkflowActionsPinned(workflowActions);
    assertNodeWorkflowJobsPinNode(nodeWorkflows);
    assertCargoFuzzWorkflowPolicy(cargoFuzz);
    assertCargoWorkspacePolicy(cargoWorkspace);
    if (rustRelease !== undefined) {
      assertRustReleasePolicy(rustRelease, (releasePackage ?? selectedVendoredCore)?.scriptPath);
    }
    if (repositoryShape !== undefined) {
      assertRepositoryShapePolicy(repositoryShape);
    }
    if (rustSource !== undefined) {
      assertRustSourcePolicy(rustSource);
    }
    if (typescriptSource !== undefined) {
      assertTypeScriptSourcePolicy(typescriptSource);
    }
    if (swiftSource !== undefined) {
      assertSwiftSourcePolicy(swiftSource);
    }
    if (kotlinSource !== undefined) {
      assertKotlinSourcePolicy(kotlinSource);
    }
    assertSpdxHeaders(spdx);
    assertReallyMeOperationBoundaryContract(protobufBoundary);
    if (granularProviderBoundary !== undefined) {
      assertGranularProviderBoundary(granularProviderBoundary);
    }
    assertPathsAbsent(retiredPaths);
    assertReallyMeProtobufReleasePolicy({
      ...protobufRelease,
      protoCargo: protobufBoundary.protoCargo,
      bufGen: protobufBoundary.bufGen,
      generatedFreshnessMode,
    });
    if (cargoMetadata !== undefined) {
      assertCargoMetadataPolicy(cargoMetadata);
    }
    if (text !== undefined) {
      assertTextPolicy(text);
    }
    for (const workflow of workflows) {
      assertWorkflowPolicy(workflow);
    }
    if (generatedProvenance !== undefined) assertGeneratedProvenancePolicy(generatedProvenance);
    if (semanticContract !== undefined) assertSemanticContractPolicy(semanticContract);
    if (nativePrimitiveMappings !== undefined) assertNativePrimitiveMappingsPolicy(nativePrimitiveMappings);
    if (architectureCapabilities !== undefined) assertArchitectureCapabilitiesPolicy(architectureCapabilities);
    if (architectureGraph !== undefined) assertArchitectureGraphPolicy(architectureGraph);
    if (capabilityOwnership !== undefined) assertCapabilityOwnershipPolicy(capabilityOwnership);
    if (panicSafety !== undefined) assertPanicSafetyPolicy(panicSafety);
    if (resourceGuarantees !== undefined) assertResourceGuaranteesPolicy(resourceGuarantees);
    if (verificationEvidence !== undefined) assertVerificationEvidencePolicy(verificationEvidence);
    if (dependencyResolution !== undefined) assertDependencyResolutionPolicy(dependencyResolution);
    if (publishedPackages !== undefined) assertPublishedPackagePolicy(publishedPackages);
  };
  return {
    root,
    fail,
    diagnosticCollector,
    readText,
    readJson,
    listFiles,
    requireTracked,
    assertPathsAbsent,
    loadTrackedFiles,
    assertContains,
    assertNotContains,
    assertMinOccurrences,
    assertTextPolicy,
    requireMatch,
    assertNotMatches,
    assertLockPackageVersion,
    run,
    runCommands,
    runNodeCheck,
    packageList,
    assertPackageFiles,
    assertCargoMetadataDocument,
    assertCargoMetadataPolicy,
    assertCargoWorkspacePolicy,
    assertRustReleasePolicy,
    assertRepositoryShapePolicy,
    assertRustSourcePolicy,
    assertTypeScriptSourcePolicy,
    assertSwiftSourcePolicy,
    assertKotlinSourcePolicy,
    snapshotDirectory,
    assertSnapshotsEqual,
    validateGeneratedArtifactsPolicy,
    assertGeneratedArtifactsFresh,
    assertGeneratedProtoHardeningPolicy,
    assertReallyMeProtobufReleasePolicy,
    assertReallyMeReleasePackagePolicy,
    assertReallyMeVendoredCorePolicy,
    assertNodeWorkflowJobsPinNode,
    assertWorkflowActionsPinned,
    assertWorkflowPermissionsPolicy,
    assertCargoFuzzWorkflowPolicy,
    assertReallyMeRustProtoRepositoryPolicy,
    normalizeWorkflowRunCommand,
    extractWorkflowSteps,
    readPublicWorkflow,
    readWorkflowStepInputs,
    assertPublicPolicyWorkflow,
    assertFuzzLockfileWorkflow,
    assertWorkflowRunStep,
    assertWorkflowUsesStep,
    assertWorkflowUsesStepPinnedTo,
    assertWorkflowPrivacyWiring,
    assertWorkflowPolicy,
    assertFormalVerificationWorkflow,
    trackedKaniHarnesses,
    assertProtobufFirstPolicy,
    stripProtoLineComments,
    extractProtoBlocks,
    assertProtoContract,
    assertReallyMeOperationBoundaryContract,
    assertGranularProviderBoundary,
    assertSpdxHeaders,
    assertGeneratedProvenancePolicy,
    assertSemanticContractPolicy,
    assertNativePrimitiveMappingsPolicy,
    assertArchitectureCapabilitiesPolicy,
    assertArchitectureGraphPolicy,
    assertCapabilityOwnershipPolicy,
    assertPanicSafetyPolicy,
    assertResourceGuaranteesPolicy,
    assertVerificationEvidencePolicy,
    assertDependencyResolutionPolicy,
    assertPublishedPackagePolicy,
    assertSelfCompliancePolicy,
    buildEcosystemDifferentialReport,
  };
}
