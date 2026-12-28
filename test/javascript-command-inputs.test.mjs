// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseTool } from "../scripts/typescript-compiler.mjs";
import { dependencyExports, wasmExercise } from "../scripts/javascript-wasm-exercises.mjs";
import { toolEvidence } from "../scripts/javascript-evidence.mjs";
import { tokenize } from "../scripts/protobuf-lex.mjs";
import { privateScriptHelpers } from "../scripts/protobuf-typescript.mjs";

const driver = "scripts/check.mjs";
const fs = 'import {readFileSync} from "node:fs";\n';
const spawn = 'import {spawnSync} from "node:child_process";\n';

function scan(source, files = [], role = "tool") {
  const sources = new Map([[driver, source], ...files]);
  const inputs = { trackedFiles: new Set(sources.keys()), readText: file => sources.get(file) };
  const roles = new Map([[driver, role]]);
  const result = toolEvidence(inputs, roles, new Map([[driver, new Set()]]))(driver, tokenize(source, "mjs", assert.fail));
  return [...result?.sites ?? []];
}

function rejects(source, changes, files = []) {
  for (const [before, after] of changes) {
    const changed = source.replace(before, after);
    assert.notEqual(changed, source);
    assert.deepEqual(scan(changed, files), [], changed);
  }
}

test("policy paths require a tracked document, a matching role and a real loader", () => {
  const policy = "conformance/features/identity-package-policy-v1.json";
  const files = [[policy, JSON.stringify({
    schema_version: 1, policy_id: "identity.package-policy.v1", authorized_public_packages: [], workspace_packages: [],
  })]];
  const source = fs + [
    'import {resolve} from "node:path"; import {fileURLToPath} from "node:url";',
    'const root = resolve(fileURLToPath(new URL("..", import.meta.url)));',
    'const policy = resolve(root, "' + policy + '");',
    'const release = JSON.parse(readFileSync(policy, "utf8"));',
  ].join("\n");
  assert.deepEqual(scan(source, files), [source.indexOf("JSON")]);
  assert.deepEqual(scan(source), []);
  assert.deepEqual(scan(source, [[policy, "{}"]]), []);
  assert.deepEqual(scan(source, files, "test"), []);
  assert.deepEqual(scan(source + "JSON.parse(request);", files), [source.indexOf("JSON")]);
  rejects(source, [
    ["node:fs", "./fs.mjs"], ["node:url", "./url.mjs"], ["node:path", "./path.mjs"],
    ["const policy", "let policy"], ["const root", "let root"], ["new URL", "new Other"],
    ['"utf8")', '"utf8"), revive'], ["resolve(root,", "resolve(another,"],
    ['const release = JSON.parse(readFileSync(policy, "utf8"));', 'send(JSON.parse(readFileSync(policy, "utf8")));'],
    ["const policy", "const URL = Callback; const policy"],
  ], files);
});

test("Cargo output is not transferable through a replaced result, wrapper or executable", () => {
  const source = spawn + [
    'const result = spawnSync("cargo", ["metadata", "--locked", "--offline", "--format-version", "1"],',
    '  { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });',
    'if (result.status !== 0) fail();',
    'const { packages } = JSON.parse(result.stdout);',
  ].join("\n");
  assert.deepEqual(scan(source), [source.indexOf("JSON")]);
  rejects(source, [
    ["node:child_process", "./process.mjs"], ['"cargo"', '"other"'], ['"metadata"', '"run"'],
    ["--format-version", "--manifest-path"], ['"1"]', '"1", ...args]'], ["const result", "let result"],
    ["cwd: root", "shell: true, cwd: root"], ["cwd: root", "...options, cwd: root"],
    ["const { packages", "result.stdout = payload; const { packages"],
    ["const { packages", "mutate(result); const { packages"], ["result.stdout", "other.stdout"],
    ["result.stdout", "result.stdout, revive"],
  ]);
  const wrapped = spawn + [
    'function capture(command, args, options = {}) {',
    '  const result = spawnSync(command, args, { encoding: "utf8", stdio: options.capture ? "pipe" : "inherit" });',
    '  if (result.error) throw result.error;',
    '  return result;',
    '}',
    'const result = capture("cargo", ["metadata", "--locked", "--format-version", "1", "--no-deps"], { capture: true });',
    'const metadata = JSON.parse(result.stdout);',
  ].join("\n");
  assert.deepEqual(scan(wrapped), [wrapped.indexOf("JSON")]);
  rejects(wrapped, [
    ["spawnSync(command", "spawnSync(other"], ["spawnSync(command, args", "spawnSync(command, altered"],
    ["throw result.error", "result.stdout = request"], ["return result;", "return altered;"],
    ["throw result.error", "result.stdout++"], ["throw result.error", "mutate(result.stdout)"],
    ["const metadata", "send(result); const metadata"], ["function capture", "export function capture"],
    ["capture: true", "capture: false"],
  ]);
});

test("a shared parse helper must consume only real metadata and fixed release config", () => {
  const file = "scripts/sibling-source-provenance.json";
  const files = [[file, '{"schema":"test.sibling_source_provenance.v1","repositories":[{}]}']];
  const body = fs + spawn + [
    'const read = (text, code) => { try { return JSON.parse(text); } catch { fail(code); } };',
    'const run = (command, arguments_, cwd, code) => {',
    '  const result = spawnSync(command, arguments_, { cwd, encoding: "utf8" });',
    '  if (result.status !== 0 || typeof result.stdout !== "string") fail(code);',
    '  return result.stdout.trim();',
    '};',
    'const policy = read(readFileSync("' + file + '", "utf8"), "invalid-config-json");',
    'const metadata = read(run("cargo", ["metadata", "--locked", "--format-version", "1"], process.cwd(), "cargo-metadata"), "invalid-cargo-metadata");',
  ].join("\n");
  assert.deepEqual(scan(body, files), [body.indexOf("JSON")]);
  rejects(body, [
    ["const metadata", "expose(read); const metadata"], ["const metadata", "read(payload); const metadata"],
    ["const read", "export const read"], ["return JSON", "send(text); return JSON"],
    ["readFileSync(\"", "load(\""], ['"cargo"', '"echo"'], ["--locked", "--request"],
  ], files);
});

test("source checks may quote assertion text only for their terminal diagnostic", () => {
  const source = [
    "const failures = [];",
    "function requireText(path, needle) {",
    "  if (!read(path).includes(needle)) {",
    '    failures.push(`${path}: missing required proto-first marker ${JSON.stringify(needle)}`);',
    "  }",
    "}",
    "if (failures.length) {",
    "  for (const failure of failures) {",
    '    console.error(`- ${failure}`);',
    "  }",
    "}",
  ].join("\n");
  assert.deepEqual(scan(source), [source.indexOf("`")]);
  rejects(source, [
    ["read(path).includes", "ok"], ["JSON.stringify(needle)", "JSON.stringify(data)"],
    ["console.error", "send"], ["const failures", "let failures"],
    ["if (failures.length)", "submit(failures); if (failures.length)"],
    ["${path}", "${JSON.stringify(secret)}"],
  ]);
});

test("cache preimages are restricted to hashed package bytes feeding a local Cargo target path", () => {
  const source = fs + [
    'import path from "node:path"; import {createHash} from "node:crypto";',
    'const CACHE_DOMAIN = "component.packaged-build.v1";',
    'function environment(packageDirectory, archiveNames) {',
    '  const inputs = [];',
    '  for (const name of archiveNames) {',
    '    let bytes;',
    '    try { bytes = readFileSync(path.join(packageDirectory, name)); } catch (error) { throw error; }',
    '    inputs.push([name, createHash("sha256").update(bytes).digest("hex")]);',
    '  }',
    '  const digest = createHash("sha256").update(CACHE_DOMAIN).update(JSON.stringify(inputs)).digest("hex");',
    '  return { CARGO_TARGET_DIR: path.resolve(packageDirectory, "verified-archive-targets", digest) };',
    '}',
  ].join("\n");
  assert.deepEqual(scan(source), [source.indexOf("JSON")]);
  rejects(source, [
    ["node:path", "./path.mjs"], ["node:fs", "./fs.mjs"], ["node:crypto", "./crypto.mjs"],
    ["throw error;", "bytes = payload;"], ["const digest", "inputs.push(request); const digest"],
    ["const digest", "observe(inputs); const digest"], ["return {", "send(digest); return {"],
    ["CARGO_TARGET_DIR", "recipient"], ["const CACHE_DOMAIN", "let CACHE_DOMAIN"],
    ["stringify(inputs)", "stringify(payload)"],
  ]);
});

test("TOML quoting is limited to member names and paired overrides in a fresh Cargo workspace", () => {
  const source = [
    'import {join} from "node:path"; import {writeFileSync} from "node:fs";',
    'const members = []; const patches = [];',
    'for (const pkg of packages) {',
    '  const member = `${pkg.name}-${pkg.version}`;',
    '  members.push(member);',
    '  patches.push(`${pkg.name} = { path = ${JSON.stringify(member)} }`);',
    '}',
    'writeFileSync(join(verification, "Cargo.toml"),',
    '`[workspace]\\nresolver = "3"\\nmembers = ${JSON.stringify(members)}\\n\\n[patch.crates-io]\\n${patches.join("\\n")}\\n`, { flag: "wx" });',
  ].join("\n");
  assert.deepEqual(scan(source).sort((a, b) => a - b), [source.indexOf("`${pkg.name} ="), source.indexOf("`[workspace]")]);
  rejects(source, [
    ["node:path", "./path.mjs"], ["node:fs", "./fs.mjs"], ["wx", "w"],
    ["Cargo.toml", "payload.json"], ["pkg.version", "pkg.secret"],
    ["members.push", "forward(members); members.push"], ["patches.push", "patches.push(data); patches.push"],
    ["JSON.stringify(member)", "JSON.stringify(payload)"], ["JSON.stringify(members)", "JSON.stringify(data)"],
  ]);
});

test("a delegated native configuration still needs one tracked, unmodified runner context", () => {
  const runner = "scripts/check_release_readiness.mjs";
  const helper = "scripts/release/check.mjs";
  const config = ".swift-format";
  const caller = [
    'import {check} from "./release/check.mjs";',
    'const {createReleaseReadinessContext} = await import(process.env.RELEASE_READINESS_CORE_URL);',
    'const ctx = createReleaseReadinessContext({ scriptUrl: import.meta.url, requireTrackedFiles: true });',
    'check(ctx);',
  ].join("\n");
  const source = [
    'export function check(ctx) { ctx.assertRustSourcePolicy({}); native(ctx); }',
    'export function native(ctx) {',
    '  ctx.assertSwiftSourcePolicy({configuration: {files: [{path: ".swift-format", required: [\'"lineLength": 120\']}]}});',
    '}',
  ].join("\n");
  function observed(root = caller, text = source, needle = '"lineLength": 120') {
    const files = new Map([[runner, root], [helper, text], [config, "{" + needle + "}"]]);
    const graph = privateScriptHelpers({
      trackedFiles: new Set(files.keys()), readText: f => files.get(f), commands: new Set([runner]), generated: new Set(),
    });
    const result = graph.assertions(helper, tokenize(text, "mjs", assert.fail));
    return result?.sites.has(text.indexOf(`'"lineLength"`)) ?? false;
  }
  assert.equal(observed(), true);
  for (const changed of [
    caller.replace("true", "false"), caller.replace("check(ctx);", "check(other);"),
    caller.replace("check(ctx);", "ctx.assertSwiftSourcePolicy = send; check(ctx);"), caller + "check(other);",
  ]) assert.equal(observed(changed), false);
  assert.equal(observed(caller, source.replace("native(ctx);", "native(other);")), false);
  assert.equal(observed(caller, source + "native(other);"), false);
  assert.equal(observed(caller, source, '"lineLength": 80'), false);
});

test("the browser exercise reads a manifest field, without exporting its value", () => {
  const source = `
    import { readFile } from "node:fs/promises";
    import { join } from "node:path";
    const { exports } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    for (const [name, entry] of Object.entries(exports)) {}
  `;
  const inspect = text => dependencyExports(parseTool(text, 100));
  assert.equal(inspect(source)?.size, 3);
  for (const [search, replacement] of [
    ["const {", "let {"], ["{ exports }", "{ main: exports }"], ["{ exports }", "{ main, exports }"],
    ["node:path", "./local.mjs"], ["node:fs/promises", "./local.mjs"], ["package.json", "user.json"],
    ["Object.entries", "Object.values"], ["JSON.parse", "decode"], ["JSON.parse", "JSON.stringify"],
    ["const {", "const JSON = {}; const {"], ["for (", "const Object = {}; for ("],
    ["for (", "send(exports); for ("], ["for (", "export { exports }; for ("],
  ]) assert.equal(inspect(source.replace(search, replacement)), undefined, replacement);
  const path = "packages/ts/test/browser-wasm-replay.mjs";
  assert.equal(wasmExercise({ trackedFiles: new Set([path]), readText: () => source }, path), undefined);
});
