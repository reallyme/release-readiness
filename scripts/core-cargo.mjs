// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { resolveEnforcementStage, stageAllowsLiveRegistryLookup } from "./dependency-stages.mjs";
import { caretIncludes } from "./core-versions.mjs";
import { escapeRegExpLiteral } from "./core-scrub.mjs";
import { relative } from "node:path";

const MAX_CARGO_METADATA_BYTES = 16 * 1024 * 1024;
const DEFAULT_REALLYME_LATEST_STABLE_DEPENDENCIES = [
  "reallyme-crypto",
  "reallyme-codec",
  "reallyme-jose",
  "reallyme-cose",
];

export function createCargo({ fail, run, assertPackageFiles, root, readText }) {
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
    const activeStage = resolveEnforcementStage(stage);
    const overriddenVersion = latestStableVersions.get(crateName);
    if (overriddenVersion !== undefined) {
      return overriddenVersion;
    }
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
    const enforcementStage = resolveEnforcementStage(policy?.stage ?? null);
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

  return {
    readCargoMetadata,
    assertCargoMetadataDocument,
    assertCargoWorkspacePolicy,
    assertCargoMetadataPolicy,
  };
}
