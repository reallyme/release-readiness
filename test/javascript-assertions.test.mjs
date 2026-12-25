// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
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
