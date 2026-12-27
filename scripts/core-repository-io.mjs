// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { lstatSync, readdirSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

// Generated SDK trees and conformance inventories can exceed Node's default
// pipe size. Match the documentation guard and reject oversized lists intact.
const MAX_GIT_LIST_BYTES = 16 * 1024 * 1024;

/** @param {Readonly<{root: string, failurePrefix: string, RELEASE_READINESS_VERSION?: string,
 *   requireTrackedFiles?: boolean, coreModuleUrl?: string}>} options */
export function createRepositoryIo({
  failurePrefix,
  RELEASE_READINESS_VERSION,
  root,
  requireTrackedFiles,
  coreModuleUrl,
}) {
  /** @type {Set<string> | null} */
  let trackedFiles = null;

  /** @type {(message: string) => never} */
  const fail = (message) => {
    console.error(`${failurePrefix}: ${message}`);
    process.exit(1);
  };

  /** @param {string} policy */
  const reportPolicy = (policy) => {
    if (
      !RELEASE_READINESS_VERSION || process.env.RELEASE_READINESS_ENFORCED_VERSION !== RELEASE_READINESS_VERSION ||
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

  /** @param {string} path @param {string} [description] */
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

  /** @param {string} absolute @param {string} description */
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

  /** @param {string} path */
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

  /** @param {string} path @param {string} [description] */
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

  /** @param {string} command @param {readonly string[]} args
   * @param {Readonly<{cwd?: string, env?: NodeJS.ProcessEnv, capture?: boolean, maxBuffer?: number}>} [runOptions] */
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
      maxBuffer: MAX_GIT_LIST_BYTES,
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

  /** @param {string} path */
  const requireTracked = (path) => {
    resolveRepositoryPath(path);
    if (!loadTrackedFiles().has(path)) {
      fail(`${path} is not tracked by Git`);
    }
  };

  /** @param {readonly string[]} paths */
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
    if (!coreModuleUrl) fail("tracked verification requires a core module URL");
    const coreAbsolutePath = realpathSync(fileURLToPath(coreModuleUrl));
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

  /** @param {string} path */
  const readText = (path) => {
    if (requireTrackedFiles) {
      requireTracked(path);
    }
    return readFileSync(assertRegularFile(path), "utf8");
  };

  // A package may publish ignored build output. Only probe literal paths
  // covered by its tracked manifest. This reader never adds those files to
  // the tracked inventory or grants them generated-source provenance.
  /** @type {import("./protobuf-package-surface.mjs").ReadModule} */
  const readPackageModule = (path, packageDir, files) => {
    const base = packageDir === "." ? "" : packageDir + "/";
    if (!path.startsWith(base)) return undefined;
    const local = path.slice(base.length);
    if (!/\.(?:[cm]?[jt]sx?|json)$/u.test(local) || /[\\:\x00-\x1f]/u.test(path) ||
        path.split("/").some(part => !part || part.startsWith(".") || part === "node_modules")) return undefined;
    if (!loadTrackedFiles().has(path)) {
      if (!Array.isArray(files) || !files.some(entry => {
        if (typeof entry !== "string") return false;
        const prefix = entry.replace(/^\.\//u, "").replace(/\/$/u, "");
        return prefix && (local === prefix || local.startsWith(prefix + "/"));
      })) return undefined;
    }
    let current = root;
    let status;
    for (const segment of path.split("/")) {
      current = resolve(current, segment);
      status = lstatSync(current, { throwIfNoEntry: false });
      if (!status) return undefined;
      if (status.isSymbolicLink()) fail("published module paths cannot traverse symbolic links");
    }
    if (!status?.isFile()) return undefined;
    if (status.nlink !== 1 || status.size > 8 * 1024 * 1024) fail("invalid published module file");
    return readFileSync(assertRegularFile(path), "utf8");
  };

  /** @param {string} path @returns {unknown} */
  const readJson = (path) => {
    try {
      return JSON.parse(readText(path));
    } catch {
      fail(`${path} is not valid JSON`);
    }
  };

  /** @param {string} path */
  const fingerprintFile = (path) =>
    createHash("sha256").update(readFileSync(assertRegularFile(path))).digest("hex");

  /** @param {string} path */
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

    /** @type {string[]} */
    const files = [];
    /** @param {string} current */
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
        maxBuffer: MAX_GIT_LIST_BYTES,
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

  return {
    readText,
    fail,
    run,
    resolveRepositoryPath,
    loadTrackedFiles,
    assertRepositoryDirectory,
    fingerprintFile,
    listFiles,
    loadUntrackedFiles,
    requireTracked,
    assertRegularFile,
    assertPathsAbsent,
    readJson,
    readPackageModule,
    reportPolicy,
  };
}
