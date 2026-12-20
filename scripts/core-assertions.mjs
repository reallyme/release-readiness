// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { scrubCommentsForAssertion } from "./core-scrub.mjs";
import { spawnSync } from "node:child_process";

export function createAssertions({ readText, fail, root, run }) {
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

  return {
    assertPackageFiles,
    assertContains,
    assertTextPolicy,
    assertNotContains,
    runCommands,
    assertMinOccurrences,
    requireMatch,
    assertNotMatches,
    assertLockPackageVersion,
    runNodeCheck,
    packageList,
  };
}
