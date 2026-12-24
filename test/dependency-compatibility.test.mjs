// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkDependencySources, checkPackageDependencies } from "../scripts/dependency-compatibility.mjs";
import { checkReallyMeCargoCarets, dependencyCommand, DEPENDENCY_POLICY } from "../scripts/dependency-maintenance.mjs";
import { DependencyMaintenanceError } from "../scripts/dependency-versions.mjs";

const errorCode = (code) => (error) => error instanceof DependencyMaintenanceError && error.code === code;
const date = "2026-12-05";
const exception = (overrides = {}) => ({
  ecosystem: "npm", manifest: "package.json", section: "dependencies", dependency: "@fixture/crypto", requirement: "0.5.3",
  reason: "The generated adapter needs the exact runtime version.", expires: date, ...overrides,
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "release-dependency-compatibility-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const files = new Set();
  const write = (path, contents, tracked = true) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof contents === "string" ? contents : JSON.stringify(contents));
    if (tracked) files.add(path);
  };
  const readText = (path) => readFileSync(join(root, path), "utf8");
  const context = { readText, readJson: (path) => JSON.parse(readText(path)) };
  const run = dependencyCommand(root);
  const check = (ecosystem, input, options = {}) => checkPackageDependencies({
    context, trackedFiles: files, root, run, ecosystem, input, today: date, ...options,
  });
  return { root, files, write, context, run, check, readText,
    sources: () => checkDependencySources(context, files, run, date),
    policy: (rangeExceptions) => write(DEPENDENCY_POLICY, { schema: 1, exceptions: [], rangeExceptions }),
  };
}

test("published Cargo members check inherited third-party runtime ranges while private crates keep tool pins", (t) => {
  const { root, context, files, write } = fixture(t);
  write("Cargo.toml", `[workspace]
members = ["lib", "tools"]
[workspace.dependencies]
digest = { package = "fixture-digest", version = "=0.5.3" }
generator = "=2.1.7"
`);
  write("lib/Cargo.toml", `[package]
name = "example"
version = "1.0.0"
[target.'cfg(unix)'.dependencies]
digest.workspace = true
[dev-dependencies]
fixture-test = "=1.0.0"
`);
  write("tools/Cargo.toml", `[package]
name = "tools"
version = "1.0.0"
publish = false
[build-dependencies]
generator.workspace = true
`);
  const report = checkReallyMeCargoCarets(context, files, dependencyCommand(root), date);
  assert.deepEqual(report.violations, [{
    path: "Cargo.toml", table: ["workspace", "dependencies"], dependency: "digest", package: "fixture-digest", requirement: "=0.5.3",
  }]);
});

test("npm checks runtime, optional and peer ranges, with scoped exceptions and hashed overrides", (t) => {
  const { sources, write, policy } = fixture(t);
  const pkg = { name: "@fixture/adapter", version: "1.0.0", dependencies: { "@fixture/crypto": "0.5.3" },
    optionalDependencies: { platform: "*" }, peerDependencies: { core: ">=1.2.3" },
    devDependencies: { generator: "1.0.0" }, overrides: { indirect: "0.5.3" } };
  write("package.json", pkg);
  write("apps/client/package.json", { private: true, dependencies: { core: "1.2.3" } });
  const initial = sources();
  assert.deepEqual(initial.violations.map(({ dependency }) => dependency), ["@fixture/crypto", "platform", "core", "overrides"]);
  assert.match(initial.violations[3].requirement, /^[a-f0-9]{64}$/u);
  policy([exception()]);
  assert.equal(sources().accepted.length, 1);
  policy([exception({ expires: "2026-12-04" })]);
  assert.throws(sources, errorCode("EXPIRED_RANGE_EXCEPTION"));
  policy([exception(), exception()]);
  assert.throws(sources, errorCode("DUPLICATE_RANGE_EXCEPTION"));
  write("package.json", { ...pkg, overrides: {}, dependencies: { "@fixture/crypto": "^0.5.3" },
    optionalDependencies: { platform: "npm:@fixture/platform@^0.0.3" }, peerDependencies: { core: "^1.2.3" } });
  policy([exception()]);
  assert.throws(sources, errorCode("UNUSED_RANGE_EXCEPTION"));
  policy([]);
  assert.deepEqual(sources().violations, []);
});

test("npm checks the actual packed manifest and detects Wasm even when source ranges pass", (t) => {
  const { root, check, write } = fixture(t);
  const source = { name: "@fixture/adapter", version: "1.0.0", dependencies: { "@fixture/crypto": "^0.5.3" } };
  write("package.json", source);
  write("dist/provider.wasm", "", false);
  // npm writes its debug log during packing. Keep that changing file outside the package tree.
  const runnerTemp = mkdtempSync(join(tmpdir(), "release-runner-stage-"));
  t.after(() => rmSync(runnerTemp, { recursive: true, force: true }));
  const npm = (...args) => {
    const result = spawnSync("npm", args, { cwd: root, encoding: "utf8",
      env: { ...process.env, npm_config_cache: join(runnerTemp, "npm-cache") } });
    assert.equal(result.status, 0, result.stderr);
  };
  npm("pack", "--offline", "--ignore-scripts", "--pack-destination", root);
  const archive = "fixture-adapter-1.0.0.tgz";
  assert.equal(check("npm", archive).native, true);
  const staged = join(runnerTemp, archive);
  copyFileSync(join(root, archive), staged);
  assert.throws(() => check("npm", staged), errorCode("DEPENDENCY_COMMAND_FAILED"));
  const hosted = (command, args) => {
    const result = spawnSync(command, args, { cwd: root, encoding: "utf8",
      env: { ...process.env, GITHUB_ACTIONS: "true", RUNNER_TEMP: runnerTemp } });
    if (result.status !== 0) throw new DependencyMaintenanceError("DEPENDENCY_COMMAND_FAILED");
    return result;
  };
  assert.equal(check("npm", staged, { run: hosted }).native, true);
  symlinkSync(join(root, archive), join(runnerTemp, "symlink.tgz"), "file");
  assert.throws(() => check("npm", join(runnerTemp, "symlink.tgz"), { run: hosted }), errorCode("DEPENDENCY_COMMAND_FAILED"));
  write("package.json", { ...source, dependencies: { "@fixture/crypto": "^0.5.4" } });
  assert.throws(() => check("npm", archive), errorCode("PACKAGED_NPM_REQUIREMENTS_CHANGED"));
  write("package.json", source);
  write("dist/wasm/package.json", { dependencies: { "@fixture/crypto": "0.5.3" } }, false);
  npm("pack", "--offline", "--ignore-scripts", "--pack-destination", root);
  assert.equal(check("npm", archive).violations[0].section, "packed/dist/wasm/package.json:dependencies");
  write("npm-shrinkwrap.json", { name: source.name, version: source.version, lockfileVersion: 3 }, false);
  npm("pack", "--offline", "--ignore-scripts", "--pack-destination", root);
  assert.throws(() => check("npm", archive), errorCode("DEPENDENCY_COMMAND_FAILED"));
});

test("Swift checks native manifest evaluation and applies the caret boundary even at 0.0", (t) => {
  const { write, check, policy } = fixture(t);
  write("Package.swift", "// fixture");
  write("Package.resolved", { version: 3, pins: [] });
  const crypto = { sourceControl: [{ identity: "crypto", requirement: { range: [{ lowerBound: "0.5.3", upperBound: "0.6.0" }] } }] };
  const wire = { registry: [{ identity: "example.wire", requirement: { range: [{ lowerBound: "0.0.4", upperBound: "0.0.5" }] } }] };
  const target = { type: "binary", url: "https://example.invalid/adapter.zip", checksum: "a".repeat(64) };
  const evaluate = (dependencies, targets = [target]) => check("swift", "Package.swift", {
    run: (command, args) => {
      assert.equal(command, "swift");
      assert.equal(args.at(-1), "dump-package");
      return { stdout: JSON.stringify({ dependencies, targets }) };
    },
  });
  assert.equal(evaluate([crypto, wire]).native, true);
  assert.equal(evaluate([], [{ ...target, path: null }]).native, true);
  const exact = { sourceControl: [{ identity: "crypto", requirement: { exact: ["0.5.3"] } }] };
  assert.equal(evaluate([exact]).violations[0].requirement, "exact:0.5.3");
  policy([exception({ ecosystem: "swift", manifest: "Package.swift", section: "sourceControl", dependency: "crypto", requirement: "exact:0.5.3" })]);
  assert.equal(evaluate([exact]).accepted.length, 1);
  policy([]);
  for (const [entry, upperBound] of [[crypto, "1.0.0"], [wire, "0.1.0"]]) {
    const dependency = Object.values(entry)[0][0];
    dependency.requirement.range[0].upperBound = upperBound;
    assert.equal(evaluate([entry]).violations.length, 1);
  }
  for (const invalid of [
    { type: "binary", path: "local.zip" },
    { ...target, path: "local.zip" },
    { ...target, url: "http://example.invalid/adapter.zip" },
    { ...target, checksum: null },
    { ...target, checksum: [target.checksum] },
  ]) {
    assert.throws(() => evaluate([], [invalid]), errorCode("UNPUBLISHABLE_SWIFT_BINARY_TARGET"));
  }
  write("Package@swift-6.3.swift", "// alternate");
  assert.throws(() => evaluate([]), errorCode("UNSUPPORTED_SWIFT_MANIFEST_LAYOUT"));
});

test("Maven POMs and all Gradle variants preserve strict bounds in published metadata", (t) => {
  const { write, check } = fixture(t);
  const maven = "out/fixture-1.0.0";
  const range = "[0.5.3,0.6.0)";
  const writePom = (version, header = "<!-- published-with-gradle-metadata -->") => write(`${maven}.pom`,
    `<project xmlns="http://maven.apache.org/POM/4.0.0">${header}
    <groupId>fixture</groupId><artifactId>adapter</artifactId><version>1.0.0</version>
    <dependencies><dependency><groupId>fixture</groupId><artifactId>crypto</artifactId><version>${version}</version></dependency></dependencies>
    </project>`, false);
  const writeModule = (versions) => write(`${maven}.module`, {
    formatVersion: "1.1", component: { group: "fixture", module: "adapter", version: "1.0.0" },
    variants: versions.map((version, index) => ({ name: `variant-${index}`, dependencies: [{ group: "fixture", module: "crypto", version }] })),
  }, false);
  writePom(range);
  assert.throws(() => check("maven", "out"), errorCode("GRADLE_MODULE_METADATA_REQUIRED"));
  writeModule([{ strictly: range, requires: range }, { strictly: range }]);
  assert.deepEqual(check("maven", "out").violations, []);
  writeModule([{ strictly: range }, { requires: range }]);
  assert.equal(check("maven", "out").violations[0].section, "gradle:dependencies");
  writeModule([{ strictly: "0.5.3" }]);
  assert.throws(() => check("maven", "out"), errorCode("PUBLISHED_JVM_REQUIREMENTS_DISAGREE"));
  writePom("0.5.3");
  assert.deepEqual(check("maven", "out").violations.map(({ section }) => section), ["dependencies", "gradle:dependencies"]);
  writePom(range, '<!DOCTYPE project [<!ENTITY version "0.5.3">]>');
  assert.throws(() => check("maven", "out"), errorCode("DEPENDENCY_COMMAND_FAILED"));
});

test("Cargo consumers resolve and compile a compatible patch through unchanged packaged intermediates", (t) => {
  const { root, write, context, files, check, readText } = fixture(t);
  const cargoHome = join(root, "cargo-home");
  const cargo = (directory, ...args) => {
    const result = spawnSync("cargo", args, { cwd: join(root, directory), encoding: "utf8",
      timeout: 30_000, env: { ...process.env, CARGO_HOME: cargoHome, CARGO_TARGET_DIR: join(root, "target", directory) } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  write(".cargo/config.toml", `[source.crates-io]\nreplace-with = "fixture"\n[source.fixture]\nlocal-registry = ${JSON.stringify(join(root, "registry"))}\n`, false);
  write("registry/index/config.json", { dl: "https://example.invalid/crates" }, false);
  const packageCrate = (directory, name, version, dependency, requirement) => {
    write(`${directory}/Cargo.toml`, `[package]\nname = "${name}"\nversion = "${version}"\nedition = "2021"\n` +
      (dependency ? `[dependencies]\n${dependency} = "${requirement}"\n` : ""));
    write(`${directory}/src/lib.rs`, dependency ? `pub use ${dependency}::VERSION;\n` : `pub const VERSION: &str = "${version}";\n`);
    cargo(directory, "package", "--offline", "--allow-dirty", "--no-verify");
    const archive = `target/${directory}/package/${name}-${version}.crate`;
    const data = readFileSync(join(root, archive));
    const cksum = createHash("sha256").update(data).digest("hex");
    const index = `registry/index/${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`;
    let contents = "";
    try { contents = readText(index); } catch (error) { if (error.code !== "ENOENT") throw error; }
    const deps = dependency ? [{ name: dependency, req: requirement, features: [], optional: false, default_features: true,
      target: null, kind: "normal", registry: null, package: null }] : [];
    write(index, contents + JSON.stringify({ name, vers: version, deps, cksum, features: {}, yanked: false }) + "\n", false);
    copyFileSync(join(root, archive), join(root, "registry", `${name}-${version}.crate`));
    return { archive, cksum };
  };
  packageCrate("crypto", "fixture_crypto", "0.5.3");
  const jose = packageCrate("jose", "fixture_jose", "0.8.1", "fixture_crypto", "^0.5.3");
  const ssi = packageCrate("ssi", "fixture_ssi", "0.8.4", "fixture_jose", "^0.8.1");
  assert.equal(checkReallyMeCargoCarets(context, files, dependencyCommand(root), date).violations.length, 0);
  assert.deepEqual(check("crates", `${jose.archive}\n${ssi.archive}`).violations, []);
  write("app/Cargo.toml", '[package]\nname = "fixture_app"\nversion = "1.0.0"\nedition = "2021"\npublish = false\n[dependencies]\nfixture_ssi = "^0.8.4"\n');
  write("app/src/main.rs", 'fn main() { println!("{}", fixture_ssi::VERSION); }\n');
  cargo("app", "generate-lockfile", "--offline");
  assert.equal(cargo("app", "run", "--locked", "--offline", "--quiet"), "0.5.3");
  const originalLock = readText("app/Cargo.lock");
  packageCrate("crypto", "fixture_crypto", "0.5.4");
  packageCrate("crypto", "fixture_crypto", "0.6.0");
  assert.equal(cargo("app", "run", "--locked", "--offline", "--quiet"), "0.5.3");
  assert.equal(readText("app/Cargo.lock"), originalLock);
  cargo("app", "update", "--offline");
  assert.equal(cargo("app", "run", "--locked", "--offline", "--quiet"), "0.5.4");
  for (const { archive, cksum } of [jose, ssi]) {
    assert.equal(createHash("sha256").update(readFileSync(join(root, archive))).digest("hex"), cksum);
    assert(readText("app/Cargo.lock").includes(cksum));
  }
  write("jose/Cargo.toml", readText("jose/Cargo.toml").replace("^0.5.3", "=0.5.3"));
  assert.throws(() => check("crates", jose.archive), errorCode("PACKAGED_CARGO_REQUIREMENTS_CHANGED"));
});
