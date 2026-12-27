// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { compilerDescriptors, descriptorOffsets } from "../scripts/compiler-descriptors.mjs";
import { installedExercises, previewCompilations, previewFixtureSites } from "../scripts/javascript-test-programs.mjs";
import { wheelSuite } from "../scripts/sdk-test-programs.mjs";
import { parseTool } from "../scripts/typescript-compiler.mjs";
import { compilerSites, operationExports, projectionModules } from "../scripts/typescript-overlay.mjs";

const path = "integrations/mcp/test-vectors.ts";
const entry = "integrations/mcp/index.ts";
const suite = "integrations/mcp/check.test.ts";
const verifier = "scripts/check-package.mjs";
const consume = 'import { fixture } from "./test-vectors.ts";';

function preview(changes = {}) {
  const files = new Map(Object.entries({
    "tsconfig.package.json": JSON.stringify({ include: [entry] }),
    [entry]: "export const release = 1;",
    [path]: "export const fixture = 0;",
    [suite]: consume,
    [verifier]: 'import "../integrations/mcp/test-vectors.ts";',
    ...changes,
  }));
  return { trackedFiles: new Set(files.keys()), readText: file => files.get(file) };
}

test("fixture compilation needs both consumers and excludes the published graph", () => {
  assert.equal(previewCompilations(preview(), path), true);
  for (const changes of [
    { [entry]: consume },
    { [entry]: 'import "./helper.ts";', "integrations/mcp/helper.ts": consume },
    { [entry]: 'import "./check.test.ts";' },
    { [verifier]: "" }, { [suite]: "" }, { [suite]: consume + " const invalid =" },
    { "tsconfig.package.json": '{"include":[]}' },
    { "tsconfig.package.json": '{"include":["missing.ts"]}' },
  ]) assert.equal(previewCompilations(preview(changes), path), undefined);
  // The compiler graph alone cannot authenticate an unreviewed checkout.
  assert.equal(previewFixtureSites(preview(), path, []), undefined);
});

test("descriptor roles require both the reviewed compiler calls and authenticated regeneration", () => {
  const tool = "project-hosted-mcp-descriptor";
  const read = "doc = json.loads(source.read_text())";
  const write = "return json.dumps(descriptor)";
  const source = ["import json", read, write].join("\n");
  const offsets = descriptorOffsets(tool, source);
  assert.equal(offsets.size, 5);
  for (const word of ["json.loads", "loads", "json.dumps", "dumps"]) assert.ok(offsets.has(source.indexOf(word)));
  for (const invalid of [read, write, source + "\n" + read, source + "\njson.loads(client)",
    source.replace("source", "payload"), source.replace("descriptor", "response")]) {
    assert.equal(descriptorOffsets(tool, invalid), undefined);
  }
  assert.equal(descriptorOffsets("other", source), undefined);
  const file = "scripts/" + tool + ".py";
  const analysis = { scopes: new Map([[file, { source, quotes: new Set() }]]) };
  const inputs = new Set([file, "scripts/generate-contracts.sh"]);
  assert.equal(compilerDescriptors({ trackedFiles: inputs, readText: () => source,
    generatorInputs: inputs, generated: new Set() }, analysis), analysis);
});

test("a descriptor tool can still have unverified application reads and writes", () => {
  const read = 'JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))';
  const fixture = "JSON.stringify(commandFixture(image))";
  const source = [
    read, fixture, "JSON.parse(payload)", "JSON.stringify(response)",
    read.replace("true", "false"), fixture.replace("image", "input"),
    "const note = `// SPDX-FileCopyrightText: ${name}`",
  ].join(";\n");
  const tool = parseTool(source, 128);
  assert.ok(tool);
  assert.deepEqual(compilerSites("scripts/identity-descriptor.mjs", tool).sites, new Set([0]));
  assert.deepEqual(compilerSites("scripts/generate-identity.mjs", tool).sites, new Set([source.indexOf(fixture)]));
  assert.equal(compilerSites("scripts/application.mjs", tool).sites.size, 0);
});

test("test names, binder names and partial inventories cannot establish private or generated ownership", () => {
  const files = new Map([
    ["scripts/generate-identity.mjs", 'export function project() {}'],
    ["integrations/mcp/test-vectors.ts", 'export const fixture = 1;'],
    ["integrations/mcp/generated/commands.ts", 'export function bindDidCommand(x) { return x; }'],
    ["packages/ts/package.json", "{}"],
    ["packages/ts/test/tool.test.mjs", 'import "./helper.mjs";'],
    ["packages/ts/test/helper.mjs", "export const response = 1;"],
    ["packages/python/tests/test_tool.py", "def test_data(): pass"],
    ["packages/python/pyproject.toml", ""],
    [".github/workflows/python-package.yml", ""],
  ]);
  const sources = { trackedFiles: new Set(files.keys()), readText: path => files.get(path),
    generatorInputs: new Set(["scripts/generate-identity.mjs"]),
    generated: new Set(["integrations/mcp/generated/commands.ts"]) };
  assert.equal(operationExports(sources).size, 0);
  assert.equal(projectionModules(sources).size, 0);
  assert.equal(installedExercises(sources).size, 0);
  assert.equal(wheelSuite(sources.trackedFiles, sources.readText, sources.generated), false);
});
