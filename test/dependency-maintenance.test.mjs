// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createReleaseReadinessContext } from "../core.mjs";
import {
  approveVersionHolds, checkDependencyMaintenance, collectHoldCandidates, readDependencyExceptions, reviewDependencyVersions,
} from "../scripts/dependency-maintenance.mjs";
import { compareVersions, crateVersion, createVersionLookup, DependencyMaintenanceError, selectStableAction, selectStableCrate,
  workflowDependencies } from "../scripts/dependency-versions.mjs";

const firstSha = "a".repeat(40);
const secondSha = "b".repeat(40);
const registry = "registry+https://github.com/rust-lang/crates.io-index";
const policyPath = ".github/dependency-maintenance.json";
const auditSettings = { severity: null, target_arch: [], target_os: [], ignore: [], informational_warnings: ["unmaintained", "unsound", "notice"] };
const errorCode = (code) => (error) => error instanceof DependencyMaintenanceError && error.code === code;
const hold = (overrides = {}) => ({ kind: "crate", path: "Cargo.lock", name: "example", current: "1.0.0", latest: "2.0.0",
  reason: "The upstream adapter still requires the previous API.", expires: "2099-12-31", ...overrides });

function fixture(t, { rust = true, fuzz = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "reallyme-dependencies-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const trackedFiles = new Set();
  const write = (path, contents = "") => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
    trackedFiles.add(path);
  };
  const metadata = new Map();
  const workspace = (prefix, members) => {
    const path = prefix.length === 0 ? "Cargo.toml" : `${prefix}/Cargo.toml`;
    const lock = prefix.length === 0 ? "Cargo.lock" : `${prefix}/Cargo.lock`;
    write(path, "[workspace]\n");
    write(lock, `version = 4\n\n[[package]]\nname = "example"\nversion = "1.0.0"\nsource = "${registry}"\n`);
    const packages = members.map((name) => {
      const manifest = `${prefix.length === 0 ? "" : `${prefix}/`}${name}/Cargo.toml`;
      write(manifest, `[package]\nname = "${name}"\n`);
      return { id: name, name, version: "0.1.0", manifest_path: join(root, manifest), source: null,
        dependencies: [{ name: "example", req: "^1.0.0", source: registry, kind: null, target: null, rename: null }] };
    });
    packages.push({ id: "example", name: "example", version: "1.0.0", source: registry, dependencies: [] });
    const value = { workspace_root: dirname(join(root, path)), workspace_members: members, packages, resolve: { nodes: [
      ...members.map((id) => ({ id, deps: [{ name: "example", pkg: "example", dep_kinds: [{ kind: null, target: null }] }] })),
      { id: "example", deps: [] },
    ] } };
    metadata.set(path, value);
    for (const pkg of packages.filter((pkg) => pkg.source === null)) {
      metadata.set(pkg.manifest_path.slice(root.length + 1), value);
    }
  };
  if (rust) workspace("", ["first", "second"]);
  if (fuzz) workspace("fuzz", ["harness"]);
  const context = createReleaseReadinessContext({ scriptUrl: pathToFileURL(join(root, "scripts/check_release_readiness.mjs")).href });
  const commands = [];
  const run = (command, args, options) => {
    commands.push({ command, args, options });
    if (command === "python3") {
      const result = spawnSync(command, args, { ...options, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result;
    }
    if (command !== "cargo") assert.fail("Only injected Cargo commands are expected");
    if (args[0] === "metadata") return { stdout: JSON.stringify(metadata.get(args.at(-1))) };
    if (args[0] === "audit") return { stdout: JSON.stringify({ settings: auditSettings, vulnerabilities: { found: false, list: [] }, warnings: {} }) };
    if (args[0] === "update") return { stdout: "", stderr: "Locking 0 packages to latest compatible versions\n" };
    if (args[0] === "outdated") return { stdout: metadata.get(args.at(-1)).workspace_members.map((id) =>
      JSON.stringify({ crate_name: id, dependencies: [] })).join("\n") };
    return { stdout: "{}" };
  };
  const lookups = [];
  const lookup = async (kind, name) => { lookups.push([kind, name]); return { version: "1.0.0", sha: firstSha }; };
  const check = (options = {}) => checkDependencyMaintenance({ context, trackedFiles, root, run, lookup, ...options });
  return { root, context, trackedFiles, write, metadata, commands, lookups, check, run };
}

test("stable release selection excludes prereleases and yanks and peels annotated tags", () => {
  assert.equal(selectStableCrate({ versions: [
    { num: "0.20.2", yanked: false }, { num: "0.21.0", yanked: false },
    { num: "0.22.0", yanked: true }, { num: "1.0.0-rc.1", yanked: false },
  ] }), "0.21.0");
  assert.deepEqual(selectStableAction([
    `${firstSha}\trefs/tags/v9.0.0`, `${firstSha}\trefs/tags/v10.0.0`,
    `${secondSha}\trefs/tags/v10.0.0^{}`, `${firstSha}\trefs/tags/v11.0.0-beta.1`,
  ].join("\n")), { version: "10.0.0", sha: secondSha });
  assert.equal(compareVersions("100000000000000000000.0.0", "9.0.0"), 1);
  assert.equal(selectStableCrate({ versions: [{ num: "2.0.16+zstd.1.5.7", yanked: false }] }), "2.0.16+zstd.1.5.7");
  assert.equal(compareVersions("2.0.16+zstd.1.5.7", "2.0.16"), 0);
  for (const value of [null, {}, { versions: [] }, { versions: [{ num: "1.0.0" }] }]) {
    assert.throws(() => selectStableCrate(value), errorCode("INVALID_CRATE_REGISTRY_RESPONSE"));
  }
  assert.throws(() => selectStableCrate({ versions: [{ num: "1.0.0-rc.1", yanked: false }] }), errorCode("NO_STABLE_CRATE_RELEASE"));
  assert.throws(() => selectStableAction(`${firstSha}\trefs/tags/master`), errorCode("NO_STABLE_ACTION_RELEASE"));
  assert.throws(() => selectStableAction(`${firstSha}\trefs/tags/v1.0.0\n${secondSha}\trefs/tags/1.0.0`), errorCode("AMBIGUOUS_ACTION_RELEASE"));
  assert.throws(() => compareVersions("1.0", "1.0.0"), errorCode("INVALID_STABLE_VERSION"));
});

test("registry requests are bounded, validated and deduplicated without an offline success path", async () => {
  let requests = 0;
  const calls = [];
  const lookup = createVersionLookup((...args) => {
    calls.push(args);
    return { stdout: `${firstSha}\trefs/tags/v3.2.0\n` };
  }, { fetchRegistry: async () => {
    requests += 1;
    return new Response(JSON.stringify({ versions: [{ num: "0.21.0", yanked: false }, { num: "0.20.1", yanked: true }] }));
  } });
  const values = await Promise.all([lookup("crate", "cargo-deny"), lookup("crate", "cargo-deny")]);
  assert.equal(requests, 1);
  assert.deepEqual(values[0], { version: "0.21.0", stable: ["0.21.0"], yanked: ["0.20.1"] });
  assert.equal((await lookup("action", "owner/project")).version, "3.2.0");
  assert.deepEqual(calls, [["git", ["ls-remote", "--tags", "https://github.com/owner/project.git"]]]);
  await assert.rejects(() => lookup("crate", "../../escape"), errorCode("INVALID_DEPENDENCY_NAME"));
  await assert.rejects(() => lookup("other", "owner/project"), errorCode("INVALID_DEPENDENCY_KIND"));
  const unavailable = createVersionLookup(() => ({}), { fetchRegistry: async () => new Response("unavailable", { status: 503 }) });
  await assert.rejects(() => unavailable("crate", "example"), errorCode("CRATE_REGISTRY_UNAVAILABLE"));
  const invalid = createVersionLookup(() => ({}), { fetchRegistry: async () => new Response("{invalid") });
  await assert.rejects(() => invalid("crate", "example"), errorCode("CRATE_REGISTRY_UNAVAILABLE"));
});

test("all workspace members and separate fuzz lockfiles are reviewed once without rebuilding", async (t) => {
  const { check, commands, lookups, root } = fixture(t, { fuzz: true });
  const original = readFileSync(join(root, "Cargo.lock"));
  const report = await check();
  assert.deepEqual(report.workspaces, ["Cargo.toml", "fuzz/Cargo.toml"]);
  assert.deepEqual(report.updates, []);
  assert.equal(report.checked, 1);
  assert.deepEqual(lookups, [["crate", "example"]]);
  for (const operation of ["metadata", "audit", "update", "outdated"]) {
    assert.equal(commands.filter(({ args }) => args[0] === operation).length, 2);
  }
  assert(commands.filter(({ args }) => args[0] === "metadata").every(({ args }) => args.includes("--all-features") && args.includes("--locked")));
  assert(commands.filter(({ args }) => args[0] === "update").every(({ args }) => args.includes("--dry-run")));
  assert(!commands.some(({ args }) => ["fmt", "clippy", "test"].includes(args[0])));
  assert.deepEqual(readFileSync(join(root, "Cargo.lock")), original);
});

test("local validation runs fmt, strict Clippy and tests in each workspace", async (t) => {
  const { check, commands, root } = fixture(t, { fuzz: true });
  await check({ validate: true });
  for (const cwd of [root, join(root, "fuzz")]) {
    assert.deepEqual(commands.filter((entry) => entry.options?.cwd === cwd).map(({ args }) => args), [
      ["fmt", "--all", "--check"],
      ["clippy", "--locked", "--workspace", "--all-targets", "--all-features", "--", "-D", "warnings"],
      ["test", "--locked", "--workspace", "--all-features"],
    ]);
  }
});

test("synchronous action checks finish before any timed registry request starts", async (t) => {
  const { check, write } = fixture(t);
  write(".github/workflows/checks.yml", `on: push\njobs:\n  code:\n    steps:\n      - uses: actions/checkout@${firstSha}\n`);
  const lookups = [];
  await check({ lookup: async (kind, name) => {
    lookups.push([kind, name]);
    return { version: "1.0.0", sha: firstSha };
  } });
  assert.deepEqual(lookups, [["action", "actions/checkout"], ["crate", "example"]]);
});

test("an incompatible registry release does not force migrating compatible library requirements", async (t) => {
  const { check } = fixture(t);
  const result = await check({ lookup: async () => ({ version: "2.0.0" }) });
  assert.deepEqual(result.updates, []);
  assert.deepEqual(result.observations.filter(({ classification }) => classification === "outside-declared-range").map(({ kind, path, name }) => [kind, path, name]), [
    ["requirement", "first/Cargo.toml", "example"], ["requirement", "second/Cargo.toml", "example"],
  ]);
  assert.deepEqual(result.observations.find(({ classification }) => classification === "constrained").parents.map(({ requirement }) => requirement), ["^1.0.0", "^1.0.0"]);
});

test("a hidden compatible release remains blocking and identifies a transitive exact pin", () => {
  const dependency = { kind: "crate", path: "Cargo.lock", name: "example", current: "0.5.3", scope: "active",
    parents: [{ name: "jose", requirement: "=0.5.3" }, { name: "ssi", requirement: "^0.5.3" }] };
  const release = { version: "0.6.0", stable: ["0.6.0", "0.5.4", "0.5.3"] };
  const latest = new Map([["crate:example", release]]);
  const result = reviewDependencyVersions([dependency], latest, []);
  assert.equal(result.updates[0].classification, "compatible-update-blocked");
  assert.equal(result.updates[0].latest, "0.5.4");
  assert.deepEqual(result.updates[0].constraints.map(({ name }) => name), ["jose"]);
  assert.equal(reviewDependencyVersions([dependency], latest, [hold({ current: "0.5.3", latest: "0.5.4" })]).held.length, 1);
  assert.equal(reviewDependencyVersions([{ ...dependency, current: "0.5.4" }], latest, []).updates.length, 0);
  assert.equal(reviewDependencyVersions([{ ...dependency, current: "0.0.3" }],
    new Map([["crate:example", { version: "0.0.4", stable: ["0.0.4", "0.0.3"] }]]), []).updates.length, 0);
});

test("npm advisory checks cover the tracked lockfile and fail closed on an invalid or dirty report", async (t) => {
  const { check, root, write } = fixture(t, { rust: false });
  write("packages/adapter/package.json", JSON.stringify({ name: "adapter", version: "1.0.0" }));
  write("packages/adapter/package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: { "": {} } }));
  const clean = { auditReportVersion: 2, vulnerabilities: {},
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } } };
  const execute = (result) => (command, args, options) => {
    assert.equal(command, "npm");
    assert.equal(args[0], "audit");
    assert(args.includes("--package-lock-only"));
    for (const type of ["prod", "dev", "optional", "peer"]) assert(args.includes(`--include=${type}`));
    assert.equal(options.cwd, join(root, "packages/adapter"));
    return { stdout: JSON.stringify(result) };
  };
  assert.equal((await check({ run: execute(clean) })).npmAudits, 1);
  for (const report of [{}, { ...clean, vulnerabilities: { example: {} } }]) {
    await assert.rejects(() => check({ run: execute(report) }), errorCode("SECURITY_AUDIT_FAILED"));
  }
  write("packages/adapter/npm-shrinkwrap.json", "{}");
  await assert.rejects(() => check({ run: execute(clean) }), errorCode("AMBIGUOUS_NPM_LOCKFILE"));
});

test("lockfile-only entries remain visible and receive non-waivable yanked and vulnerability checks", async (t) => {
  const { check, write, root, run } = fixture(t);
  write("Cargo.lock", readFileSync(join(root, "Cargo.lock"), "utf8") +
    `\n[[package]]\nname = "unused"\nversion = "0.10.0"\nsource = "${registry}"\n`);
  const lookup = async (_kind, name) => ({ version: name === "unused" ? "0.11.0" : "1.0.0" });
  const result = await check({ lookup });
  assert.equal(result.updates.length, 0);
  assert.equal(result.observations[0].classification, "lockfile-only");
  await assert.rejects(() => check({ lookup: async (kind, name) => ({ ...await lookup(kind, name), yanked: ["0.10.0"] }) }),
    errorCode("YANKED_CARGO_DEPENDENCY"));
  await assert.rejects(() => check({ lookup, run: (command, args, options) => args[0] === "audit" ?
    { stdout: JSON.stringify({ settings: auditSettings, vulnerabilities: { found: true, list: [{ package: { name: "unused" } }] }, warnings: {} }) } :
    run(command, args, options) }), errorCode("SECURITY_AUDIT_FAILED"));
});

test("required lockfile upgrades use Cargo resolution and keep test and target scope", async (t) => {
  const { check, run, metadata } = fixture(t);
  const data = metadata.get("Cargo.toml");
  for (const pkg of data.packages.filter((entry) => data.workspace_members.includes(entry.id))) pkg.dependencies[0].kind = "dev";
  for (const node of data.resolve.nodes.filter((entry) => data.workspace_members.includes(entry.id))) node.deps[0].dep_kinds[0].kind = "dev";
  const result = await check({ lookup: async () => ({ version: "1.2.0" }),
    run: (command, args, options) => args[0] === "update" ? { stdout: "", stderr: "Locking 1 package to latest compatible version\nUpdating example v1.0.0 -> v1.1.0\n" } :
      run(command, args, options) });
  assert.equal(result.updates.length, 1);
  assert.equal(result.updates[0].classification, "lockfile-update");
  assert.equal(result.updates[0].latest, "1.1.0");
  assert.equal(result.updates[0].scope, "test-only");
});

test("parallel API-line resolution changes need one exact-plan hold and never waive security", async (t) => {
  const { check, run, metadata, write, root } = fixture(t);
  const data = metadata.get("Cargo.toml");
  const parent = data.packages.at(-1);
  const versions = ["0.10.7", "0.11.3"];
  let lock = readFileSync(join(root, "Cargo.lock"), "utf8");
  for (const [index, version] of versions.entries()) {
    const id = `digest-${index}`;
    const rename = `digest_${index}`;
    parent.dependencies.push({ name: "digest", req: index === 0 ? "^0.10" : "^0.11", source: registry, kind: null, target: null, rename });
    data.packages.push({ id, name: "digest", version, source: registry, dependencies: [] });
    data.resolve.nodes.find((node) => node.id === parent.id).deps.push({ name: rename, pkg: id, dep_kinds: [{ kind: null, target: null }] });
    data.resolve.nodes.push({ id, deps: [] });
    lock += `\n[[package]]\nname = "digest"\nversion = "${version}"\nsource = "${registry}"\n`;
  }
  write("Cargo.lock", lock);
  let next = "0.10.8";
  const update = () => ({ stdout: "", stderr: `Locking 2 packages to latest compatible versions\nRemoving digest v0.10.7\nRemoving digest v0.11.3\nAdding digest v${next}\nAdding digest v0.11.4\n` });
  const lookup = async (_kind, name) => ({ version: name === "digest" ? "0.12.0" : "1.0.0" });
  const commands = (command, args, options) => args[0] === "update" ? update() : run(command, args, options);
  const options = { lookup, run: commands };
  const report = await check(options);
  assert.equal(report.updates.length, 1);
  assert.equal(report.updates[0].classification, "lockfile-resolution");
  assert.equal(report.updates[0].changes.length, 4);
  const { current, latest } = report.updates[0];
  write(policyPath, JSON.stringify({ schema: 1, exceptions: [hold({ kind: "cargo-resolution", name: "workspace", current, latest })] }));
  assert.equal((await check(options)).held.length, 1);
  next = "0.10.9";
  await assert.rejects(() => check(options), errorCode("UNUSED_DEPENDENCY_EXCEPTION"));
  next = "0.10.8";
  await assert.rejects(() => check({ ...options, lookup: async (kind, name) => ({ ...await lookup(kind, name), yanked: ["0.10.7"] }) }),
    errorCode("YANKED_CARGO_DEPENDENCY"));
  await assert.rejects(() => check({ ...options, run: (command, args, options) => args[0] === "audit" ?
    { stdout: JSON.stringify({ settings: auditSettings, vulnerabilities: { found: true, list: [{}] }, warnings: {} }) } : commands(command, args, options) }),
    errorCode("SECURITY_AUDIT_FAILED"));
});

test("dependency holds must match the exact dependency and upstream version and never cover yanks", () => {
  const dependency = { kind: "crate", path: "Cargo.lock", name: "example", current: "1.0.0" };
  const latest = new Map([["crate:example", { version: "2.0.0" }]]);
  assert.equal(reviewDependencyVersions([dependency], latest, []).updates.length, 1);
  const allowed = reviewDependencyVersions([dependency], latest, [hold()]);
  assert.equal(allowed.updates.length, 0);
  assert.equal(allowed.held[0].expires, "2099-12-31");
  for (const exception of [hold({ current: "0.9.0" }), hold({ latest: "1.9.0" }), hold({ path: "fuzz/Cargo.lock" })]) {
    assert.throws(() => reviewDependencyVersions([dependency], latest, [exception]), errorCode("UNUSED_DEPENDENCY_EXCEPTION"));
  }
  assert.throws(() => reviewDependencyVersions([dependency], new Map([["crate:example", { version: "2.0.0", yanked: ["1.0.0"] }]]), [hold()]), errorCode("YANKED_CARGO_DEPENDENCY"));
});

test("exception schema rejects broad, expired, duplicate, untracked and malformed overrides", (t) => {
  const { context, trackedFiles, write } = fixture(t);
  const configured = (value) => { write(policyPath, JSON.stringify(value)); return () => readDependencyExceptions(context, trackedFiles, "2026-11-19"); };
  assert.equal(configured({ schema: 1, exceptions: [hold()] })().length, 1);
  for (const [value, code] of [
    [{ schema: 1, skip: true, exceptions: [] }, "INVALID_DEPENDENCY_POLICY"],
    [{ schema: 1, exceptions: [hold({ expires: "2026-11-18" })] }, "EXPIRED_DEPENDENCY_EXCEPTION"],
    [{ schema: 1, exceptions: [hold({ expires: "2026-02-30" })] }, "INVALID_DEPENDENCY_EXCEPTION"],
    [{ schema: 1, exceptions: [hold({ reason: "because" })] }, "INVALID_DEPENDENCY_EXCEPTION"],
    [{ schema: 1, exceptions: [hold({ path: "../Cargo.lock" })] }, "INVALID_DEPENDENCY_EXCEPTION"],
    [{ schema: 1, exceptions: [hold({ path: "missing/Cargo.lock" })] }, "INVALID_DEPENDENCY_EXCEPTION"],
    [{ schema: 1, exceptions: [hold({ kind: "security" })] }, "INVALID_DEPENDENCY_EXCEPTION"],
    [{ schema: 1, exceptions: [hold(), hold()] }, "DUPLICATE_DEPENDENCY_EXCEPTION"],
  ]) assert.throws(configured(value), errorCode(code));
});

test("audit failures and ignored vulnerabilities cannot be waived by version holds", async (t) => {
  const { check, run, write } = fixture(t);
  write(policyPath, JSON.stringify({ schema: 1, exceptions: [hold()] }));
  for (const audit of [
    { vulnerabilities: { found: true, list: [{ advisory: {} }] } },
    { settings: { ignore: ["RUSTSEC-0000-0000"] }, vulnerabilities: { found: false, list: [] } },
    {},
    { settings: { ...auditSettings, severity: "critical" }, vulnerabilities: { found: false, list: [] }, warnings: {} },
    { settings: { ...auditSettings, target_os: ["linux"] }, vulnerabilities: { found: false, list: [] }, warnings: {} },
    { settings: auditSettings, vulnerabilities: { found: false, list: [] }, warnings: { unsound: [{}] } },
  ]) {
    await assert.rejects(() => check({ lookup: async () => ({ version: "2.0.0" }),
      run: (command, args, options) => args[0] === "audit" ? { stdout: JSON.stringify(audit) } : run(command, args, options),
    }), errorCode("SECURITY_AUDIT_FAILED"));
  }
});

test("mutation, missing lockfiles, unreviewed lockfiles and unsupported sources fail closed", async (t) => {
  const { check, run, write, trackedFiles, root } = fixture(t);
  const original = readFileSync(join(root, "Cargo.lock"), "utf8");
  await assert.rejects(() => check({ run: (command, args, options) => {
    if (args[0] === "update") write("Cargo.lock", "changed\n");
    return run(command, args, options);
  } }), errorCode("DEPENDENCY_CHECK_CHANGED_LOCKFILE"));
  write("Cargo.lock", original.replace(registry, "registry+https://example.com/index"));
  await assert.rejects(() => check(), errorCode("UNSUPPORTED_CARGO_SOURCE"));
  write("Cargo.lock", original);
  trackedFiles.delete("Cargo.lock");
  await assert.rejects(() => check(), errorCode("UNTRACKED_CARGO_INPUT"));
  write("Cargo.lock", original); write("unused/Cargo.lock");
  await assert.rejects(() => check(), errorCode("UNREVIEWED_CARGO_LOCKFILE"));
});

test("workflow actions, sub-actions, pinned Rust tools, Buffa and Buf participate in freshness checks", async (t) => {
  const { context, write, check } = fixture(t, { rust: false });
  const path = ".github/workflows/checks.yml";
  write(path, `on: push
env:
  BUFFA_VERSION: "0.1.2"
  BUF_VERSION: "1.72.0"
jobs:
  test:
    runs-on: ubuntu-24.04
    steps:
      - name: Cache
        uses: actions/cache/restore@${firstSha}
      - name: Install audit
        uses: taiki-e/install-action@${firstSha}
        with:
          tool: cargo-deny@0.21.0
          fallback: none
      - name: Install generator
        run: cargo install reallyme-protoc-gen-buffa --version "=$BUFFA_VERSION" --locked
`);
  const values = workflowDependencies(context, path);
  assert(values.some((entry) => entry.name === "cargo-deny" && entry.current === "0.21.0"));
  assert(values.some((entry) => entry.name === "bufbuild/buf" && entry.kind === "action-version"));
  assert(values.some((entry) => entry.name === "reallyme-buffa"));
  const result = await check({ lookup: async () => ({ version: "2.0.0", sha: secondSha }) });
  assert.equal(result.workspaces.length, 0);
  assert(result.updates.some((entry) => entry.name === "actions/cache"));
  assert(result.updates.some((entry) => entry.name === "cargo-deny"));
});

test("unversioned tools and mutable actions cannot silently escape the inventory", (t) => {
  const { context, write } = fixture(t, { rust: false });
  for (const [step, code] of [
    ["uses: actions/checkout@v7", "UNPINNED_WORKFLOW_ACTION"],
    ["run: cargo install cargo-deny --locked", "UNPINNED_WORKFLOW_TOOL"],
    ["run: cargo install cargo-deny --version latest --locked", "UNPINNED_WORKFLOW_TOOL"],
  ]) {
    const path = ".github/workflows/checks.yml";
    write(path, `on: push\njobs:\n  check:\n    steps:\n      - name: Install\n        ${step}\n`);
    assert.throws(() => workflowDependencies(context, path), errorCode(code));
  }
});

test("dependency inventory includes unnamed steps and steps whose first field is id", (t) => {
  const { context, write } = fixture(t, { rust: false });
  const path = ".github/workflows/tools.yml";
  write(path, `on: push
jobs:
  tools:
    steps:
      - uses: taiki-e/install-action@${firstSha}
        with:
          tool: cargo-audit@0.23.0
      - run: cargo install cargo-deny --version="=0.21.0" --locked
      - id: install
        run: |
          cargo install cargo-outdated --version '=0.19.0' --locked
`);
  assert.deepEqual(workflowDependencies(context, path).map(({ name }) => name), [
    "taiki-e/install-action", "cargo-audit", "cargo-deny", "cargo-outdated",
  ]);
  for (const step of ["uses: actions/checkout@main", "run: cargo install cargo-deny --locked"]) {
    write(path, `on: push\njobs:\n  tools:\n    steps:\n      - ${step}\n`);
    assert.throws(() => workflowDependencies(context, path), (error) => error instanceof DependencyMaintenanceError);
  }
});

test("unsupported step mappings fail rather than omitting dependencies", (t) => {
  const { context, write } = fixture(t, { rust: false });
  const path = ".github/workflows/tools.yml";
  for (const body of [
    `steps: [{ uses: actions/checkout@${firstSha} }]`,
    `steps:\n      - 'uses': actions/checkout@${firstSha}`,
    `steps:\n      - id: checkout\n        'uses': actions/checkout@${firstSha}`,
    `steps:\n      - *aliased-step`,
  ]) {
    write(path, `on: push\njobs:\n  tools:\n    ${body}\n`);
    assert.throws(() => workflowDependencies(context, path), errorCode("UNSUPPORTED_WORKFLOW_STEPS"));
  }
});

test("pinned GitHub sources, tool revisions and reusable workflows share stable-tag checks", async (t) => {
  const { check, metadata, write, context, root } = fixture(t);
  const source = `git+https://github.com/example/library?rev=${firstSha}#${firstSha}`;
  metadata.get("Cargo.toml").packages.at(-1).source = source;
  write("Cargo.lock", readFileSync(join(root, "Cargo.lock"), "utf8").replace(registry, source));
  for (const pkg of metadata.get("Cargo.toml").packages.filter((pkg) => pkg.source === null)) {
    pkg.dependencies[0].source = source;
  }
  const path = ".github/workflows/tools.yml";
  write(path, `on: push
jobs:
  reusable:
    uses: example/workflows/.github/workflows/check.yml@${firstSha}
  tools:
    steps:
      - name: Install
        run: cargo install --git https://github.com/example/tool --rev ${firstSha} --locked cargo-tool
`);
  const values = workflowDependencies(context, path);
  assert(values.some((entry) => entry.kind === "action" && entry.name === "example/workflows"));
  assert(values.some((entry) => entry.kind === "git" && entry.name === "example/tool"));
  const result = await check({ lookup: async () => ({ version: "1.0.0", sha: firstSha }) });
  assert.deepEqual(result.updates, []);
});

test("tool inventory supports native flag order, continuations, comments and tracked local tools", (t) => {
  const { context, write, trackedFiles } = fixture(t);
  const path = ".github/workflows/tools.yml";
  for (const command of [
    "cargo install --locked --version '=0.21.0' cargo-deny # stable pin",
    "cargo +1.100.1 install --force cargo-deny --locked --version=0.21.0",
    'cargo install cargo-deny --locked --version="=0.21.0" --features="json zeroize"',
    "cargo install cargo-deny --locked --version='0.21.0' --features json --features zeroize",
    ["cargo install cargo-deny \\", "          --version \"0.21.0\" --locked"].join("\n"),
  ]) {
    write(path, `on: push\njobs:\n  install:\n    steps:\n      - name: Install\n        run: |\n          ${command}\n`);
    assert(workflowDependencies(context, path).some((entry) => entry.name === "cargo-deny" && entry.current === "0.21.0"));
  }
  write(path, "on: push\njobs:\n  install:\n    steps:\n      - name: Local tool\n        run: cargo install --locked --path first\n");
  assert.deepEqual(workflowDependencies(context, path, { trackedFiles }), []);
  trackedFiles.delete("first/Cargo.toml");
  assert.throws(() => workflowDependencies(context, path, { trackedFiles }), errorCode("UNPINNED_WORKFLOW_TOOL"));
});

test("tool inventory rejects shell evaluation and ambiguous version options", (t) => {
  const { context, write } = fixture(t, { rust: false });
  const path = ".github/workflows/tools.yml";
  for (const command of [
    'cargo install cargo-deny --locked --version="$(printf 0.21.0)"',
    'cargo install cargo-deny --locked --version="`printf 0.21.0`"',
    'cargo install cargo-deny --locked --version="0.21.0"; another-command',
    'cargo install cargo-deny --locked --version="0.21.0',
    "cargo install cargo-deny --locked --version 0.20.2 --version 0.21.0",
  ]) {
    write(path, `on: push\njobs:\n  install:\n    steps:\n      - name: Install\n        run: |\n          ${command}\n`);
    assert.throws(() => workflowDependencies(context, path), errorCode("UNPINNED_WORKFLOW_TOOL"));
  }
});

test("informational maintenance notices are reported and cannot be hidden by audit filters", async (t) => {
  const { check, run } = fixture(t);
  const warning = { advisory: { id: "RUSTSEC-2026-0001" }, package: { name: "example", version: "1.0.0" } };
  const report = await check({ run: (command, args, options) => args[0] === "audit" ? {
    stdout: JSON.stringify({ settings: auditSettings, vulnerabilities: { found: false, list: [] }, warnings: { unmaintained: [warning] } }),
  } : run(command, args, options) });
  assert.deepEqual(report.notices, [{ path: "Cargo.lock", kind: "unmaintained", id: "RUSTSEC-2026-0001", name: "example", version: "1.0.0" }]);
});


test("action releases accept major and minor tags, peel annotations and retain precise versions", () => {
  assert.deepEqual(selectStableAction(`${firstSha}\trefs/tags/v1`), { version: "1", sha: firstSha });
  assert.deepEqual(selectStableAction([
    `${firstSha}\trefs/tags/v2.9`, `${firstSha}\trefs/tags/v2.10`, `${secondSha}\trefs/tags/v2.10^{}`,
  ].join("\n")), { version: "2.10", sha: secondSha });
  for (const precise of ["7.0", "7.0.0"]) {
    assert.deepEqual(selectStableAction([
      `${firstSha}\trefs/tags/v7`, `${secondSha}\trefs/tags/v${precise}`,
    ].join("\n")), { version: precise, sha: secondSha });
  }
  assert.deepEqual(selectStableAction([
    `${firstSha}\trefs/tags/v7`, `${secondSha}\trefs/tags/v7.0.1`,
  ].join("\n")), { version: "7.0.1", sha: secondSha });
  assert.throws(() => selectStableAction([
    `${firstSha}\trefs/tags/v1`, `${secondSha}\trefs/tags/1`,
  ].join("\n")), errorCode("AMBIGUOUS_ACTION_RELEASE"));
  for (const tag of ["master", "v01", "v1.02", "v1.2.03", "v2-rc.1", "v2.1-beta", "v1.2.3.4"]) {
    assert.throws(() => selectStableAction(`${firstSha}\trefs/tags/${tag}`), errorCode("NO_STABLE_ACTION_RELEASE"));
  }
});

test("the Rust action's v1 tag works without allowing partial Cargo Git releases", async () => {
  const calls = [];
  const lookup = createVersionLookup((command, args) => {
    calls.push({ command, args });
    return { stdout: `${firstSha}\trefs/tags/v1\n` };
  });
  assert.deepEqual(await lookup("action", "dtolnay/rust-toolchain"), { version: "1", sha: firstSha });
  assert.deepEqual(await lookup("action", "dtolnay/rust-toolchain"), { version: "1", sha: firstSha });
  await assert.rejects(() => lookup("git", "dtolnay/rust-toolchain"), errorCode("NO_STABLE_ACTION_RELEASE"));
  assert.equal(calls.length, 2);
  assert(calls.every(({ command, args }) => command === "git" && args.join(" ") ===
    "ls-remote --tags https://github.com/dtolnay/rust-toolchain.git"));
});

test("versioned tools ignore higher partial aliases while actions still accept them", async (t) => {
  const { root, check, write } = fixture(t, { rust: false });
  const path = ".github/workflows/proto.yml";
  write(path, `on: push
env:
  BUF_VERSION: "1.72.0"
jobs:
  proto:
    steps:
      - uses: dtolnay/rust-toolchain@${secondSha}
`);
  const lookup = createVersionLookup((_command, args) => ({ stdout: args.at(-1).endsWith("/bufbuild/buf.git")
    ? [`${firstSha}\trefs/tags/v1.72.0`, `${secondSha}\trefs/tags/v2`, `${secondSha}\trefs/tags/v2.0.0-rc.1`].join("\n")
    : `${secondSha}\trefs/tags/v2\n` }));
  assert.deepEqual((await check({ lookup })).updates, []);
  write(path, readFileSync(join(root, path), "utf8").replace("1.72.0", "1.71.0"));
  assert.deepEqual((await check({ lookup })).updates,
    [{ kind: "action-version", path, name: "bufbuild/buf", current: "1.71.0", latest: "1.72.0" }]);
});

test("partial action tags check exact pins and holds bind to the advertised target commit", async (t) => {
  const { check, write, context, trackedFiles } = fixture(t, { rust: false });
  const path = ".github/workflows/checks.yml";
  write(path, `on: push\njobs:\n  rust:\n    steps:\n      - uses: dtolnay/rust-toolchain@${firstSha}\n`);
  let latestSha = firstSha;
  const lookup = createVersionLookup(() => ({ stdout: `${latestSha}\trefs/tags/v1\n` }));
  assert.deepEqual((await check({ lookup })).updates, []);
  // New lookups model a later invocation after the moving tag advances.
  const changedLookup = () => createVersionLookup(() => ({ stdout: `${latestSha}\trefs/tags/v1\n` }));
  latestSha = secondSha;
  assert.deepEqual((await check({ lookup: changedLookup() })).updates,
    [{ kind: "action", path, name: "dtolnay/rust-toolchain", current: firstSha, latest: secondSha }]);
  const exception = hold({ kind: "action", path, name: "dtolnay/rust-toolchain", current: firstSha, latest: secondSha });
  write(policyPath, JSON.stringify({ schema: 1, exceptions: [exception] }));
  assert.equal(readDependencyExceptions(context, trackedFiles).length, 1);
  assert.deepEqual((await check({ lookup: changedLookup() })).updates, []);
  latestSha = "c".repeat(40);
  await assert.rejects(() => check({ lookup: changedLookup() }), errorCode("UNUSED_DEPENDENCY_EXCEPTION"));
  write(policyPath, JSON.stringify({ schema: 1, exceptions: [{ ...exception, latest: "1" }] }));
  assert.throws(() => readDependencyExceptions(context, trackedFiles), errorCode("INVALID_DEPENDENCY_EXCEPTION"));
  write(policyPath, JSON.stringify({ schema: 1, exceptions: [{ ...exception, kind: "git" }] }));
  assert.throws(() => readDependencyExceptions(context, trackedFiles), errorCode("INVALID_DEPENDENCY_EXCEPTION"));
});

test("major action tags never permit a mutable workflow ref", (t) => {
  const { write, context } = fixture(t, { rust: false });
  const path = ".github/workflows/checks.yml";
  for (const ref of ["v1", "master", "stable"]) {
    write(path, `on: push\njobs:\n  rust:\n    steps:\n      - uses: dtolnay/rust-toolchain@${ref}\n`);
    assert.throws(() => workflowDependencies(context, path), errorCode("UNPINNED_WORKFLOW_ACTION"));
  }
});

test("Cargo prerelease syntax is validated without changing stable release selection", () => {
  for (const version of ["0.14.0-pre.12", "0.14.0-pre.15", "0.2.0-rc.5", "1.0.0-0", "1.0.0-01a", "1.0.0-rc.1+build.01"]) {
    assert.equal(crateVersion.test(version), true, version);
  }
  for (const version of ["01.0.0-rc.1", "1.0.0-01", "1.0.0-rc.01", "1.0.0-", "1.0.0-rc..1", "1.0.0-rc.1+", "1.0.0-rc.1\n"]) {
    assert.equal(crateVersion.test(version), false, version);
  }
  assert.throws(() => compareVersions("0.14.0-pre.12", "0.6.0"), errorCode("INVALID_STABLE_VERSION"));
});

test("prereleases require exact version holds even when newer than the latest stable release", () => {
  const dependency = { kind: "crate", path: "Cargo.lock", name: "example", current: "0.14.0-pre.12" };
  const latest = new Map([["crate:example", { version: "0.6.0" }]]);
  assert.equal(reviewDependencyVersions([dependency], latest, []).updates.length, 1);
  const exception = hold({ current: dependency.current, latest: "0.6.0" });
  assert.equal(reviewDependencyVersions([dependency], latest, [exception]).held.length, 1);
  for (const changes of [{ current: "0.14.0-pre.13" }, { name: "other" }, { path: "fuzz/Cargo.lock" }]) {
    assert.throws(() => reviewDependencyVersions([{ ...dependency, ...changes }], latest, [exception]),
      (error) => error instanceof DependencyMaintenanceError);
  }
  assert.throws(() => reviewDependencyVersions([dependency], new Map([["crate:example", { version: "0.14.0" }]]), [exception]),
    errorCode("UNUSED_DEPENDENCY_EXCEPTION"));
  assert.throws(() => reviewDependencyVersions([dependency],
    new Map([["crate:example", { version: "0.6.0", yanked: [dependency.current] }]]), [exception]),
    errorCode("YANKED_CARGO_DEPENDENCY"));
});

test("direct prerelease requirements must be exact and have their own scoped hold", () => {
  const dependency = { kind: "requirement", path: "first/Cargo.toml", name: "example", current: "=0.2.0-rc.5" };
  const latest = new Map([["crate:example", { version: "0.1.0" }]]);
  assert.equal(reviewDependencyVersions([dependency], latest, []).updates.length, 1);
  const exception = hold({ ...dependency, latest: "0.1.0" });
  assert.equal(reviewDependencyVersions([dependency], latest, [exception]).held.length, 1);
  for (const current of [
    "^0.2.0-rc.5", "0.2.0-rc.5", "~0.2.0-rc.5", ">=0.2.0-rc.5", "<=0.2.0-rc.5",
    ">0.2.0-rc.5", "<0.2.0-rc.5", ">=0.2.0-rc.5, <0.3.0", "^0.1.0, >=0.2.0-rc.5",
    "=0.2.0-rc.5, <0.3.0", "=0.2.0-rc.5, =0.2.0-rc.5", ">=0.1.0+tooling-build, <0.2.0-rc.5",
  ]) {
    assert.throws(() => reviewDependencyVersions([{ ...dependency, current }], latest, [{ ...exception, current }]),
      errorCode("UNPINNED_CARGO_PRERELEASE"));
  }
});

test("build metadata hyphens do not turn stable requirements into prereleases", () => {
  const latest = new Map([["crate:example", { version: "1.0.0" }]]);
  for (const current of ["^1.0.0+tooling-build.01", "=1.0.0+build-rc.1"]) {
    assert.deepEqual(reviewDependencyVersions([
      { kind: "requirement", path: "Cargo.toml", name: "example", current },
    ], latest, []), { updates: [], held: [], observations: [] });
  }
  const dependency = { kind: "requirement", path: "Cargo.toml", name: "example", current: "=1.1.0-rc.1+tooling-build.01" };
  assert.equal(reviewDependencyVersions([dependency], latest, [hold({ ...dependency, latest: "1.0.0" })]).held.length, 1);
});

test("prerelease holds reach security audits and cannot waive findings or hide notices", async (t) => {
  const { check, run, write, metadata, commands } = fixture(t);
  const version = "1.1.0-rc.1";
  metadata.get("Cargo.toml").packages.at(-1).version = version;
  write("Cargo.lock", `version = 4\n\n[[package]]\nname = "example"\nversion = "${version}"\nsource = "${registry}"\n`);
  write(policyPath, JSON.stringify({ schema: 1, exceptions: [hold({ current: version, latest: "1.0.0" })] }));
  const accepted = await check();
  assert.equal(accepted.updates.length, 0);
  assert.equal(accepted.held.length, 1);
  assert.ok(commands.some(({ args }) => args[0] === "audit"));
  const warning = { advisory: { id: "RUSTSEC-2026-0001" }, package: { name: "example", version } };
  const report = await check({ run: (command, args, options) => args[0] === "audit" ? {
    stdout: JSON.stringify({ settings: auditSettings, vulnerabilities: { found: false, list: [] }, warnings: { notice: [warning] } }),
  } : run(command, args, options) });
  assert.equal(report.notices[0].version, version);
  for (const audit of [
    { settings: auditSettings, vulnerabilities: { found: true, list: [{ advisory: {} }] }, warnings: {} },
    { settings: { ...auditSettings, ignore: [warning.advisory.id] }, vulnerabilities: { found: false, list: [] }, warnings: {} },
    { settings: auditSettings, vulnerabilities: { found: false, list: [] }, warnings: { unsound: [warning] } },
  ]) {
    await assert.rejects(() => check({ run: (command, args, options) => args[0] === "audit"
      ? { stdout: JSON.stringify(audit) } : run(command, args, options) }), errorCode("SECURITY_AUDIT_FAILED"));
  }
  write(policyPath, JSON.stringify({ schema: 1, exceptions: [hold({ current: version, latest: "1.0.0", expires: "2026-11-18" })] }));
  await assert.rejects(() => check({ today: "2026-11-19" }), errorCode("EXPIRED_DEPENDENCY_EXCEPTION"));
  write(policyPath, JSON.stringify({ schema: 1, exceptions: [] }));
  assert.equal((await check()).updates.length, 1);
  metadata.get("Cargo.toml").packages.at(-1).version = "1.1.0-rc.01";
  await assert.rejects(() => check(), errorCode("INVALID_CARGO_METADATA"));
});

test("review renews expired findings from live evidence without admitting them to ordinary checks", async (t) => {
  const fixtureData = fixture(t);
  const { write, check, trackedFiles, run } = fixtureData;
  const expired = hold({ expires: "2026-11-01" });
  write(policyPath, JSON.stringify({ schema: 1, exceptions: [expired], rangeExceptions: [] }));
  const today = "2026-12-19";
  const lookup = async () => ({ version: "1.0.1" });
  await assert.rejects(() => check({ today, lookup }), errorCode("EXPIRED_DEPENDENCY_EXCEPTION"));
  const { policy, candidates } = await collectHoldCandidates({ ...fixtureData, lookup });
  assert.deepEqual(policy.exceptions, [expired]);
  const candidate = { kind: "crate", path: "Cargo.lock", name: "example", current: "1.0.0", latest: "1.0.1" };
  assert.deepEqual(candidates, [candidate]);
  const reason = "The adapter rejects the updated response format.";
  const next = approveVersionHolds(policy, candidates, reason, trackedFiles, today);
  assert.deepEqual(next, { schema: 1, exceptions: [{ ...candidate, reason, expires: "2027-01-18" }], rangeExceptions: [] });
  assert.deepEqual(policy.exceptions, [expired]);
  write(policyPath, JSON.stringify(next));
  assert.equal((await check({ today: "2027-01-18", lookup })).held.length, 1);
  await assert.rejects(() => check({ today: "2027-01-19", lookup }), errorCode("EXPIRED_DEPENDENCY_EXCEPTION"));
  await assert.rejects(() => check({ today, lookup: async () => ({ version: "1.0.2" }) }),
    errorCode("UNUSED_DEPENDENCY_EXCEPTION"));
  await assert.rejects(() => collectHoldCandidates({ ...fixtureData,
    lookup: async () => ({ version: "1.0.1", yanked: ["1.0.0"] }) }), errorCode("YANKED_CARGO_DEPENDENCY"));
  await assert.rejects(() => collectHoldCandidates({ ...fixtureData, lookup,
    run: (command, args, options) => args[0] === "audit"
      ? { stdout: JSON.stringify({ settings: auditSettings, vulnerabilities: { found: true, list: [{}] }, warnings: {} }) }
      : run(command, args, options) }), errorCode("SECURITY_AUDIT_FAILED"));
});

test("hold approval uses UTC calendar days and preserves unrelated policy entries", () => {
  const policy = { schema: 1, exceptions: [hold()], cargoCaretExceptions: [], rangeExceptions: [] };
  const entry = { kind: "maven", name: "org.example:lib", path: "gradle.lockfile", current: "1.0.0", latest: "1.1.0" };
  const files = new Set(["Cargo.lock", entry.path]);
  const reason = "The new API requires a compiler migration.";
  const approve = (entries, text = reason, today = "2028-02-01") => approveVersionHolds(policy, entries, text, files, today);
  assert.deepEqual(approve([entry]), { ...policy, exceptions: [...policy.exceptions, { ...entry, reason, expires: "2028-03-02" }] });
  assert.throws(() => approve([entry, entry]), errorCode("DUPLICATE_DEPENDENCY_EXCEPTION"));
  assert.throws(() => approve([]), errorCode("INVALID_HOLD_APPROVAL"));
  assert.throws(() => approve([entry], reason, "2027-02-29"), errorCode("INVALID_HOLD_APPROVAL"));
  for (const text of [" ", "short", "x".repeat(1001), "An invalid\napproval"]) {
    assert.throws(() => approve([entry], text), errorCode("INVALID_HOLD_APPROVAL"));
  }
  for (const invalid of [{ path: "untracked" }, { name: "*" }, { latest: "*" }, { skip: true }, { kind: "security" }]) {
    assert.throws(() => approve([{ ...entry, ...invalid }]), errorCode("INVALID_DEPENDENCY_EXCEPTION"));
  }
});

test("Cargo observations are renewable only when an existing hold matches the exact target", async (t) => {
  const data = fixture(t);
  const review = () => collectHoldCandidates({ ...data, lookup: async () => ({ version: "2.0.0" }) });
  assert.deepEqual((await review()).candidates, []);
  data.write(policyPath, JSON.stringify({ schema: 1, exceptions: [hold({ expires: "2026-01-01" })] }));
  const result = await review();
  assert.equal(result.renewals.length, 1);
  assert.deepEqual(result.candidates, [
    { kind: "crate", path: "Cargo.lock", name: "example", current: "1.0.0", latest: "2.0.0" },
  ]);
  data.write(policyPath, JSON.stringify({ schema: 1, exceptions: [hold({ latest: "1.9.0" })] }));
  assert.deepEqual((await review()).candidates, []);
});
