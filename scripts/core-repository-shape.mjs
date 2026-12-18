// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { relative } from "node:path";
import { assertValidIsoExpiry } from "./core-scrub.mjs";

export function createRepositoryShapePolicy({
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
}) {
  const assertRepositoryShapePolicy = (policy) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("repository shape policy must be an object");
    }
    const archetypes = {
      "foundational-library": {
        required: ["crates", "contracts", "docs", "scripts", ".github"],
        permitted: [
          "crates",
          "bindings",
          "gen",
          "packages",
          "contracts",
          "conformance",
          "vectors",
          "fuzz",
          "examples",
          "docs",
          "scripts",
          ".github",
          ".cargo",
        ],
      },
      "protocol-engine": {
        required: ["crates", "contracts", "conformance", "docs", "scripts", ".github"],
        permitted: [
          "crates",
          "bindings",
          "gen",
          "packages",
          "contracts",
          "conformance",
          "vectors",
          "fuzz",
          "examples",
          "docs",
          "scripts",
          ".github",
          ".cargo",
        ],
      },
      "developer-platform": {
        required: [
          "bindings",
          "gen",
          "packages",
          "examples",
          "contracts",
          "conformance",
          "docs",
          "scripts",
          ".github",
        ],
        permitted: [
          "crates",
          "bindings",
          "gen",
          "packages",
          "contracts",
          "conformance",
          "vectors",
          "fuzz",
          "examples",
          "docs",
          "scripts",
          ".github",
          ".cargo",
          ".changeset",
          "gradle",
        ],
      },
      "application": {
        required: ["contracts", "conformance", "docs", "scripts", ".github"],
        requiredAny: [["app", "crates"]],
        permitted: [
          "app",
          "crates",
          "contracts",
          "conformance",
          "vectors",
          "fuzz",
          "examples",
          "docs",
          "scripts",
          ".github",
          ".cargo",
          "config",
          "migrations",
          "resources",
        ],
      },
      "application-collection": {
        required: ["apps", "conformance", "docs", "scripts", ".github"],
        permitted: [
          "apps",
          "crates",
          "contracts",
          "conformance",
          "vectors",
          "fuzz",
          "examples",
          "docs",
          "scripts",
          ".github",
          ".cargo",
        ],
      },
      "product-workspace": {
        required: ["apps", "crates", "conformance", "docs", "scripts", ".github"],
        permitted: [
          "apps",
          "crates",
          "bindings",
          "gen",
          "packages",
          "contracts",
          "conformance",
          "vectors",
          "fuzz",
          "examples",
          "docs",
          "scripts",
          ".github",
          ".cargo",
          "deploy",
        ],
      },
      "hosted-service": {
        required: [
          "services",
          "deploy",
          "operations",
          "conformance",
          "docs",
          "scripts",
          ".github",
        ],
        permitted: [
          "crates",
          "contracts",
          "conformance",
          "vectors",
          "fuzz",
          "examples",
          "docs",
          "scripts",
          ".github",
          ".cargo",
          "services",
          "deploy",
          "migrations",
          "operations",
          "config",
          "docker",
        ],
      },
      "platform-workspace": {
        required: [
          "crates",
          "kits",
          "apps",
          "servers",
          "workers",
          "conformance",
          "docs",
          "scripts",
          ".github",
        ],
        permitted: [
          "crates",
          "kits",
          "apps",
          "servers",
          "workers",
          "conformance",
          "docs",
          "scripts",
          ".github",
        ],
      },
      "runtime-composition": {
        required: [
          "crates",
          "configs",
          "deploy",
          "contracts",
          "conformance",
          "docs",
          "scripts",
          ".github",
        ],
        permitted: [
          "crates",
          "configs",
          "deploy",
          "contracts",
          "conformance",
          "vectors",
          "fuzz",
          "examples",
          "docs",
          "scripts",
          ".github",
          ".cargo",
          "docker",
        ],
      },
      "infrastructure": {
        required: [
          "deployments",
          "operations",
          "docs",
          "scripts",
          ".github",
        ],
        permitted: [
          "topology",
          "provisioning",
          "configuration",
          "deployments",
          "networking",
          "observability",
          "operations",
          "crates",
          "tools",
          "contracts",
          "conformance",
          "vectors",
          "examples",
          "docs",
          "scripts",
          ".github",
          ".cargo",
        ],
      },
      "conformance-suite": {
        required: [
          "upstream",
          "plans",
          "adapters",
          "schemas",
          "tests",
          "results",
          "evidence",
          "docs",
          "scripts",
          ".github",
        ],
        permitted: [
          "contracts",
          "vectors",
          "examples",
          "docs",
          "scripts",
          ".github",
          "upstream",
          "plans",
          "adapters",
          "schemas",
          "tests",
          "results",
          "evidence",
        ],
      },
      "taxonomy": {
        required: [
          "taxonomy",
          "schema",
          "views",
          "consumers",
          "conformance",
          "tests",
          "docs",
          "scripts",
          ".github",
        ],
        permitted: [
          "taxonomy",
          "schema",
          "views",
          "consumers",
          "conformance",
          "tests",
          "docs",
          "scripts",
          ".github",
        ],
      },
      "documentation-site": {
        required: ["content", "contracts", "tests", "scripts", ".github"],
        permitted: [
          "content",
          "components",
          "snippets",
          "contracts",
          "conformance",
          "examples",
          "localization",
          "assets",
          "docs",
          "tests",
          "scripts",
          ".github",
        ],
      },
      "tooling": {
        required: ["test", "docs", "scripts", ".github"],
        permitted: [
          "contracts",
          "conformance",
          "vectors",
          "examples",
          "docs",
          "scripts",
          ".github",
          "templates",
          "test",
          "fixtures",
        ],
      },
    };
    const {
      archetype,
      requiredLanes = [],
      optionalLanes = [],
      exceptions = [],
      crates = [],
      subLanes = {},
      forbiddenPaths = [],
      requireReleaseReadiness = archetype !== "tooling",
    } = policy;
    const archetypePolicy = archetypes[archetype];
    if (archetypePolicy === undefined) {
      fail(`repository shape archetype ${String(archetype)} is not approved`);
    }
    for (const [name, values] of [
      ["requiredLanes", requiredLanes],
      ["optionalLanes", optionalLanes],
      ["forbiddenPaths", forbiddenPaths],
    ]) {
      if (
        !Array.isArray(values) ||
        values.some((value) => typeof value !== "string" || value.length === 0)
      ) {
        fail(`repository shape ${name} must be an array of non-empty strings`);
      }
      if (new Set(values).size !== values.length) {
        fail(`repository shape ${name} must not contain duplicates`);
      }
    }
    if (typeof requireReleaseReadiness !== "boolean") {
      fail("repository shape requireReleaseReadiness must be a boolean");
    }
    if (!requireReleaseReadiness && archetype !== "tooling") {
      fail("repository shape permits disabling release readiness only for tooling");
    }
    const requiredLaneSet = new Set(requiredLanes);
    const optionalLaneSet = new Set(optionalLanes);
    for (const lane of requiredLaneSet) {
      if (optionalLaneSet.has(lane)) {
        fail(`repository shape lane ${lane} cannot be both required and optional`);
      }
    }
    const permittedLaneSet = new Set(archetypePolicy.permitted);
    for (const lane of [...requiredLaneSet, ...optionalLaneSet]) {
      if (!permittedLaneSet.has(lane)) {
        fail(`repository shape archetype ${archetype} does not permit lane ${lane}`);
      }
    }
    for (const lane of archetypePolicy.required) {
      if (!requiredLaneSet.has(lane)) {
        fail(`repository shape archetype ${archetype} requires lane ${lane}`);
      }
    }
    for (const alternatives of archetypePolicy.requiredAny ?? []) {
      if (!alternatives.some((lane) => requiredLaneSet.has(lane))) {
        fail(
          `repository shape archetype ${archetype} requires at least one implementation lane from ${alternatives.join(
            ", ",
          )}`,
        );
      }
    }

    if (!Array.isArray(exceptions)) {
      fail("repository shape exceptions must be an array");
    }
    const exceptionReasons = new Set([
      "build-tool",
      "deployment",
      "generated",
      "organization-specific",
      "third-party",
      "vendored",
    ]);
    const exceptionPaths = new Set();
    for (const [index, entry] of exceptions.entries()) {
      if (
        entry === null ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        typeof entry.path !== "string" ||
        !/^[.]?[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(entry.path) ||
        typeof entry.reason !== "string" ||
        !exceptionReasons.has(entry.reason)
      ) {
        fail(`repository shape exceptions[${index}] must define a root lane and typed reason`);
      }
      if (exceptionPaths.has(entry.path)) {
        fail(`repository shape exception ${entry.path} is duplicated`);
      }
      if (permittedLaneSet.has(entry.path)) {
        fail(`repository shape exception ${entry.path} is unnecessary for this archetype`);
      }
      if (entry.expires !== undefined) {
        assertValidIsoExpiry(fail, entry.expires, `repository shape exception ${entry.path}`);
      }
      exceptionPaths.add(entry.path);
    }

    const repositoryFiles = new Set(loadTrackedFiles());
    if (!requireTrackedFiles) {
      for (const path of loadUntrackedFiles()) {
        repositoryFiles.add(path);
      }
    }
    const governedFiles = [...repositoryFiles].map((path) => path.replaceAll("\\", "/"));
    const observedRootLanes = new Set(
      governedFiles
        .filter((path) => path.includes("/"))
        .map((path) => path.slice(0, path.indexOf("/"))),
    );
    const archetypesWithRootTests = new Set([
      "conformance-suite",
      "taxonomy",
      "documentation-site",
    ]);
    const forbiddenRootLanes = new Set([
      "src",
      "proto",
      "protos",
      "generated",
      ...(archetypesWithRootTests.has(archetype) ? [] : ["tests"]),
    ]);
    for (const lane of observedRootLanes) {
      if (forbiddenRootLanes.has(lane)) {
        fail(`repository shape forbids root lane ${lane}`);
      }
      if (
        !requiredLaneSet.has(lane) &&
        !optionalLaneSet.has(lane) &&
        !exceptionPaths.has(lane)
      ) {
        fail(`repository shape has undeclared root lane ${lane}`);
      }
    }
    for (const lane of requiredLaneSet) {
      if (!observedRootLanes.has(lane)) {
        fail(`repository shape required lane ${lane} has no tracked files`);
      }
    }
    if (archetype === "foundational-library") {
      const contractPath = "contracts/README.md";
      requireTracked(contractPath);
      if (readText(contractPath).trim().length === 0) {
        fail(`${contractPath} must document the library's consumer contract`);
      }
    }
    for (const path of exceptionPaths) {
      if (!observedRootLanes.has(path)) {
        fail(`repository shape exception ${path} does not match a tracked root lane`);
      }
    }
    assertPathsAbsent([...forbiddenRootLanes, ...forbiddenPaths]);
    if (governedFiles.some((path) => pathIsInside(path, "conformance/vectors"))) {
      fail("repository shape requires reusable vectors at root vectors/, not conformance/vectors/");
    }

    if (subLanes === null || typeof subLanes !== "object" || Array.isArray(subLanes)) {
      fail("repository shape subLanes must be an object");
    }
    const subLaneParents = new Set([
      "bindings",
      "gen",
      "packages",
      ...(archetype === "hosted-service" ? ["services"] : []),
      ...(archetype === "taxonomy" ? ["views"] : []),
      ...(archetype === "documentation-site" ? ["content"] : []),
      ...(archetype === "product-workspace" ? ["apps"] : []),
      ...(archetype === "platform-workspace"
        ? ["apps", "kits", "servers", "workers"]
        : archetype === "application-collection"
          ? ["apps"]
        : []),
    ]);
    for (const [parent, children] of Object.entries(subLanes)) {
      if (!subLaneParents.has(parent)) {
        fail(`repository shape does not support sublane declarations for ${parent}`);
      }
      if (
        !Array.isArray(children) ||
        children.length === 0 ||
        children.some(
          (child) =>
            typeof child !== "string" ||
            !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(child),
        ) ||
        new Set(children).size !== children.length
      ) {
        fail(`repository shape ${parent} sublanes must be a non-empty array of unique names`);
      }
      if (
        parent === "apps" &&
        (archetype === "application-collection" || archetype === "product-workspace") &&
        children.length < 2
      ) {
        fail(`repository shape ${archetype} requires at least two application sublanes`);
      }
      if (!observedRootLanes.has(parent)) {
        fail(`repository shape ${parent} sublanes are configured for an absent lane`);
      }
      const observedChildren = new Set(
        governedFiles
          .filter((path) => path.startsWith(`${parent}/`) && path.slice(parent.length + 1).includes("/"))
          .map((path) => path.slice(parent.length + 1).split("/", 1)[0]),
      );
      for (const child of observedChildren) {
        if (!children.includes(child)) {
          fail(`repository shape has undeclared ${parent} sublane ${child}`);
        }
      }
      for (const child of children) {
        if (!observedChildren.has(child)) {
          fail(`repository shape ${parent} sublane ${child} has no tracked files`);
        }
      }
    }
    for (const parent of subLaneParents) {
      if (observedRootLanes.has(parent) && !Object.hasOwn(subLanes, parent)) {
        fail(`repository shape lane ${parent} requires explicit sublane declarations`);
      }
    }

    if (!Array.isArray(crates)) {
      fail("repository shape crates must be an array");
    }
    const crateRoles = new Set([
      "adapter",
      "domain",
      "facade",
      "proto",
      "proto-codec",
      "provider",
      "runtime",
      "storage",
      "support",
      "test-support",
      "transport",
    ]);
    const declaredCrates = new Map();
    for (const [index, entry] of crates.entries()) {
      if (
        entry === null ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        typeof entry.path !== "string" ||
        !/^crates\/[A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)*$/u.test(
          entry.path,
        ) ||
        typeof entry.role !== "string" ||
        !crateRoles.has(entry.role)
      ) {
        fail(`repository shape crates[${index}] must define a crates/ path and approved role`);
      }
      resolveRepositoryPath(entry.path, `repository shape crate ${entry.path}`);
      if (declaredCrates.has(entry.path)) {
        fail(`repository shape crate ${entry.path} is duplicated`);
      }
      requireTracked(`${entry.path}/Cargo.toml`);
      declaredCrates.set(entry.path, entry.role);
    }
    const observedCrates = governedFiles
      .filter((path) => path.startsWith("crates/") && path.endsWith("/Cargo.toml"))
      .map((path) => path.slice(0, -"/Cargo.toml".length));
    for (const path of observedCrates) {
      if (path.startsWith("crates/proto-") && path !== "crates/proto-codec") {
        fail(
          `repository shape forbids compatibility proto package ${path}; generated protobuf modules belong in crates/proto`,
        );
      }
    }
    for (const path of observedCrates) {
      if (!declaredCrates.has(path)) {
        fail(`repository shape Cargo crate ${path} is undeclared`);
      }
    }
    if (observedRootLanes.has("crates")) {
      requireTracked("Cargo.toml");
      const rootCargo = readText("Cargo.toml");
      if (!/^\[workspace\][ \t]*$/mu.test(rootCargo)) {
        fail("repository shape with crates/ requires a root Cargo workspace");
      }
      if (/^\[package\][ \t]*$/mu.test(rootCargo)) {
        fail("repository shape root Cargo.toml must not define a root package");
      }
      if (declaredCrates.size === 0) {
        fail("repository shape crates/ lane requires declared Cargo crates");
      }
    } else if (crates.length !== 0) {
      fail("repository shape declares Cargo crates without a crates/ lane");
    }
    const protoCrates = [...declaredCrates].filter(([, role]) => role === "proto");
    const protoCodecCrates = [...declaredCrates].filter(([, role]) => role === "proto-codec");
    const facadeCrates = [...declaredCrates].filter(([, role]) => role === "facade");
    if (facadeCrates.length > 1) {
      fail("repository shape permits at most one facade crate");
    }
    if (
      facadeCrates.length === 1 &&
      !governedFiles.some(
        (path) =>
          path.endsWith("/Cargo.toml") && path !== `${facadeCrates[0][0]}/Cargo.toml`,
      )
    ) {
      fail("repository shape facade crate requires at least one internal package");
    }
    if (protoCrates.length > 1 || protoCodecCrates.length > 1) {
      fail("repository shape permits at most one proto and one proto-codec crate");
    }
    if (protoCrates.length === 1 && protoCrates[0][0] !== "crates/proto") {
      fail("repository shape canonical proto crate must be crates/proto");
    }
    if (protoCodecCrates.length === 1 && protoCodecCrates[0][0] !== "crates/proto-codec") {
      fail("repository shape proto-codec crate must be crates/proto-codec");
    }
    if (protoCodecCrates.length === 1 && protoCrates.length === 0) {
      fail("repository shape proto-codec requires a canonical proto crate");
    }
    const protoFiles = governedFiles.filter((path) => path.endsWith(".proto"));
    const appProtoPattern =
      /^apps\/[A-Za-z0-9][A-Za-z0-9_.-]*\/contract\/proto\/.+[.]proto$/u;
    const standaloneAppProtoPattern = /^app\/contract\/proto\/.+[.]proto$/u;
    const isCanonicalProto = (path) => pathIsInside(path, "crates/proto");
    const isApplicationProto = (path) => appProtoPattern.test(path);
    const isStandaloneApplicationProto = (path) =>
      standaloneAppProtoPattern.test(path);

    if (archetype === "platform-workspace") {
      if (protoCrates.length !== 0 || protoCodecCrates.length !== 0) {
        fail(
          "repository shape platform-workspace keeps protobuf ownership in application contracts",
        );
      }
      if (protoFiles.some((path) => !isApplicationProto(path))) {
        fail(
          "repository shape platform-workspace requires protobuf schemas in apps/<app>/contract/proto",
        );
      }
    } else if (archetype === "application") {
      if (
        protoFiles.some((path) => isCanonicalProto(path)) &&
        protoCrates.length === 0
      ) {
        fail(
          "repository shape application found shared Rust protobuf schemas without a declared canonical proto crate",
        );
      }
      if (
        protoFiles.some(
          (path) =>
            !isCanonicalProto(path) && !isStandaloneApplicationProto(path),
        )
      ) {
        fail(
          "repository shape application requires Rust/shared protobuf schemas in crates/proto and app-owned schemas in app/contract/proto",
        );
      }
    } else if (archetype === "application-collection") {
      if (
        protoFiles.some((path) => isCanonicalProto(path)) &&
        protoCrates.length === 0
      ) {
        fail(
          "repository shape application-collection found shared protobuf schemas without a declared canonical proto crate",
        );
      }
      if (
        protoFiles.some(
          (path) => !isCanonicalProto(path) && !isApplicationProto(path),
        )
      ) {
        fail(
          "repository shape application-collection requires shared protobuf schemas in crates/proto and application-owned schemas in apps/<app>/contract/proto",
        );
      }
    } else {
      if (protoFiles.length !== 0 && protoCrates.length === 0) {
        fail("repository shape found protobuf schemas without a declared canonical proto crate");
      }
      if (
        protoCrates.length === 1 &&
        protoFiles.some((path) => !isCanonicalProto(path))
      ) {
        fail("repository shape requires every protobuf schema inside crates/proto");
      }
    }
    if (
      governedFiles.some(
        (path) =>
          path.startsWith("crates/proto/") &&
          path.endsWith("/Cargo.toml") &&
          path !== "crates/proto/Cargo.toml",
      )
    ) {
      fail("repository shape forbids nested Cargo packages inside crates/proto");
    }

    if (requireReleaseReadiness) {
      requireTracked("scripts/check_release_readiness.mjs");
    }
  };

  return { assertRepositoryShapePolicy };
}
