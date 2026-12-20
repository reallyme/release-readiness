// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";

const nextPageFile = /^(?:src\/)?app\/(?:[^/]+\/)*(page|layout|template|loading|error|global-error|not-found|global-not-found|default)\.[jt]sx?$/u;
const nextRouteFile = /^(?:src\/)?app\/(?:[^/]+\/)*route\.[jt]s$/u;
const nextPageData = new Set(["metadata", "generateMetadata", "generateStaticParams", "generateViewport", "viewport"]);
const nextConfigs = ["next.config.js", "next.config.mjs", "next.config.ts"];
const packageEntrypoints = ["exports", "main", "types", "typings", "typesVersions", "module", "browser", "bin", "publishConfig"];
const MAX_NEXT_BINDING_TOKENS = 2048;

function nextApplications(trackedFiles, readText) {
  const packages = new Map();
  for (const path of trackedFiles) {
    if (posix.basename(path) !== "package.json") continue;
    const directory = posix.dirname(path);
    // Even an invalid or public nested manifest is a package boundary.
    packages.set(directory, undefined);
    const text = readText(path);
    if (Buffer.byteLength(text) > 64 * 1024) continue;
    try {
      const pkg = JSON.parse(text);
      if (pkg?.private !== true || packageEntrypoints.some(key => Object.hasOwn(pkg, key)) ||
          typeof (pkg.dependencies?.next ?? pkg.devDependencies?.next) !== "string" ||
          !["next build", "next build --webpack", "next build --turbopack"].includes(pkg.scripts?.build)) continue;
      packages.set(directory, {
        fumadocs: typeof (pkg.dependencies?.["fumadocs-mdx"] ?? pkg.devDependencies?.["fumadocs-mdx"]) === "string",
      });
    } catch {
      // A manifest that cannot establish package ownership grants no allowance.
    }
  }
  return packages;
}

function nextApplicationFile(path, packages) {
  let directory = posix.dirname(path);
  while (!packages.has(directory)) {
    const parent = posix.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  const application = packages.get(directory);
  return application && { file: posix.relative(directory, path), fumadocs: application.fumadocs };
}

function nextStaticRoute(file, tokens) {
  if (!nextRouteFile.test(file)) return false;
  let depth = 0;
  const settings = new Map();
  for (let index = 0; index < tokens.length; index++) {
    const { value } = tokens[index];
    if (depth === 0 && value === "export" && tokens[index + 1]?.value === "const") {
      const name = tokens[index + 2]?.value;
      if (name === "dynamic" || name === "revalidate") {
        const assignment = tokens[index + 3]?.value;
        const configured = tokens[index + 4];
        const following = tokens[index + 5];
        if (settings.has(name) || assignment !== "=" || !configured || (following && following.value !== ";")) return false;
        const stringLiteral = configured.quote === '"' || configured.quote === "'";
        settings.set(name, name === "dynamic" && stringLiteral ? configured.literal : configured.value);
      }
    }
    if (["{", "[", "("].includes(value)) depth++;
    if (["}", "]", ")"].includes(value)) depth--;
  }
  return settings.get("dynamic") === "force-static" && (!settings.has("revalidate") || settings.get("revalidate") === "false");
}

function nextSingleBinding(tokens, declaration) {
  let depth = 0;
  const end = Math.min(tokens.length, declaration + MAX_NEXT_BINDING_TOKENS);
  for (let index = declaration + 2; index < end; index++) {
    const { value } = tokens[index];
    if (depth === 0 && value === ";") return true;
    // A second declarator would export an additional name under the same
    // export token that was matched against the framework's known hook.
    if (depth === 0 && (value === "," || value === "export")) return false;
    if (["{", "[", "("].includes(value)) depth++;
    if (["}", "]", ")"].includes(value)) depth--;
    if (depth < 0) return false;
  }
  return false;
}

// Next imports these modules for its own runtime or build. Only the export
// declaration is a framework concern. Continue checking every type and body.
function nextFrameworkExport({ file, fumadocs }, staticRoute, tokens, index) {
  const defaults = tokens[index + 1]?.value === "default";
  if (nextConfigs.includes(file) || (fumadocs && file === "source.config.ts")) return defaults;
  if (/^(?:src\/)?(?:components|lib)\//u.test(file)) return true;
  let item = index + (defaults ? 2 : 1);
  if (tokens[item]?.value === "async") item++;
  const kind = tokens[item]?.value;
  const name = tokens[item + 1]?.value;
  const singleConstant = kind === "const" && nextSingleBinding(tokens, item);
  if (staticRoute && !defaults) {
    return (name === "GET" && kind === "function") ||
      (singleConstant && (name === "GET" || name === "dynamic" || name === "revalidate"));
  }
  const page = nextPageFile.exec(file)?.[1];
  if (!page) return false;
  if (defaults) return kind === "function";
  return (page === "page" || page === "layout") &&
    (kind === "function" || singleConstant) && nextPageData.has(name);
}

export { nextApplicationFile, nextStaticRoute, nextFrameworkExport, nextApplications };
