// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { extractTypeScriptPublishedApi, resolveImportDeclaration } from "./typescript-api.mjs";

/** @typedef {Readonly<Record<string, unknown>>} Metadata
 * @typedef {(source: string, operation: string) => unknown} ParseMetadata
 * @typedef {ReturnType<typeof extractTypeScriptPublishedApi>} Inventory
 */

const PACKAGE = /^(?:@[a-z0-9_-]+\/)?[a-z0-9][a-z0-9._-]*$/u;
const DEPENDENCY_SECTIONS = ["dependencies", "optionalDependencies", "devDependencies", "peerDependencies"];
const MODULE_LIMIT = 2048;
const MAX_REEXPORTED_PACKAGES = 16;
const MAX_INPUT = 8 * 1024 * 1024;

/** @param {unknown} value @returns {value is Metadata} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {Metadata} pkg */
function registryOnly(pkg) {
  if ("workspaces" in pkg || "overrides" in pkg || "link" in pkg || "inBundle" in pkg) return false;
  for (const section of DEPENDENCY_SECTIONS) {
    const ranges = pkg[section];
    if (ranges === undefined) continue;
    if (!record(ranges)) return false;
    for (const [name, spec] of Object.entries(ranges)) {
      // No Git, file, workspace, URL or alias resolution during verification.
      if (!PACKAGE.test(name) || typeof spec !== "string" || !/^[0-9a-zA-Z*~^. +|<>=-]+$/u.test(spec)) return false;
    }
  }
  return true;
}

/** @param {string} path @param {unknown} entry */
function registryEntry(path, entry) {
  if (!record(entry) || !registryOnly(entry)) return false;
  const modules = path.split("node_modules/");
  if (modules.shift() !== "") return false;
  const name = modules.pop();
  if (!name || !PACKAGE.test(name) || modules.some(dir => !dir.endsWith("/") || !PACKAGE.test(dir.slice(0, -1)))) {
    return false;
  }
  if (entry.name !== undefined && entry.name !== name) return false;
  if (typeof entry.version !== "string" || !/^\d+\.\d+\.\d+$/u.test(entry.version)) return false;
  const tarball = name.split("/").at(-1) + "-" + entry.version + ".tgz";
  return entry.resolved === "https://registry.npmjs.org/" + name + "/-/" + tarball &&
    typeof entry.integrity === "string" && /^sha512-[A-Za-z0-9+/]{86}==$/u.test(entry.integrity);
}

/** @param {unknown} pkg @param {unknown} lock */
function lockedModules(pkg, lock) {
  if (!record(pkg) || !registryOnly(pkg) || !record(lock) || lock.lockfileVersion !== 3 ||
      !record(lock.packages) || !record(lock.packages[""]) || !registryOnly(lock.packages[""])) return null;
  const root = lock.packages[""];
  if (root.name !== pkg.name || root.version !== pkg.version) return null;
  for (const section of DEPENDENCY_SECTIONS) {
    const actual = pkg[section] ?? {};
    const locked = root[section] ?? {};
    if (!record(actual) || !record(locked) || Object.keys(actual).length !== Object.keys(locked).length ||
        Object.keys(actual).some(name => actual[name] !== locked[name])) return null;
  }
  const entries = Object.entries(lock.packages);
  if (entries.length > MODULE_LIMIT || entries.some(([key, item]) => key && !registryEntry(key, item))) return null;
  return lock.packages;
}

/** @param {string} root @param {string} relative */
function readModule(root, relative) {
  let path = root;
  for (const part of relative.split("/")) {
    if (!part || part.startsWith(".") || /[\\:\0]/u.test(part)) return undefined;
    path = join(path, part);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info || info.isSymbolicLink()) return undefined;
  }
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > MAX_INPUT) return undefined;
  return readFileSync(path, "utf8");
}

/** @param {string} directory @param {string} root @param {string} name @param {unknown} pin @param {ParseMetadata} parse */
function dependencyEntry(directory, root, name, pin, parse) {
  const source = readModule(directory, root + "package.json");
  if (!source || !record(pin) || typeof pin.version !== "string") return null;
  const pkg = parse(source, "npm dependency");
  if (!record(pkg) || pkg.name !== name || pkg.version !== pin.version ||
      pkg.type !== "module" || !record(pkg.exports)) return null;
  const routes = pkg.exports["."];
  if (!record(routes) || typeof routes.import !== "string" || !/^\.\/[\w./-]+\.m?js$/u.test(routes.import)) return null;
  // Only resolve an unambiguous ESM import with its adjacent declaration.
  // A condition we cannot interpret cannot grant a public API exemption.
  if (Object.keys(routes).some(key => !["import", "require", "types"].includes(key))) return null;
  if (routes.types !== undefined && typeof routes.types !== "string") return null;
  const types = resolveImportDeclaration(name, path => readModule(directory, root + path));
  if (types !== routes.import.replace(/\.(m?)js$/u, ".d.$1ts") ||
      (routes.types !== undefined && routes.types !== types)) return null;
  return { version: pin.version, types, runtime: routes.import };
}

/** @param {string} directory @param {string} name @param {unknown} pin @param {ParseMetadata} parse */
function inspectDependency(directory, name, pin, parse) {
  if (!PACKAGE.test(name)) return null;
  const root = "node_modules/" + name + "/";
  const entry = dependencyEntry(directory, root, name, pin, parse);
  if (!entry) return null;
  const api = extractTypeScriptPublishedApi({
    packageJson: { exports: [entry.types, entry.runtime] },
    readText: path => readModule(directory, root + path),
  });
  /** @type {Set<string>} */
  const declarations = new Set();
  /** @type {Set<string>} */
  const runtime = new Set();
  for (const symbol of api.symbols) {
    if ("unresolvedExternal" in symbol || symbol.originalName !== symbol.name) continue;
    if (/\.d\.m?ts$/u.test(symbol.file)) declarations.add(symbol.name);
    else runtime.add(symbol.name);
  }
  return { version: entry.version, names: new Set([...declarations].filter(item => runtime.has(item))) };
}

/** @param {string} directory @param {string} manifest @param {string} lockfile */
function install(directory, manifest, lockfile) {
  writeFileSync(join(directory, "package.json"), manifest, { flag: "wx" });
  writeFileSync(join(directory, "package-lock.json"), lockfile, { flag: "wx" });
  const result = spawnSync("npm", [
    "ci", "--offline", "--omit=dev", "--ignore-scripts", "--no-bin-links", "--no-audit",
    "--no-fund", "--workspaces=false", "--no-update-notifier", "--userconfig=" + devNull,
  ], {
    cwd: directory, env: { PATH: process.env.PATH, HOME: process.env.HOME, npm_config_cache: process.env.npm_config_cache },
    stdio: "ignore", timeout: 60_000, killSignal: "SIGKILL",
  });
  return result.status === 0 && !result.error;
}

/**
 * Never read a consumer's ambient installation. npm checks locked tarball
 * integrity from its offline cache, then the compiler inspects both graphs
 * without loading or running any dependency code.
 * @param {Inventory} api @param {string} manifest @param {string} lockfile @param {ParseMetadata} parse
 */
export function resolveNpmReexports(api, manifest, lockfile, parse) {
  if (Buffer.byteLength(manifest) > MAX_INPUT || Buffer.byteLength(lockfile) > MAX_INPUT) return api;
  const pkg = parse(manifest, "npm package");
  const pins = lockedModules(pkg, parse(lockfile, "npm lockfile"));
  if (!pins || !record(pkg) || pkg.type !== "module" || !record(pkg.dependencies)) return api;
  const dependencies = pkg.dependencies;
  const names = new Set(api.symbols.flatMap(sym =>
    "externalPackage" in sym && sym.externalPackage ? [sym.externalPackage] : []));
  if (!names.size || names.size > MAX_REEXPORTED_PACKAGES) return api;
  const directory = mkdtempSync(join(tmpdir(), "readiness-declarations-"));
  try {
    if (!install(directory, manifest, lockfile)) return api;
    /** @type {Map<string, ReturnType<typeof inspectDependency>>} */
    const owners = new Map();
    for (const name of names) {
      if (!Object.hasOwn(dependencies, name)) continue;
      owners.set(name, inspectDependency(directory, name, pins["node_modules/" + name], parse));
    }
    const symbols = api.symbols.map(symbol => {
      if (!("externalPackage" in symbol) || !symbol.externalPackage) return symbol;
      const owner = owners.get(symbol.externalPackage);
      if (!owner?.names.has(symbol.originalName)) return symbol;
      return { ...symbol, unresolvedExternal: false, externalVersion: owner.version };
    });
    return { ...api, symbols };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
