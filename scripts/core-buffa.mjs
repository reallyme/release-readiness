// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { BUFFA_REQUIREMENT, buffaRuntimeMatches } from "./protobuf-buffa.mjs";

const REALLYME_BUFFA_RUNTIME = "reallyme-buffa";
const REALLYME_BUFFA_GENERATORS = [
  { package: "reallyme-protoc-gen-buffa", executable: "protoc-gen-reallyme-buffa" },
  {
    package: "reallyme-protoc-gen-buffa-packaging",
    executable: "protoc-gen-reallyme-buffa-packaging",
  },
];

export function createBuffa({
  requireTrackedFiles,
  requireTracked,
  assertRegularFile,
  readCargoMetadata,
  fail,
  assertNoUpstreamBuffaDependencies,
  assertCargoMetadataDocument,
  readText,
  stripWorkflowInlineComment,
  unquoteWorkflowScalar,
  parseWorkflowBlockSequence,
  parseWorkflowInlineSequence,
}) {
  const assertReallyMeBuffaRuntime = (protoCargo, version) => {
    if (requireTrackedFiles) {
      requireTracked(protoCargo);
    }
    const manifestPath = assertRegularFile(protoCargo);
    // Cargo interprets workspace inheritance, aliases, and dependency source
    // declarations. Reading metadata avoids matching unused or commented TOML.
    const metadata = readCargoMetadata([
      "metadata", "--format-version", "1", "--no-deps", "--locked", "--offline",
      "--manifest-path", manifestPath,
    ]);
    if (!Array.isArray(metadata?.packages)) {
      fail("Cargo metadata must expose the protobuf package");
    }
    assertNoUpstreamBuffaDependencies(metadata.packages);
    const protoPackage = metadata.packages.find((candidate) => candidate?.manifest_path === manifestPath);
    if (typeof protoPackage?.name !== "string") {
      fail(`${protoCargo} must identify a Cargo package`);
    }
    assertCargoMetadataDocument(metadata, {
      packages: [{
        name: protoPackage.name,
        dependencies: [{
          name: REALLYME_BUFFA_RUNTIME,
          rename: "buffa",
          kind: null,
          target: null,
          source: "registry",
        }],
      }],
    });
    const acceptsToolchain = (requirement) => buffaRuntimeMatches(requirement, version);
    const runtime = protoPackage.dependencies.find((dependency) =>
      dependency.name === REALLYME_BUFFA_RUNTIME && dependency.rename === "buffa" &&
      dependency.kind === null && dependency.target === null,
    );
    if (!acceptsToolchain(runtime?.req)) {
      fail(`${protoCargo} registry buffa requirement is ${runtime?.req ?? "missing"}, expected =${version} or a caret within ${BUFFA_REQUIREMENT} accepting ${version}`);
    }
    for (const dependency of protoPackage.dependencies) {
      const isBuffaAlias = dependency.rename === "buffa";
      const matchesToolchain = dependency.name === REALLYME_BUFFA_RUNTIME &&
        acceptsToolchain(dependency.req) && dependency.source === runtime.source;
      if (isBuffaAlias && !matchesToolchain) {
        fail(`${protoCargo} must use only the registry ${REALLYME_BUFFA_RUNTIME} runtime as buffa`);
      }
    }
    if (!Array.isArray(runtime.features) || protoPackage.features === null ||
        typeof protoPackage.features !== "object" ||
        !Object.values(protoPackage.features).every((entries) => Array.isArray(entries))) {
      fail(`${protoCargo} has malformed Cargo feature metadata`);
    }
    if (runtime.req.startsWith("^")) {
      // The published requirement permits compatible updates. CI must compile
      // the generated code with the exact runtime used by the generator.
      const locked = readCargoMetadata([
        "metadata", "--format-version", "1", "--locked", "--offline", "--all-features",
        "--manifest-path", manifestPath,
      ]);
      if (!Array.isArray(locked?.resolve?.nodes) || !Array.isArray(locked?.packages)) {
        fail(`${protoCargo} has malformed locked Cargo resolution metadata`);
      }
      const protoNode = locked.resolve.nodes.find(({ id }) => id === protoPackage.id);
      const edges = protoNode?.deps?.filter(({ name, dep_kinds: kinds }) =>
        name === "buffa" && kinds?.some(({ kind, target }) => kind === null && target === null),
      );
      const selected = locked.packages.find(({ id }) => id === edges?.[0]?.pkg);
      if (edges?.length !== 1 || selected?.name !== REALLYME_BUFFA_RUNTIME ||
          selected.version !== version || selected.source !== runtime.source) {
        fail(`${protoCargo} must resolve buffa to locked registry ${REALLYME_BUFFA_RUNTIME} ${version}`);
      }
    }
    const forwardedFeatures = Object.values(protoPackage.features).flat();
    for (const feature of ["json", "zeroize"]) {
      if (
        !runtime.features.includes(feature) &&
        !forwardedFeatures.includes(`buffa/${feature}`) &&
        !forwardedFeatures.includes(`buffa?/${feature}`)
      ) {
        fail(`${protoCargo} must enable the ${feature} feature on buffa`);
      }
    }
  };


  const assertReallyMeBuffaPlugins = (bufGen) => {
    // Require explicit local executables in Buf's block-form plugin list. A
    // comment or a matching option under a different plugin cannot satisfy it.
    const lines = readText(bufGen)
      .split(/\r?\n/u)
      .map((line) => stripWorkflowInlineComment(line).trimEnd())
      .filter((line) => line.length !== 0);
    const pluginHeaders = [...lines.keys()].filter((index) => /^plugins:\s*$/u.test(lines[index]));
    if (pluginHeaders.length !== 1) {
      fail(`${bufGen} must declare one top-level plugins block`);
    }
    const entries = [];
    for (const line of lines.slice(pluginHeaders[0] + 1)) {
      if (!line.startsWith(" ")) {
        break;
      }
      const item = /^ {2}-\s+(.+)$/u.exec(line);
      if (item !== null) {
        entries.push([`    ${item[1]}`]);
      } else if (entries.length !== 0) {
        entries.at(-1).push(line);
      }
    }
    const localEntries = [];
    for (const entry of entries) {
      if (entry.some((line) =>
        /^ {4}(?:local|remote|protoc_builtin):/u.test(line) &&
        /(?<![\w-])(?:protoc-gen-buffa(?:-packaging)?|buffa(?:-packaging)?)(?![\w-])/u.test(line),
      )) {
        fail(`${bufGen} must use the ReallyMe Buffa plugins for Rust generation`);
      }
      const declarations = entry.filter((line) => /^ {4}local:(?:\s|$)/u.test(line));
      if (declarations.length === 0) {
        continue;
      }
      if (declarations.length !== 1) {
        fail(`${bufGen} defines local more than once in a plugin entry`);
      }
      const command = unquoteWorkflowScalar(declarations[0].slice("    local:".length));
      localEntries.push({ command, entry });
    }
    for (const { executable } of REALLYME_BUFFA_GENERATORS) {
      const count = localEntries.filter(({ command }) => command === executable).length;
      if (count !== 1) {
        fail(`${bufGen} must declare local plugin ${executable} exactly once`);
      }
    }
    const generator = localEntries.find(({ command }) => command === REALLYME_BUFFA_GENERATORS[0].executable);
    const optionPrefix = "    opt:";
    const optionHeaders = [...generator.entry.keys()].filter(
      (index) => generator.entry[index].startsWith(optionPrefix),
    );
    if (optionHeaders.length !== 1) {
      fail(`${bufGen} must declare one opt field for ${generator.command}`);
    }
    const optionIndex = optionHeaders[0];
    const inlineOptions = generator.entry[optionIndex].slice(optionPrefix.length).trim();
    const options = inlineOptions.length === 0
      ? parseWorkflowBlockSequence(bufGen, generator.entry, optionIndex, 4, generator.command)
      : parseWorkflowInlineSequence(bufGen, generator.command, inlineOptions);
    const configuredOptions = options.flatMap((entry) => entry.split(","))
      .filter((entry) => entry.trim().length !== 0)
      .map((entry) => entry.split("=").map((part) => part.trim()));
    for (const option of ["views", "json"]) {
      const matches = configuredOptions.filter(([key]) => key === option);
      if (matches.length !== 1 || matches[0].length !== 2 || matches[0][1] !== "true") {
        fail(`${bufGen} ${generator.command} must set ${option}=true exactly once`);
      }
    }
    return configuredOptions;
  };

  return { assertReallyMeBuffaPlugins, assertReallyMeBuffaRuntime };
}

export { REALLYME_BUFFA_GENERATORS };
