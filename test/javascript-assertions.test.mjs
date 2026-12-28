// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { matchesLoaderPair } from "../scripts/javascript-module-scope.mjs";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";

const runner = "scripts/check_release_readiness.mjs";
const schema = ["schema.proto", "message Entry {}"];
const main = "if (import.meta.main) process.exitCode = 0;\n";
const codec = /handwritten JSON/u;

function inspect(files) {
  const failures = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: name => files.get(name),
    fail: message => failures.push(message),
  });
  return failures;
}

test("local tracked-file search arguments are observations only at the comparison sink", () => {
  const body = main + [
    "import { readFileSync } from \"node:fs\";",
    "import { resolve } from \"node:path\";",
    "import { fileURLToPath } from \"node:url\";",
    "const root = resolve(fileURLToPath(new URL(\"..\", import.meta.url)));",
    "const fail = (message) => {\n  console.error(`release readiness check failed: ${message}`);\n  process.exit(1);\n};",
    "const readText = (path) => readFileSync(resolve(root, path), \"utf8\");",
    "const assertContains = (path, needle) => {\n  const text = readText(path);\n  if (!text.includes(needle)) {\n    fail(`${path} does not contain ${needle}`);\n  }\n};",
    "const assertNotContains = (path, needle) => {\n  const text = readText(path);\n  if (text.includes(needle)) {\n    fail(`${path} must not contain ${needle}`);\n  }\n};",
    "assertContains(\"lock.json\", '\"enabled\": true');",
    "assertNotContains(\"lock.json\", '\"enabled\": false');",
  ].join("\n");
  const run = source => inspect(new Map([schema, [runner, source], ["lock.json", '{"enabled": true}']]));
  assert.deepEqual(run(body), []);
  for (const bad of [
    body.replace("node:fs", "./wrong.mjs"),
    body.replace("text.includes(needle)", "send(needle)"),
    body.replace("lock.json", "other.json"),
    body.replace("enabled", "disabled"),
    body.replace("process.exit(1)", "send(message)"),
    body + "\nsend('\"enabled\": true');",
  ]) assert.match(run(bad).join("\n"), codec);
});

const loader = "const packageFiles = [['core.mjs', 'expected']];\nexport function loadReleaseReadinessCore() {}";
const reader = "export function readBoundedFile() {}";

test("a historical loader pin binds the table, implementation and reader together", () => {
  const pins = ["c6b1f21599aaab2fd01d52047182865c9984de945aa1c8a23a86d7613577d976"];
  assert.equal(matchesLoaderPair(loader, reader, pins), true);
  assert.equal(matchesLoaderPair(loader.replace("expected", "different"), reader, pins), false);
  assert.equal(matchesLoaderPair(loader + "\n", reader, pins), false);
  assert.equal(matchesLoaderPair(loader, reader + "\n", pins), false);
  assert.equal(matchesLoaderPair(loader.slice(0, -1), loader.slice(-1) + reader, pins), false);
  assert.equal(matchesLoaderPair(loader, reader, []), false);
});

test("only bound managed assertions can quote tracked policy entries and source arrays", () => {
  const direct = "const { createReleaseReadinessContext } = await import(url);";
  const source = main + [
    "const url = process.env.RELEASE_READINESS_CORE_URL;",
    direct,
    "const context = createReleaseReadinessContext({ scriptUrl: import.meta.url, requireTrackedFiles: true });",
    "const { assertContains, assertTypeScriptSourcePolicy } = context;",
    "assertContains('lock.json', '\"enabled\": true');",
    "assertContains('scripts/resource.mjs', '[\"a\", \"b\"]');",
    "const policy = { typescriptSource: { staticAnalysis: { files: [",
    "  { path: 'lock.json', required: ['\"enabled\": true'] },",
    "] } } };",
    "if (check) assertTypeScriptSourcePolicy(policy.typescriptSource);",
  ].join("\n");
  const inspectRunner = (body, extra = []) => inspect(new Map([
    schema, [runner, body], ["lock.json", '{"enabled": true}'],
    ["scripts/resource.mjs", 'const names = ["a", "b"];'], ...extra,
  ]));
  assert.deepEqual(inspectRunner(source), []);
  for (const invalid of [
    source.replace("true });", "false });"),
    source.replace("const { assertContains", "replace(context); const { assertContains"),
    source + "\nsend(assertContains);",
    source + "\nsend(policy.typescriptSource);",
    source.replace('["a", "b"]', '["a", "c"]'),
  ]) assert.match(inspectRunner(invalid).join("\n"), codec);
  const untrusted = source.replace(direct, [
    "const { loadReleaseReadinessCore } = await import('./load_release_readiness_core.mjs');",
    "let core;",
    "try { core = await loadReleaseReadinessCore(url); } catch { process.exit(1); }",
    "const { createReleaseReadinessContext } = core;",
  ].join("\n"));
  // The synthetic pin used by the previous test must never confer trust
  // on this same pair in the managed verification path.
  const rejected = inspectRunner(untrusted, [
    ["scripts/load_release_readiness_core.mjs", loader],
    ["scripts/read_bounded_file.mjs", reader],
  ]);
  assert.equal(rejected.filter(problem => codec.test(problem)).length, 3);
});
