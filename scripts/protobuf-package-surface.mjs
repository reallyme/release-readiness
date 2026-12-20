// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { posix } from "node:path";
import { extractTypeScriptPublishedApi } from "./typescript-api.mjs";

/** @typedef {Readonly<Record<string, unknown>>} Metadata
 * @typedef {(path: string) => string} ReadText
 * @typedef {(path: string, directory: string, files: ReadonlyArray<string>) => string | undefined} ReadModule
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: ReadText}>} Sources
 * @typedef {Map<string, Set<string>>} PublicNames
 */

/** @param {unknown} value @returns {value is Metadata} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Read only tracked manifests, without fetching dependencies or running a
// consumer build. A crate name or matching filename alone is not provenance.
/** @param {ReadonlySet<string>} files @param {ReadText} readText
 * @returns {ReadonlyMap<string, Metadata>}
 */
function cargoManifests(files, readText) {
  const paths = [...files].filter((path) => /(?:^|\/)Cargo\.toml$/u.test(path));
  /** @type {Map<string, Metadata>} */
  const manifests = new Map();
  if (!paths.length) return manifests;
  const result = spawnSync("python3", ["-I", "-c",
    "import json,sys,tomllib; json.dump([tomllib.loads(s) for s in json.load(sys.stdin)],sys.stdout,default=str)"],
  { input: JSON.stringify(paths.map((path) => readText(path))), encoding: "utf8", timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) return manifests;
  try {
    /** @type {unknown} */
    const data = JSON.parse(result.stdout);
    if (Array.isArray(data) && data.length === paths.length && data.every(record)) {
      for (const [index, entry] of data.entries()) {
        const path = paths[index];
        if (path === undefined) return new Map();
        manifests.set(posix.dirname(path), entry);
      }
    }
  } catch {
    // Unreadable metadata cannot prove ownership or grant a source exemption.
    return manifests;
  }
  return manifests;
}

// A single parse serves both the dependency resolver and executable examples.
/** @param {ReadonlySet<string>} files @param {ReadText} readText */
export function cargoManifestReader(files, readText) {
  /** @type {ReadonlyMap<string, Metadata> | undefined} */
  let cached;
  return () => cached ??= cargoManifests(files, readText);
}

const sourceExtension = /\.(?:d\.)?[cm]?[jt]sx?$/u;
const artifactPath = /^\.\/dist\/[\w-]+(?:\/[\w-]+)*\.(?:d\.ts|js)$/u;
const maximumEntrypoints = 64;

/** @param {Metadata} pkg */
function distributionFiles(pkg) {
  const outsideExports = ["main", "module", "browser", "bin", "imports", "types", "typings", "typesVersions", "react-native", "directories"];
  if (pkg.type !== "module" || !Array.isArray(pkg.files) || pkg.files.length !== 1 ||
      outsideExports.some(key => Object.hasOwn(pkg, key))) return undefined;
  const [directory] = pkg.files;
  return directory === "dist" || directory === "dist/" ? [directory] : undefined;
}

/** @param {Metadata} pkg */
function closedEntrypoints(pkg) {
  if (!record(pkg.exports) || !Object.hasOwn(pkg.exports, ".")) return undefined;
  /** @type {Set<string>} */
  const targets = new Set();
  for (const [route, conditions] of Object.entries(pkg.exports)) {
    if ((route !== "." && !/^\.\/[\w/-]+$/u.test(route)) ||
        !record(conditions) ||
        !Object.keys(conditions).length) return undefined;
    for (const target of Object.values(conditions)) {
      if (typeof target !== "string" || !artifactPath.test(target)) return undefined;
      targets.add(target);
      if (targets.size > maximumEntrypoints) return undefined;
    }
  }
  return targets;
}

/** @param {Sources & {manifest: string, readPackageModule: ReadModule}} input */
function compilePackageSurfaces({ manifest, trackedFiles, readText, readPackageModule }) {
  /** @type {unknown} */
  const pkg = JSON.parse(readText(manifest));
  if (!record(pkg)) return undefined;
  const files = distributionFiles(pkg);
  if (!files) return undefined;
  const targets = closedEntrypoints(pkg);
  if (!targets) return undefined;
  const directory = posix.dirname(manifest);
  const dist = posix.join(directory, "dist") + "/";
  const src = posix.join(directory, "src") + "/";
  /** @param {string} path */
  const artifact = path => readPackageModule(path, directory, files);
  /** @param {string} path */
  const sourceFor = path => src + path.slice(dist.length).replace(sourceExtension, ".ts");

  // The compiler follows aliases and re-exports in the emitted declaration
  // and JavaScript graphs, then independently follows the tracked source
  // graph. A generated module with no tracked TypeScript counterpart must be
  // present in the checked distribution even for the source graph.
  const emitted = extractTypeScriptPublishedApi({ packageJson: pkg, packageDir: directory, readText: artifact });
  const sourceRoots = [...targets].map(target => {
    const absolute = posix.join(directory, target);
    return trackedFiles.has(sourceFor(absolute)) ? target.replace(sourceExtension, ".ts") : target;
  });
  const tracked = extractTypeScriptPublishedApi({
    packageDir: directory,
    packageJson: { exports: sourceRoots },
    readText: path => {
      if (!path.startsWith(dist)) return undefined;
      if (path.endsWith(".ts") && trackedFiles.has(sourceFor(path))) return readText(sourceFor(path));
      return artifact(path);
    },
  });
  /** @type {PublicNames} */
  const publicNames = new Map();
  for (const symbol of [...emitted.symbols, ...tracked.symbols]) {
    if (!symbol.file.startsWith(dist) || ["SourceFile", "ModuleDeclaration"].includes(symbol.kind)) return undefined;
    const source = sourceFor(symbol.file);
    const names = publicNames.get(source) ?? new Set();
    names.add(symbol.originalName);
    publicNames.set(source, names);
  }
  /** @type {PublicNames} */
  const index = new Map();
  for (const path of trackedFiles) {
    if (!path.startsWith(src) || !/\.ts$/u.test(path) || /\.d\.ts$/u.test(path)) continue;
    const module = dist + path.slice(src.length, -3);
    if (artifact(module + ".js") === undefined || artifact(module + ".d.ts") === undefined) continue;
    index.set(path, publicNames.get(path) ?? new Set());
  }
  return index;
}

/** @param {Sources & {readPackageModule?: ReadModule}} input */
export function packagePrivateExports({ trackedFiles, readText, readPackageModule }) {
  /** @type {PublicNames} */
  const result = new Map();
  if (typeof readPackageModule !== "function") return result;
  const manifests = [...trackedFiles].filter(path => /(?:^|\/)package\.json$/u.test(path));
  for (const manifest of manifests) {
    try {
      const index = compilePackageSurfaces({ manifest, trackedFiles, readText, readPackageModule });
      for (const [path, names] of index ?? []) result.set(path, names);
    } catch {
      // An incomplete graph supplies no evidence. The ordinary source
      // policy still reports each declaration it cannot verify.
    }
  }
  return result;
}

/** @param {ReadonlyArray<{readonly value: string}>} tokens @param {number} index
 * @param {ReadonlySet<string> | undefined} publicNames
 */
export function privatePackageDeclaration(tokens, index, publicNames) {
  if (!publicNames) return false;
  let decl = index + 1;
  if (tokens[decl]?.value === "async") decl++;
  const kind = tokens[decl]?.value;
  if (kind !== "const" && kind !== "function") return false;
  const name = tokens[decl + 1]?.value;
  if (!name || !/^[A-Za-z_$][\w$]*$/u.test(name) || publicNames.has(name)) return false;
  if (kind === "const") {
    // A comma can introduce a second declaration under the same export.
    const scopes = [];
    const closing = new Map([["(", ")"], ["[", "]"], ["{", "}"]]);
    for (let i = decl + 2; i < tokens.length; i++) {
      const value = tokens[i]?.value;
      if (value === undefined) return false;
      if (!scopes.length && value === ";") return true;
      if (!scopes.length && [",", "export"].includes(value)) return false;
      const expected = closing.get(value);
      if (expected) scopes.push(expected);
      else if ([")", "]", "}"].includes(value) && value !== scopes.pop()) return false;
    }
    return false;
  }
  return true;
}

// Standalone example programs exercise installed public interfaces. A folder
// name alone cannot establish that role: the package must be non-publishable
// and expose no library, module entrypoint, binary package or build script.
/** @param {ReadonlySet<string>} trackedFiles @param {ReadText} readText
 * @param {ReturnType<typeof cargoManifestReader>} cargo
 */
export function standaloneVerificationExamples(trackedFiles, readText, cargo) {
  /** @type {Set<string>} */
  const result = new Set();
  for (const manifest of trackedFiles) {
    const match = /^(examples\/[\w-]+)\/(Cargo\.toml|package\.json)$/u.exec(manifest);
    if (!match) continue;
    const [, directory, kind] = match;
    if (!directory) continue;
    const rust = kind === "Cargo.toml";
    const closed = rust ? privateExampleCrate(cargo(), directory, trackedFiles)
      : privateExampleModule(readText(manifest), directory, trackedFiles);
    if (!closed) continue;
    const root = directory + "/src/";
    const files = [...trackedFiles].filter(path => path.startsWith(root));
    // A nested package has its own publication boundary.
    if (files.some(path => /\/(?:Cargo\.toml|package\.json)$/u.test(path))) continue;
    for (const path of files) {
      if ((rust ? /\.rs$/u : /\.mjs$/u).test(path)) result.add(path);
    }
  }
  return result;
}

// Cargo accepts dotted, quoted and inline tables. The parsed target graph
// must exclude custom library and build paths even in another package.
/** @param {ReadonlyMap<string, Metadata>} manifests @param {string} directory
 * @param {ReadonlySet<string>} trackedFiles
 */
function privateExampleCrate(manifests, directory, trackedFiles) {
  const manifest = manifests.get(directory);
  const pkg = manifest?.package;
  if (!record(pkg) || typeof pkg.name !== "string" || !pkg.name || pkg.publish !== false ||
      pkg.build !== undefined || pkg.autolib !== undefined || pkg.autobins !== undefined ||
      manifest?.lib !== undefined || trackedFiles.has(directory + "/build.rs") ||
      trackedFiles.has(directory + "/src/lib.rs")) return false;
  const src = directory + "/src/";
  for (const [root, entry] of manifests) {
    const library = record(entry.lib) ? entry.lib.path : undefined;
    const build = record(entry.package) ? entry.package.build : undefined;
    for (const path of [library, build]) {
      if (typeof path === "string" && posix.join(root, path).startsWith(src)) return false;
    }
  }
  return [...trackedFiles].some(path =>
    path.startsWith(src) && /^(?:main\.rs|bin\/[\w-]+(?:\.rs|\/main\.rs))$/u.test(path.slice(src.length)));
}

/** @param {string} manifest @param {string} directory @param {ReadonlySet<string>} trackedFiles */
function privateExampleModule(manifest, directory, trackedFiles) {
  try {
    /** @type {unknown} */
    const pkg = JSON.parse(manifest);
    if (!record(pkg) || pkg.private !== true || pkg.type !== "module" || !record(pkg.scripts)) return false;
    const scripts = pkg.scripts;
    if (typeof scripts.test !== "string" || Object.keys(scripts).length !== 1) return false;
    const test = /^node --test ([\w.-]+\.test\.mjs)$/u.exec(scripts.test);
    const entrypoints = ["main", "module", "browser", "bin", "exports", "imports", "files", "types", "typings",
      "build", "typesVersions", "react-native", "directories"];
    return !!test && trackedFiles.has(directory + "/" + test[1]) &&
      !entrypoints.some(key => Object.hasOwn(pkg, key)) && !trackedFiles.has(directory + "/index.js");
  } catch {
    return false;
  }
}
