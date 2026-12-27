// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { generatorPolicy, isSafeRepoPath } from "./isolated-regeneration.mjs";

/** @typedef {Parameters<typeof import("./typescript-overlay.mjs").operationExports>[0]} Sources */
const root = "integrations/mcp/";
// Resolve dependencies from the one approved Node generator. Its configured
// location is a locator only. Never execute that installation directly.
function installation() {
  const checkout = realpathSync(process.cwd());
  const policy = generatorPolicy(checkout);
  const commands = policy?.isolatedRegeneration.commands;
  const entry = commands?.[0];
  if (
    commands?.length !== 1 ||
    !entry ||
    entry[0] !== process.execPath ||
    policy?.expectedGenerators.get("node")?.executablePath !== process.execPath ||
    entry[1].length !== 1 ||
    entry[2]?.cwd !== undefined
  )
    return;
  const driver = entry[1][0];
  if (
    !driver ||
    !isAbsolute(driver) ||
    realpathSync(driver) !== driver ||
    !lstatSync(driver).isFile() ||
    lstatSync(driver).nlink !== 1
  )
    return;
  const base = dirname(driver);
  if (base === checkout || base.startsWith(checkout + sep) || checkout.startsWith(base + sep)) return;
  return base;
}

// TypeScript 7.0.2 from the reviewed lock. Its standard declarations and
// the exact transitive SDK input set are identical on both platforms.
const nativeCompiler = new Map([
  ["darwin-arm64", "a82f731365ad69d5c4c15f5e18fba4584bf3b7b839960172a76c3462b5114bf2"],
  ["linux-x64", "4f2de678286401759b3fb4475bafe35b8f32b4b3a07d92642bbf37eadc9b34a4"],
]);
const dependencies = [
  "@bufbuild/protobuf",
  "@modelcontextprotocol/sdk",
  "@reallyme/crypto",
  "@types/node",
  "ajv",
  "fast-uri",
  "json-schema-typed",
  "undici-types",
  "zod",
];

/** @param {string} path @param {number} limit */
function readRegular(path, limit) {
  if (realpathSync(path) !== path) return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) return;
    const bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length; ) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) return;
      offset += n;
    }
    const after = fstatSync(fd);
    if (after.size === bytes.length && after.mtimeMs === stat.mtimeMs && after.ctimeMs === stat.ctimeMs) return bytes;
  } finally {
    closeSync(fd);
  }
}

/** @param {string} base @param {string} cwd */
function stageCompiler(base, cwd) {
  const platform = process.platform + "-" + process.arch;
  const pin = nativeCompiler.get(platform);
  if (!pin) return;
  const lib = join(base, "node_modules/@typescript/typescript-" + platform, "lib");
  const compilerBytes = readRegular(join(lib, "tsc"), 64 * 1024 * 1024);
  if (!compilerBytes || createHash("sha256").update(compilerBytes).digest("hex") !== pin) return;

  // Copy only the authenticated dependency closure, never npm shims,
  // executable JS launchers, ambient @types trees or repository symlinks.
  /** @type {Map<string,string>} */
  const files = new Map();
  let remaining = 4096;
  /** @param {string} dir @param {string} destination @param {number} depth */
  function collect(dir, destination, depth) {
    if (depth > 20 || realpathSync(dir) !== dir) return false;
    const entries = opendirSync(dir);
    try {
      for (let item; (item = entries.readSync()); ) {
        if (--remaining < 0 || !isSafeRepoPath(item.name)) return false;
        if (destination === "lib" && !/^lib\.[\w.]+\.ts$/u.test(item.name)) continue;
        const file = join(dir, item.name);
        const target = destination + "/" + item.name;
        if (item.isFile()) {
          if (item.name === "package.json" || /\.d\.[cm]?ts$/u.test(item.name)) files.set(target, file);
        } else if (!item.isDirectory() || !collect(file, target, depth + 1)) return false;
      }
      return true;
    } finally {
      entries.closeSync();
    }
  }
  if (!collect(lib, "lib", 0)) return;
  for (const dep of dependencies) {
    const target = "node_modules/" + dep;
    if (!collect(join(base, target), target, 0)) return;
  }
  if (files.size !== 1055) return;
  const digest = createHash("sha256");
  /** @type {Map<string,Buffer>} */
  const inputs = new Map();
  let budget = 16 * 1024 * 1024;
  for (const [name, path] of [...files].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    const bytes = readRegular(path, Math.min(4 * 1024 * 1024, budget));
    if (!bytes) return;
    budget -= bytes.length;
    digest.update(name + "\0").update(createHash("sha256").update(bytes).digest());
    inputs.set(name, bytes);
  }
  if (digest.digest("hex") !== "cffd9fe4cceb4304bfb44addfd6ad55c38e6e8df9414f7a2d8e8aefccb29ee7a") return;
  for (const [name, bytes] of inputs) {
    mkdirSync(join(cwd, dirname(name)), { recursive: true });
    writeFileSync(join(cwd, name), bytes, { flag: "wx", mode: 0o400 });
  }
  const exe = join(cwd, "lib/tsc");
  writeFileSync(exe, compilerBytes, { flag: "wx", mode: 0o500 });
  return exe;
}

// A fresh compiler invocation must not resolve missing packages, declaration
// augmentation or compiler options through the surrounding filesystem.
/** @param {string} base */
function coldRoot(base) {
  for (let dir = base; ; dir = dirname(dir)) {
    for (const entry of ["node_modules", "package.json", "tsconfig.json"]) {
      if (lstatSync(join(dir, entry), { throwIfNoEntry: false })) return false;
    }
    if (dirname(dir) === dir) return true;
  }
}

// Require both consumers to compile the same owners. A successful invocation
// over an empty or redirected project supplies no evidence.
/** @param {string} listing @param {string} cwd @param {readonly string[]} required */
export function compiledFiles(listing, cwd, required) {
  const files = new Set(listing.trimEnd().split(/\r?\n/u));
  for (const path of files) {
    if (!path.startsWith(cwd + sep) || !isSafeRepoPath(path.slice(cwd.length + 1))) return false;
  }
  return required.length > 0 && required.every((file) => files.has(join(cwd, file)));
}

/** @param {Sources} sources @param {readonly string[]} required */
export function compilePreview(sources, required) {
  try {
    const base = installation();
    const scratch = realpathSync(tmpdir());
    const checkout = realpathSync(process.cwd());
    if (!base || scratch === checkout || scratch.startsWith(checkout + sep) || !coldRoot(scratch)) return false;
    const cwd = mkdtempSync(join(scratch, "preview-"));
    try {
      const exe = stageCompiler(base, cwd);
      if (!exe) return false;
      for (const file of sources.trackedFiles) {
        if (!file.startsWith(root) && !["package.json", "tsconfig.json", "tsconfig.package.json"].includes(file))
          continue;
        if (!isSafeRepoPath(file)) return false;
        if (file.endsWith(".md")) continue;
        mkdirSync(join(cwd, dirname(file)), { recursive: true });
        writeFileSync(join(cwd, file), sources.readText(file), { flag: "wx", mode: 0o400 });
      }
      for (const config of ["tsconfig.json", "tsconfig.package.json"]) {
        const result = spawnSync(
          exe,
          ["--project", config, "--noEmit", "--strict", "--noCheck", "false", "--listFiles"],
          {
            cwd,
            encoding: "utf8",
            env: { HOME: cwd, TMPDIR: cwd, GOMAXPROCS: "1" },
            timeout: 90_000,
            maxBuffer: 256 * 1024,
          },
        );
        if (result.status !== 0 || result.signal || result.error || !compiledFiles(result.stdout, cwd, required))
          return false;
      }
      return coldRoot(scratch);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  } catch {
    return false;
  }
}
