// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { assertProtobufSources } from "./scripts/protobuf-source.mjs";
import { lstatSync, readdirSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { extname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

// This module is the release package's shared policy core. The public runner
// supplies this exact immutable module to consumers so release-critical checks
// cannot drift independently from the pinned package revision.
export const RELEASE_READINESS_VERSION = "0.9.21";

const DEFAULT_FAILURE_PREFIX = "release readiness check failed";
const MAX_PRODUCTION_SOURCE_LINES = 500;
const MAX_SEPARATE_TEST_SOURCE_LINES = 800;
const MAX_CARGO_METADATA_BYTES = 16 * 1024 * 1024;
const RUST_RELEASE_TOOLCHAIN = "1.100.1";
const KOTLIN_STYLE_SECTION = [
  "[*.{kt,kts}]",
  "charset = utf-8",
  "end_of_line = lf",
  "indent_style = space",
  "indent_size = 4",
  "insert_final_newline = true",
  "trim_trailing_whitespace = true",
  "max_line_length = 120",
  "ktlint_code_style = ktlint_official",
  "ij_kotlin_allow_trailing_comma = true",
  "ij_kotlin_allow_trailing_comma_on_call_site = true",
  "ij_kotlin_packages_to_use_import_on_demand = unset",
  "ij_kotlin_name_count_to_use_star_import = 9999",
  "ij_kotlin_name_count_to_use_star_import_for_members = 9999",
  "ktlint_standard_filename = disabled",
  "ktlint_standard_function-naming = disabled",
  "ktlint_standard_property-naming = disabled",
  "ktlint_function_signature_rule_force_multiline_when_parameter_count_greater_or_equal_than = unset",
  "ktlint_class_signature_rule_force_multiline_when_parameter_count_greater_or_equal_than = unset",
  "ktlint_standard_when-entry-bracing = disabled",
  "ktlint_standard_blank-line-between-when-conditions = disabled",
].join("\n");
const KTLINT_GRADLE_PLUGIN_RANGE = "^15.0.1";
const KTLINT_VERSION = "2.0.0";
const KOTLIN_SUPPRESS_ANNOTATION =
  /@\s*(?:[A-Za-z]+\s*:\s*)?(?:\[\s*)?(?:kotlin\s*\.\s*)?Suppress\s*\(/u;
const CARGO_DENY_INSTALL_ACTION = "taiki-e/install-action";
const REALLYME_BUFFA_RUNTIME = "reallyme-buffa";
const REALLYME_BUFFA_GENERATORS = [
  { package: "reallyme-protoc-gen-buffa", executable: "protoc-gen-reallyme-buffa" },
  {
    package: "reallyme-protoc-gen-buffa-packaging",
    executable: "protoc-gen-reallyme-buffa-packaging",
  },
];
const isUpstreamBuffaPackage = (name) =>
  typeof name === "string" &&
  /^(?:buffa(?:-[a-z0-9_-]+)?|protoc-gen-buffa(?:-packaging)?)$/u.test(name);
const REALLYME_ENGINEERING_REFERENCES = [
  "https://github.com/reallyme/.github/blob/HEAD/ENGINEERING_PHILOSOPHY.md",
  "https://github.com/reallyme/.github/blob/e06ea96b209f3e2037f3414024508b78832d0986/ARCHITECTURE.md",
];
const DEFAULT_REALLYME_LATEST_STABLE_DEPENDENCIES = [
  "reallyme-crypto",
  "reallyme-codec",
  "reallyme-jose",
  "reallyme-cose",
];

const escapeRegExpLiteral = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const scrubProtoCommentsAndStrings = (source) => {
  let output = "";
  let state = "normal";
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (state === "normal") {
      if (character === "/" && next === "/") {
        output += "  ";
        index += 1;
        state = "line-comment";
      } else if (character === "/" && next === "*") {
        output += "  ";
        index += 1;
        state = "block-comment";
      } else if (character === '"' || character === "'") {
        output += " ";
        state = character === '"' ? "double-quoted-string" : "single-quoted-string";
      } else {
        output += character;
      }
      continue;
    }
    if (state === "line-comment") {
      if (character === "\n") {
        output += "\n";
        state = "normal";
      } else {
        output += " ";
      }
      continue;
    }
    if (state === "block-comment") {
      if (character === "*" && next === "/") {
        output += "  ";
        index += 1;
        state = "normal";
      } else {
        output += character === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (character === "\\" && next !== undefined) {
      output += next === "\n" ? " \n" : "  ";
      index += 1;
    } else if (
      (state === "double-quoted-string" && character === '"') ||
      (state === "single-quoted-string" && character === "'")
    ) {
      output += " ";
      state = "normal";
    } else {
      output += character === "\n" ? "\n" : " ";
    }
  }
  return output;
};

const javascriptSlashStartsRegex = (source, index) => {
  let cursor = index - 1;
  while (cursor >= 0 && /\s/u.test(source[cursor])) {
    cursor -= 1;
  }
  if (cursor < 0) {
    return true;
  }
  return "=(:,[!&|?;{}".includes(source[cursor]);
};

const scrubJavaScriptCommentsAndStrings = (source, options = {}) => {
  const preserveStrings = options.preserveStrings ?? false;
  const preserveComments = options.preserveComments ?? false;
  let output = "";
  let state = "normal";
  let regexCharacterClass = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (state === "normal") {
      if (character === "/" && next === "/") {
        output += preserveComments ? "//" : "  ";
        index += 1;
        state = "line-comment";
      } else if (character === "/" && next === "*") {
        output += preserveComments ? "/*" : "  ";
        index += 1;
        state = "block-comment";
      } else if (character === "/" && javascriptSlashStartsRegex(source, index)) {
        output += preserveStrings ? character : " ";
        regexCharacterClass = false;
        state = "regex";
      } else if (character === '"' || character === "'" || character === "`") {
        output += preserveStrings ? character : " ";
        state =
          character === '"'
            ? "double-quoted-string"
            : character === "'"
              ? "single-quoted-string"
              : "template-string";
      } else {
        output += character;
      }
      continue;
    }
    if (state === "line-comment") {
      if (character === "\n") {
        output += "\n";
        state = "normal";
      } else {
        output += preserveComments ? character : " ";
      }
      continue;
    }
    if (state === "block-comment") {
      if (character === "*" && next === "/") {
        output += preserveComments ? "*/" : "  ";
        index += 1;
        state = "normal";
      } else {
        output += preserveComments ? character : character === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (state === "regex") {
      if (character === "\\" && next !== undefined) {
        output += preserveStrings ? `${character}${next}` : next === "\n" ? " \n" : "  ";
        index += 1;
      } else if (character === "[") {
        output += preserveStrings ? character : " ";
        regexCharacterClass = true;
      } else if (character === "]") {
        output += preserveStrings ? character : " ";
        regexCharacterClass = false;
      } else if (character === "/" && !regexCharacterClass) {
        output += preserveStrings ? character : " ";
        state = "normal";
      } else {
        output += preserveStrings ? character : character === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (character === "\\" && next !== undefined) {
      output += preserveStrings ? `${character}${next}` : next === "\n" ? " \n" : "  ";
      index += 1;
    } else if (
      (state === "double-quoted-string" && character === '"') ||
      (state === "single-quoted-string" && character === "'") ||
      (state === "template-string" && character === "`")
    ) {
      output += preserveStrings ? character : " ";
      state = "normal";
    } else {
      output += preserveStrings ? character : character === "\n" ? "\n" : " ";
    }
  }
  return output;
};

const rustRawStringStart = (source, index) => {
  let cursor = index;
  if (source[cursor] === "b" && source[cursor + 1] === "r") {
    cursor += 2;
  } else if (source[cursor] === "r") {
    cursor += 1;
  } else {
    return null;
  }
  let hashCount = 0;
  while (source[cursor] === "#") {
    hashCount += 1;
    cursor += 1;
  }
  if (source[cursor] !== '"') {
    return null;
  }
  return {
    length: cursor - index + 1,
    terminator: `"${"#".repeat(hashCount)}`,
  };
};

const scrubRustCommentsAndStrings = (source) => {
  let output = "";
  let state = "normal";
  let blockDepth = 0;
  let rawTerminator = "";
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (state === "normal") {
      if (character === "/" && next === "/") {
        output += "  ";
        index += 1;
        state = "line-comment";
      } else if (character === "/" && next === "*") {
        output += "  ";
        index += 1;
        blockDepth = 1;
        state = "block-comment";
      } else {
        const rawStart = rustRawStringStart(source, index);
        if (rawStart !== null) {
          output += " ".repeat(rawStart.length);
          index += rawStart.length - 1;
          rawTerminator = rawStart.terminator;
          state = "raw-string";
        } else if (character === '"') {
          output += " ";
          state = "quoted-string";
        } else {
          output += character;
        }
      }
      continue;
    }
    if (state === "line-comment") {
      if (character === "\n") {
        output += "\n";
        state = "normal";
      } else {
        output += " ";
      }
      continue;
    }
    if (state === "block-comment") {
      if (character === "/" && next === "*") {
        output += "  ";
        index += 1;
        blockDepth += 1;
      } else if (character === "*" && next === "/") {
        output += "  ";
        index += 1;
        blockDepth -= 1;
        if (blockDepth === 0) {
          state = "normal";
        }
      } else {
        output += character === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (state === "quoted-string") {
      if (character === "\\" && next !== undefined) {
        output += next === "\n" ? " \n" : "  ";
        index += 1;
      } else if (character === '"') {
        output += " ";
        state = "normal";
      } else {
        output += character === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (source.startsWith(rawTerminator, index)) {
      output += " ".repeat(rawTerminator.length);
      index += rawTerminator.length - 1;
      state = "normal";
    } else {
      output += character === "\n" ? "\n" : " ";
    }
  }
  return output;
};

const scrubSlashCommentsAndStrings = (source, options = {}) => {
  const preserveComments = options.preserveComments ?? false;
  let output = "";
  let state = "normal";
  let blockDepth = 0;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (state === "normal") {
      if (character === "/" && next === "/") {
        output += preserveComments ? "//" : "  ";
        index += 1;
        state = "line-comment";
      } else if (character === "/" && next === "*") {
        output += preserveComments ? "/*" : "  ";
        index += 1;
        blockDepth = 1;
        state = "block-comment";
      } else if (source.startsWith('"""', index)) {
        output += "   ";
        index += 2;
        state = "triple-quoted-string";
      } else if (character === '"' || character === "'") {
        output += " ";
        state = character === '"' ? "double-quoted-string" : "single-quoted-string";
      } else {
        output += character;
      }
      continue;
    }
    if (state === "line-comment") {
      if (character === "\n") {
        output += "\n";
        state = "normal";
      } else {
        output += preserveComments ? character : " ";
      }
      continue;
    }
    if (state === "block-comment") {
      if (character === "/" && next === "*") {
        output += preserveComments ? "/*" : "  ";
        index += 1;
        blockDepth += 1;
      } else if (character === "*" && next === "/") {
        output += preserveComments ? "*/" : "  ";
        index += 1;
        blockDepth -= 1;
        if (blockDepth === 0) {
          state = "normal";
        }
      } else {
        output += preserveComments ? character : character === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (state === "triple-quoted-string") {
      if (source.startsWith('"""', index)) {
        output += "   ";
        index += 2;
        state = "normal";
      } else {
        output += character === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (character === "\\" && next !== undefined) {
      output += next === "\n" ? " \n" : "  ";
      index += 1;
    } else if (
      (state === "double-quoted-string" && character === '"') ||
      (state === "single-quoted-string" && character === "'")
    ) {
      output += " ";
      state = "normal";
    } else {
      output += character === "\n" ? "\n" : " ";
    }
  }
  return output;
};

const scrubSlashCommentsPreservingStrings = (source) => {
  let output = "";
  let state = "normal";
  let blockDepth = 0;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (state === "normal") {
      if (character === "/" && next === "/") {
        output += "  ";
        index += 1;
        state = "line-comment";
      } else if (character === "/" && next === "*") {
        output += "  ";
        index += 1;
        blockDepth = 1;
        state = "block-comment";
      } else {
        output += character;
        if (character === '"' || character === "'") {
          state = character === '"' ? "double-quoted-string" : "single-quoted-string";
        }
      }
      continue;
    }
    if (state === "line-comment") {
      if (character === "\n") {
        output += "\n";
        state = "normal";
      } else {
        output += " ";
      }
      continue;
    }
    if (state === "block-comment") {
      if (character === "/" && next === "*") {
        output += "  ";
        index += 1;
        blockDepth += 1;
      } else if (character === "*" && next === "/") {
        output += "  ";
        index += 1;
        blockDepth -= 1;
        if (blockDepth === 0) {
          state = "normal";
        }
      } else {
        output += character === "\n" ? "\n" : " ";
      }
      continue;
    }
    output += character;
    if (character === "\\" && next !== undefined) {
      output += next;
      index += 1;
    } else if (
      (state === "double-quoted-string" && character === '"') ||
      (state === "single-quoted-string" && character === "'")
    ) {
      state = "normal";
    }
  }
  return output;
};

const scrubHashCommentsPreservingStrings = (source) =>
  source
    .split("\n")
    .map((line) => {
      let quote = null;
      for (let index = 0; index < line.length; index += 1) {
        const character = line[index];
        if (quote !== null) {
          if (character === "\\") {
            index += 1;
          } else if (character === quote) {
            quote = null;
          }
          continue;
        }
        if (character === '"' || character === "'") {
          quote = character;
        } else if (character === "#" && (index === 0 || /\s/u.test(line[index - 1]))) {
          return line.slice(0, index);
        }
      }
      return line;
    })
    .join("\n");

const scrubHtmlComments = (source) => source.replace(/<!--[\s\S]*?-->/gu, (comment) =>
  comment.replace(/[^\n]/gu, " "));

export const scrubCommentsForAssertion = (path, source) => {
  const extension = extname(path).toLowerCase();
  if ([".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"].includes(extension)) {
    return scrubJavaScriptCommentsAndStrings(source, { preserveStrings: true });
  }
  if (
    [".c", ".cc", ".cpp", ".h", ".hpp", ".java", ".kt", ".kts", ".proto", ".rs", ".swift"]
      .includes(extension)
  ) {
    return scrubSlashCommentsPreservingStrings(source);
  }
  if ([".py", ".rb", ".sh", ".toml", ".yaml", ".yml"].includes(extension) || path.endsWith("/.gitignore")) {
    return scrubHashCommentsPreservingStrings(source);
  }
  if (extension === ".md") {
    return scrubHtmlComments(source);
  }
  return source;
};

const parseSemver = (version) => {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.exec(version);
  if (match === null) {
    return null;
  }
  const parts = match.slice(1).map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
};
const caretIncludes = (requirement, version) => {
  if (!requirement.startsWith("^")) {
    return requirement === version || requirement === `=${version}`;
  }
  const minimum = parseSemver(requirement.slice(1));
  const actual = parseSemver(version);
  if (minimum === null || actual === null || actual[0] !== minimum[0]) {
    return false;
  }
  if (minimum[0] === 0 && actual[1] !== minimum[1]) {
    return false;
  }
  return (
    actual[1] > minimum[1] ||
    (actual[1] === minimum[1] && actual[2] >= minimum[2])
  );
};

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

  const loadLatestCargoRegistryVersion = (crateName, latestStableVersions) => {
    if (!/^[a-z][a-z0-9_-]*$/u.test(crateName)) {
      fail("latest Cargo registry version lookup requires a crate identifier");
    }
    const overriddenVersion = latestStableVersions.get(crateName);
    if (overriddenVersion !== undefined) {
      return overriddenVersion;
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
  ) => {
    if (!["caret", "exact"].includes(requirementStyle)) {
      fail(`${crateName} latest stable requirement policy is invalid`);
    }
    const version = loadLatestCargoRegistryVersion(crateName, latestStableVersions);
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

  const assertRustSourcePolicy = (policy = {}) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("Rust source policy must be an object");
    }
    const {
      roots = ["."],
      generatedPrefixes = [],
      baselinePath = null,
      productionTargetLines = 500,
      productionHardLines = 500,
      testTargetLines = 800,
      testHardLines = 800,
      moduleHardLines = 100,
      forbidWildcardImports = true,
      forbidInlineTests = true,
      forbidSubstantiveFacades = true,
      forbidPanickingProductionCode = true,
      forbidDynamicErrorSurfaces = true,
    } = policy;
    if (
      !Array.isArray(roots) ||
      roots.length === 0 ||
      roots.some((value) => typeof value !== "string" || value.length === 0)
    ) {
      fail("Rust source roots policy must be a non-empty array of non-empty strings");
    }
    if (
      !Array.isArray(generatedPrefixes) ||
      generatedPrefixes.some((value) => typeof value !== "string" || value.length === 0)
    ) {
      fail("Rust source generatedPrefixes policy must be an array of non-empty strings");
    }
    if (new Set(roots).size !== roots.length) {
      fail("Rust source roots policy must not contain duplicates");
    }
    if (new Set(generatedPrefixes).size !== generatedPrefixes.length) {
      fail("Rust source generatedPrefixes policy must not contain duplicates");
    }
    if (baselinePath !== null && (typeof baselinePath !== "string" || baselinePath.length === 0)) {
      fail("Rust source baselinePath policy must be null or a non-empty string");
    }
    for (const [name, value] of Object.entries({
      forbidWildcardImports,
      forbidInlineTests,
      forbidSubstantiveFacades,
      forbidPanickingProductionCode,
      forbidDynamicErrorSurfaces,
    })) {
      if (typeof value !== "boolean") {
        fail(`Rust source ${name} policy must be a boolean`);
      }
      if (!value) {
        fail(`Rust source ${name} policy is mandatory and cannot be disabled`);
      }
    }
    const limits = {
      productionTargetLines,
      productionHardLines,
      testTargetLines,
      testHardLines,
      moduleHardLines,
    };
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        fail(`Rust source ${name} policy must be a positive safe integer`);
      }
    }
    if (
      productionTargetLines > productionHardLines ||
      testTargetLines > testHardLines ||
      moduleHardLines > productionHardLines
    ) {
      fail("Rust source line limits are inconsistent");
    }
    if (productionHardLines > MAX_PRODUCTION_SOURCE_LINES) {
      fail(
        `Rust production hard limit cannot exceed ${MAX_PRODUCTION_SOURCE_LINES} lines`,
      );
    }
    if (testHardLines > MAX_SEPARATE_TEST_SOURCE_LINES) {
      fail(
        `Rust separate-test hard limit cannot exceed ${MAX_SEPARATE_TEST_SOURCE_LINES} lines`,
      );
    }

    const normalizePolicyPath = (path, description, allowRepositoryRoot = false) => {
      const absolute = resolveRepositoryPath(path, description);
      const normalized = relative(root, absolute).replaceAll("\\", "/").replace(/\/+$/u, "");
      if (normalized.length === 0) {
        if (allowRepositoryRoot) {
          return ".";
        }
        fail(`${description} must not be the repository root`);
      }
      return normalized;
    };
    const normalizedRoots = roots.map((path) =>
      normalizePolicyPath(path, "Rust source root", true),
    );
    const normalizedGeneratedPrefixes = generatedPrefixes.map((path) =>
      normalizePolicyPath(path, "Rust generated source prefix"),
    );
    for (const sourceRoot of normalizedRoots) {
      assertRepositoryDirectory(sourceRoot, "Rust source root");
    }
    const trackedRustFiles = [...loadTrackedFiles()]
      .map((path) => path.replaceAll("\\", "/"))
      .filter((path) => path.endsWith(".rs"));
    for (const prefix of normalizedGeneratedPrefixes) {
      if (!/(?:^|\/)(?:gen|generated)(?:[./_-]|\/|$)/iu.test(prefix)) {
        fail(`Rust generated source prefix ${prefix} must identify a gen or generated path`);
      }
      if (!trackedRustFiles.some((path) => pathIsInside(path, prefix))) {
        fail(`Rust generated source prefix ${prefix} does not match a tracked Rust source file`);
      }
    }
    const uncoveredRustFiles = trackedRustFiles.filter(
      (path) =>
        !normalizedRoots.some(
          (sourceRoot) => sourceRoot === "." || pathIsInside(path, sourceRoot),
        ) &&
        !normalizedGeneratedPrefixes.some((prefix) => pathIsInside(path, prefix)),
    );
    if (uncoveredRustFiles.length !== 0) {
      fail(`Rust source roots do not govern tracked source ${uncoveredRustFiles[0]}`);
    }
    const sourceFiles = new Set(
      trackedRustFiles.filter(
        (path) =>
          normalizedRoots.some(
            (sourceRoot) => sourceRoot === "." || pathIsInside(path, sourceRoot),
          ) &&
          !normalizedGeneratedPrefixes.some((prefix) => pathIsInside(path, prefix)),
      ),
    );
    if (sourceFiles.size === 0) {
      fail("Rust source policy found no Rust source files");
    }

    const baseline = new Map();
    if (baselinePath !== null) {
      const normalizedBaselinePath = normalizePolicyPath(
        baselinePath,
        "Rust source baseline path",
      );
      for (const [index, line] of readText(normalizedBaselinePath).split("\n").entries()) {
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#")) {
          continue;
        }
        const fields = line.split("\t");
        if (fields.length !== 2 || !/^[1-9][0-9]*$/u.test(fields[1])) {
          fail(`Rust source baseline line ${index + 1} must be path<TAB>positive-lines`);
        }
        const path = normalizePolicyPath(fields[0], `Rust source baseline line ${index + 1} path`);
        const allowedLines = Number(fields[1]);
        if (!Number.isSafeInteger(allowedLines)) {
          fail(`Rust source baseline line ${index + 1} exceeds the safe integer range`);
        }
        if (baseline.has(path)) {
          fail(`Rust source baseline path ${path} is duplicated`);
        }
        if (!sourceFiles.has(path)) {
          fail(`Rust source baseline path ${path} is not a governed Rust source file`);
        }
        baseline.set(path, allowedLines);
      }
    }

    const wildcardImport = /^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?use\b[^;]*\*[^;]*;/mu;
    const externalTestModule = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*(?:#\s*\[[^\]]+\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z_][A-Za-z0-9_]*\s*;/gu;
    const testConfiguration = /#\s*\[\s*cfg\s*\([^\]]*\btest\b[^\]]*\)\s*\]/u;
    const testAttribute = /#\s*\[\s*(?:[A-Za-z_][A-Za-z0-9_]*::)*test(?:\s*\([^\]]*\))?\s*\]/u;
    const substantiveFacade = /(?:^|\n)[ \t]*(?:(?:pub(?:\([^)]*\))?|async|unsafe|const|extern(?:[ \t]+"[^"]*")?)[ \t]+)*(?:fn|struct|enum|union|trait|impl|static|const)[ \t]+|(?:^|\n)[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?mod[ \t]+[A-Za-z_][A-Za-z0-9_]*[ \t]*\{|(?:^|\n)[ \t]*macro_rules[ \t]*!/mu;
    const panickingProductionPatterns = [
      ["unwrap", /\.unwrap[ \t\n]*\(/u],
      ["expect", /\.expect[ \t\n]*\(/u],
      ["panic macro", /\bpanic[ \t\n]*!/u],
      ["todo macro", /\btodo[ \t\n]*!/u],
      ["unimplemented macro", /\bunimplemented[ \t\n]*!/u],
      ["unreachable macro", /\bunreachable[ \t\n]*!/u],
      ["assert macro", /\b(?:debug_)?assert(?:_eq|_ne)?[ \t\n]*!/u],
    ];
    const dynamicErrorPatterns = [
      ["anyhow error", /\banyhow(?:::|[ \t\n]*!)/u],
      [
        "boxed dynamic error",
        /\bBox[ \t\n]*<[ \t\n]*dyn[ \t\n]+(?:(?:std|core)::error::)?Error\b/u,
      ],
      [
        "string Result error",
        /\bResult[ \t\n]*<[^;={}]*,[ \t\n]*(?:String|&[ \t]*(?:\x27static[ \t]+)?str)[ \t\n]*>/u,
      ],
      [
        "string error alias",
        /\btype[ \t]+(?:[A-Za-z_][A-Za-z0-9_]*)?Error(?:Reason)?[ \t]*=[ \t]*(?:String|&[ \t]*(?:\x27static[ \t]+)?str)\b/u,
      ],
    ];
    const forbiddenErrorField = /\bString\b|&[ \t]*(?:\x27static[ \t]+)?str\b|\bBox[ \t\n]*<[ \t\n]*dyn[ \t\n]+(?:(?:std|core)::error::)?Error\b/u;
    const assertTypedErrorDefinitions = (path, source) => {
      const declaration = /\b(?:enum|struct)[ \t]+((?:[A-Za-z_][A-Za-z0-9_]*)?Error(?:Reason)?)\b[^;{]*\{/gu;
      let match = declaration.exec(source);
      while (match !== null) {
        let depth = 1;
        let cursor = declaration.lastIndex;
        while (cursor < source.length && depth > 0) {
          if (source[cursor] === "{") {
            depth += 1;
          } else if (source[cursor] === "}") {
            depth -= 1;
          }
          cursor += 1;
        }
        if (depth !== 0) {
          fail(`${path} error definition ${match[1]} has unbalanced braces`);
        }
        const body = source.slice(declaration.lastIndex, cursor - 1);
        if (forbiddenErrorField.test(body)) {
          fail(`${path} error definition ${match[1]} contains a dynamic or string field`);
        }
        declaration.lastIndex = cursor;
        match = declaration.exec(source);
      }
      const tupleDeclaration = /\bstruct[ \t]+((?:[A-Za-z_][A-Za-z0-9_]*)?Error(?:Reason)?)[ \t]*\(([^;]*)\)[ \t]*;/gu;
      for (const tupleMatch of source.matchAll(tupleDeclaration)) {
        if (forbiddenErrorField.test(tupleMatch[2])) {
          fail(`${path} error definition ${tupleMatch[1]} contains a dynamic or string field`);
        }
      }
    };
    const lineCount = (text) => {
      if (text.length === 0) {
        return 0;
      }
      const lines = text.split("\n").length;
      return text.endsWith("\n") ? lines - 1 : lines;
    };
    for (const path of [...sourceFiles].sort()) {
      const text = readText(path);
      const executableSource = scrubRustCommentsAndStrings(text);
      if (forbidWildcardImports && wildcardImport.test(executableSource)) {
        fail(`${path} must not use a wildcard import or re-export`);
      }
      const lines = lineCount(text);
      const fileName = path.slice(path.lastIndexOf("/") + 1);
      const isTest =
        path.includes("/tests/") ||
        fileName === "test.rs" ||
        fileName === "tests.rs" ||
        fileName.endsWith("_test.rs") ||
        fileName.endsWith("_tests.rs");
      if (!isTest && forbidInlineTests) {
        const withoutExternalTestModules = executableSource.replace(externalTestModule, "");
        if (
          testConfiguration.test(withoutExternalTestModules) ||
          testAttribute.test(withoutExternalTestModules)
        ) {
          fail(`${path} must keep test implementations in a separate test file`);
        }
      }
      if (
        !isTest &&
        forbidSubstantiveFacades &&
        (fileName === "lib.rs" || fileName === "mod.rs") &&
        substantiveFacade.test(executableSource)
      ) {
        fail(`${path} must remain a declaration-and-re-export-only facade`);
      }
      if (!isTest && forbidPanickingProductionCode) {
        for (const [description, pattern] of panickingProductionPatterns) {
          if (pattern.test(executableSource)) {
            fail(`${path} contains forbidden production ${description}`);
          }
        }
      }
      if (!isTest && forbidDynamicErrorSurfaces) {
        assertTypedErrorDefinitions(path, executableSource);
        for (const [description, pattern] of dynamicErrorPatterns) {
          if (pattern.test(executableSource)) {
            fail(`${path} contains forbidden ${description}`);
          }
        }
      }
      if (
        !isTest &&
        (fileName === "lib.rs" || fileName === "mod.rs") &&
        lines > moduleHardLines
      ) {
        fail(`${path} has ${lines} lines, exceeding the module hard limit ${moduleHardLines}`);
      }
      const target = isTest ? testTargetLines : productionTargetLines;
      const hardLimit = isTest ? testHardLines : productionHardLines;
      if (lines > hardLimit) {
        fail(`${path} has ${lines} lines, exceeding its hard limit ${hardLimit}`);
      }
      const allowedLines = baseline.get(path);
      if (lines > target && allowedLines === undefined) {
        fail(`${path} has ${lines} lines and requires a shrinking-only baseline above ${target}`);
      }
      if (allowedLines !== undefined && allowedLines <= target) {
        fail(`${path} baseline ${allowedLines} is stale because it is not above target ${target}`);
      }
      if (allowedLines !== undefined && lines > allowedLines) {
        fail(`${path} grew from its baseline ${allowedLines} to ${lines} lines`);
      }
      if (allowedLines !== undefined && lines <= target) {
        fail(`${path} baseline is stale because the file is now within target ${target}`);
      }
    }
    reportPolicy("rust");
  };

  const assertLanguageVerificationPolicy = (language, verification, requiredRoles, assertCommand) => {
    if (!Array.isArray(verification) || verification.length === 0) {
      fail(`${language} verification policy requires at least one command`);
    }
    const allowedRoles = new Set(requiredRoles);
    const observedRoles = new Set();
    for (const [index, entry] of verification.entries()) {
      const { roles, command, args, options = {} } = entry ?? {};
      if (
        !Array.isArray(roles) ||
        roles.length === 0 ||
        roles.some((role) => typeof role !== "string" || !allowedRoles.has(role))
      ) {
        fail(`${language} verification command ${index} has invalid roles`);
      }
      if (new Set(roles).size !== roles.length) {
        fail(`${language} verification command ${index} has duplicate roles`);
      }
      for (const role of roles) {
        if (observedRoles.has(role)) {
          fail(`${language} verification role ${role} is configured more than once`);
        }
        observedRoles.add(role);
      }
      if (typeof command !== "string" || command.length === 0) {
        fail(`${language} verification command ${index} requires a command`);
      }
      if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
        fail(`${language} verification command ${index} arguments must be strings`);
      }
      if (options === null || typeof options !== "object" || Array.isArray(options)) {
        fail(`${language} verification command ${index} options must be an object`);
      }
      assertCommand?.({ command, args, roles, options });
    }
    for (const role of requiredRoles) {
      if (!observedRoles.has(role)) {
        fail(`${language} verification policy is missing the ${role} role`);
      }
    }
    for (const entry of verification) {
      run(entry.command, entry.args, entry.options ?? {});
    }
  };

  const createSourcePolicyState = ({
    language,
    policy,
    extensions,
    isTestPath,
    inferredFacadePath = () => false,
    isSourcePath = () => true,
  }) => {
    const {
      roots = ["."],
      generatedPrefixes = [],
      facadeFiles = [],
      baselinePath = null,
      productionTargetLines = 500,
      productionHardLines = 500,
      testTargetLines = 800,
      testHardLines = 800,
      facadeHardLines = 100,
    } = policy;
    for (const [name, values, allowEmpty] of [
      ["roots", roots, false],
      ["generatedPrefixes", generatedPrefixes, true],
      ["facadeFiles", facadeFiles, true],
    ]) {
      if (
        !Array.isArray(values) ||
        (!allowEmpty && values.length === 0) ||
        values.some((value) => typeof value !== "string" || value.length === 0)
      ) {
        fail(`${language} source ${name} policy must be an array of non-empty strings`);
      }
      if (new Set(values).size !== values.length) {
        fail(`${language} source ${name} policy must not contain duplicates`);
      }
    }
    if (baselinePath !== null && (typeof baselinePath !== "string" || baselinePath.length === 0)) {
      fail(`${language} source baselinePath policy must be null or a non-empty string`);
    }
    const limits = {
      productionTargetLines,
      productionHardLines,
      testTargetLines,
      testHardLines,
      facadeHardLines,
    };
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        fail(`${language} source ${name} policy must be a positive safe integer`);
      }
    }
    if (
      productionTargetLines > productionHardLines ||
      testTargetLines > testHardLines ||
      facadeHardLines > productionHardLines
    ) {
      fail(`${language} source line limits are inconsistent`);
    }
    if (productionHardLines > MAX_PRODUCTION_SOURCE_LINES) {
      fail(
        `${language} production hard limit cannot exceed ${MAX_PRODUCTION_SOURCE_LINES} lines`,
      );
    }
    if (testHardLines > MAX_SEPARATE_TEST_SOURCE_LINES) {
      fail(
        `${language} separate-test hard limit cannot exceed ${MAX_SEPARATE_TEST_SOURCE_LINES} lines`,
      );
    }

    const normalizePath = (path, description, allowRepositoryRoot = false) => {
      const absolute = resolveRepositoryPath(path, description);
      const normalized = relative(root, absolute).replaceAll("\\", "/").replace(/\/+$/u, "");
      if (normalized.length === 0) {
        if (allowRepositoryRoot) {
          return ".";
        }
        fail(`${description} must not be the repository root`);
      }
      return normalized;
    };
    const normalizedRoots = roots.map((path) =>
      normalizePath(path, `${language} source root`, true),
    );
    const normalizedGeneratedPrefixes = generatedPrefixes.map((path) =>
      normalizePath(path, `${language} generated source prefix`),
    );
    for (const sourceRoot of normalizedRoots) {
      assertRepositoryDirectory(sourceRoot, `${language} source root`);
    }
    const trackedLanguageFiles = [...loadTrackedFiles()]
      .map((path) => path.replaceAll("\\", "/"))
      .filter(
        (path) =>
          extensions.some((extension) => path.endsWith(extension)) && isSourcePath(path),
      );
    for (const prefix of normalizedGeneratedPrefixes) {
      if (!/(?:^|\/)(?:gen|generated)(?:[./_-]|\/|$)/iu.test(prefix)) {
        fail(
          `${language} generated source prefix ${prefix} must identify a gen or generated path`,
        );
      }
      if (!trackedLanguageFiles.some((path) => pathIsInside(path, prefix))) {
        fail(
          `${language} generated source prefix ${prefix} does not match a tracked source file`,
        );
      }
    }
    const uncoveredLanguageFiles = trackedLanguageFiles.filter(
      (path) =>
        !normalizedRoots.some(
          (sourceRoot) => sourceRoot === "." || pathIsInside(path, sourceRoot),
        ) &&
        !normalizedGeneratedPrefixes.some((prefix) => pathIsInside(path, prefix)),
    );
    if (uncoveredLanguageFiles.length !== 0) {
      fail(
        `${language} source roots do not govern tracked source ${uncoveredLanguageFiles[0]}`,
      );
    }
    const sourceFiles = trackedLanguageFiles
      .filter(
        (path) =>
          normalizedRoots.some(
            (sourceRoot) => sourceRoot === "." || pathIsInside(path, sourceRoot),
          ) &&
          !normalizedGeneratedPrefixes.some((prefix) => pathIsInside(path, prefix)),
      )
      .sort();
    if (sourceFiles.length === 0) {
      fail(`${language} source policy found no governed source files`);
    }
    const sourceFileSet = new Set(sourceFiles);
    const normalizedFacadeFiles = new Set(
      facadeFiles.map((path) => normalizePath(path, `${language} facade file`)),
    );
    for (const path of normalizedFacadeFiles) {
      if (!sourceFileSet.has(path)) {
        fail(`${language} facade file ${path} is not a governed source file`);
      }
    }

    const baseline = new Map();
    if (baselinePath !== null) {
      const normalizedBaselinePath = normalizePath(
        baselinePath,
        `${language} source baseline path`,
      );
      for (const [index, line] of readText(normalizedBaselinePath).split("\n").entries()) {
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#")) {
          continue;
        }
        const fields = line.split("\t");
        if (fields.length !== 2 || !/^[1-9][0-9]*$/u.test(fields[1])) {
          fail(`${language} source baseline line ${index + 1} must be path<TAB>positive-lines`);
        }
        const path = normalizePath(
          fields[0],
          `${language} source baseline line ${index + 1} path`,
        );
        const allowedLines = Number(fields[1]);
        if (!Number.isSafeInteger(allowedLines)) {
          fail(`${language} source baseline line ${index + 1} exceeds the safe integer range`);
        }
        if (baseline.has(path)) {
          fail(`${language} source baseline path ${path} is duplicated`);
        }
        if (!sourceFileSet.has(path)) {
          fail(`${language} source baseline path ${path} is not a governed source file`);
        }
        baseline.set(path, allowedLines);
      }
    }

    const lineCount = (text) => {
      if (text.length === 0) {
        return 0;
      }
      const lines = text.split("\n").length;
      return text.endsWith("\n") ? lines - 1 : lines;
    };
    const assertFileLimits = (path, text) => {
      const isTest = isTestPath(path);
      const lines = lineCount(text);
      const isFacade = normalizedFacadeFiles.has(path) || inferredFacadePath(path);
      if (!isTest && isFacade && lines > facadeHardLines) {
        fail(`${path} has ${lines} lines, exceeding the facade hard limit ${facadeHardLines}`);
      }
      const target = isTest ? testTargetLines : productionTargetLines;
      const hardLimit = isTest ? testHardLines : productionHardLines;
      if (lines > hardLimit) {
        fail(`${path} has ${lines} lines, exceeding its hard limit ${hardLimit}`);
      }
      const allowedLines = baseline.get(path);
      if (lines > target && allowedLines === undefined) {
        fail(`${path} has ${lines} lines and requires a shrinking-only baseline above ${target}`);
      }
      if (allowedLines !== undefined && allowedLines <= target) {
        fail(`${path} baseline ${allowedLines} is stale because it is not above target ${target}`);
      }
      if (allowedLines !== undefined && lines > allowedLines) {
        fail(`${path} grew from its baseline ${allowedLines} to ${lines} lines`);
      }
      if (allowedLines !== undefined && lines <= target) {
        fail(`${path} baseline is stale because the file is now within target ${target}`);
      }
      return { isFacade, isTest };
    };
    return { assertFileLimits, sourceFiles };
  };

  const assertBooleanPolicyOptions = (language, options) => {
    for (const [name, value] of Object.entries(options)) {
      if (typeof value !== "boolean") {
        fail(`${language} source ${name} policy must be a boolean`);
      }
      if (!value) {
        fail(`${language} source ${name} policy is mandatory and cannot be disabled`);
      }
    }
  };

  const assertLanguageConfigurationPolicy = (language, configuration) => {
    if (
      configuration === null ||
      typeof configuration !== "object" ||
      Array.isArray(configuration)
    ) {
      fail(`${language} source policy requires a configuration text policy`);
    }
    const files = configuration.files;
    if (
      !Array.isArray(files) ||
      files.length === 0 ||
      files.some((entry) => {
        const requiredCount = Array.isArray(entry?.required) ? entry.required.length : 0;
        const requiredMatchCount = Array.isArray(entry?.requiredMatches)
          ? entry.requiredMatches.length
          : 0;
        return requiredCount + requiredMatchCount === 0;
      })
    ) {
      fail(`${language} configuration policy must require evidence from every file`);
    }
    assertTextPolicy(configuration);
  };

  const assertTypeScriptSourcePolicy = (policy = {}) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("TypeScript source policy must be an object");
    }
    const {
      tsconfigPaths = ["tsconfig.json"],
      staticAnalysis,
      verification,
      forbidAny = true,
      forbidSuppressions = true,
      forbidUnsafeAssertions = true,
      forbidInlineTests = true,
      forbidWildcardSurfaces = true,
      forbidGenericErrors = true,
      forbidSubstantiveFacades = true,
    } = policy;
    assertBooleanPolicyOptions("TypeScript", {
      forbidAny,
      forbidSuppressions,
      forbidUnsafeAssertions,
      forbidInlineTests,
      forbidWildcardSurfaces,
      forbidGenericErrors,
      forbidSubstantiveFacades,
    });
    if (
      !Array.isArray(tsconfigPaths) ||
      tsconfigPaths.length === 0 ||
      tsconfigPaths.some((path) => typeof path !== "string" || path.length === 0) ||
      new Set(tsconfigPaths).size !== tsconfigPaths.length
    ) {
      fail("TypeScript tsconfigPaths policy must be a non-empty array of unique paths");
    }
    const requiredCompilerOptions = [
      "strict",
      "noImplicitAny",
      "noUncheckedIndexedAccess",
      "exactOptionalPropertyTypes",
      "useUnknownInCatchVariables",
      "noImplicitOverride",
      "noFallthroughCasesInSwitch",
    ];
    for (const path of tsconfigPaths) {
      let configuration;
      try {
        const withoutComments = scrubJavaScriptCommentsAndStrings(readText(path), {
          preserveStrings: true,
        });
        configuration = JSON.parse(withoutComments.replace(/,\s*([}\]])/gu, "$1"));
      } catch {
        fail(`${path} is not valid JSON-with-comments`);
      }
      if (
        configuration === null ||
        typeof configuration !== "object" ||
        Array.isArray(configuration) ||
        configuration.compilerOptions === null ||
        typeof configuration.compilerOptions !== "object" ||
        Array.isArray(configuration.compilerOptions)
      ) {
        fail(`${path} must define compilerOptions`);
      }
      for (const option of requiredCompilerOptions) {
        if (configuration.compilerOptions[option] !== true) {
          fail(`${path} compilerOptions.${option} must be explicitly true`);
        }
      }
    }
    assertLanguageConfigurationPolicy("TypeScript static analysis", staticAnalysis);
    const isTypeScriptTest = (path) =>
      /(?:^|\/)(?:test|tests|__tests__)\//u.test(path) ||
      /(?:\.(?:test|spec)|_(?:test|tests))\.(?:cts|mts|tsx?|ts)$/u.test(path);
    const isTypeScriptFacade = (path) => /(?:^|\/)index\.(?:cts|mts|tsx?|ts)$/u.test(path);
    const state = createSourcePolicyState({
      language: "TypeScript",
      policy,
      extensions: [".ts", ".tsx", ".mts", ".cts"],
      isTestPath: isTypeScriptTest,
      inferredFacadePath: isTypeScriptFacade,
    });
    const wildcardSurface = /(?:^|\n)[ \t]*(?:export[ \t]+\*(?:[ \t]+from)?|import[ \t]+\*[ \t]+as\b)/mu;
    const inlineTest = /(?:^|[^A-Za-z0-9_$.])(?:describe|it|test)[ \t\n]*\(/u;
    const substantiveFacade = /(?:^|\n)[ \t]*(?:export[ \t]+)?(?:async[ \t]+)?(?:function|class|enum|namespace|const|let|var)\b/mu;
    const nonNullAssertion = /[A-Za-z0-9_)\]}][ \t]*!(?!=)/u;
    const unsafeAssertion = /\bas[ \t\n]+(?:any|unknown|never)\b/u;
    const genericError = /\bthrow[ \t\n]+new[ \t\n]+Error[ \t\n]*\(|\bPromise\.reject[ \t\n]*\([ \t\n]*new[ \t\n]+Error[ \t\n]*\(/u;
    const stringFailure = /\bthrow[ \t\n]*["'`]|\bPromise\.reject[ \t\n]*\([ \t\n]*["'`]/u;
    for (const path of state.sourceFiles) {
      const text = readText(path);
      const source = scrubJavaScriptCommentsAndStrings(text);
      const commentFreeSource = scrubJavaScriptCommentsAndStrings(text, {
        preserveStrings: true,
      });
      const directiveSource = scrubJavaScriptCommentsAndStrings(text, {
        preserveComments: true,
      });
      const { isFacade, isTest } = state.assertFileLimits(path, text);
      const hasForbiddenSuppression =
        /\/\/[^\n]*(?:@ts-ignore\b|eslint-(?:disable|disable-line|disable-next-line)\b)/u.test(directiveSource) ||
        /\/\*[\s\S]*?(?:@ts-ignore\b|eslint-(?:disable|disable-line|disable-next-line)\b)[\s\S]*?\*\//u.test(directiveSource);
      if (forbidSuppressions && hasForbiddenSuppression) {
        fail(`${path} contains a forbidden TypeScript or ESLint suppression`);
      }
      for (const line of directiveSource.split("\n")) {
        const directive = /^[ \t]*\/\/[ \t]*@ts-expect-error\b(.*)$/u.exec(line);
        if (directive === null) {
          continue;
        }
        if (!isTest) {
          fail(`${path} may use @ts-expect-error only in a separate test file`);
        }
        if (!/^[ \t]*(?::|--)[ \t]+\S/u.test(directive[1])) {
          fail(`${path} @ts-expect-error requires an explanation`);
        }
      }
      if (forbidAny && /\bany\b/u.test(source)) {
        fail(`${path} contains forbidden TypeScript any`);
      }
      if (forbidWildcardSurfaces && wildcardSurface.test(source)) {
        fail(`${path} contains a wildcard import or export`);
      }
      if (!isTest && forbidInlineTests && inlineTest.test(source)) {
        fail(`${path} must keep test implementations in a separate test file`);
      }
      if (!isTest && forbidUnsafeAssertions && (unsafeAssertion.test(source) || nonNullAssertion.test(source))) {
        fail(`${path} contains a forbidden unsafe TypeScript assertion`);
      }
      if (!isTest && forbidGenericErrors && (genericError.test(source) || stringFailure.test(commentFreeSource))) {
        fail(`${path} contains a forbidden untyped TypeScript failure`);
      }
      if (!isTest && isFacade && forbidSubstantiveFacades && substantiveFacade.test(source)) {
        fail(`${path} must remain an explicit import, export, and type-only facade`);
      }
    }
    assertLanguageVerificationPolicy(
      "TypeScript",
      verification,
      ["typecheck", "lint", "test"],
    );
    reportPolicy("typescript");
  };

  const assertSwiftSourcePolicy = (policy = {}) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("Swift source policy must be an object");
    }
    const {
      configuration,
      verification,
      forbidSuppressions = true,
      forbidUnsafeOperations = true,
      forbidInlineTests = true,
      forbidGenericErrors = true,
      forbidSubstantiveFacades = true,
      requireTypedThrows = true,
      forbidConcurrencyEscapeHatches = true,
      vendoredSources = [],
      auditedConcurrencyBridges = [],
    } = policy;
    assertBooleanPolicyOptions("Swift", {
      forbidSuppressions,
      forbidUnsafeOperations,
      forbidInlineTests,
      forbidGenericErrors,
      forbidSubstantiveFacades,
      requireTypedThrows,
      forbidConcurrencyEscapeHatches,
    });
    assertLanguageConfigurationPolicy("Swift", configuration);
    if (!Array.isArray(vendoredSources) || !Array.isArray(auditedConcurrencyBridges)) {
      fail("Swift vendored sources and audited concurrency bridges must be arrays");
    }
    const verifiedExternalPrefixes = [];
    for (const entry of vendoredSources) {
      const { path, digest, noticePath } = entry ?? {};
      if (
        typeof path !== "string" ||
        !/(?:^|\/)Vendor\/[A-Za-z0-9_.-]+$/u.test(path) ||
        typeof digest !== "string" ||
        !/^[0-9a-f]{64}$/u.test(digest) ||
        typeof noticePath !== "string" ||
        verifiedExternalPrefixes.includes(path)
      ) {
        fail("Swift vendored source declaration must name a unique Vendor directory and SHA-256 digest");
      }
      requireTracked(noticePath);
      assertContains(noticePath, path.slice(path.lastIndexOf("/") + 1));
      const snapshot = [...snapshotDirectory(path)].sort(([left], [right]) =>
        left.localeCompare(right),
      );
      if (
        snapshot.length === 0 ||
        ![...loadTrackedFiles()].some(
          (file) => file.endsWith(".swift") && pathIsInside(file, path),
        )
      ) {
        fail(`Swift vendored source ${path} must contain tracked Swift source`);
      }
      const observed = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      if (observed !== digest) {
        fail(`Swift vendored source ${path} differs from its reviewed tree digest`);
      }
      verifiedExternalPrefixes.push(path);
    }
    const auditedBridges = new Map();
    const allowedBridgeTokens = new Set([
      "@unchecked Sendable",
      "@preconcurrency import NetworkExtension",
    ]);
    for (const entry of auditedConcurrencyBridges) {
      const { path, digest, reason, tokens } = entry ?? {};
      if (
        typeof path !== "string" ||
        typeof digest !== "string" ||
        !/^[0-9a-f]{64}$/u.test(digest) ||
        typeof reason !== "string" ||
        reason.length < 40 ||
        !Array.isArray(tokens) ||
        tokens.length === 0 ||
        tokens.some((token) => !allowedBridgeTokens.has(token)) ||
        new Set(tokens).size !== tokens.length ||
        auditedBridges.has(path) ||
        /(?:^|\/)(?:Tests|[A-Za-z0-9_-]+Tests)\//u.test(path) ||
        verifiedExternalPrefixes.some((prefix) => pathIsInside(path, prefix))
      ) {
        fail("Swift audited concurrency bridge must name a unique file, exact tokens, and review reason");
      }
      requireTracked(path);
      if (fingerprintFile(path) !== digest) {
        fail(`Swift audited concurrency bridge ${path} differs from its reviewed file digest`);
      }
      auditedBridges.set(path, tokens);
    }
    const isSwiftTest = (path) =>
      /(?:^|\/)(?:Tests|[A-Za-z0-9_-]+Tests)\//u.test(path);
    const state = createSourcePolicyState({
      language: "Swift",
      policy,
      extensions: [".swift"],
      isTestPath: isSwiftTest,
      // Package.swift is a build manifest validated through configuration
      // policy, not an implementation module subject to source layout rules.
      isSourcePath: (path) =>
        !/(?:^|\/)Package\.swift$/u.test(path) &&
        !verifiedExternalPrefixes.some((prefix) => pathIsInside(path, prefix)),
    });
    // Swift's prefix negation may follow `if`, `guard`, or `while`. A postfix
    // force unwrap is adjacent to its operand; checking adjacency preserves
    // the unsafe-operation gate without rejecting ordinary Boolean conditions.
    const unsafeOperation = /\b(?:try|as)[ \t]*!|[A-Za-z0-9_)\]}]!(?!=)/u;
    const crashOperation = /\b(?:fatalError|preconditionFailure|assertionFailure)[ \t\n]*\(/u;
    const inlineTest = /\bXCTestCase\b|@[A-Za-z0-9_.]*Test\b|\bfunc[ \t]+test[A-Z_]/u;
    const genericError = /\bthrow[ \t\n]+NSError[ \t\n]*\(|\bResult[ \t\n]*<[^>]+,[ \t\n]*(?:any[ \t\n]+)?Error[ \t\n]*>/u;
    const untypedThrows = /\bthrows\b(?![ \t\n]*\()/u;
    const substantiveFacade = /(?:^|\n)[ \t]*(?:(?:public|package|internal|private|fileprivate|open|final|indirect|nonisolated|isolated|distributed|static|class|mutating|nonmutating|override|required|convenience)[ \t]+)*(?:func|class|struct|enum|actor|protocol|extension|let|var)\b/mu;
    for (const path of state.sourceFiles) {
      const text = readText(path);
      const source = scrubSlashCommentsAndStrings(text);
      const directiveSource = scrubSlashCommentsAndStrings(text, {
        preserveComments: true,
      });
      const { isFacade, isTest } = state.assertFileLimits(path, text);
      const hasSwiftLintSuppression =
        /\/\/[^\n]*swiftlint[ \t]*:[ \t]*disable\b/u.test(directiveSource) ||
        /\/\*[\s\S]*?swiftlint[ \t]*:[ \t]*disable\b[\s\S]*?\*\//u.test(directiveSource);
      if (forbidSuppressions && hasSwiftLintSuppression) {
        fail(`${path} contains a forbidden SwiftLint suppression`);
      }
      if (!isTest && forbidInlineTests && inlineTest.test(source)) {
        fail(`${path} must keep test implementations in a separate test file`);
      }
      if (!isTest && forbidUnsafeOperations && (unsafeOperation.test(source) || crashOperation.test(source))) {
        fail(`${path} contains a forbidden unsafe or terminating Swift operation`);
      }
      if (!isTest && forbidGenericErrors && genericError.test(source)) {
        fail(`${path} contains a forbidden generic Swift error surface`);
      }
      if (!isTest && requireTypedThrows && untypedThrows.test(source)) {
        fail(`${path} must use typed throws or a typed Result`);
      }
      if (!isTest && forbidConcurrencyEscapeHatches) {
        const observed = [...source.matchAll(/@unchecked[ \t]+Sendable\b|@preconcurrency[ \t]+import[ \t]+NetworkExtension\b|@preconcurrency\b/gu)]
          .map(([token]) => token.replace(/[ \t]+/gu, " "));
        const allowed = auditedBridges.get(path) ?? [];
        if (observed.length !== allowed.length ||
          observed.some((token) => !allowed.includes(token))) {
          fail(`${path} contains a forbidden Swift concurrency escape hatch`);
        }
      }
      if (!isTest && isFacade && forbidSubstantiveFacades && substantiveFacade.test(source)) {
        fail(`${path} must remain a declaration-and-re-export-only Swift facade`);
      }
    }
    for (const path of auditedBridges.keys()) {
      if (!state.sourceFiles.includes(path)) {
        fail(`Swift audited concurrency bridge ${path} is not governed source`);
      }
    }
    assertLanguageVerificationPolicy(
      "Swift",
      verification,
      ["format", "lint", "build", "test"],
    );
    reportPolicy("swift");
  };

  const assertKotlinHouseStyle = (houseStyle, sourceFiles) => {
    const gradleBuildFiles = houseStyle?.gradleBuildFiles;
    const trackedPaths = loadTrackedFiles();
    if (
      !Array.isArray(gradleBuildFiles) ||
      gradleBuildFiles.length === 0 ||
      gradleBuildFiles.some(
        (path) => typeof path !== "string" ||
          !/(?:^|\/)build\.gradle\.kts$/u.test(path) ||
          !trackedPaths.has(path),
      ) ||
      new Set(gradleBuildFiles).size !== gradleBuildFiles.length
    ) {
      fail("Kotlin house style requires distinct tracked Gradle Kotlin build files");
    }

    const editorConfig = readText(".editorconfig")
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && !line.startsWith(";"))
      .join("\n");
    const styleStart = editorConfig.length - KOTLIN_STYLE_SECTION.length;
    const earlierSettings = editorConfig.slice("root = true\n".length, styleStart);
    // EditorConfig applies matching sections in order. Keep the Kotlin section
    // last so broader settings for other languages cannot override its keys.
    if (
      !editorConfig.startsWith("root = true\n") ||
      !editorConfig.endsWith(`\n${KOTLIN_STYLE_SECTION}`) ||
      /^(?:root\s*=|ktlint_|ij_kotlin_)/imu.test(earlierSettings)
    ) {
      fail(".editorconfig must end with the ReallyMe Kotlin style section");
    }

    const lintProjects = new Set(gradleBuildFiles.map((path) => posix.dirname(path)));
    const gradleProjects = new Set([...trackedPaths]
      .filter((path) => /(?:^|\/)(?:build|settings)\.gradle(?:\.kts)?$/u.test(path))
      .map((path) => posix.dirname(path)));
    for (const sourcePath of sourceFiles) {
      // A nested Gradle module or independent build owns its sources even
      // when an ancestor already has ktlint configured.
      let project = posix.dirname(sourcePath);
      while (project !== "." && !gradleProjects.has(project)) {
        project = posix.dirname(project);
      }
      if (!lintProjects.has(project)) {
        fail(`${sourcePath} is outside the declared Kotlin house-style Gradle projects`);
      }
    }

    const kotlinScripts = [...trackedPaths].filter((path) => path.endsWith(".kts"));
    const kotlinPaths = [
      ...sourceFiles,
      ...kotlinScripts,
    ];
    for (const path of trackedPaths) {
      if (!path.endsWith("/.editorconfig")) continue;
      const directory = path.slice(0, -"/.editorconfig".length);
      if (kotlinPaths.some((sourcePath) => pathIsInside(sourcePath, directory))) {
        fail(`${path} can override ReallyMe Kotlin house style`);
      }
    }

    const engineVersion = escapeRegExpLiteral(KTLINT_VERSION);
    const pinnedEngine = new RegExp(
      `(?:^|\\n)[ \\t]*ktlint[ \\t]*\\{\\s*version\\.set\\("${engineVersion}"\\)`,
      "u",
    );
    for (const path of gradleBuildFiles) {
      const build = scrubCommentsForAssertion(path, readText(path));
      // Capture the resolved pin. Only the shared policy may specify a range.
      const plugin = /^[ \t]*id\("org\.jlleitschuh\.gradle\.ktlint"\) version "([^"\r\n]+)"[ \t]*$/mu.exec(build);
      if (!plugin || !caretIncludes(KTLINT_GRADLE_PLUGIN_RANGE, plugin[1]) || !pinnedEngine.test(build)) {
        fail(`${path} must apply the ReallyMe ktlint plugin and engine pins (exact plugin version satisfying ${KTLINT_GRADLE_PLUGIN_RANGE}, engine ${KTLINT_VERSION})`);
      }
      if (/\b(?:ignoreFailures|baseline|additionalEditorconfig(?:File|Properties)?)\s*[.=({]/u.test(build)) {
        fail(`${path} must not configure a ktlint bypass or EditorConfig override`);
      }
    }

    const ktlintSuppression = new RegExp(
      `${KOTLIN_SUPPRESS_ANNOTATION.source}[^)]*"ktlint(?::[^"\n]*)?"`,
      "iu",
    );
    for (const path of kotlinScripts) {
      if (ktlintSuppression.test(scrubCommentsForAssertion(path, readText(path)))) {
        fail(`${path} contains a forbidden ktlint suppression`);
      }
    }
  };

  const assertKotlinGradleVerification = ({ command, args, roles, options }) => {
    const executable = command.replaceAll("\\", "/");
    if (!/(?:^|\/)gradlew?(?:\.bat)?$/iu.test(executable)) {
      // Repository adapters can verify platform-specific workflow jobs.
      return;
    }
    if (
      !executable.includes("/") ||
      !/\/gradlew(?:\.bat)?$/iu.test(executable) ||
      /^(?:\/|[A-Za-z]:\/)/u.test(executable)
    ) {
      fail("Kotlin verification must invoke the repository's Gradle wrapper");
    }
    const cwd = options.cwd === undefined
      ? root
      : assertRepositoryDirectory(options.cwd, "Kotlin Gradle verification working directory");
    const wrapper = relative(root, resolve(cwd, executable)).replaceAll("\\", "/");
    assertRegularFile(wrapper);
    if (!loadTrackedFiles().has(wrapper)) {
      fail(`${wrapper} must be tracked for Kotlin Gradle verification`);
    }
    if (args.some((arg) =>
      /^--(?:dry-run|task-graph|exclude-task)(?:=|$)|^-x|^-[qdisvw]*m[qdisvw]*$/u.test(arg),
    )) {
      fail("Kotlin Gradle verification must execute its tasks without exclusions");
    }
    if (args.some((arg) => /(?:^|:)ktlint\w*Format$/u.test(arg))) {
      fail("Kotlin Gradle verification must leave Kotlin sources untouched");
    }
    const verifiesTests = roles.includes("test");
    if (verifiesTests && args.some((arg) => /^--tests(?:=|$)/u.test(arg))) {
      fail("Kotlin Gradle verification must run the complete test suite");
    }
    const requiredTask = verifiesTests ? /^check$/u : /^(?:check|ktlintCheck)$/u;
    const optionsWithValues = new Set([
      "-p", "-g", "-I", "-c", "-b", "--project-dir", "--gradle-user-home",
      "--init-script", "--settings-file", "--build-file", "--include-build",
      "--project-cache-dir", "--max-workers", "--priority", "--console",
      "--warning-mode", "--dependency-verification", "--tests",
    ]);
    if (
      (verifiesTests || roles.includes("format")) &&
      !args.some((arg, index) =>
        /^:?(?:[\w.-]+:)*[\w.-]+$/u.test(arg) &&
        requiredTask.test(arg.split(":").at(-1)) &&
        !optionsWithValues.has(args[index - 1]),
      )
    ) {
      fail(verifiesTests
        ? "Kotlin Gradle test verification must run check"
        : "Kotlin Gradle formatting verification must run check or ktlintCheck");
    }
  };

  const assertKotlinSourcePolicy = (policy = {}) => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("Kotlin source policy must be an object");
    }
    const {
      configuration,
      verification,
      houseStyle,
      forbidSuppressions = true,
      forbidUnsafeOperations = true,
      forbidInlineTests = true,
      forbidWildcardImports = true,
      forbidGenericErrors = true,
      forbidSubstantiveFacades = true,
      forbidLateinit = true,
    } = policy;
    assertBooleanPolicyOptions("Kotlin", {
      forbidSuppressions,
      forbidUnsafeOperations,
      forbidInlineTests,
      forbidWildcardImports,
      forbidGenericErrors,
      forbidSubstantiveFacades,
      forbidLateinit,
    });
    assertLanguageConfigurationPolicy("Kotlin", configuration);
    const isKotlinTest = (path) =>
      /(?:^|\/)src\/(?:test|androidTest|commonTest|[A-Za-z0-9_]+Test)\//u.test(path);
    const state = createSourcePolicyState({
      language: "Kotlin",
      policy,
      // Gradle Kotlin scripts are build configuration and are validated by the
      // configuration policy. Authored Kotlin implementation uses .kt files.
      extensions: [".kt"],
      isTestPath: isKotlinTest,
    });
    if (houseStyle !== undefined) {
      assertKotlinHouseStyle(houseStyle, state.sourceFiles);
    }
    const wildcardImport = /(?:^|\n)[ \t]*import[ \t]+[^\n;]*\.\*[ \t]*(?:;|$)/mu;
    const inlineTest = /@(Test|ParameterizedTest|RepeatedTest|TestFactory)\b|\b(?:kotlin\.test|org\.junit)\b/u;
    const unsafeOperation = /!!/u;
    const suppressionAnnotation = houseStyle === undefined
      ? /@Suppress[ \t\n]*\(/u
      : KOTLIN_SUPPRESS_ANNOTATION;
    const terminatingOperation = /\b(?:error|TODO|check|checkNotNull|require|requireNotNull)[ \t\n]*\(/u;
    const genericError = /\b(?:Exception|RuntimeException|IllegalArgumentException|IllegalStateException)[ \t\n]*\(/u;
    const substantiveFacade = /(?:^|\n)[ \t]*(?:(?:public|internal|private|protected|expect|actual|final|open|abstract|sealed|data|value|inline|suspend|operator|infix|tailrec|external|const|lateinit)[ \t]+)*(?:fun|class|interface|object|enum[ \t]+class|typealias|val|var)\b/mu;
    for (const path of state.sourceFiles) {
      const text = readText(path);
      const source = scrubSlashCommentsAndStrings(text);
      const { isFacade, isTest } = state.assertFileLimits(path, text);
      if (forbidSuppressions && suppressionAnnotation.test(source)) {
        fail(`${path} contains a forbidden Kotlin suppression`);
      }
      if (forbidWildcardImports && wildcardImport.test(source)) {
        fail(`${path} contains a wildcard Kotlin import`);
      }
      if (!isTest && forbidInlineTests && inlineTest.test(source)) {
        fail(`${path} must keep test implementations in a separate test file`);
      }
      if (!isTest && forbidUnsafeOperations) {
        if (unsafeOperation.test(source) || terminatingOperation.test(source)) {
          fail(`${path} contains a forbidden unsafe or terminating Kotlin operation`);
        }
        for (const line of source.split("\n")) {
          if (!/^[ \t]*import\b/u.test(line) && /\bas[ \t]+(?!\?)/u.test(line)) {
            fail(`${path} contains a forbidden unsafe Kotlin cast`);
          }
        }
      }
      // A typed domain exception may inherit the platform exception base.
      // Only its no-argument superclass constructor is exempt; direct generic
      // exception construction remains forbidden and compilation checks syntax.
      const sourceWithoutExceptionBases = source.replaceAll(
        /:[ \t]*(?:Exception|RuntimeException)[ \t]*\([ \t]*\)/gu,
        ": TypedExceptionBase()",
      );
      if (!isTest && forbidGenericErrors && genericError.test(sourceWithoutExceptionBases)) {
        fail(`${path} contains a forbidden generic Kotlin error`);
      }
      if (!isTest && forbidLateinit && /\blateinit\b/u.test(source)) {
        fail(`${path} contains forbidden Kotlin lateinit state`);
      }
      if (!isTest && isFacade && forbidSubstantiveFacades && substantiveFacade.test(source)) {
        fail(`${path} must remain a declaration-and-re-export-only Kotlin facade`);
      }
    }
    assertLanguageVerificationPolicy(
      "Kotlin",
      verification,
      ["format", "static-analysis", "compile", "test"],
      houseStyle === undefined ? undefined : assertKotlinGradleVerification,
    );
    reportPolicy("kotlin");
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

  const validateGeneratedArtifactsPolicy = (regeneration) => {
    const generatedPaths = regeneration?.generatedPaths ?? [];
    const commands = regeneration?.commands ?? [];
    if (!Array.isArray(generatedPaths) || generatedPaths.length === 0) {
      fail("generated artifact freshness check requires at least one generated path");
    }
    if (generatedPaths.some((path) => typeof path !== "string" || path.length === 0)) {
      fail("generated artifact paths must be non-empty strings");
    }
    if (!Array.isArray(commands) || commands.length === 0) {
      fail("generated artifact freshness check requires at least one regeneration command");
    }
    const normalizedPaths = generatedPaths.map((path) =>
      relative(root, assertRepositoryDirectory(path, "generated artifact path")).replaceAll(
        "\\",
        "/",
      ),
    );
    if (normalizedPaths.some((path) => path.length === 0 || path === ".")) {
      fail("generated artifact paths must not include the repository root");
    }
    for (const [index, path] of normalizedPaths.entries()) {
      if (
        normalizedPaths.some(
          (candidate, candidateIndex) =>
            candidateIndex !== index && pathIsInside(path, candidate),
        )
      ) {
        fail("generated artifact paths must not overlap");
      }
    }
    for (const entry of commands) {
      if (!Array.isArray(entry) || entry.length < 2 || entry.length > 3) {
        fail("regeneration commands must be [command, args, options?] tuples");
      }
      const [command, args] = entry;
      if (
        typeof command !== "string" ||
        command.length === 0 ||
        !Array.isArray(args) ||
        args.some((arg) => typeof arg !== "string")
      ) {
        fail("regeneration commands require a command and string arguments");
      }
      const options = entry[2];
      if (
        options !== undefined &&
        (options === null || typeof options !== "object" || Array.isArray(options))
      ) {
        fail("regeneration command options must be an object");
      }
    }
    return { generatedPaths: normalizedPaths, commands };
  };

  const assertGeneratedArtifactsFresh = (regeneration) => {
    const { generatedPaths, commands } = validateGeneratedArtifactsPolicy(regeneration);

    const snapshotsBefore = new Map(
      generatedPaths.map((path) => [path, snapshotDirectory(path)]),
    );
    const repositoryBefore = requireTrackedFiles
      ? snapshotRepositoryFilesOutside(generatedPaths)
      : null;
    runCommands(commands);
    for (const path of generatedPaths) {
      assertSnapshotsEqual(path, snapshotsBefore.get(path), snapshotDirectory(path));
    }
    if (repositoryBefore !== null) {
      assertRepositorySnapshotsEqual(
        repositoryBefore,
        snapshotRepositoryFilesOutside(generatedPaths),
      );
    }
  };

  const classifyProtoScalars = (protoSchema, protoText, scalarFieldClassifications) => {
    if (!Array.isArray(scalarFieldClassifications)) {
      fail("generated proto scalar field classifications must be an array");
    }
    const classifications = scalarFieldClassifications.map((entry) => {
      if (
        entry !== null &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        typeof entry.message === "string" &&
        /^[A-Za-z_][A-Za-z0-9_]*$/u.test(entry.message) &&
        typeof entry.field === "string" &&
        /^[A-Za-z_][A-Za-z0-9_]*$/u.test(entry.field) &&
        (entry.kind === "bytes" || entry.kind === "string") &&
        (entry.sensitivity === "sensitive" || entry.sensitivity === "public") &&
        Object.keys(entry).every((key) =>
          ["message", "field", "kind", "sensitivity"].includes(key),
        )
      ) {
        return {
          field: entry.field,
          kind: entry.kind,
          message: entry.message,
          sensitivity: entry.sensitivity,
        };
      }
      fail(
        "generated proto scalar classifications require { message, field, kind, sensitivity } objects",
      );
    });
    const classificationKeys = new Set();
    for (const entry of classifications) {
      const key = `${entry.message}.${entry.field}:${entry.kind}`;
      if (classificationKeys.has(key)) {
        fail(`generated proto scalar classification is duplicated for ${key}`);
      }
      classificationKeys.add(key);
    }
    const scalarSchemaKeys = new Set();
    if (/\bextend\s+[.A-Za-z_][.A-Za-z0-9_]*\s*\{/u.test(protoText)) {
      fail(`${protoSchema} protobuf extensions require an explicit scalar-classifier extension`);
    }
    for (const { name, body } of extractProtoBlocks(protoText, "message")) {
      if (/\b(?:message|group)\s+[A-Za-z_][A-Za-z0-9_]*\b[^;{}]*\{/u.test(body)) {
        fail(`${protoSchema} nested messages or groups require an explicit scalar-classifier extension`);
      }
      if (/\bmap\s*<\s*(?:string\s*,|[A-Za-z_][A-Za-z0-9_]*\s*,\s*(?:bytes|string)\s*>)/u.test(body)) {
        fail(`${protoSchema} maps with bytes/string members require an explicit scalar-classifier extension`);
      }
      for (const fieldMatch of body.matchAll(
        /(?:^|[;{}])\s*(?:(?:optional|required|repeated)\s+)?(bytes|string)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\d+\s*(?=[\[;])/gu,
      )) {
        scalarSchemaKeys.add(`${name}.${fieldMatch[2]}:${fieldMatch[1]}`);
      }
    }
    for (const key of scalarSchemaKeys) {
      if (!classificationKeys.has(key)) {
        fail(`${protoSchema} has unclassified protobuf scalar field ${key}`);
      }
    }
    for (const key of classificationKeys) {
      if (!scalarSchemaKeys.has(key)) {
        fail(`generated proto scalar classification is stale for ${key}`);
      }
    }
    return classifications.filter(({ sensitivity }) => sensitivity === "sensitive");
  };

  const assertGeneratedProtoHardeningPolicy = (policy) => {
    const {
      protoSchema,
      generatedRust,
      scalarFieldClassifications,
      bufGen = "buf.gen.yaml",
      buffaVersion,
    } = policy ?? {};
    const supportedKeys = ["protoSchema", "generatedRust", "scalarFieldClassifications", "bufGen", "buffaVersion"];
    if (
      policy === null || typeof policy !== "object" || Array.isArray(policy) ||
      Object.keys(policy).some((key) => !supportedKeys.includes(key))
    ) {
      fail("configure native Buffa hardening with protoSchema, generatedRust and scalarFieldClassifications; remove legacy hardening script settings");
    }
    for (const [name, path] of Object.entries({ protoSchema, generatedRust, bufGen })) {
      if (typeof path !== "string" || path.trim().length === 0) {
        fail(`native Buffa hardening policy requires a ${name} path`);
      }
    }
    if (typeof buffaVersion !== "string" || !/^\d+\.\d+\.\d+$/u.test(buffaVersion)) {
      fail("native Buffa hardening policy requires an exact Buffa version");
    }

    const protoText = scrubProtoCommentsAndStrings(readText(protoSchema));
    const sensitiveFields = classifyProtoScalars(protoSchema, protoText, scalarFieldClassifications);
    const options = assertReallyMeBuffaPlugins(bufGen);
    const generated = readText(generatedRust).replaceAll("\r\n", "\n");
    if (!generated.startsWith(`// @generated by reallyme-buffa-codegen ${buffaVersion}. DO NOT EDIT.\n`)) {
      fail(`${generatedRust} must identify the pinned native Buffa generator ${buffaVersion}`);
    }
    const source = scrubRustCommentsAndStrings(generated);
    if (/\b__reallyme_\w*/u.test(source)) {
      fail(`${generatedRust} contains a legacy hardening shim; regenerate with native Buffa`);
    }
    if (sensitiveFields.length === 0) {
      return;
    }

    // Buffa resolves selectors by protobuf path segments. Custom owners use
    // the last matching selector, so a narrower rule can replace a default.
    const matchesSelector = (selector, path) => {
      if (!/^(?:\.|\.?[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*\.*)$/u.test(selector)) {
        fail(`${bufGen} contains an invalid native Buffa protobuf selector`);
      }
      const prefix = selector === "." ? selector : `.${selector.replace(/^\.|\.+$/gu, "")}`;
      return prefix === "." || path === prefix || path.startsWith(`${prefix}.`);
    };
    const selects = (option, path) => options.some(
      ([key, selector, extra]) => key === option && selector !== undefined &&
        extra === undefined && matchesSelector(selector, path),
    );
    const booleanOption = (name, fallback) => {
      const matches = options.filter(([key]) => key === name);
      if (matches.length === 0) {
        return fallback;
      }
      if (matches.length !== 1 || matches[0].length !== 2 || !["true", "false"].includes(matches[0][1])) {
        fail(`${bufGen} must set native Buffa option ${name} at most once to true or false`);
      }
      return matches[0][1] === "true";
    };
    const zeroize = booleanOption("zeroize", false);
    const preserveUnknown = booleanOption("unknown_fields", true);
    const strictJson = booleanOption("deny_unknown_json_fields", false);
    const packageName = /\bpackage\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/u.exec(protoText)?.[1];
    const messagePaths = new Set();
    for (const { message, field, kind } of sensitiveFields) {
      const messagePath = packageName === undefined ? `.${message}` : `.${packageName}.${message}`;
      const fieldPath = `${messagePath}.${field}`;
      messagePaths.add(messagePath);
      const owner = options.findLast(
        ([key, selector]) => key === `${kind}_type_custom_in` &&
          selector !== undefined && matchesSelector(selector, fieldPath),
      );
      if (owner?.length !== 3 || owner[2].length === 0) {
        fail(`${bufGen} must configure a guarded ${kind} owner for ${fieldPath}`);
      }
      // Buffa checks the Rust owner traits and routes ProtoJSON through this
      // type's ProtoBytesJson or ProtoStringJson implementation.
      const ownerType = owner[2].replace(/\s+/gu, "");
      if (!options.some(([key, value, extra]) => key === "json_policy_type" &&
        value?.replace(/\s+/gu, "") === ownerType && extra === undefined)) {
        fail(`${bufGen} must configure json_policy_type for the guarded owner of ${fieldPath}`);
      }
    }

    // The MessageName impl binds the Rust identifier (which may be prefixed)
    // to the protobuf message whose generator settings were just verified.
    const rustMessages = new Map();
    for (const match of generated.matchAll(
      /^impl ::buffa::MessageName for ((?:r#)?[A-Za-z_][A-Za-z0-9_]*)\s*\{[^}]*?\bconst FULL_NAME:\s*&'static str\s*=\s*"([A-Za-z0-9_.]+)";/gmu,
    )) {
      if (source.startsWith("impl ::buffa::MessageName for ", match.index)) {
        rustMessages.set(`.${match[2]}`, match[1]);
      }
    }
    for (const path of messagePaths) {
      if (!zeroize && !selects("zeroize_in", path)) {
        fail(`${bufGen} must enable native zeroization for ${path}`);
      }
      if (preserveUnknown || selects("unknown_fields_in", path)) {
        fail(`${bufGen} must disable binary unknown-field storage for ${path}`);
      }
      if (!strictJson && !selects("deny_unknown_json_fields_in", path)) {
        fail(`${bufGen} must reject unknown ProtoJSON fields for ${path}`);
      }
      if (!selects("borrowed_views_only_in", path)) {
        fail(`${bufGen} must use borrowed-only Buffa views for ${path}`);
      }
      if (selects("skip_debug", path)) {
        fail(`${bufGen} must keep native Debug redaction for ${path}`);
      }
      const name = rustMessages.get(path);
      if (name === undefined) {
        fail(`${generatedRust} is missing native Buffa message ${path}`);
      }
      const drop = new RegExp(
        `^impl ::core::ops::Drop for ${name}\\s*\\{\\s*fn drop\\(&mut self\\)\\s*\\{\\s*::buffa::sensitive::Zeroize::zeroize\\(self\\);\\s*\\}\\s*\\}`,
        "mu",
      );
      if (
        !source.includes(`impl ::buffa::sensitive::Zeroize for ${name} {`) ||
        !source.includes(`impl ::buffa::sensitive::ZeroizeOnDrop for ${name} {}`) ||
        !drop.test(source)
      ) {
        fail(`${generatedRust} is missing native Buffa zeroization for ${path}`);
      }
      const message = new RegExp(`^pub struct ${name}\\s*\\{[^}]*\\}`, "mu").exec(source);
      if (message === null || /\b__buffa_unknown_fields\b/u.test(message[0])) {
        fail(`${generatedRust} must define ${path} without binary unknown-field storage`);
      }
      const deserialize = new RegExp(
        `^impl<'de> ::serde::Deserialize<'de> for ${name}\\s*\\{[\\s\\S]*?^\\}`,
        "mu",
      ).exec(source);
      if (!deserialize?.[0].includes("::buffa::sensitive::JsonErrorReason::UnknownField")) {
        fail(`${generatedRust} must reject unknown ProtoJSON fields for ${path}`);
      }
      const debug = new RegExp(`^impl ::core::fmt::Debug for ${name}\\s*\\{[\\s\\S]*?^\\}`, "mu").exec(source);
      const debugBody = debug === null ? "" : generated.slice(debug.index, debug.index + debug[0].length);
      const fields = [...debugBody.matchAll(/\.field\s*\(/gu)];
      if (fields.length === 0 || fields.some(({ index }) =>
        !/^\.field\(\s*"[A-Za-z_][A-Za-z0-9_]*",\s*&::core::format_args!\("\[REDACTED\]"\),?\s*\)/u
          .test(debugBody.slice(index)),
      )) {
        fail(`${generatedRust} is missing native Buffa Debug redaction for ${path}`);
      }
    }
  };

  const assertWorkflowToolVersion = (workflow, name, expectedVersion) => {
    if (
      expectedVersion !== null &&
      (typeof expectedVersion !== "string" || !/^\d+\.\d+\.\d+$/u.test(expectedVersion))
    ) {
      fail(`${name} policy version must be an exact semantic version`);
    }
    // Require a single top-level value so a job or step cannot silently
    // override the version validated for the release workflow.
    const lines = readText(workflow).replace(/\r\n/gu, "\n").split("\n");
    const hasUnsupportedEnvironmentSyntax = (line) => {
      if (/^\s*<<:\s*/u.test(line)) {
        return true;
      }
      const env = /^\s*env:\s*(.*?)\s*$/u.exec(line);
      return env !== null && stripWorkflowInlineComment(env[1]).trim().length !== 0;
    };
    if (lines.some(hasUnsupportedEnvironmentSyntax)) {
      fail(`${workflow} uses an unsupported inline environment or merge`);
    }
    const envHeaders = lines
      .map((line, index) => (/^env:\s*(?:#.*)?$/u.test(line) ? index : null))
      .filter((index) => index !== null);
    if (envHeaders.length !== 1) {
      fail(`${workflow} must define one top-level env mapping`);
    }
    const envStart = envHeaders[0];
    let envEnd = lines.length;
    for (let index = envStart + 1; index < lines.length; index += 1) {
      if (/^[^\s#]/u.test(lines[index])) {
        envEnd = index;
        break;
      }
    }
    const declarations = lines
      .map((line, index) => {
        if (line.trimStart().startsWith("#")) {
          return null;
        }
        const declarationPattern = new RegExp(
          `^([ \\t]+)(?:"${name}"|'${name}'|${name}):\\s*(.*?)\\s*$`,
          "u",
        );
        const match = declarationPattern.exec(line);
        return match === null ? null : { index, indent: match[1], value: match[2] };
      })
      .filter((declaration) => declaration !== null);
    if (
      declarations.length !== 1 ||
      declarations[0].index <= envStart ||
      declarations[0].index >= envEnd ||
      declarations[0].indent !== "  "
    ) {
      fail(`${workflow} must declare ${name} exactly once in top-level env`);
    }
    const version = unquoteWorkflowScalar(declarations[0].value);
    if (!/^\d+\.\d+\.\d+$/u.test(version)) {
      fail(`${workflow} ${name} must be an exact semantic version`);
    }
    if (expectedVersion !== null && version !== expectedVersion) {
      fail(`${workflow} ${name} does not match the configured version`);
    }
    return version;
  };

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
    const acceptsToolchain = (requirement) =>
      requirement === `=${version}` || requirement === `^${version}`;
    const runtime = protoPackage.dependencies.find((dependency) =>
      dependency.name === REALLYME_BUFFA_RUNTIME && dependency.rename === "buffa" &&
      dependency.kind === null && dependency.target === null,
    );
    if (!acceptsToolchain(runtime?.req)) {
      fail(`${protoCargo} registry buffa requirement is ${runtime?.req ?? "missing"}, expected =${version} or ^${version}`);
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
    if (runtime.req === `^${version}`) {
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

  const assertNoUpstreamBuffaDependencies = (packages) => {
    for (const cargoPackage of packages) {
      for (const dependency of cargoPackage.dependencies ?? []) {
        if (isUpstreamBuffaPackage(dependency.name)) {
          fail(`Cargo package ${cargoPackage.name} depends on upstream ${dependency.name}; use its ReallyMe Buffa counterpart`);
        }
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

  const assertReallyMeProtobufReleasePolicy = (policy) => {
    const {
      workflow = ".github/workflows/protobuf-ci.yml",
      checkerPath = "scripts/check_release_readiness.mjs",
      // Retain an explicit legacy override while pinned consumers migrate from
      // the former vendored-core model. New consumers reference their checker;
      // the immutable core remains owned by the package runner.
      corePath = null,
      bufVersion = null,
      buffaVersion = null,
      installBufStepName = "Install buf",
      installBufUses = null,
      installBufAction = null,
      installBufRun = null,
      installBuffaStepName = "Install pinned Buffa generators",
      lintStepName = "Lint protobuf schema",
      generateStepName = "Regenerate protobuf artifacts",
      hardeningPolicy,
      protoCargo = "crates/proto/Cargo.toml",
      bufGen = "buf.gen.yaml",
      protobufFirst,
      generatedFreshnessMode = false,
      generatedFreshness,
      generatedFreshnessStepName = "Check release readiness generated freshness",
      generatedFreshnessStepRun =
        "node .release-readiness/scripts/run-consumer-check.mjs --generated-freshness",
      workflowMode = "explicit",
    } = policy ?? {};

    if (typeof checkerPath !== "string" || checkerPath.length === 0) {
      fail("protobuf release checker path must be a non-empty string");
    }
    if (corePath !== null && (typeof corePath !== "string" || corePath.length === 0)) {
      fail("legacy protobuf release core path must be null or a non-empty string");
    }
    const releaseReadinessPath = normalizeWorkflowCoveragePath(
      workflow,
      corePath ?? checkerPath,
    );

    assertWorkflowToolVersion(workflow, "BUF_VERSION", bufVersion);
    const toolchainVersion = assertWorkflowToolVersion(workflow, "BUFFA_VERSION", buffaVersion);
    assertWorkflowChangePathCovered(workflow, releaseReadinessPath);
    const { generatedPaths } = validateGeneratedArtifactsPolicy(generatedFreshness);
    if (protobufFirst !== undefined) {
      assertProtobufFirstPolicy(protobufFirst, checkerPath);
    } else if (requireTrackedFiles) {
      assertProtobufSources({ trackedFiles: loadTrackedFiles(), readText, fail });
    }

    if (installBufUses !== null && installBufAction !== null) {
      fail("protobuf release policy must select one install-buf action constraint");
    }
    if (installBufUses !== null) {
      assertWorkflowUsesStep(workflow, installBufStepName, installBufUses);
    }
    if (installBufAction !== null) {
      assertWorkflowUsesStepPinnedTo(workflow, installBufStepName, installBufAction);
    }
    if (installBufRun !== null) {
      assertWorkflowRunStep(workflow, installBufStepName, installBufRun);
    }
    assertWorkflowRunStep(
      workflow,
      installBuffaStepName,
      REALLYME_BUFFA_GENERATORS.map((generator) =>
        `cargo install ${generator.package} --version "=$BUFFA_VERSION" --locked`,
      ).join("\n"),
    );
    assertWorkflowRunStep(workflow, generatedFreshnessStepName, generatedFreshnessStepRun);

    if (workflowMode === "explicit") {
      assertWorkflowRunStep(workflow, lintStepName, "buf lint");
      assertWorkflowRunStep(workflow, generateStepName, "buf generate");
    } else if (workflowMode === "delegated") {
      const duplicateCommands = extractWorkflowSteps(workflow).filter(
        (step) =>
          step.name !== generatedFreshnessStepName &&
          typeof step.run === "string" &&
          /(?:^|\n)\s*buf\s+(?:lint|generate)\b/u.test(step.run),
      );
      if (duplicateCommands.length > 0) {
        fail(
          `${workflow} duplicates protobuf generation outside ${generatedFreshnessStepName}`,
        );
      }
    } else {
      fail(`unsupported protobuf workflow mode ${workflowMode}`);
    }

    if (hardeningPolicy === null || typeof hardeningPolicy !== "object" || Array.isArray(hardeningPolicy)) {
      fail("protobuf release policy requires native Buffa hardeningPolicy");
    }
    assertReallyMeBuffaRuntime(protoCargo, toolchainVersion);
    assertGeneratedProtoHardeningPolicy({ ...hardeningPolicy, bufGen, buffaVersion: toolchainVersion });
    const generatedRust = relative(root, assertRegularFile(hardeningPolicy.generatedRust))
      .replaceAll("\\", "/");
    if (!generatedPaths.some((path) => pathIsInside(generatedRust, path))) {
      fail("native Buffa generatedRust must be inside a declared regeneration directory");
    }

    if (generatedFreshnessMode) {
      for (const { executable } of REALLYME_BUFFA_GENERATORS) {
        const result = run(executable, ["--version"], { capture: true });
        if (result.stdout.trim() !== `${executable} ${toolchainVersion}`) {
          fail(`${executable} must report version ${toolchainVersion}`);
        }
      }
      assertGeneratedArtifactsFresh(generatedFreshness);
    }
  };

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
    const executableCore = scrubJavaScriptCommentsAndStrings(readText(corePath));
    const requireCoreDeclaration = (name) => {
      const declaration = new RegExp(
        `\\b(?:const|function)\\s+${escapeRegExp(name)}\\b`,
        "u",
      );
      if (!declaration.test(executableCore)) {
        fail(`${corePath} must define ${name}`);
      }
    };
    const requireCoreExport = (name) => {
      const exportPattern = new RegExp(`\\b${escapeRegExp(name)}\\s*,`, "u");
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
      if (!new RegExp(`\\b${escapeRegExp(identifier)}\\b`, "u").test(executableCore)) {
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

  const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

  const assertNodeWorkflowJobsPinNode = (workflowOptions = {}) => {
    const workflowDirectoryPath = workflowOptions.workflowDirectory ?? ".github/workflows";
    const workflowDirectory = assertRepositoryDirectory(
      workflowDirectoryPath,
      "workflow directory",
    );
    const nodeVersion = workflowOptions.nodeVersion ?? null;
    const minimumNodeMajor = 26;
    const isSupportedNodeVersion = (value) => {
      if (typeof value !== "string") {
        return false;
      }
      const match = /^(\d+)(?:\.\d+\.\d+)?$/u.exec(value);
      if (match === null) {
        return false;
      }
      const major = Number(match[1]);
      return Number.isSafeInteger(major) && major >= minimumNodeMajor;
    };
    if (
      nodeVersion !== null &&
      !isSupportedNodeVersion(nodeVersion)
    ) {
      fail(`Node workflow version policy must be numeric and at least ${minimumNodeMajor}`);
    }
    const nodeToolCommands = workflowOptions.nodeToolCommands ?? [
      "node",
      "npm",
      "npx",
      "pnpm",
      "yarn",
      "corepack",
      "bun",
    ];
    if (
      !Array.isArray(nodeToolCommands) ||
      nodeToolCommands.some(
        (command) => typeof command !== "string" || !/^[A-Za-z0-9_-]+$/u.test(command),
      )
    ) {
      fail("Node workflow tool policy must be an array of command names");
    }
    const nodeToolPattern = new RegExp(
      `\\b(?:${nodeToolCommands.map(escapeRegExp).join("|")})\\b`,
      "u",
    );
    for (const workflowFile of readdirSync(workflowDirectory).filter((name) => /\.ya?ml$/u.test(name))) {
      const workflowPath = `${workflowDirectoryPath}/${workflowFile}`;
      const workflow = readPublicWorkflow(workflowPath);
      const defaultShell = (fields, indent) => {
        const defaults = fields.get("defaults");
        if (defaults === undefined) return undefined;
        const run = workflow.block(defaults, indent).get("run");
        return run === undefined ? undefined : workflow.value(workflow.block(run, indent + 2).get("shell"));
      };
      const workflowShell = defaultShell(workflow.fields, 2);
      for (const [job, fields] of workflow.jobs) {
        const definition = fields.get("steps");
        if (definition === undefined || definition.value === "[]") {
          continue;
        }
        const location = `${workflowPath} job ${job}`;
        const steps = extractWorkflowStepsFromLines(
          workflowPath, workflow.lines, definition.index + 1, definition.end, job, true,
        );
        // Compare the parsed steps with the sequence so unknown forms cannot
        // silently omit a command from the toolchain check.
        const headers = [];
        for (let index = definition.index + 1; index < definition.end; index += 1) {
          const line = workflow.lines[index];
          if (/^ {0,6}[^ #\t]/u.test(line)) headers.push(index);
        }
        if (definition.value !== "" || headers.length !== steps.length ||
            steps.some((step, index) => step.index !== headers[index])) {
          fail(`${location} must use explicit block workflow steps`);
        }
        let runsNode = false;
        const installedVersions = [];
        const jobShell = defaultShell(fields, 6) ?? workflowShell;
        for (const step of steps) {
          const stepFields = workflow.block({ value: "", index: step.index, end: step.end }, step.indent + 2);
          if (["run", "uses"].some((field) => stepFields.has(field) && step[field] === null)) {
            fail(`${location} must use explicit run and uses fields`);
          }
          if (nodeToolCommands.length > 0 && step.run !== null) {
            const commands = step.run.replace(/^[ \t]*#.*$/gmu, "");
            const shell = workflow.value(stepFields.get("shell")) ?? jobShell ?? "";
            runsNode ||= nodeToolPattern.test(commands) || nodeToolPattern.test(shell);
          }
          if (/^actions\/setup-node@[^\s#]+$/u.test(step.uses ?? "")) {
            const setup = stepFields.get("with");
            const inputs = setup === undefined ? undefined : workflow.block(setup, step.indent + 4);
            installedVersions.push(workflow.value(inputs?.get("node-version")));
          }
        }
        if (!runsNode && installedVersions.length === 0) {
          continue;
        }
        if (installedVersions.length === 0) {
          fail(`${location} uses Node tooling without actions/setup-node`);
        }
        const pinnedNodeVersion = installedVersions.some((actualVersion) =>
          nodeVersion === null ? isSupportedNodeVersion(actualVersion) : actualVersion === nodeVersion,
        );
        if (!pinnedNodeVersion) {
          const requirement =
            nodeVersion === null ? `a numeric Node version of at least ${minimumNodeMajor}` : `Node ${nodeVersion}`;
          fail(`${location} must pin ${requirement}`);
        }
      }
    }
  };

  const normalizeWorkflowRunCommand = (command) =>
    command
      .replace(/\r\n/gu, "\n")
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      .trim();

  const stripWorkflowInlineComment = (value) => {
    let quote = null;
    for (let index = 0; index < value.length; index += 1) {
      const character = value[index];
      if (quote !== null) {
        if (character === quote && value[index - 1] !== "\\") {
          quote = null;
        }
        continue;
      }
      if (character === '"' || character === "'") {
        quote = character;
        continue;
      }
      if (character === "#" && (index === 0 || /\s/u.test(value[index - 1]))) {
        return value.slice(0, index);
      }
    }
    return value;
  };

  const unquoteWorkflowScalar = (value) => {
    const trimmed = stripWorkflowInlineComment(value).trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  };

  const parseWorkflowInlineSequence = (path, label, value) => {
    const trimmed = stripWorkflowInlineComment(value).trim();
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
      fail(`${path} ${label} must use a block sequence or a simple inline sequence`);
    }
    const contents = trimmed.slice(1, -1).trim();
    if (contents.length === 0) {
      fail(`${path} ${label} sequence must not be empty`);
    }
    const entries = contents.split(",").map((entry) => unquoteWorkflowScalar(entry));
    if (entries.some((entry) => entry.length === 0 || entry.includes(","))) {
      fail(`${path} ${label} contains an unsupported inline sequence entry`);
    }
    return entries;
  };

  const parseWorkflowBlockSequence = (path, lines, headerIndex, headerIndent, label) => {
    const entries = [];
    for (let index = headerIndex + 1; index < lines.length; index += 1) {
      const line = lines[index];
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) {
        continue;
      }
      const indent = countLeadingSpaces(line);
      if (indent <= headerIndent) {
        break;
      }
      const entryMatch = /^\s*-\s+(.+?)\s*$/u.exec(line);
      if (indent !== headerIndent + 2 || entryMatch === null) {
        fail(`${path} ${label} must be a flat sequence`);
      }
      const entry = unquoteWorkflowScalar(entryMatch[1]);
      if (entry.length === 0) {
        fail(`${path} ${label} contains an empty entry`);
      }
      entries.push(entry);
    }
    if (entries.length === 0) {
      fail(`${path} ${label} sequence must not be empty`);
    }
    return entries;
  };

  const normalizeWorkflowCoveragePath = (path, value) => {
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      value.trim() !== value ||
      value.includes("\\")
    ) {
      fail(`${path} workflow coverage path must be a canonical repository-relative path`);
    }
    const absolute = resolveRepositoryPath(value, "workflow coverage path");
    const normalized = relative(root, absolute).replaceAll("\\", "/");
    if (normalized === "." || normalized !== value) {
      fail(`${path} workflow coverage path must be a canonical repository-relative path`);
    }
    return normalized;
  };

  const assertWorkflowChangePathCovered = (path, requiredPath) => {
    const normalizedPath = normalizeWorkflowCoveragePath(path, requiredPath);
    const lines = readText(path).replace(/\r\n/gu, "\n").split("\n");
    const onHeaders = lines
      .map((line, index) => ({
        index,
        match: /^(?:on|"on"|'on'):\s*(.*?)\s*$/u.exec(line),
      }))
      .filter((entry) => entry.match !== null);
    if (onHeaders.length !== 1) {
      fail(`${path} must define exactly one top-level on trigger`);
    }

    const changeEvents = new Set(["pull_request", "pull_request_target", "push"]);
    const onHeader = onHeaders[0];
    const inlineTrigger = stripWorkflowInlineComment(onHeader.match[1]).trim();
    if (process.env.RELEASE_READINESS_CORE_URL === import.meta.url &&
        process.env.RELEASE_READINESS_ENFORCED_VERSION === RELEASE_READINESS_VERSION) {
      // The pinned runner supplies this map only after checking the managed
      // caller against the tracked lane plan. Apply its actual change scope
      // to the same inputs required for directly triggered workflows.
      let lanes;
      try {
        lanes = JSON.parse(process.env.RELEASE_READINESS_STANDARD_CI_PATHS ?? "{}");
      } catch {
        fail("could not read the pinned runner's standard CI coverage");
      }
      const rules = lanes?.[path];
      if (Array.isArray(rules)) {
        if (rules.length === 0 || rules.some(
          (rule) => typeof rule === "string" && (rule.endsWith("/")
            ? normalizedPath.startsWith(rule)
            : normalizedPath === rule),
        )) {
          return;
        }
        fail(`${path} standard CI lane does not cover changes to ${normalizedPath}`);
      }
    }
    if (inlineTrigger.length !== 0) {
      const events = inlineTrigger.startsWith("[")
        ? parseWorkflowInlineSequence(path, "on trigger", inlineTrigger)
        : [unquoteWorkflowScalar(inlineTrigger)];
      if (events.some((event) => changeEvents.has(event))) {
        return;
      }
      fail(`${path} does not run for source changes`);
    }

    let onEnd = lines.length;
    for (let index = onHeader.index + 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (
        line.trim().length !== 0 &&
        !line.trimStart().startsWith("#") &&
        countLeadingSpaces(line) === 0
      ) {
        onEnd = index;
        break;
      }
    }

    const eventHeaders = [];
    for (let index = onHeader.index + 1; index < onEnd; index += 1) {
      const match = /^ {2}([A-Za-z0-9_-]+):\s*(.*?)\s*$/u.exec(lines[index]);
      if (match !== null) {
        eventHeaders.push({ index, name: match[1], value: match[2] });
      }
    }
    if (eventHeaders.length === 0) {
      fail(`${path} on trigger mapping must not be empty`);
    }
    const eventNames = new Set();
    for (const event of eventHeaders) {
      if (eventNames.has(event.name)) {
        fail(`${path} on trigger defines ${event.name} more than once`);
      }
      eventNames.add(event.name);
    }

    for (const [eventIndex, event] of eventHeaders.entries()) {
      if (!changeEvents.has(event.name)) {
        continue;
      }
      const eventValue = stripWorkflowInlineComment(event.value).trim();
      if (eventValue === "{}") {
        return;
      }
      if (eventValue.length !== 0) {
        fail(`${path} ${event.name} trigger must be a mapping or an empty mapping`);
      }

      const eventEnd = eventHeaders[eventIndex + 1]?.index ?? onEnd;
      const filterHeaders = [];
      for (let index = event.index + 1; index < eventEnd; index += 1) {
        const match = /^ {4}(?:([a-z-]+)|"([a-z-]+)"|'([a-z-]+)'):\s*(.*?)\s*$/u.exec(lines[index]);
        if (match !== null) {
          filterHeaders.push({ index, name: match[1] ?? match[2] ?? match[3], value: match[4] });
        }
      }
      // A push filtered only by tag never runs for a branch change, even if
      // the event has no path filter. Branch and tag filters may coexist.
      if (event.name === "push" &&
          filterHeaders.some(({ name }) => name === "tags" || name === "tags-ignore") &&
          !filterHeaders.some(({ name }) => name === "branches" || name === "branches-ignore")) {
        continue;
      }
      const pathFilters = filterHeaders.filter((filter) => filter.name === "paths");
      const ignoreFilters = filterHeaders.filter((filter) => filter.name === "paths-ignore");
      if (pathFilters.length > 1 || ignoreFilters.length > 1) {
        fail(`${path} ${event.name} trigger defines a path filter more than once`);
      }
      if (pathFilters.length !== 0 && ignoreFilters.length !== 0) {
        fail(`${path} ${event.name} trigger cannot combine paths and paths-ignore`);
      }
      if (pathFilters.length === 0 && ignoreFilters.length === 0) {
        return;
      }
      if (pathFilters.length === 0) {
        // Proving that an ignore glob cannot suppress the checker requires the
        // complete GitHub pattern grammar. Fail closed instead of approximating
        // that security boundary with a subtly different matcher.
        continue;
      }

      const filter = pathFilters[0];
      const inlinePaths = stripWorkflowInlineComment(filter.value).trim();
      const entries =
        inlinePaths.length === 0
          ? parseWorkflowBlockSequence(path, lines, filter.index, 4, `${event.name} paths`)
          : parseWorkflowInlineSequence(path, `${event.name} paths`, inlinePaths);
      if (
        entries.every((entry) => !entry.startsWith("!")) &&
        entries.includes(normalizedPath)
      ) {
        return;
      }
    }

    fail(`${path} does not cover changes to ${normalizedPath}`);
  };

  const countLeadingSpaces = (line) => {
    const match = /^ */u.exec(line);
    return match?.[0].length ?? 0;
  };

  const extractWorkflowStepsFromLines = (path, lines, start, end, jobName = null, includeUnnamed = false) => {
    const steps = [];
    const firstItem = jobName === null ? undefined : lines.slice(start, end).find(
      (line) => stripWorkflowInlineComment(line).trim().length !== 0,
    );
    const listIndent = firstItem === undefined ? null : countLeadingSpaces(firstItem);
    for (let index = start; index < end; index += 1) {
      const itemMatch = /^(\s*)-\s+([A-Za-z][A-Za-z0-9-]*):\s*(.*?)\s*$/u.exec(lines[index]);
      if (itemMatch === null || (!includeUnnamed && itemMatch[2] !== "name")) {
        continue;
      }

      const stepIndent = itemMatch[1].length;
      if (listIndent !== null && stepIndent !== listIndent) {
        continue;
      }
      const name = itemMatch[2] === "name" ? unquoteWorkflowScalar(itemMatch[3]) : null;
      let stepEnd = end;
      for (let cursor = index + 1; cursor < end; cursor += 1) {
        const candidate = lines[cursor];
        if (countLeadingSpaces(candidate) === stepIndent && /^\s*-\s+/u.test(candidate)) {
          stepEnd = cursor;
          break;
        }
      }

      let run = null;
      let uses = null;
      let condition = null;
      let continueOnError = null;
      let workingDirectory = null;
      for (let cursor = index; cursor < stepEnd; cursor += 1) {
        const line = cursor === index ? lines[cursor].replace(/^(\s*)- /u, "$1  ") : lines[cursor];
        if (countLeadingSpaces(line) !== stepIndent + 2) {
          continue;
        }
        const runMatch = /^(\s*)run:\s*(.*)\s*$/u.exec(line);
        if (runMatch !== null) {
          if (run !== null) {
            fail(`${path} step ${name} defines run more than once`);
          }
          const runIndent = runMatch[1].length;
          const marker = runMatch[2].trim();
          if (marker === ">") {
            fail(`${path} step ${name} uses an unsupported folded run scalar`);
          }
          if (/^[>|][-+]?$/u.test(marker)) {
            const blockLines = [];
            for (let blockCursor = cursor + 1; blockCursor < stepEnd; blockCursor += 1) {
              const blockLine = lines[blockCursor];
              if (blockLine.trim().length !== 0 && countLeadingSpaces(blockLine) <= runIndent) {
                break;
              }
              blockLines.push(blockLine);
            }
            const nonBlankIndents = blockLines
              .filter((line) => line.trim().length !== 0)
              .map((line) => countLeadingSpaces(line));
            const blockIndent =
              nonBlankIndents.length === 0 ? runIndent + 2 : Math.min(...nonBlankIndents);
            const normalizedBlockLines = blockLines.map((line) =>
              line.slice(Math.min(blockIndent, line.length)).trimEnd(),
            );
            run = marker.startsWith(">")
              ? normalizedBlockLines
                  .map((line) => line.trim())
                  .filter((line) => line.length !== 0)
                  .join(" ")
              : normalizedBlockLines.join("\n");
          } else {
            run = unquoteWorkflowScalar(marker);
          }
        }

        const usesMatch = /^\s*uses:\s*(.+?)\s*$/u.exec(line);
        if (usesMatch !== null) {
          if (uses !== null) {
            fail(`${path} step ${name} defines uses more than once`);
          }
          uses = unquoteWorkflowScalar(usesMatch[1]);
        }

        const conditionMatch = /^\s*(?:if|"if"|'if')[ \t]*:\s*(.*?)\s*$/u.exec(line);
        if (conditionMatch !== null) {
          if (condition !== null) {
            fail(`${path} step ${name} defines if more than once`);
          }
          condition = unquoteWorkflowScalar(conditionMatch[1]);
        }

        const continueOnErrorMatch = /^\s*(?:continue-on-error|"continue-on-error"|'continue-on-error')[ \t]*:\s*(.*)$/u.exec(line);
        if (continueOnErrorMatch !== null) {
          if (continueOnError !== null) {
            fail(`${path} step ${name} defines continue-on-error more than once`);
          }
          continueOnError = unquoteWorkflowScalar(continueOnErrorMatch[1]);
        }

        const workingDirectoryMatch = /^\s*(?:working-directory|"working-directory"|'working-directory'):\s*(.*?)\s*$/u.exec(
          line,
        );
        if (workingDirectoryMatch !== null) {
          if (workingDirectory !== null) {
            fail(`${path} step ${name} defines working-directory more than once`);
          }
          workingDirectory = unquoteWorkflowScalar(workingDirectoryMatch[1]);
        }
      }

      steps.push({
        condition, continueOnError, job: jobName, name, run, uses, workingDirectory,
        index, end: stepEnd, indent: stepIndent,
      });
    }
    return steps;
  };

  const extractWorkflowJobs = (path) => {
    const lines = readText(path).replace(/\r\n/gu, "\n").split("\n");
    const jobsLine = lines.findIndex((line) => /^jobs:\s*$/u.test(line));
    if (jobsLine === -1) {
      return [];
    }
    const headers = [];
    for (let index = jobsLine + 1; index < lines.length; index += 1) {
      const match = /^  ([A-Za-z0-9_-]+):\s*$/u.exec(lines[index]);
      if (match !== null) {
        headers.push({ name: match[1], index });
      }
    }
    return headers.map((header, index) => ({
      name: header.name,
      start: header.index,
      end: headers[index + 1]?.index ?? lines.length,
      lines,
    }));
  };

  // Read the structural YAML used by the public workflow gates. Keep the
  // mapping syntax explicit so aliases, merge keys and flow mappings cannot
  // introduce jobs or override properties outside the checks.
  const readWorkflowMapping = (path, lines, start, end, indent) => {
    const fields = new Map();
    const key = /^(?:([A-Za-z0-9_-]+)|'([A-Za-z0-9_-]+)'|"([A-Za-z0-9_-]+)")[ \t]*:(?:[ \t]+(.*)|$)/u;
    let last;
    for (let index = start; index < end; index += 1) {
      const line = stripWorkflowInlineComment(lines[index]).trimEnd();
      if (line.trim().length === 0 || countLeadingSpaces(line) > indent) continue;
      const match = countLeadingSpaces(line) === indent ? key.exec(line.slice(indent)) : null;
      if (match === null) fail(`${path} must use explicit block workflow mappings`);
      const name = match[1] ?? match[2] ?? match[3];
      if (fields.has(name)) fail(`${path} defines ${name} more than once in a workflow mapping`);
      if (last !== undefined) last.end = index;
      last = { value: match[4]?.trim() ?? "", index, end };
      fields.set(name, last);
    }
    return fields;
  };

  const readPublicWorkflow = (path, source = readText(path)) => {
    const lines = source.split(/\r?\n/u);
    const fields = readWorkflowMapping(path, lines, 0, lines.length, 0);
    const jobsBlock = fields.get("jobs");
    if (jobsBlock?.value !== "" || lines[jobsBlock.index].trimEnd() !== "jobs:") {
      fail(`${path} must use an explicit jobs block`);
    }
    const definitions = readWorkflowMapping(path, lines, jobsBlock.index + 1, jobsBlock.end, 2);
    if (definitions.size === 0) fail(`${path} must define at least one workflow job`);
    const jobs = new Map();
    for (const [name, field] of definitions) {
      // The step reader also requires canonical, unquoted job IDs.
      if (field.value !== "" || !/^[A-Za-z_][A-Za-z0-9_-]*$/u.test(name) ||
          lines[field.index].trimEnd() !== `  ${name}:`) {
        fail(`${path} must use explicit block-form workflow job IDs`);
      }
      jobs.set(name, readWorkflowMapping(path, lines, field.index + 1, field.end, 4));
    }
    const block = (field, indent) => {
      if (field?.value !== "") fail(`${path} must use an explicit block for this workflow mapping`);
      return readWorkflowMapping(path, lines, field.index + 1, field.end, indent);
    };
    const value = (field) => {
      if (field === undefined) return undefined;
      if (lines.slice(field.index + 1, field.end).some((line) => !/^\s*(?:#|$)/u.test(line))) {
        fail(`${path} must use a single-line workflow scalar here`);
      }
      return unquoteWorkflowScalar(field.value);
    };
    const sequence = (field, indent, label) => {
      if (field.value !== "") {
        value(field);
        return parseWorkflowInlineSequence(path, label, field.value);
      }
      return parseWorkflowBlockSequence(path, lines.slice(0, field.end), field.index, indent, label);
    };
    return { lines, fields, jobs, block, sequence, value, scalar: unquoteWorkflowScalar };
  };

  const parseWorkflowPermissionBlock = (path, lines, headerIndex, headerIndent, label) => {
    const permissions = new Map();
    for (let index = headerIndex + 1; index < lines.length; index += 1) {
      const line = lines[index];
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) {
        continue;
      }
      const indent = countLeadingSpaces(line);
      if (indent <= headerIndent) {
        break;
      }
      const match = /^\s*([A-Za-z0-9_-]+):\s*(read|write|none)\s*(?:#.*)?$/u.exec(line);
      if (indent !== headerIndent + 2 || match === null) {
        fail(`${path} ${label} permissions must be a flat explicit mapping`);
      }
      if (permissions.has(match[1])) {
        fail(`${path} ${label} permission ${match[1]} is defined more than once`);
      }
      permissions.set(match[1], match[2]);
    }
    if (permissions.size === 0) {
      fail(`${path} ${label} permissions mapping must not be empty`);
    }
    return permissions;
  };

  const validateExpectedPermissions = (path, label, value) => {
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Object.entries(value).some(
        ([scope, access]) =>
          !/^[A-Za-z0-9_-]+$/u.test(scope) ||
          !["read", "write", "none"].includes(access),
      )
    ) {
      fail(`${path} ${label} expected permissions must be an explicit mapping`);
    }
    return new Map(Object.entries(value));
  };

  const assertPermissionMapsEqual = (path, label, actual, expected) => {
    if (
      actual.size !== expected.size ||
      [...expected].some(([scope, access]) => actual.get(scope) !== access)
    ) {
      fail(`${path} ${label} permissions changed`);
    }
  };

  const assertWorkflowPermissionsPolicy = (policy) => {
    const { path, workflow, jobs = {} } = policy ?? {};
    if (typeof path !== "string" || path.length === 0) {
      fail("workflow permissions policy requires a path");
    }
    const expectedWorkflow = validateExpectedPermissions(path, "workflow", workflow);
    if (jobs === null || typeof jobs !== "object" || Array.isArray(jobs)) {
      fail(`${path} expected job permissions must be an explicit mapping`);
    }

    const lines = readText(path).replace(/\r\n/gu, "\n").split("\n");
    const workflowHeaders = lines
      .map((line, index) => ({ index, matches: /^permissions:\s*$/u.test(line) }))
      .filter((entry) => entry.matches);
    if (workflowHeaders.length !== 1) {
      fail(`${path} must define exactly one top-level permissions mapping`);
    }
    const actualWorkflow = parseWorkflowPermissionBlock(
      path,
      lines,
      workflowHeaders[0].index,
      0,
      "workflow",
    );
    assertPermissionMapsEqual(path, "workflow", actualWorkflow, expectedWorkflow);

    const actualJobs = new Map();
    for (const job of extractWorkflowJobs(path)) {
      const headers = [];
      for (let index = job.start + 1; index < job.end; index += 1) {
        if (/^ {4}permissions:\s+\S/u.test(lines[index])) {
          fail(`${path} job ${job.name} permissions must be a flat explicit mapping`);
        }
        if (/^ {4}permissions:\s*$/u.test(lines[index])) {
          headers.push(index);
        }
      }
      if (headers.length > 1) {
        fail(`${path} job ${job.name} defines permissions more than once`);
      }
      if (headers.length === 1) {
        actualJobs.set(
          job.name,
          parseWorkflowPermissionBlock(path, lines, headers[0], 4, `job ${job.name}`),
        );
      }
    }

    const expectedJobs = new Map();
    for (const [jobName, permissions] of Object.entries(jobs)) {
      if (!/^[A-Za-z0-9_-]+$/u.test(jobName)) {
        fail(`${path} expected job permission name is invalid`);
      }
      expectedJobs.set(
        jobName,
        validateExpectedPermissions(path, `job ${jobName}`, permissions),
      );
    }
    if (
      actualJobs.size !== expectedJobs.size ||
      [...actualJobs.keys()].some((jobName) => !expectedJobs.has(jobName))
    ) {
      fail(`${path} jobs with explicit permissions changed`);
    }
    for (const [jobName, expected] of expectedJobs) {
      const actual = actualJobs.get(jobName);
      if (actual === undefined) {
        fail(`${path} job ${jobName} is missing explicit permissions`);
      }
      assertPermissionMapsEqual(path, `job ${jobName}`, actual, expected);
    }
  };

  const extractWorkflowSteps = (path, { includeUnnamed = false } = {}) => {
    const jobs = extractWorkflowJobs(path);
    if (jobs.length === 0) {
      const lines = readText(path).replace(/\r\n/gu, "\n").split("\n");
      return extractWorkflowStepsFromLines(path, lines, 0, lines.length, null, includeUnnamed);
    }
    return jobs.flatMap((job) => {
      const stepHeaders = [];
      for (let index = job.start + 1; index < job.end; index += 1) {
        if (/^ {4}steps:\s*$/u.test(job.lines[index])) {
          stepHeaders.push(index);
        }
      }
      if (stepHeaders.length === 0) {
        return [];
      }
      if (stepHeaders.length > 1) {
        fail(`${path} job ${job.name} defines steps more than once`);
      }
      let stepsEnd = job.end;
      for (let index = stepHeaders[0] + 1; index < job.end; index += 1) {
        const line = job.lines[index];
        if (
          line.trim().length !== 0 &&
          !line.trimStart().startsWith("#") &&
          countLeadingSpaces(line) <= 4
        ) {
          stepsEnd = index;
          break;
        }
      }
      return extractWorkflowStepsFromLines(
        path,
        job.lines,
        stepHeaders[0] + 1,
        stepsEnd,
        job.name,
        includeUnnamed,
      );
    });
  };

  const findWorkflowStep = (path, stepName, jobName = null) => {
    if (typeof stepName !== "string" || stepName.length === 0) {
      fail(`${path} workflow step policy requires a step name`);
    }
    if (jobName !== null && (typeof jobName !== "string" || jobName.length === 0)) {
      fail(`${path} workflow step ${stepName} job must be null or a non-empty string`);
    }
    const steps = extractWorkflowSteps(path).filter(
      (candidate) =>
        candidate.name === stepName && (jobName === null || candidate.job === jobName),
    );
    const location = jobName === null ? stepName : `${jobName}/${stepName}`;
    if (steps.length === 0) {
      fail(`${path} is missing workflow step ${location}`);
    }
    if (steps.length > 1) {
      fail(`${path} defines workflow step ${location} more than once`);
    }
    return steps[0];
  };

  const conditionIsStaticallyFalse = (condition) => {
    if (condition === null) {
      return false;
    }
    const normalized = condition
      .replace(/^\$\{\{\s*/u, "")
      .replace(/\s*\}\}$/u, "")
      .trim()
      .toLowerCase();
    return normalized === "false" || normalized === "0";
  };

  const assertWorkflowRunStep = (
    path,
    stepName,
    expectedRun,
    jobName = null,
    expectedWorkingDirectory = null,
  ) => {
    if (typeof expectedRun !== "string" || expectedRun.length === 0) {
      fail(`${path} step ${stepName} requires an expected run command`);
    }
    const step = findWorkflowStep(path, stepName, jobName);
    if (step.run === null) {
      fail(`${path} step ${stepName} does not define a run command`);
    }
    if (conditionIsStaticallyFalse(step.condition)) {
      fail(`${path} step ${stepName} is statically disabled`);
    }
    if (
      expectedWorkingDirectory !== null &&
      step.workingDirectory !== expectedWorkingDirectory
    ) {
      fail(`${path} step ${stepName} must run from ${expectedWorkingDirectory}`);
    }
    const actual = normalizeWorkflowRunCommand(step.run);
    const expected = normalizeWorkflowRunCommand(expectedRun);
    if (actual !== expected) {
      fail(`${path} step ${stepName} run command changed`);
    }
    return step;
  };

  const assertWorkflowUsesStep = (path, stepName, expectedUses, jobName = null) => {
    if (typeof expectedUses !== "string" || expectedUses.length === 0) {
      fail(`${path} step ${stepName} requires an expected action`);
    }
    const step = findWorkflowStep(path, stepName, jobName);
    const expected = unquoteWorkflowScalar(expectedUses);
    if (step.uses !== expected) {
      fail(`${path} step ${stepName} must use ${expected}`);
    }
    if (conditionIsStaticallyFalse(step.condition)) {
      fail(`${path} step ${stepName} is statically disabled`);
    }
  };

  // Keep action identity in policy while leaving the immutable revision in the
  // workflow, where dependency update tooling can propose a reviewed change.
  const assertWorkflowUsesStepPinnedTo = (path, stepName, action, jobName = null) => {
    if (
      typeof action !== "string" ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(action)
    ) {
      fail(`${path} step ${stepName} requires an action repository`);
    }
    const step = findWorkflowStep(path, stepName, jobName);
    const prefix = `${action}@`;
    if (
      typeof step.uses !== "string" ||
      !step.uses.startsWith(prefix) ||
      !/^[0-9a-f]{40}$/u.test(step.uses.slice(prefix.length))
    ) {
      fail(`${path} step ${stepName} must use ${action} pinned to a full commit SHA`);
    }
    if (conditionIsStaticallyFalse(step.condition)) {
      fail(`${path} step ${stepName} is statically disabled`);
    }
  };

  const parseWorkflowJobScalar = (path, job, key) => {
    const matches = [];
    const property = new RegExp(`^ {4}(?:${key}|"${key}"|'${key}'):\\s*(.*?)\\s*$`, "u");
    for (let index = job.start + 1; index < job.end; index += 1) {
      const match = property.exec(job.lines[index]);
      if (match !== null) {
        matches.push(unquoteWorkflowScalar(match[1]));
      }
    }
    if (matches.length > 1) {
      fail(`${path} job ${job.name} defines ${key} more than once`);
    }
    return matches[0] ?? null;
  };

  const assertRequiredVerificationStep = (policy, label, paths, verifyStep) => {
    const { workflow, job, step, run: command, workingDirectory } = policy ?? {};
    const required = verifyStep === undefined
      ? [workflow, job, step, command]
      : [workflow, job, step];
    if (!required.every(
      (value) => typeof value === "string" && value.trim().length !== 0,
    )) {
      fail(`${label} requires a workflow, job, step${verifyStep === undefined ? ", and run command" : ""}`);
    }
    if (workingDirectory !== undefined) {
      assertRepositoryDirectory(workingDirectory, `${label} working directory`);
    }
    requireTracked(workflow);
    for (const path of paths) {
      assertWorkflowChangePathCovered(workflow, path);
    }

    const jobs = extractWorkflowJobs(workflow).filter((candidate) => candidate.name === job);
    if (jobs.length !== 1) {
      fail(`${workflow} must define verification job ${job} exactly once`);
    }
    const verificationJob = jobs[0];
    // Resolve the effective directory at the step, job, and workflow levels.
    // Require explicit policy when CI uses a directory other than the root.
    const readDefaultDirectory = (lines, start, end, indent) => {
      const defaultsHeader = new RegExp(`^ {${indent}}(?:defaults|"defaults"|'defaults'):\\s*(.*?)\\s*$`, "u");
      const runHeader = /^\s*(?:run|"run"|'run'):\s*(.*?)\s*$/u;
      const directoryKey = /^\s*(?:working-directory|"working-directory"|'working-directory'):\s*(.*?)\s*$/u;
      let directory = null;
      for (let index = start; index < end; index += 1) {
        const defaults = defaultsHeader.exec(lines[index]);
        if (defaults === null) {
          continue;
        }
        if (unquoteWorkflowScalar(defaults[1]).length !== 0) {
          fail(`${workflow} verification requires block-form run defaults`);
        }
        let inRun = false;
        for (let cursor = index + 1; cursor < end; cursor += 1) {
          const line = lines[cursor];
          if (stripWorkflowInlineComment(line).trim().length === 0) {
            continue;
          }
          const depth = countLeadingSpaces(line);
          if (depth <= indent) {
            break;
          }
          if (depth === indent + 2) {
            const run = runHeader.exec(line);
            inRun = run !== null;
            if (inRun && unquoteWorkflowScalar(run[1]).length !== 0) {
              fail(`${workflow} verification requires block-form run defaults`);
            }
          } else if (inRun && depth === indent + 4) {
            const configured = directoryKey.exec(line);
            if (configured !== null) {
              if (directory !== null) {
                fail(`${workflow} defines more than one default working directory`);
              }
              directory = unquoteWorkflowScalar(configured[1]);
            }
          }
        }
      }
      return directory;
    };
    const { lines, start, end } = verificationJob;
    const workflowStep = verifyStep === undefined
      ? assertWorkflowRunStep(workflow, step, command, job)
      : findWorkflowStep(workflow, step, job);
    const effectiveDirectory = workflowStep.workingDirectory ??
      readDefaultDirectory(lines, start + 1, end, 4) ??
      readDefaultDirectory(lines, 0, lines.length, 0) ?? ".";
    if (effectiveDirectory !== (workingDirectory ?? ".")) {
      fail(`${workflow} ${job}/${step} working directory does not match the policy`);
    }
    // Each declared lane must expose failures to CI and run for the workflow's
    // configured change events. These gates are separate from optional test jobs.
    if (parseWorkflowJobScalar(workflow, verificationJob, "if") !== null || workflowStep.condition !== null) {
      fail(`${workflow} ${job}/${step} must run without an if condition`);
    }
    const jobTolerance = parseWorkflowJobScalar(workflow, verificationJob, "continue-on-error");
    if ([jobTolerance, workflowStep.continueOnError].some((value) => value !== null && value !== "false")) {
      fail(`${workflow} ${job}/${step} must fail CI when verification fails`);
    }
    if (verifyStep !== undefined) {
      verifyStep(workflowStep, lines);
    }
    return workflowStep;
  };

  const readWorkflowStepInputs = (location, step, lines) => {
    const inputs = new Map();
    const withKey = /^(?:with|"with"|'with'):\s*(.*)$/u;
    let inWith = false;
    let hasWith = false;
    for (const rawLine of lines.slice(step.index + 1, step.end)) {
      const line = stripWorkflowInlineComment(rawLine).trimEnd();
      if (line.trim().length === 0) {
        continue;
      }
      const depth = countLeadingSpaces(line);
      if (depth === step.indent + 2) {
        const mapping = withKey.exec(line.trimStart());
        inWith = mapping !== null;
        if (mapping !== null && (hasWith || mapping[1].length !== 0)) {
          fail(`${location} must use one block-form with mapping`);
        }
        hasWith ||= inWith;
        continue;
      }
      if (inWith) {
        const input = /^([a-zA-Z0-9_-]+):\s*(.+)$/u.exec(line.trimStart());
        if (depth !== step.indent + 4 || input === null || inputs.has(input[1])) {
          fail(`${location} has an unsupported or duplicate installer input`);
        }
        inputs.set(input[1], unquoteWorkflowScalar(input[2]));
      }
    }
    return inputs;
  };

  const assertPublicPolicyWorkflow = (path, job, selfCheck) => {
    const verify = assertRequiredVerificationStep({
      workflow: path, job, step: "Run release readiness checks",
      run: selfCheck ? "npm run check" : "node .release-readiness/scripts/run-consumer-check.mjs",
    }, "public CI policy", []);
    const steps = extractWorkflowSteps(path).filter((step) => step.job === job);
    const lines = readPublicWorkflow(path).lines;
    const checkoutInputs = (directory) => {
      const checkout = steps.findLast((step) =>
        step.index < verify.index && /^actions\/checkout@/u.test(step.uses ?? "") &&
        (readWorkflowStepInputs(path, step, lines).get("path") ?? ".") === directory);
      if (checkout === undefined || checkout.condition !== null ||
          (checkout.continueOnError !== null && checkout.continueOnError !== "false") ||
          !/^actions\/checkout@[0-9a-f]{40}$/u.test(checkout.uses)) {
        fail(`${path} must check out ${directory} with pinned actions/checkout before running policy`);
      }
      return readWorkflowStepInputs(path, checkout, lines);
    };
    const source = checkoutInputs(".");
    if (source.get("persist-credentials") !== "false" ||
        (source.has("ref") && source.get("ref") !== "${{ github.sha }}") ||
        (source.has("repository") && source.get("repository") !== "${{ github.repository }}")) {
      fail(`${path} must check out the policy candidate SHA without persisting credentials`);
    }
    if (selfCheck) return;
    const inputs = checkoutInputs(".release-readiness");
    if (inputs.get("repository") !== "reallyme/release-readiness" ||
        !/^[0-9a-f]{40}$/u.test(inputs.get("ref") ?? "") ||
        inputs.get("persist-credentials") !== "false") {
      fail(`${path} must pin reallyme/release-readiness to a full commit SHA without persisting credentials`);
    }
  };

  const assertFuzzLockfileWorkflow = (workflow, job) => {
    const command = "cargo metadata --manifest-path fuzz/Cargo.toml --locked --format-version 1";
    const check = assertRequiredVerificationStep({
      workflow, job, step: "Verify fuzz lockfile is current",
    }, "fuzz lockfile verification", [], (step) => {
      const run = normalizeWorkflowRunCommand(step.run ?? "");
      if (run !== command && run !== `${command} > /dev/null`) {
        fail(`${workflow} must resolve the fuzz dependency graph with ${command}`);
      }
    });
    // cargo-fuzz can rewrite the lockfile, so checking later can hide staleness.
    const fuzz = /^\s*cargo(?:[ \t]+\S+)?[ \t]+fuzz[ \t]+(?:build|run)(?:\s|$)/mu;
    if (extractWorkflowSteps(workflow).some((step) =>
      step.job === job && step.index < check.index && fuzz.test(step.run ?? ""))) {
      fail(`${workflow} must verify the fuzz lockfile before building or running fuzz targets`);
    }
  };

  const assertCargoDenyInstallStep = (workflow, job, name, step, lines) => {
    const location = `${workflow} ${job}/${name}`;
    if (step.run !== null && step.uses !== null) {
      fail(`${location} must define one installation method`);
    }
    if (step.run !== null) {
      const command = normalizeWorkflowRunCommand(step.run);
      const exactInstall = new RegExp(`^cargo \\+${escapeRegExpLiteral(RUST_RELEASE_TOOLCHAIN)} install cargo-deny --version '=(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)' --locked(?: --force)?$`, "u");
      if (!exactInstall.test(command)) {
        fail(`${location} run command changed; pin an exact stable cargo-deny version and use --locked`);
      }
      if (command.endsWith(" --force")) {
        return;
      }

      for (const candidate of extractWorkflowSteps(workflow)) {
        if (candidate.job !== job || candidate.index >= step.index || candidate.uses === null) {
          continue;
        }
        // A restored crate cache can contain binaries without Cargo's install
        // metadata. A dedicated key separates dependency-only cache entries.
        if (/^swatinem\/rust-cache@/iu.test(candidate.uses)) {
          const inputs = readWorkflowStepInputs(location, candidate, lines);
          if (inputs.get("cache-bin") === "false" && /^[A-Za-z0-9_-]+$/u.test(inputs.get("key") ?? "")) {
            continue;
          }
        } else if (/^taiki-e\/install-action@/iu.test(candidate.uses)) {
          const inputs = readWorkflowStepInputs(location, candidate, lines);
          const tools = inputs.get("tool")?.split(/[\s,]+/u).filter(Boolean);
          if (tools?.length > 0 && tools.every((tool) =>
            /^[a-zA-Z0-9_-]+@\d+\.\d+\.\d+$/u.test(tool) && !tool.startsWith("cargo-deny@"),
          )) {
            continue;
          }
        } else if (!/^actions\/cache[@/]/iu.test(candidate.uses)) {
          continue;
        }
        fail(`${location} can collide with restored tools; use the pinned prebuilt installer, add --force, or separate binaries from the dependency cache`);
      }
      return;
    }

    const prefix = `${CARGO_DENY_INSTALL_ACTION}@`;
    if (!step.uses?.startsWith(prefix) || !/^[0-9a-f]{40}$/u.test(step.uses.slice(prefix.length))) {
      fail(`${location} must use ${CARGO_DENY_INSTALL_ACTION} pinned to a full commit SHA`);
    }
    const inputs = readWorkflowStepInputs(location, step, lines);
    if ([...inputs.keys()].some((key) => !["tool", "fallback", "checksum"].includes(key)) ||
        !/^cargo-deny@(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/u.test(inputs.get("tool") ?? "") ||
        inputs.get("fallback") !== "none" || (inputs.get("checksum") ?? "true") !== "true") {
      fail(`${location} must install an exact stable cargo-deny version with checksums and fallback: none`);
    }
  };

  const assertProtobufFirstPolicy = (policy, defaultCheckerPath = "scripts/check_release_readiness.mjs") => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("protobuf-first policy must be an object");
    }
    const {
      contractPath = "contracts/README.md",
      checkerPath = defaultCheckerPath,
      schemaPaths,
      verification,
      sdkConformance,
    } = policy;
    const requireTrackedInputs = (paths, label) => {
      if (!Array.isArray(paths) || paths.length === 0 || new Set(paths).size !== paths.length) {
        fail(`protobuf-first ${label} must list at least one unique tracked file`);
      }
      for (const path of paths) {
        requireTracked(path);
        assertRegularFile(path);
      }
    };

    requireTrackedInputs([contractPath, checkerPath], "contract and checker");
    for (const reference of REALLYME_ENGINEERING_REFERENCES) {
      assertContains(contractPath, `](${reference})`);
    }
    requireTrackedInputs(schemaPaths, "schemaPaths");
    for (const path of schemaPaths) {
      if (!path.endsWith(".proto")) {
        fail(`${path} must be a protobuf schema`);
      }
      assertProtoContract(path);
    }
    assertProtobufSources({ trackedFiles: loadTrackedFiles(), readText, fail });
    const contractInputs = [contractPath, checkerPath, ...schemaPaths];
    assertRequiredVerificationStep(verification, "protobuf-first verification", contractInputs);

    if (sdkConformance === undefined) {
      return;
    }
    if (sdkConformance === null || typeof sdkConformance !== "object" || Array.isArray(sdkConformance)) {
      fail("protobuf-first sdkConformance must be an object");
    }
    const { sharedFixtures, lanes } = sdkConformance;
    requireTrackedInputs(sharedFixtures, "sdkConformance.sharedFixtures");
    if (!Array.isArray(lanes) || lanes.length === 0) {
      fail("protobuf-first sdkConformance must declare at least one SDK lane");
    }
    const sdkNames = new Set();
    const steps = new Set();
    for (const lane of lanes) {
      const { sdk, workflow, job, step } = lane ?? {};
      if (typeof sdk !== "string" || !/^[a-z][a-z0-9-]*$/u.test(sdk) || sdkNames.has(sdk)) {
        fail("protobuf-first SDK lanes must have distinct lowercase SDK identifiers");
      }
      sdkNames.add(sdk);
      assertRequiredVerificationStep(lane, `protobuf-first SDK lane ${sdk}`, [...contractInputs, ...sharedFixtures]);
      const location = JSON.stringify([workflow, job, step]);
      if (steps.has(location)) {
        fail("protobuf-first SDK lanes must use distinct workflow steps");
      }
      steps.add(location);
    }
  };

  const assertRustReleasePolicy = (policy, defaultCheckerPath = "scripts/check_release_readiness.mjs") => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("Rust release policy must be an object");
    }
    const {
      checkerPath = defaultCheckerPath,
      release,
      artifacts = [],
      msrv = [],
      dependencyReview,
    } = policy;
    const requireInput = (path) => {
      requireTracked(path);
      assertRegularFile(path);
    };
    const normalizeRustVersion = (version) => {
      if (typeof version !== "string" || !/^1\.(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?$/u.test(version)) {
        return null;
      }
      return version.split(".").length === 2 ? `${version}.0` : version;
    };
    const manifestPath = "Cargo.toml";
    const lockPath = "Cargo.lock";
    const toolchainPath = "rust-toolchain.toml";
    const commonInputs = [checkerPath, manifestPath, lockPath, toolchainPath];
    for (const path of commonInputs) {
      requireInput(path);
    }
    assertPathsAbsent(["rust-toolchain"]);
    const toolchainLines = scrubHashCommentsPreservingStrings(readText(toolchainPath))
      .split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    const toolchainStart = toolchainLines.indexOf("[toolchain]");
    const toolchainEnd = toolchainLines.findIndex((line, index) =>
      index > toolchainStart && line.startsWith("["),
    );
    const settings = toolchainStart < 0 ? [] : toolchainLines.slice(
      toolchainStart + 1, toolchainEnd < 0 ? undefined : toolchainEnd,
    );
    const channels = settings.filter((line) => /^(?:channel|"channel"|'channel')\s*=/u.test(line));
    const expectedChannel = new RegExp(`^channel\\s*=\\s*(["'])${escapeRegExpLiteral(RUST_RELEASE_TOOLCHAIN)}\\1$`, "u");
    if (channels.length !== 1 || !expectedChannel.test(channels[0]) ||
        settings.some((line) => /^(?:path|"path"|'path')\s*=/u.test(line))) {
      fail(`${toolchainPath} must select Rust ${RUST_RELEASE_TOOLCHAIN} in [toolchain]`);
    }

    const metadata = readCargoMetadata([
      `+${RUST_RELEASE_TOOLCHAIN}`, "metadata", "--format-version", "1", "--no-deps", "--locked", "--offline",
    ]);
    if (!Array.isArray(metadata?.packages) || !Array.isArray(metadata?.workspace_members)) {
      fail("Rust release policy requires Cargo workspace metadata");
    }
    const members = new Set(metadata.workspace_members);
    const workspacePackages = metadata.packages.filter((cargoPackage) => members.has(cargoPackage?.id));
    assertNoUpstreamBuffaDependencies(workspacePackages);
    for (const entry of readText(lockPath).split(/^\[\[package\]\]\s*$/mu).slice(1)) {
      const dependency = /^name\s*=\s*"([A-Za-z0-9_-]+)"\s*$/mu.exec(entry)?.[1];
      if (dependency !== undefined && isUpstreamBuffaPackage(dependency)) {
        fail(`${lockPath} resolves upstream ${dependency}; use its ReallyMe Buffa counterpart`);
      }
    }
    const packageVersions = new Map();
    const workspaceManifests = new Set();
    for (const cargoPackage of workspacePackages) {
      if (typeof cargoPackage.manifest_path !== "string" ||
          typeof cargoPackage.name !== "string" || !/^[A-Za-z0-9_-]+$/u.test(cargoPackage.name) ||
          (cargoPackage.publish !== null && !Array.isArray(cargoPackage.publish))) {
        fail("Rust release policy received malformed Cargo package metadata");
      }
      const path = relative(root, cargoPackage.manifest_path).replaceAll("\\", "/");
      requireInput(path);
      workspaceManifests.add(path);
      if (cargoPackage.publish?.length === 0) {
        continue;
      }
      const version = normalizeRustVersion(cargoPackage.rust_version);
      if (version === null) {
        fail(`publishable crate ${cargoPackage.name} must declare rust-version`);
      }
      packageVersions.set(cargoPackage.name, version);
    }
    // Cargo metadata with --no-deps can read an outdated lockfile. Full
    // resolution in the required CI commands enforces --locked on that graph.
    if (members.size === 0 || workspaceManifests.size !== members.size) {
      fail("Rust release policy requires metadata for every workspace member");
    }
    const workspaceInputs = [...new Set([...commonInputs, ...workspaceManifests])];
    const assertCargoTest = (lane, label, version, target, inputs) => {
      const args = [`+${version}`, "test", "--locked", ...target, "--all-features"];
      assertRequiredVerificationStep({ ...lane, run: ["cargo", ...args].join(" ") }, label, inputs);
    };
    assertCargoTest(
      release, "Rust release verification", RUST_RELEASE_TOOLCHAIN, ["--workspace"], workspaceInputs,
    );
    if (!Array.isArray(artifacts)) {
      fail("Rust release policy artifacts must be an array of release build steps");
    }
    for (const lane of artifacts) {
      const { workflow, job, step, run: command, workingDirectory } = lane ?? {};
      const tokens = typeof command === "string" ? command.split(" ") : [];
      if (typeof command !== "string" ||
          !/^[A-Za-z0-9 _./=,+@:-]+$/u.test(command) ||
          tokens[0] !== "cargo" || tokens[1] !== `+${RUST_RELEASE_TOOLCHAIN}` ||
          !["build", "package", "publish"].includes(tokens[2]) ||
          tokens.includes("--") || tokens.includes("--no-verify") || !tokens.includes("--locked")) {
        fail(`Rust artifact steps must use cargo +${RUST_RELEASE_TOOLCHAIN} build, package, or publish with --locked`);
      }
      if (typeof workflow !== "string" || typeof job !== "string" || typeof step !== "string") {
        fail("Rust artifact steps require a workflow, job, and step");
      }
      requireInput(workflow);
      if (workingDirectory !== undefined) {
        assertRepositoryDirectory(workingDirectory, "Rust artifact working directory");
      }
      assertWorkflowRunStep(workflow, step, command, job, workingDirectory ?? null);
    }
    if (!Array.isArray(msrv)) {
      fail("Rust release policy msrv must be an array of crate verification steps");
    }
    const verifiedCrates = new Set();
    for (const lane of msrv) {
      const name = lane?.package;
      if (!packageVersions.has(name) || verifiedCrates.has(name)) {
        fail("Rust MSRV steps must name distinct publishable workspace crates");
      }
      assertCargoTest(lane, `MSRV verification for ${name}`, packageVersions.get(name), ["--package", name], workspaceInputs);
      verifiedCrates.add(name);
    }
    for (const name of packageVersions.keys()) {
      if (!verifiedCrates.has(name)) {
        fail(`publishable crate ${name} is missing a CI test at its declared MSRV ${packageVersions.get(name)}`);
      }
    }

    const { workflow, job, installStep = "Install cargo-deny" } = dependencyReview ?? {};
    const denyConfig = "deny.toml";
    requireInput(denyConfig);
    const audit = assertRequiredVerificationStep({
      ...dependencyReview,
      run: `cargo +${RUST_RELEASE_TOOLCHAIN} deny --locked --workspace --all-features --config ${denyConfig} check advisories licenses sources`,
    }, "Rust dependency review", [...workspaceInputs, denyConfig]);
    const install = assertRequiredVerificationStep({
      workflow,
      job,
      step: installStep,
    }, "Cargo Deny installation", [], (step, lines) =>
      assertCargoDenyInstallStep(workflow, job, installStep, step, lines),
    );
    if (install.index >= audit.index) {
      fail(`${workflow} ${job} must install Cargo Deny before dependency review`);
    }
    reportPolicy("rust-release");
  };

  const parseWorkflowNeeds = (path, job) => {
    const scalar = parseWorkflowJobScalar(path, job, "needs");
    if (scalar === null) {
      return [];
    }
    if (scalar.startsWith("[") && scalar.endsWith("]")) {
      return scalar
        .slice(1, -1)
        .split(",")
        .map((value) => unquoteWorkflowScalar(value))
        .filter((value) => value.length !== 0);
    }
    if (!/^[A-Za-z0-9_-]+$/u.test(scalar)) {
      fail(`${path} job ${job.name} uses an unsupported needs declaration`);
    }
    return [scalar];
  };

  const trackedKaniHarnesses = () => {
    const args = [
      "grep", "-I", "-l", "-z", "-E", "-e",
      // Also match harnesses gated as `#[cfg_attr(kani, kani::proof)]`.
      "^[[:space:]]*#\\[[[:space:]]*(cfg_attr[[:space:]]*\\([^]]*,[[:space:]]*)?(::)?kani::proof(_for_contract)?([[:space:]]|\\(|\\)|\\]|,)",
      "--", "*.rs",
    ];
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16_777_216 });
    if (result.error !== undefined || (result.status !== 0 && result.status !== 1)) {
      fail("could not enumerate tracked Kani proof harnesses");
    }
    return result.stdout.split("\0").filter(Boolean);
  };

  const assertFormalVerificationWorkflow = (path, receiptName, { mode = "required" } = {}) => {
    if (!["required", "manual"].includes(mode)) {
      fail(`${path} formal mode must be required or manual`);
    }
    const manual = mode === "manual";
    if (manual) {
      const source = readText(path).replaceAll("\r\n", "\n");
      const normalized = source.replaceAll(/^[ \t]*#.*\n|^[ \t]*\n/gmu, "");
      const triggers = [...source.matchAll(/^(?:on|'on'|"on")\s*:/gmu)];
      // The dispatch ref defines github.sha. There is no second source input
      // whose checkout could disagree with the run's recorded candidate.
      if (receiptName !== undefined || triggers.length !== 1 ||
          !/^on:(?: workflow_dispatch\n|\n  workflow_dispatch:\n)(?=[^ \t]|$)/mu.test(normalized)) {
        fail(`${path} manual formal verification must use only workflow_dispatch without inputs or a reusable receipt`);
      }
    }
    assertWorkflowPermissionsPolicy({ path, workflow: { contents: "read" } });
    const jobs = extractWorkflowJobs(path);
    const lines = jobs[0]?.lines ?? [];
    const jobBlock = lines.findIndex((line) => /^jobs:\s*$/u.test(line));
    // Match the same job set GitHub will see. A quoted key or an inline
    // mapping must never disappear from the proof aggregate's needs.
    const firstAfterJobs = lines.findIndex((line, index) =>
      index > jobBlock && /^[^ #\t]/u.test(line));
    const topLevelJobs = lines.slice(jobBlock + 1, firstAfterJobs < 0 ? undefined : firstAfterJobs)
      .filter((line) => /^ {2}[^ #\t]/u.test(line));
    const jobNames = new Set(jobs.map((job) => job.name));
    const receipt = jobs.find((job) => job.name === receiptName);
    if ((!manual && receipt === undefined) || jobs.length === 0 || jobNames.size !== jobs.length ||
        topLevelJobs.length !== jobs.length ||
        topLevelJobs.some((line) => !/^  [A-Za-z0-9_-]+:[ \t]*$/u.test(line))) {
      fail(`${path} must use block-form job IDs${manual ? " for every proof job" : " and define a distinct job that reports verified_sha"}`);
    }
    if (!manual) {
      const receiptOutputs = receipt.lines.slice(receipt.start + 1, receipt.end);
      const outputBlocks = [...receiptOutputs.keys()].filter((index) =>
        /^ {4}(?:outputs|"outputs"|'outputs'):/u.test(receiptOutputs[index]));
      if (outputBlocks.length !== 1 || !/^ {4}outputs:[ \t]*$/u.test(receiptOutputs[outputBlocks[0]]) ||
          !/^ {6}verified_sha: \$\{\{ github\.sha \}\}[ \t]*$/u.test(receiptOutputs[outputBlocks[0] + 1] ?? "") ||
          receiptOutputs.filter((line) => /^ {6}(?:verified_sha|"verified_sha"|'verified_sha'):/u.test(line)).length !== 1) {
        fail(`${path} job ${receiptName} must report the candidate with outputs.verified_sha`);
      }
    }
    const stepsByJob = Map.groupBy(extractWorkflowSteps(path), (step) => step.job);
    const scripts = new Set();
    for (const job of jobs) {
      const location = `${path} job ${job.name}`;
      const readProperty = (key) => parseWorkflowJobScalar(path, job, key);
      if (manual && readProperty("outputs") !== null) {
        fail(`${location} manual formal verification must not report reusable verified_sha receipts or other job outputs`);
      }
      const minutes = readProperty("timeout-minutes");
      if (minutes === null || !/^[1-9][0-9]*$/u.test(minutes) || Number(minutes) > 360) {
        fail(`${location} must have an explicit timeout of 1 to 360 minutes`);
      }
      const tolerance = readProperty("continue-on-error");
      if (readProperty("if") !== null || (tolerance !== null && tolerance !== "false")) {
        fail(`${location} must run without a condition and propagate failures`);
      }
      if (readProperty("environment") !== null) {
        fail(`${location} must run without a deployment environment`);
      }
      if (readProperty("runs-on") === null || readProperty("uses") !== null) {
        fail(`${location} must run on a declared GitHub-hosted runner`);
      }
      const needs = parseWorkflowNeeds(path, job);
      if (job === receipt && jobs.length > 1) {
        if (new Set(needs).size !== jobs.length - 1 || needs.length !== jobs.length - 1 ||
            jobs.some((candidate) => candidate !== receipt && !needs.includes(candidate.name))) {
          fail(`${location} must depend on every formal verification job`);
        }
        if (readProperty("strategy") !== null) {
          fail(`${location} must report one result for all proof jobs`);
        }
        continue;
      }
      if (needs.length !== 0) {
        fail(`${location} must run independently of the other proof jobs`);
      }
      const steps = stepsByJob.get(job.name) ?? [];
      const verificationSteps = steps.filter((step) => step.name === "Verify proof obligations");
      if (verificationSteps.length !== 1) {
        fail(`${location} must define one Verify proof obligations step`);
      }
      const [step] = verificationSteps;
      if (step.run === null || step.uses !== null || step.condition !== null ||
          (step.continueOnError !== null && step.continueOnError !== "false")) {
        fail(`${location} must run Verify proof obligations unconditionally and propagate failures`);
      }
      const shell = job.lines.slice(step.index + 1, step.end).filter((line) =>
        countLeadingSpaces(line) === step.indent + 2 && /^\s*(?:shell|"shell"|'shell'):/u.test(line));
      if (shell.length !== 1 || shell[0].trim() !== "shell: bash") {
        fail(`${location} must use shell: bash for Verify proof obligations so piped failures propagate`);
      }
      if (step.workingDirectory !== ".") {
        fail(`${location} must run Verify proof obligations from the repository root`);
      }
      const commands = step.run.trim().split("\n");
      const scriptCommand = /^bash -e -o pipefail (scripts\/(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.sh)$/u;
      const unchanged = 'git diff --no-ext-diff --exit-code "$GITHUB_SHA" --';
      const verifySha = 'test "$(git rev-parse --verify HEAD)" = "$GITHUB_SHA"';
      const script = scriptCommand.exec(commands[2] ?? "")?.[1];
      if (commands.length !== 5 || commands[0] !== verifySha || commands[1] !== unchanged ||
          script === undefined || commands[3] !== verifySha || commands[4] !== unchanged) {
        fail(`${location} must verify the checked out SHA and tracked inputs before and after running the proof script`);
      }
      scripts.add(script);
      const prematureSteps = job.lines.slice(job.start + 1, step.index).filter((line) =>
        countLeadingSpaces(line) === step.indent && /^\s*-\s+/u.test(line));
      if (prematureSteps.length !== steps.filter((candidate) => candidate.index < step.index).length) {
        fail(`${location} must use named setup steps before Verify proof obligations`);
      }
      const checkout = steps.findLast((candidate) =>
        candidate.index < step.index && /^actions\/checkout@/u.test(candidate.uses ?? "") &&
        readWorkflowStepInputs(location, candidate, job.lines).get("path") === undefined);
      if (checkout === undefined || checkout.condition !== null ||
          (checkout.continueOnError !== null && checkout.continueOnError !== "false") ||
          !/^actions\/checkout@[0-9a-f]{40}$/u.test(checkout.uses ?? "")) {
        fail(`${location} must check out the candidate before running proofs`);
      }
      const inputs = readWorkflowStepInputs(location, checkout, job.lines);
      if (inputs.get("persist-credentials") !== "false" ||
          (inputs.has("ref") && inputs.get("ref") !== "${{ github.sha }}") ||
          (inputs.has("repository") && inputs.get("repository") !== "${{ github.repository }}")) {
        fail(`${location} must check out the candidate SHA without persisting credentials`);
      }
    }
    return scripts;
  };

  const assertWorkflowJobs = (path, expectedJobs) => {
    if (
      expectedJobs === null ||
      typeof expectedJobs !== "object" ||
      Array.isArray(expectedJobs)
    ) {
      fail(`${path} workflow job policy must be an object`);
    }
    const jobs = extractWorkflowJobs(path);
    const jobsByName = new Map(jobs.map((job) => [job.name, job]));
    for (const job of jobs) {
      const condition = parseWorkflowJobScalar(path, job, "if");
      if (conditionIsStaticallyFalse(condition)) {
        fail(`${path} job ${job.name} is statically disabled`);
      }
      for (const dependency of parseWorkflowNeeds(path, job)) {
        if (!jobsByName.has(dependency)) {
          fail(`${path} job ${job.name} needs unknown job ${dependency}`);
        }
      }
    }
    for (const [jobName, policy] of Object.entries(expectedJobs)) {
      const job = jobsByName.get(jobName);
      if (job === undefined) {
        fail(`${path} is missing required job ${jobName}`);
      }
      const expectedNeeds = policy?.needs ?? [];
      if (
        !Array.isArray(expectedNeeds) ||
        expectedNeeds.some((value) => typeof value !== "string")
      ) {
        fail(`${path} job ${jobName} expected needs must be an array of strings`);
      }
      const actualNeeds = parseWorkflowNeeds(path, job);
      if (
        actualNeeds.length !== expectedNeeds.length ||
        actualNeeds.some((value) => !expectedNeeds.includes(value))
      ) {
        fail(`${path} job ${jobName} dependency chain changed`);
      }
    }
  };

  const assertWorkflowPolicy = (policy) => {
    const {
      path,
      required = [],
      forbidden = [],
      runSteps = [],
      usesSteps = [],
      jobs = {},
    } = policy ?? {};
    if (typeof path !== "string" || path.length === 0) {
      fail("workflow policy requires a path");
    }
    for (const [policyName, values] of [
      ["required", required],
      ["forbidden", forbidden],
    ]) {
      if (
        !Array.isArray(values) ||
        values.some((value) => typeof value !== "string")
      ) {
        fail(`${path} workflow ${policyName} policy must be an array of strings`);
      }
    }
    if (!Array.isArray(runSteps) || !Array.isArray(usesSteps)) {
      fail(`${path} workflow step policies must be arrays`);
    }
    assertWorkflowJobs(path, jobs);
    for (const needle of required) {
      assertContains(path, needle);
    }
    for (const needle of forbidden) {
      assertNotContains(path, needle);
    }
    for (const step of runSteps) {
      assertWorkflowRunStep(
        path,
        step?.name,
        step?.run,
        step?.job ?? null,
        step?.workingDirectory ?? null,
      );
    }
    for (const step of usesSteps) {
      if (step?.action !== undefined && step?.uses !== undefined) {
        fail(`${path} step ${step?.name} must select one action constraint`);
      }
      if (step?.action !== undefined) {
        assertWorkflowUsesStepPinnedTo(path, step?.name, step.action, step?.job ?? null);
      } else {
        assertWorkflowUsesStep(path, step?.name, step?.uses, step?.job ?? null);
      }
    }
  };

  const assertWorkflowActionsPinned = (workflowOptions = {}) => {
    const workflowDirectoryPath = workflowOptions.workflowDirectory ?? ".github/workflows";
    const workflowDirectory = assertRepositoryDirectory(
      workflowDirectoryPath,
      "workflow directory",
    );
    const allowedNonShaUsesPolicy = workflowOptions.allowedNonShaUses ?? [];
    if (
      !Array.isArray(allowedNonShaUsesPolicy) ||
      allowedNonShaUsesPolicy.some((uses) => typeof uses !== "string")
    ) {
      fail("allowed non-SHA workflow actions must be an array of strings");
    }
    const allowedNonShaUses = new Set(allowedNonShaUsesPolicy);
    const allowLocalActions = workflowOptions.allowLocalActions ?? true;
    const allowDockerActions = workflowOptions.allowDockerActions ?? false;
    if (typeof allowLocalActions !== "boolean" || typeof allowDockerActions !== "boolean") {
      fail("workflow action allow policies must be booleans");
    }
    const fullCommitUse =
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$/u;

    for (const workflowFile of readdirSync(workflowDirectory).filter((name) => /\.ya?ml$/u.test(name))) {
      const workflowPath = `${workflowDirectoryPath}/${workflowFile}`;
      const lines = readText(workflowPath).replace(/\r\n/gu, "\n").split("\n");
      for (const [index, line] of lines.entries()) {
        const match = /^\s*(?:-\s+)?uses:\s*(.+?)\s*$/u.exec(line);
        if (match === null) {
          continue;
        }
        const uses = unquoteWorkflowScalar(match[1]);
        if (
          allowedNonShaUses.has(uses)
        ) {
          continue;
        }
        if (uses.startsWith("./")) {
          if (!allowLocalActions) {
            fail(`${workflowPath}:${index + 1} local action ${uses} is not allowed`);
          }
          resolveRepositoryPath(uses.slice(2), "local workflow action");
          continue;
        }
        if (uses.startsWith("docker://")) {
          if (!allowDockerActions) {
            fail(`${workflowPath}:${index + 1} Docker action ${uses} is not allowed`);
          }
          if (!/^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/u.test(uses)) {
            fail(
              `${workflowPath}:${index + 1} Docker action ${uses} is not pinned to a sha256 digest`,
            );
          }
          continue;
        }
        if (!fullCommitUse.test(uses)) {
          fail(`${workflowPath}:${index + 1} action ${uses} is not pinned to a full commit SHA`);
        }
      }
    }
  };

  const extractWorkflowRunCommands = (path) => {
    const lines = readText(path).replace(/\r\n/gu, "\n").split("\n");
    const commands = [];
    for (let index = 0; index < lines.length; index += 1) {
      const runMatch = /^(\s*)(?:-\s+)?run:\s*(.*)\s*$/u.exec(lines[index]);
      if (runMatch === null) {
        continue;
      }
      const runIndent = runMatch[1].length;
      const marker = runMatch[2].trim();
      if (marker === ">") {
        fail(`${path} uses an unsupported folded run scalar`);
      }
      if (marker === "|") {
        const blockLines = [];
        for (let blockCursor = index + 1; blockCursor < lines.length; blockCursor += 1) {
          const blockLine = lines[blockCursor];
          if (blockLine.trim().length !== 0 && countLeadingSpaces(blockLine) <= runIndent) {
            break;
          }
          blockLines.push(blockLine);
        }
        const nonBlankIndents = blockLines
          .filter((line) => line.trim().length !== 0)
          .map((line) => countLeadingSpaces(line));
        const blockIndent =
          nonBlankIndents.length === 0 ? runIndent + 2 : Math.min(...nonBlankIndents);
        commands.push(
          blockLines.map((line) => line.slice(Math.min(blockIndent, line.length))).join("\n"),
        );
      } else {
        commands.push(unquoteWorkflowScalar(marker));
      }
    }
    return commands;
  };

  const assertCargoFuzzWorkflowPolicy = (policy) => {
    const {
      workflow = ".github/workflows/fuzz.yml",
      version,
      versionFromWorkflowEnv = false,
      gitSource,
      minimumInstallations = 2,
      requiredInstallSteps = [],
    } = policy ?? {};
    if (typeof workflow !== "string" || workflow.length === 0) {
      fail("cargo-fuzz workflow policy requires a workflow path");
    }
    if (typeof versionFromWorkflowEnv !== "boolean") {
      fail("cargo-fuzz workflow environment-version policy must be a boolean");
    }
    const configuredSources = [
      Object.prototype.hasOwnProperty.call(policy ?? {}, "version"),
      versionFromWorkflowEnv,
      Object.prototype.hasOwnProperty.call(policy ?? {}, "gitSource"),
    ].filter(Boolean).length;
    if (configuredSources !== 1) {
      fail("cargo-fuzz workflow policy requires exactly one exact version or Git revision, or a workflow environment version");
    }
    const hasVersion = Object.prototype.hasOwnProperty.call(policy ?? {}, "version");
    if (hasVersion && (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version))) {
      fail("cargo-fuzz workflow policy requires an exact semantic version");
    }
    const hasGitSource = Object.prototype.hasOwnProperty.call(policy ?? {}, "gitSource");
    if (
      hasGitSource &&
      (gitSource === null ||
        typeof gitSource !== "object" ||
        Array.isArray(gitSource) ||
        typeof gitSource.url !== "string" ||
        !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/u.test(gitSource.url) ||
        typeof gitSource.revision !== "string" ||
        !/^[0-9a-f]{40}$/u.test(gitSource.revision))
    ) {
      fail("cargo-fuzz workflow policy requires an exact GitHub repository URL and revision");
    }
    const resolvedVersion = versionFromWorkflowEnv
      ? assertWorkflowToolVersion(workflow, "CARGO_FUZZ_VERSION", null)
      : version;
    if (!Number.isSafeInteger(minimumInstallations) || minimumInstallations < 1) {
      fail("cargo-fuzz workflow policy requires a positive installation count");
    }
    if (
      !Array.isArray(requiredInstallSteps) ||
      requiredInstallSteps.some(
        (step) =>
          step === null ||
          typeof step !== "object" ||
          Array.isArray(step) ||
          typeof step.name !== "string" ||
          step.name.length === 0 ||
          (step.job !== undefined &&
            (typeof step.job !== "string" || step.job.length === 0)),
      )
    ) {
      fail("cargo-fuzz required install steps must be named workflow steps");
    }

    const text = readText(workflow).replace(/\r\n/gu, "\n");
    const workflowRuns = extractWorkflowSteps(workflow)
      .filter((step) => step.run !== null)
      .map((step) => ({ ...step, command: normalizeWorkflowRunCommand(step.run) }));
    const allInstallCommands = extractWorkflowRunCommands(workflow).filter(
      (command) =>
        /^cargo\s+install(?:\s|$)/mu.test(normalizeWorkflowRunCommand(command)) &&
        /(?:^|\s)cargo-fuzz(?:\s|$)/u.test(normalizeWorkflowRunCommand(command)),
    );
    const installSteps = workflowRuns.filter((step) =>
      /^cargo\s+install(?:\s|$)/mu.test(step.command) &&
      /(?:^|\s)cargo-fuzz(?:\s|$)/u.test(step.command),
    );
    if (installSteps.length !== allInstallCommands.length) {
      fail(`${workflow} cargo-fuzz installation must be in a named workflow step`);
    }
    if (installSteps.length < minimumInstallations) {
      fail(
        `${workflow} must install cargo-fuzz at least ${minimumInstallations} times`,
      );
    }
    const environmentVersion = hasVersion
      ? new RegExp(
          `^\\s*CARGO_FUZZ_VERSION:\\s*["']?${version.replaceAll(".", "\\.")}["']?\\s*$`,
          "mu",
        )
      : null;
    for (const expected of requiredInstallSteps) {
      const matches = installSteps.filter(
        (step) =>
          step.name === expected.name &&
          (expected.job === undefined || step.job === expected.job),
      );
      if (matches.length === 0) {
        const location =
          expected.job === undefined
            ? expected.name
            : `${expected.job}/${expected.name}`;
        fail(`${workflow} is missing cargo-fuzz install step ${location}`);
      }
      if (matches.length > 1) {
        const location =
          expected.job === undefined
            ? expected.name
            : `${expected.job}/${expected.name}`;
        fail(`${workflow} defines cargo-fuzz install step ${location} more than once`);
      }
    }
    for (const step of installSteps) {
      const command = normalizeWorkflowRunCommand(step.run);
      if (!/(?:^|\s)--locked(?:\s|$)/u.test(command)) {
        fail(`${workflow} cargo-fuzz installation must use --locked`);
      }
      if (hasGitSource) {
        const expected =
          `cargo install --git ${gitSource.url} --rev ${gitSource.revision} --locked cargo-fuzz`;
        if (command !== expected) {
          fail(`${workflow} cargo-fuzz installation must use the configured exact Git revision`);
        }
        continue;
      }
      if (versionFromWorkflowEnv) {
        const expected = 'cargo install cargo-fuzz --version "$CARGO_FUZZ_VERSION" --locked';
        if (command !== expected) {
          fail(`${workflow} cargo-fuzz installation must use CARGO_FUZZ_VERSION`);
        }
        continue;
      }
      const usesLiteralVersion = new RegExp(
        `(?:^|\\s)--version\\s+${resolvedVersion.replaceAll(".", "\\.")}(?:\\s|$)`,
        "u",
      ).test(command);
      const usesEnvironmentVersion =
        command.includes('--version "$CARGO_FUZZ_VERSION"') ||
        command.includes("--version '$CARGO_FUZZ_VERSION'") ||
        command.includes("--version $CARGO_FUZZ_VERSION");
      if (
        !usesLiteralVersion &&
        !(usesEnvironmentVersion && environmentVersion !== null && environmentVersion.test(text))
      ) {
        fail(
          `${workflow} cargo-fuzz installation must pin version ${resolvedVersion}`,
        );
      }
    }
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
  };

  const stripProtoLineComments = (text) =>
    text
      .split("\n")
      .map((line) => {
        const commentStart = line.indexOf("//");
        return commentStart === -1 ? line : line.slice(0, commentStart);
      })
      .join("\n");

  const extractProtoBlocks = (protoText, keyword) => {
    const blocks = [];
    const declarationPattern = new RegExp(`\\b${keyword}\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*\\{`, "g");
    let match = declarationPattern.exec(protoText);
    while (match !== null) {
      let depth = 1;
      let cursor = declarationPattern.lastIndex;
      while (cursor < protoText.length && depth > 0) {
        const char = protoText[cursor];
        if (char === "{") {
          depth += 1;
        } else if (char === "}") {
          depth -= 1;
        }
        cursor += 1;
      }
      if (depth !== 0) {
        fail(`proto ${keyword} ${match[1]} has unbalanced braces`);
      }
      blocks.push({
        name: match[1],
        body: protoText.slice(declarationPattern.lastIndex, cursor - 1),
      });
      declarationPattern.lastIndex = cursor;
      match = declarationPattern.exec(protoText);
    }
    return blocks;
  };

  const parseProtoReservations = (path, ownerKind, ownerName, body) => {
    const numberRanges = [];
    const names = new Set();
    for (const declaration of body.matchAll(/\breserved\s+([^;]+);/gu)) {
      for (const rawEntry of declaration[1].split(",")) {
        const entry = rawEntry.trim();
        const nameMatch = /^"([A-Za-z_][A-Za-z0-9_]*)"$/u.exec(entry);
        if (nameMatch !== null) {
          if (names.has(nameMatch[1])) {
            fail(`${path} ${ownerKind} ${ownerName} reserves name ${nameMatch[1]} more than once`);
          }
          names.add(nameMatch[1]);
          continue;
        }
        const rangeMatch = /^(-?\d+)(?:\s+to\s+(-?\d+|max))?$/u.exec(entry);
        if (rangeMatch === null) {
          fail(`${path} ${ownerKind} ${ownerName} has unsupported reservation ${entry}`);
        }
        const start = Number.parseInt(rangeMatch[1], 10);
        const end =
          rangeMatch[2] === undefined
            ? start
            : rangeMatch[2] === "max"
              ? ownerKind === "message"
                ? 536_870_911
                : 2_147_483_647
              : Number.parseInt(rangeMatch[2], 10);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
          fail(`${path} ${ownerKind} ${ownerName} has invalid reservation ${entry}`);
        }
        if (
          numberRanges.some(
            ([existingStart, existingEnd]) =>
              start <= existingEnd && end >= existingStart,
          )
        ) {
          fail(`${path} ${ownerKind} ${ownerName} has overlapping reserved number ranges`);
        }
        numberRanges.push([start, end]);
      }
    }
    return { numberRanges, names };
  };

  const isReservedProtoNumber = (number, reservations) =>
    reservations.numberRanges.some(([start, end]) => number >= start && number <= end);

  const assertProtoContract = (path) => {
    const proto = stripProtoLineComments(readText(path));

    for (const block of extractProtoBlocks(proto, "enum")) {
      const reservations = parseProtoReservations(path, "enum", block.name, block.body);
      const names = new Set();
      const numbers = new Set();
      const values = [
        ...block.body.matchAll(
          /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(-?\d+)\s*(?:\[[^\]]*\])?\s*;/gmu,
        ),
      ].map((match) => ({
        name: match[1],
        number: Number.parseInt(match[2], 10),
      }));
      if (values.length === 0) {
        fail(`${path} enum ${block.name} must define at least one value`);
      }
      if (values[0].number !== 0 || !values[0].name.endsWith("_UNSPECIFIED")) {
        fail(`${path} enum ${block.name} must start with an UNSPECIFIED value at zero`);
      }
      for (const value of values) {
        if (
          !Number.isSafeInteger(value.number) ||
          value.number < -2_147_483_648 ||
          value.number > 2_147_483_647
        ) {
          fail(`${path} enum ${block.name} value ${value.name} is outside int32 range`);
        }
        if (names.has(value.name)) {
          fail(`${path} enum ${block.name} defines name ${value.name} more than once`);
        }
        if (numbers.has(value.number)) {
          fail(`${path} enum ${block.name} reuses number ${value.number}`);
        }
        if (reservations.names.has(value.name)) {
          fail(`${path} enum ${block.name} reuses reserved name ${value.name}`);
        }
        if (isReservedProtoNumber(value.number, reservations)) {
          fail(`${path} enum ${block.name} reuses reserved number ${value.number}`);
        }
        names.add(value.name);
        numbers.add(value.number);
      }
    }

    for (const block of extractProtoBlocks(proto, "message")) {
      const reservations = parseProtoReservations(path, "message", block.name, block.body);
      const names = new Set();
      const numbers = new Set();
      const fields = [
        ...block.body.matchAll(
          /^\s*(?:optional\s+|repeated\s+)?(?:map\s*<[^>]+>|[A-Za-z_][A-Za-z0-9_.]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\d+)\s*(?:\[[^\]]*\])?\s*;/gmu,
        ),
      ].map((match) => ({
        name: match[1],
        number: Number.parseInt(match[2], 10),
      }));
      for (const field of fields) {
        if (
          !Number.isSafeInteger(field.number) ||
          field.number < 1 ||
          field.number > 536_870_911 ||
          (field.number >= 19_000 && field.number <= 19_999)
        ) {
          fail(`${path} message ${block.name} field ${field.name} has invalid number ${field.number}`);
        }
        if (names.has(field.name)) {
          fail(`${path} message ${block.name} defines field ${field.name} more than once`);
        }
        if (numbers.has(field.number)) {
          fail(`${path} message ${block.name} reuses field number ${field.number}`);
        }
        if (reservations.names.has(field.name)) {
          fail(`${path} message ${block.name} reuses reserved name ${field.name}`);
        }
        if (isReservedProtoNumber(field.number, reservations)) {
          fail(`${path} message ${block.name} reuses reserved field number ${field.number}`);
        }
        names.add(field.name);
        numbers.add(field.number);
      }
    }
  };

  const assertReallyMeOperationBoundaryContract = (policy) => {
    const {
      protoPath,
      operationRequest,
      operationResponse,
      operationResult = "CodecOperationResult",
      errorMessage = "CodecError",
      protoReadme,
      protoCargo,
      wirePath,
      codecPath = wirePath,
      bufGen = "buf.gen.yaml",
      processOperationNeedle = "pub fn process_operation_response(",
      processOperationJsonNeedle = "pub fn process_operation_response_json(",
      binaryResponseNeedle = "CodecOperationResponse",
      requiredCodecNeedles = [],
      forbiddenCodecNeedles = [],
      sdkAdapters = [],
      allowServices = true,
    } = policy ?? {};
    for (const [name, value] of Object.entries({
      protoPath,
      protoReadme,
      protoCargo,
      wirePath,
      codecPath,
    })) {
      if (typeof value !== "string" || value.length === 0) {
        fail(`operation boundary policy ${name} must be a non-empty string`);
      }
    }
    if (
      !Array.isArray(requiredCodecNeedles) ||
      requiredCodecNeedles.some((needle) => typeof needle !== "string" || needle.length === 0) ||
      !Array.isArray(forbiddenCodecNeedles) ||
      forbiddenCodecNeedles.some((needle) => typeof needle !== "string" || needle.length === 0)
    ) {
      fail("operation boundary codec needles must be arrays of non-empty strings");
    }
    if (
      !Array.isArray(sdkAdapters) ||
      sdkAdapters.some(
        (adapter) =>
          adapter === null ||
          typeof adapter !== "object" ||
          Array.isArray(adapter),
      )
    ) {
      fail("operation boundary policy sdkAdapters must be an array of objects");
    }
    if (typeof allowServices !== "boolean") {
      fail("operation boundary policy allowServices must be a boolean");
    }
    for (const [name, value] of Object.entries({
      operationRequest,
      operationResponse,
      operationResult,
      errorMessage,
    })) {
      if (
        typeof value !== "string" ||
        !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)
      ) {
        fail(`operation boundary policy ${name} must be a protobuf identifier`);
      }
    }

    assertProtoContract(protoPath);
    const proto = stripProtoLineComments(readText(protoPath));
    if (!allowServices && extractProtoBlocks(proto, "service").length !== 0) {
      fail(`${protoPath} must define messages only and no protobuf service`);
    }
    const operationBlock = extractProtoBlocks(proto, "message").find(
      (block) => block.name === operationRequest,
    );
    if (operationBlock === undefined || !/\boneof\s+operation\s*\{/u.test(operationBlock.body)) {
      fail(`${protoPath} ${operationRequest} must define oneof operation`);
    }
    const responseBlock = extractProtoBlocks(proto, "message").find(
      (block) => block.name === operationResponse,
    );
    if (
      responseBlock === undefined ||
      !/\boneof\s+outcome\s*\{/u.test(responseBlock.body) ||
      !new RegExp(`^\\s*${operationResult}\\s+result\\s*=\\s*1\\s*;`, "mu").test(
        responseBlock.body,
      ) ||
      !new RegExp(`^\\s*${errorMessage}\\s+error\\s*=\\s*2\\s*;`, "mu").test(
        responseBlock.body,
      )
    ) {
      fail(`${protoPath} ${operationResponse} must contain a generated result/error outcome oneof`);
    }
    const resultBlock = extractProtoBlocks(proto, "message").find(
      (block) => block.name === operationResult,
    );
    if (resultBlock === undefined || !/\boneof\s+result\s*\{/u.test(resultBlock.body)) {
      fail(`${protoPath} ${operationResult} must define oneof result`);
    }

    assertContains(
      protoReadme,
      "JSON is a generated ProtoJSON request convenience. Results remain one fully",
    );
    assertReallyMeBuffaPlugins(bufGen);
    assertContains(wirePath, operationRequest);
    assertContains(wirePath, operationResponse);
    assertContains(wirePath, "Zeroizing<Vec<u8>>");
    assertContains(wirePath, processOperationNeedle);
    assertContains(wirePath, processOperationJsonNeedle);
    assertContains(codecPath, "DecodeOptions::new()");
    assertContains(codecPath, binaryResponseNeedle);
    for (const needle of requiredCodecNeedles) {
      assertContains(codecPath, needle);
    }
    for (const needle of forbiddenCodecNeedles) {
      assertNotContains(codecPath, needle);
    }
    assertNotContains(wirePath, "pub fn process_json(");
    assertNotContains(wirePath, "pub fn process_proto_with_operation");
    assertNotContains(wirePath, "pub fn process_proto_operation");
    assertNotContains(wirePath, "CodecProtoResultEnvelope");

    for (const [index, adapter] of sdkAdapters.entries()) {
      const {
        path,
        processOperationNeedle: adapterProcessOperationNeedle,
        processOperationJsonNeedle: adapterProcessOperationJsonNeedle,
        binaryResponseNeedle: adapterBinaryResponseNeedle = operationResponse,
        requiredNeedles = [],
        forbiddenNeedles = [],
      } = adapter;
      for (const [name, value] of Object.entries({
        path,
        processOperationNeedle: adapterProcessOperationNeedle,
        processOperationJsonNeedle: adapterProcessOperationJsonNeedle,
        binaryResponseNeedle: adapterBinaryResponseNeedle,
      })) {
        if (typeof value !== "string" || value.length === 0) {
          fail(
            `operation boundary sdkAdapters[${index}].${name} must be a non-empty string`,
          );
        }
      }
      for (const [name, needles] of Object.entries({
        requiredNeedles,
        forbiddenNeedles,
      })) {
        if (
          !Array.isArray(needles) ||
          needles.some(
            (needle) => typeof needle !== "string" || needle.length === 0,
          )
        ) {
          fail(
            `operation boundary sdkAdapters[${index}].${name} must be an array of non-empty strings`,
          );
        }
      }
      assertContains(path, adapterProcessOperationNeedle);
      assertContains(path, adapterProcessOperationJsonNeedle);
      assertContains(path, adapterBinaryResponseNeedle);
      for (const needle of requiredNeedles) {
        assertContains(path, needle);
      }
      for (const needle of forbiddenNeedles) {
        assertNotContains(path, needle);
      }
    }
  };

  const assertGranularProviderBoundary = (policy) => {
    const {
      protoPath,
      descriptorMessage = "IdentityProviderDescriptor",
      protocolVersionType = "IdentityProtocolVersion",
      capabilityType = "IdentityProviderCapability",
      requestMessage = "IdentityProviderRequest",
      resultMessage = "IdentityProviderResult",
      errorMessage = "IdentityProviderError",
      errorReasonType = "IdentityProviderErrorReason",
      responseMessage = "IdentityProviderResponse",
      allowServices = false,
      codecPath,
      runtimePath,
      requiredCodecNeedles = [],
      requiredRuntimeNeedles = [],
      operations,
      adapters = [],
      retiredPaths = [],
    } = policy ?? {};
    for (const [name, value] of Object.entries({ protoPath, codecPath, runtimePath })) {
      if (typeof value !== "string" || value.length === 0) {
        fail(`granular provider boundary policy ${name} must be a non-empty string`);
      }
    }
    for (const [name, value] of Object.entries({
      descriptorMessage,
      requestMessage,
      resultMessage,
      errorMessage,
      responseMessage,
    })) {
      if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)) {
        fail(`granular provider boundary policy ${name} must be a protobuf identifier`);
      }
    }
    for (const [name, value] of Object.entries({
      protocolVersionType,
      capabilityType,
      errorReasonType,
    })) {
      if (typeof value !== "string" || !/^\.?[A-Za-z_][A-Za-z0-9_.]*$/u.test(value)) {
        fail(`granular provider boundary policy ${name} must be a protobuf type name`);
      }
    }
    if (typeof allowServices !== "boolean") {
      fail("granular provider boundary allowServices must be a boolean");
    }
    for (const [name, needles] of Object.entries({
      requiredCodecNeedles,
      requiredRuntimeNeedles,
    })) {
      if (
        !Array.isArray(needles) ||
        needles.some((needle) => typeof needle !== "string" || needle.length === 0)
      ) {
        fail(`granular provider boundary ${name} must be an array of non-empty strings`);
      }
    }
    if (!Array.isArray(operations) || operations.length === 0) {
      fail("granular provider boundary operations must be a non-empty array");
    }
    const operationFieldNames = new Set();
    const operationNumbers = new Set();
    for (const [index, operation] of operations.entries()) {
      if (operation === null || typeof operation !== "object" || Array.isArray(operation)) {
        fail(`granular provider boundary operations[${index}] must be an object`);
      }
      const { fieldName, requestType, resultType, number } = operation;
      for (const [name, value] of Object.entries({ fieldName, requestType, resultType })) {
        if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)) {
          fail(`granular provider boundary operations[${index}].${name} must be a protobuf identifier`);
        }
      }
      if (!Number.isSafeInteger(number) || number < 1 || number > 536_870_911) {
        fail(`granular provider boundary operations[${index}].number must be a protobuf field number`);
      }
      if (operationFieldNames.has(fieldName)) {
        fail(`granular provider boundary operation field ${fieldName} is duplicated`);
      }
      if (operationNumbers.has(number)) {
        fail(`granular provider boundary operation field number ${number} is duplicated`);
      }
      operationFieldNames.add(fieldName);
      operationNumbers.add(number);
    }
    if (
      !Array.isArray(adapters) ||
      adapters.some(
        (adapter) =>
          adapter === null || typeof adapter !== "object" || Array.isArray(adapter),
      )
    ) {
      fail("granular provider boundary adapters must be an array of objects");
    }

    assertProtoContract(protoPath);
    const proto = stripProtoLineComments(readText(protoPath));
    if (!allowServices && extractProtoBlocks(proto, "service").length !== 0) {
      fail(`${protoPath} must define provider messages without protobuf services`);
    }
    const messages = new Map(
      extractProtoBlocks(proto, "message").map((block) => [block.name, block.body]),
    );
    const parseProtoFields = (body) =>
      [...body.matchAll(
        /^\s*(?:(optional|required|repeated)\s+)?((?:\.?[A-Za-z_][A-Za-z0-9_.]*)|(?:map\s*<\s*[A-Za-z_][A-Za-z0-9_.]*\s*,\s*\.?[A-Za-z_][A-Za-z0-9_.]*\s*>))\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\d+)\s*(?:\[[^\]]*\])?\s*;/gmu,
      )].map((match) => ({
        label: match[1] ?? null,
        type: match[2],
        name: match[3],
        number: Number.parseInt(match[4], 10),
      }));
    const hasExactField = (fields, expected) =>
      fields.some(
        (field) =>
          field.label === expected.label &&
          field.type === expected.type &&
          field.name === expected.name &&
          field.number === expected.number,
      );
    const descriptor = messages.get(descriptorMessage);
    const descriptorFields = descriptor === undefined ? [] : parseProtoFields(descriptor);
    if (
      descriptor === undefined ||
      descriptorFields.length !== 3 ||
      !hasExactField(descriptorFields, {
        label: null,
        type: protocolVersionType,
        name: "protocol_version",
        number: 1,
      }) ||
      !hasExactField(descriptorFields, {
        label: "repeated",
        type: capabilityType,
        name: "capabilities",
        number: 2,
      }) ||
      !hasExactField(descriptorFields, {
        label: null,
        type: "uint32",
        name: "max_response_bytes",
        number: 3,
      })
    ) {
      fail(`${protoPath} ${descriptorMessage} must define version, capabilities, and response bound`);
    }
    const request = messages.get(requestMessage);
    const operationOneof =
      request === undefined
        ? undefined
        : extractProtoBlocks(request, "oneof").find((block) => block.name === "operation");
    if (
      request === undefined ||
      parseProtoFields(request).length !== operations.length + 2 ||
      !/^\s*uint64\s+executor_id\s*=\s*1\s*;/mu.test(request) ||
      !/^\s*uint64\s+sequence\s*=\s*2\s*;/mu.test(request) ||
      operationOneof === undefined
    ) {
      fail(`${protoPath} ${requestMessage} must define correlated granular operations`);
    }
    const result = messages.get(resultMessage);
    const resultOneof =
      result === undefined
        ? undefined
        : extractProtoBlocks(result, "oneof").find((block) => block.name === "result");
    if (result === undefined || resultOneof === undefined) {
      fail(`${protoPath} ${resultMessage} must define oneof result`);
    }
    const requestFields = parseProtoFields(operationOneof.body);
    const resultFields = parseProtoFields(resultOneof.body);
    if (requestFields.length !== operations.length || resultFields.length !== operations.length) {
      fail(`${protoPath} provider request and result oneofs must contain only declared granular operations`);
    }
    for (const operation of operations) {
      const requestField = requestFields.find((field) => field.name === operation.fieldName);
      const resultField = resultFields.find((field) => field.name === operation.fieldName);
      if (
        requestField === undefined ||
        requestField.type !== operation.requestType ||
        requestField.number !== operation.number ||
        resultField === undefined ||
        resultField.type !== operation.resultType ||
        resultField.number !== operation.number
      ) {
        fail(`${protoPath} provider operation ${operation.fieldName} must match its declared request, result, and field number`);
      }
    }
    const providerError = messages.get(errorMessage);
    const providerErrorFields =
      providerError === undefined ? [] : parseProtoFields(providerError);
    if (
      providerError === undefined ||
      providerErrorFields.length !== 1 ||
      !hasExactField(providerErrorFields, {
        label: null,
        type: errorReasonType,
        name: "reason",
        number: 1,
      })
    ) {
      fail(`${protoPath} ${errorMessage} must define one typed reason field`);
    }
    const response = messages.get(responseMessage);
    const outcomeOneof =
      response === undefined
        ? undefined
        : extractProtoBlocks(response, "oneof").find((block) => block.name === "outcome");
    const outcomeFields = outcomeOneof === undefined ? [] : parseProtoFields(outcomeOneof.body);
    if (
      response === undefined ||
      parseProtoFields(response).length !== 4 ||
      !/^\s*uint64\s+executor_id\s*=\s*1\s*;/mu.test(response) ||
      !/^\s*uint64\s+sequence\s*=\s*2\s*;/mu.test(response) ||
      outcomeOneof === undefined ||
      outcomeFields.length !== 2 ||
      !new RegExp(`^\\s*${resultMessage}\\s+result\\s*=\\s*3\\s*;`, "mu").test(
        response,
      ) ||
      !new RegExp(`^\\s*${errorMessage}\\s+error\\s*=\\s*4\\s*;`, "mu").test(
        response,
      )
    ) {
      fail(`${protoPath} ${responseMessage} must echo correlation and define typed outcomes`);
    }

    for (const needle of requiredCodecNeedles) {
      assertContains(codecPath, needle);
    }
    for (const needle of requiredRuntimeNeedles) {
      assertContains(runtimePath, needle);
    }
    for (const [index, adapter] of adapters.entries()) {
      const { path, requiredNeedles = [], forbiddenNeedles = [] } = adapter;
      if (typeof path !== "string" || path.length === 0) {
        fail(`granular provider boundary adapters[${index}].path must be a non-empty string`);
      }
      for (const [name, needles] of Object.entries({ requiredNeedles, forbiddenNeedles })) {
        if (
          !Array.isArray(needles) ||
          needles.some((needle) => typeof needle !== "string" || needle.length === 0)
        ) {
          fail(
            `granular provider boundary adapters[${index}].${name} must be an array of non-empty strings`,
          );
        }
      }
      for (const needle of requiredNeedles) {
        assertContains(path, needle);
      }
      for (const needle of forbiddenNeedles) {
        assertNotContains(path, needle);
      }
    }
    assertPathsAbsent(retiredPaths);
  };

  return {
    root,
    fail,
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
  };
}
