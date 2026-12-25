// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import manifest from "../package.json" with { type: "json" };
import { provisionGenerator } from "./generator-fixtures.mjs";
import { generateProvenanceManifest, generatorEnvironment } from "../scripts/provenance.mjs";
import { verifyPackagedArtifactFiles } from "../scripts/package-verification.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

test("the offline npm artifact loads in an independent consumer and runs the source CLI", async t => {
  const scratch = mkdtempSync(join(tmpdir(), "readiness-package-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const run = (program, args, cwd = root) => {
    const result = spawnSync(program, args, {
      cwd, encoding: "utf8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, npm_config_cache: join(scratch, "cache"), npm_config_update_notifier: "false" },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };

  // Only the release tarball is available at install time. A missing runtime
  // import must not be satisfied by the repository's development dependencies.
  const flags = ["--offline", "--ignore-scripts", "--no-audit", "--no-fund"];
  const tarball = run("npm", ["pack", ...flags, "--pack-destination", scratch, "--silent"]).trim();
  assert.equal(tarball, "reallyme-release-readiness-" + manifest.version + ".tgz");
  const archive = join(scratch, tarball);
  const packagedFiles = run("tar", ["-tzf", archive]).trim().split("\n").map(name => {
    assert.ok(name.startsWith("package/"));
    return name.slice("package/".length);
  });
  const localCommand = "templates/maven-central-bundle.local.sh";
  const inventory = verifyPackagedArtifactFiles({
    packageName: manifest.name,
    packagedFiles,
    allowedExtraFiles: [localCommand],
    requiredFiles: ["package.json", localCommand, ...manifest.files.filter(path => !path.endsWith("/"))],
  });
  assert.equal(inventory.ok, true, JSON.stringify(inventory.diagnostics));
  run("npm", ["install", ...flags, archive], scratch);
  const installation = join(scratch, "node_modules", manifest.name);
  const api = await import(pathToFileURL(join(installation, "core.mjs")).href);
  assert.equal(api.RELEASE_READINESS_VERSION, manifest.version);
  const expected = ["createReleaseReadinessContext", "RELEASE_READINESS_VERSION", "scrubCommentsForAssertion"];
  assert.deepEqual(Object.keys(api).sort(), expected.sort());
  const cli = join(installation, manifest.bin["reallyme-release-readiness"]);
  const report = run(process.execPath, [cli, "--check-protobuf-sources", "--stage=ci", "--format=json"]);
  assert.match(report, /"errors": 0\b/u);

  // The bundled checker must only classify helpers as private when the
  // compiler can establish both the source and distribution export surfaces.
  const consumer = join(scratch, "sdk");
  mkdirSync(join(consumer, "src"), { recursive: true });
  mkdirSync(join(consumer, "dist"), { recursive: true });
  for (const [name, contents] of [
    ["package.json", JSON.stringify({
      type: "module", files: ["dist"],
      exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
    })],
    ["sdk.proto", 'syntax = "proto3"; message Request {}'],
    ["src/index.ts", "export const publicCall = 1;"],
    ["src/helpers.ts", "export const internal = 1;"],
    ["dist/index.js", "export const publicCall = 1;"],
    ["dist/index.d.ts", "export declare const publicCall: number;"],
    ["dist/helpers.js", "export const internal = 1;"],
    ["dist/helpers.d.ts", "export declare const internal: number;"],
  ]) writeFileSync(join(consumer, name), contents);
  run("git", ["init", "-q"], consumer);
  run("git", ["add", "--", "src", "package.json", "sdk.proto"], consumer);
  // This repository has no prior commit. The host workflow's base SHA
  // belongs to a different repository and cannot authorize its documents.
  const event = join(scratch, "consumer-push.json");
  writeFileSync(event, JSON.stringify({ before: "0".repeat(40), repository: { default_branch: "main" } }));
  const checkConsumerReport = (environment = {}) => {
    const result = spawnSync(process.execPath, [cli, "--check-protobuf-sources", "--stage=ci", "--format=json"], {
      cwd: consumer, encoding: "utf8", timeout: 60_000,
      env: {
        ...process.env, ...environment, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push",
        GITHUB_REPOSITORY: "example/sdk", GITHUB_REF: "refs/heads/main", GITHUB_EVENT_PATH: event,
      },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stdout.trim(), result.stderr);
    return JSON.parse(result.stdout);
  };
  const checkConsumer = () => new Set(checkConsumerReport().diagnostics.map(item => item.file));
  assert.deepEqual(checkConsumer(), new Set(["src/helpers.ts", "src/index.ts"]));
  mkdirSync(join(consumer, "scripts"));
  const check = "scripts/check.mjs";
  writeFileSync(join(consumer, check), 'if (import.meta.main) process.exitCode = 0; new RegExp("[0-9]{8}");');
  run("git", ["add", "--", check], consumer);
  const missing = new Set(["src/helpers.ts", "src/index.ts", check]);
  assert.deepEqual(checkConsumer(), missing);
  // The native CLI alone cannot prove a consumer's export graph.
  symlinkSync(join(root, "node_modules", "typescript"), join(scratch, "node_modules", "typescript"), "junction");
  assert.deepEqual(checkConsumer(), missing);
  // A hoisted package can advertise the expected version. Its entry point
  // must not run until the actual compiler bytes have been verified.
  const apiName = "typescript-compiler-api";
  const compiler = join(scratch, "node_modules", apiName);
  mkdirSync(compiler);
  writeFileSync(join(compiler, "package.json"), JSON.stringify({
    version: manifest.devDependencies[apiName].slice("npm:typescript@".length), main: "./typescript.js",
  }));
  writeFileSync(join(compiler, "typescript.js"), 'require("node:fs").writeFileSync("executed", "yes");');
  assert.deepEqual(checkConsumer(), missing);
  assert.equal(existsSync(join(consumer, "executed")), false);
  rmSync(compiler, { recursive: true });
  symlinkSync(join(root, "node_modules", apiName), compiler, "junction");
  assert.deepEqual(checkConsumer(), new Set(["src/index.ts"]));

  const files = new Map([
    ["sdk.proto", 'syntax = "proto3"; message Request {}'],
    ["generator.cfg", "interface"],
    ["bindings/message.ts", "export interface Request {}\n"],
  ]);
  const { generator, expectedGenerators, isolatedRegeneration } = provisionGenerator(t, files, "generator.cfg", "bindings", String.raw`
    const name = /message (\w+)/u.exec(schema)[1];
    fs.mkdirSync("bindings");
    fs.writeFileSync("bindings/message.ts", "export " + config + " " + name + " {}\n");
  `);
  const proof = generateProvenanceManifest({
    schemas: ["sdk.proto"], generators: [generator], artifacts: [{ path: "bindings/message.ts" }],
    readBytes: path => Buffer.from(files.get(path)),
  });
  for (const dir of ["bindings", "gen"]) mkdirSync(join(consumer, dir));
  for (const [file, text] of files) writeFileSync(join(consumer, file), text);
  run("git", ["add", "--", ...files.keys()], consumer);

  // The protected job provisions the generator before starting the CLI.
  // No header, consumer inventory or operator policy file is passed to it.
  const approved = join(scratch, "approved");
  mkdirSync(approved);
  writeFileSync(join(approved, "generator.cfg"), files.get("generator.cfg"));
  const ci = {
    RELEASE_READINESS_GENERATOR_POLICY: undefined,
    ...generatorEnvironment({
      root: approved, generators: [{ id: generator.id, ...expectedGenerators.get(generator.id) }],
      commands: isolatedRegeneration.commands, outputDirectories: isolatedRegeneration.outputDirectories,
    }),
  };
  assert.deepEqual(checkConsumerReport(ci).diagnostics.map(d => d.file), ["src/index.ts"]);
  const output = join(consumer, "bindings/message.ts");
  writeFileSync(output, "export interface Copied {}\n");
  const stale = checkConsumerReport(ci).diagnostics.filter(d => d.rule === "PROVENANCE-005");
  assert.equal(stale.length, 1);
  assert.match(stale[0].message, /different bytes/u);
  writeFileSync(output, files.get("bindings/message.ts"));
  writeFileSync(join(consumer, "generator.cfg"), "type");
  assert.ok(checkConsumerReport(ci).diagnostics.some(d => d.rule === "PROVENANCE-003"));
  writeFileSync(join(consumer, "generator.cfg"), files.get("generator.cfg"));
  assert.ok(checkConsumerReport({ ...ci, RELEASE_READINESS_CI_GENERATORS: "{}" }).diagnostics
    .some(d => d.rule === "PROVENANCE-005"));

  files.set("gen/provenance.json", JSON.stringify(proof));
  writeFileSync(join(consumer, "gen/provenance.json"), files.get("gen/provenance.json"));
  run("git", ["add", "--", "gen/provenance.json"], consumer);
  assert.deepEqual(checkConsumer(), new Set(["src/index.ts"]));
  // Digest agreement with a substituted artifact cannot replace a clean
  // rebuild. Missing or failed provenance emits one consolidated PROVENANCE-005
  // prerequisite naming affected artifacts without cascading contract errors.
  writeFileSync(join(consumer, "bindings/message.ts"), "export interface Forged {}\n");
  const forged = generateProvenanceManifest({
    schemas: ["sdk.proto"], generators: [generator], artifacts: [{ path: "bindings/message.ts" }],
    readBytes: path => readFileSync(join(consumer, path)),
  });
  writeFileSync(join(consumer, "gen/provenance.json"), JSON.stringify(forged));
  assert.ok(checkConsumerReport(ci).diagnostics.some(d => d.rule === "PROVENANCE-005"));
  let reportJson = checkConsumerReport();
  assert.deepEqual(new Set(reportJson.diagnostics.map(item => item.file)), new Set(["src/index.ts", "gen/provenance.json"]));
  assert.ok(reportJson.diagnostics.some(item => item.rule === "PROVENANCE-005" && item.message.includes("bindings/message.ts")));
  for (const [file, text] of files) writeFileSync(join(consumer, file), text);
  delete process.env.RELEASE_READINESS_GENERATOR_POLICY;
  reportJson = checkConsumerReport();
  // Independent type ownership remains mandatory even if an unverified
  // manifest names the exact file containing the duplicate.
  assert.ok(reportJson.diagnostics.some(item => item.file === "bindings/message.ts" && item.rule === "CONTRACT-001"));
  assert.ok(reportJson.diagnostics.some(item => item.file === "src/index.ts"));
  assert.equal(reportJson.diagnostics.filter(item => item.rule === "PROVENANCE-005").length, 1);
  assert.ok(reportJson.diagnostics.some(item => item.rule === "PROVENANCE-005" && item.message.includes("bindings/message.ts")));
});
