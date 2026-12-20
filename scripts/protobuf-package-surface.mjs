// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { extractTypeScriptPublishedApi } from "./typescript-api.mjs";

const sourceExtension = /\.(?:d\.)?[cm]?[jt]sx?$/u;
const artifactPath = /^\.\/dist\/[\w-]+(?:\/[\w-]+)*\.(?:d\.ts|js)$/u;
const maximumEntrypoints = 64;

function usesExplicitDistribution(pkg) {
  const outsideExports = ["main", "module", "browser", "bin", "imports", "types", "typings", "typesVersions", "react-native"];
  return pkg?.type === "module" && Array.isArray(pkg.files) && pkg.files.length === 1 &&
    ["dist", "dist/"].includes(pkg.files[0]) && !outsideExports.some(key => Object.hasOwn(pkg, key));
}

function closedEntrypoints(pkg) {
  if (!usesExplicitDistribution(pkg) || !pkg.exports || typeof pkg.exports !== "object" ||
      Array.isArray(pkg.exports) || !Object.hasOwn(pkg.exports, ".")) return undefined;
  const targets = new Set();
  for (const [route, conditions] of Object.entries(pkg.exports)) {
    if ((route !== "." && !/^\.\/[\w/-]+$/u.test(route)) ||
        !conditions || typeof conditions !== "object" || Array.isArray(conditions) ||
        !Object.keys(conditions).length) return undefined;
    for (const target of Object.values(conditions)) {
      if (typeof target !== "string" || !artifactPath.test(target)) return undefined;
      targets.add(target);
      if (targets.size > maximumEntrypoints) return undefined;
    }
  }
  return targets;
}

function compilePackageSurfaces({ manifest, trackedFiles, readText, readPackageModule }) {
  const pkg = JSON.parse(readText(manifest));
  const targets = closedEntrypoints(pkg);
  if (!targets) return undefined;
  const directory = posix.dirname(manifest);
  const dist = posix.join(directory, "dist") + "/";
  const src = posix.join(directory, "src") + "/";
  const artifact = path => readPackageModule(path, directory, pkg.files);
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
  const publicNames = new Map();
  for (const symbol of [...emitted.symbols, ...tracked.symbols]) {
    if (!symbol.file.startsWith(dist) || ["SourceFile", "ModuleDeclaration"].includes(symbol.kind)) return undefined;
    const source = sourceFor(symbol.file);
    const names = publicNames.get(source) ?? new Set();
    names.add(symbol.originalName);
    publicNames.set(source, names);
  }
  const index = new Map();
  for (const path of trackedFiles) {
    if (!path.startsWith(src) || !/\.ts$/u.test(path) || /\.d\.ts$/u.test(path)) continue;
    const module = dist + path.slice(src.length, -3);
    if (artifact(module + ".js") === undefined || artifact(module + ".d.ts") === undefined) continue;
    index.set(path, publicNames.get(path) ?? new Set());
  }
  return index;
}

export function packagePrivateExports({ trackedFiles, readText, readPackageModule }) {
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

export function privatePackageDeclaration(tokens, index, publicNames) {
  if (!publicNames) return false;
  let decl = index + 1;
  if (tokens[decl]?.value === "async") decl++;
  const kind = tokens[decl]?.value;
  if (!["const", "function"].includes(kind)) return false;
  const name = tokens[decl + 1]?.value;
  if (!/^[A-Za-z_$][\w$]*$/u.test(name ?? "") || publicNames.has(name)) return false;
  if (kind === "const") {
    // A comma can introduce a second declaration under the same export.
    const scopes = [];
    const closing = { "(": ")", "[": "]", "{": "}" };
    for (let i = decl + 2; i < tokens.length; i++) {
      const value = tokens[i].value;
      if (!scopes.length && value === ";") return true;
      if (!scopes.length && [",", "export"].includes(value)) return false;
      if (Object.hasOwn(closing, value)) scopes.push(closing[value]);
      else if ([")", "]", "}"].includes(value) && value !== scopes.pop()) return false;
    }
    return false;
  }
  return true;
}

// Standalone example programs exercise installed public interfaces. A folder
// name alone cannot establish that role: the package must be non-publishable
// and expose no library, module entrypoint, binary package or build script.
export function standaloneVerificationExamples(trackedFiles, readText) {
  const result = new Set();
  for (const manifest of trackedFiles) {
    const match = /^(examples\/[\w-]+)\/(Cargo\.toml|package\.json)$/u.exec(manifest);
    if (!match) continue;
    const [, directory, kind] = match;
    const rust = kind === "Cargo.toml";
    const source = readText(manifest);
    if (rust ? !privateExampleCrate(source, directory, trackedFiles) : !privateExampleModule(source, directory, trackedFiles)) continue;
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

function privateExampleCrate(manifest, directory, trackedFiles) {
  if (/"""|'''/u.test(manifest) || trackedFiles.has(directory + "/build.rs") ||
      trackedFiles.has(directory + "/src/lib.rs")) return false;
  // Require a tracked entrypoint that Cargo discovers without a custom target.
  const src = directory + "/src/";
  const hasExecutable = [...trackedFiles].some(path =>
    path.startsWith(src) && /^(?:main\.rs|bin\/[\w-]+(?:\.rs|\/main\.rs))$/u.test(path.slice(src.length)));
  if (!hasExecutable) return false;
  const tables = manifest.replace(/^\s*#.*$/gmu, "").split(/^(?=\s*\[)/mu);
  const packages = tables.filter(table => /^\s*\[package\]/u.test(table));
  // A quoted table name or package key may express a custom target. This
  // narrow check only accepts unambiguous manifest spellings.
  return packages.length === 1 && /^\s*publish\s*=\s*false\s*$/mu.test(packages[0]) &&
    !tables.some(table => /^\s*\[+[ \t]*(?:lib\b|package\b(?!\])|["'])/u.test(table)) &&
    !/^[ \t]*(?:(?:build|autolib|autobins)\b|["'])/mu.test(packages[0]);
}

function privateExampleModule(manifest, directory, trackedFiles) {
  try {
    const pkg = JSON.parse(manifest);
    const test = typeof pkg?.scripts?.test === "string" && /^node --test ([\w.-]+\.test\.mjs)$/u.exec(pkg.scripts.test);
    return pkg?.private === true && pkg.type === "module" && test && trackedFiles.has(directory + "/" + test[1]) &&
      !["main", "module", "browser", "bin", "exports", "imports", "files", "types", "typings", "build"]
        .some(key => Object.hasOwn(pkg, key)) &&
      Object.keys(pkg.scripts).length === 1;
  } catch {
    return false;
  }
}
