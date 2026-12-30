// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  generateProvenanceManifest, verifyProvenanceManifest, regenerationInputs,
  recheckedProjection, regeneratedPaths, recheckProvenance,
} from "../scripts/provenance.mjs";
import { provisionGenerator } from "./generator-fixtures.mjs";
import { tokenize } from "../scripts/protobuf-lex.mjs";
import { reviewedProjectionBuild, verifiedIndices } from "../scripts/mixed-projections.mjs";
import { viewLiterals } from "../scripts/sdk-compiler-calls.mjs";
import { parseTool } from "../scripts/typescript-compiler.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const fragment = 'fs.writeFileSync("fragment-output/host.ts", schema)';
const approved = { "host.ts": digest("message Name {}") };

function replay(t, emit = fragment, fragments = approved) {
  const root = mkdtempSync(join(tmpdir(), "fragment-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new Map([
    ["schema.proto", "message Name {}"],
    ["config", "edition=1"],
    ["host.ts", "export interface Name {}"],
    ["out/name.ts", "edition=1"],
  ]);
  const readBytes = path => Buffer.from(files.get(path));
  const program = [
    'if (fs.existsSync("host.ts")) process.exit(1)',
    'fs.mkdirSync("out")',
    'fs.writeFileSync("out/name.ts", config)',
    'fs.mkdirSync("fragment-output")',
    emit,
  ].join(";\n");
  const plan = provisionGenerator(t, files, "config", "out", program);
  const path = process.env.RELEASE_READINESS_GENERATOR_POLICY;
  const policy = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...policy, fragments }));
  const manifest = generateProvenanceManifest({
    generators: [plan.generator], schemas: ["schema.proto"], readBytes, artifacts: [{ path: "out/name.ts" }],
  });
  files.set("gen/provenance.json", JSON.stringify(manifest));
  for (const key of ["schema.proto", "config"]) writeFileSync(join(root, key), readBytes(key));
  const sources = { trackedFiles: new Set(files.keys()), readText: key => files.get(key), readBytes };
  const evidence = verifyProvenanceManifest({ ...sources, root, ...plan });
  const current = () => recheckProvenance(evidence, sources);
  const receipt = () => recheckedProjection(regenerationInputs(evidence, current()));
  return { files, evidence, receipt, current };
}

test("cold fragment evidence carries immutable digests only, never a host exclusion", t => {
  const { files, evidence, receipt, current } = replay(t);
  assert.deepEqual(evidence.diagnostics, []);
  assert.deepEqual([...regeneratedPaths(evidence, current())], ["out/name.ts"]);
  const proof = receipt();
  assert.deepEqual(Object.keys(proof).sort(), ["fragments", "inputs", "outputs"]);
  assert.deepEqual({ ...proof.fragments }, approved);
  assert.deepEqual(proof.outputs, { "out/name.ts": digest(files.get("out/name.ts")) });
  assert.deepEqual(proof.inputs, { "schema.proto": approved["host.ts"], config: digest(files.get("config")) });
  for (const set of [proof, ...Object.values(proof)]) assert.ok(Object.isFrozen(set));
  assert.equal(recheckedProjection(new Set(Object.keys(proof.inputs))), undefined);
  for (const key of ["schema.proto", "config", "out/name.ts"]) {
    const original = files.get(key);
    files.set(key, "changed");
    assert.equal(receipt(), undefined);
    files.set(key, original);
  }
});

test("missing, changed, conflicting, or unexpected fragment bytes invalidate the entire replay", t => {
  for (const [emit, pins] of [
    [""], [fragment.replace("schema", "config")], [fragment, {}], [fragment, null],
    [fragment, { "../host.ts": approved["host.ts"] }], [fragment, { "out/name.ts": approved["host.ts"] }],
    [fragment, { "untracked.ts": approved["host.ts"] }], [fragment, { "host.ts": "x" }],
    ['fs.symlinkSync("../schema.proto", "fragment-output/host.ts")'],
    [fragment + '; fs.writeFileSync("fragment-output/extra", "")'],
    [fragment + '; fs.writeFileSync("out/name.ts", "changed")'],
    [fragment + '; fs.writeFileSync("schema.proto", "")'],
  ]) {
    const { evidence, receipt } = replay(t, emit, pins);
    assert.ok(evidence.diagnostics.length);
    assert.equal(receipt(), undefined);
  }
});

test("a matching fragment covers only its reviewed token inside an unchanged host", () => {
  const before = "// documentation Δ🌍\n";
  const marker = "// contract\n";
  const body = "export interface Settings { nested: { value: string } }";
  const suffix = " export interface Extra {}\n";
  const fragment = marker + body;
  const source = before + fragment + suffix;
  const offset = Buffer.byteLength(before);
  const start = Buffer.byteLength(marker);
  const end = Buffer.byteLength(fragment);
  const declaration = [start, end, start, "Settings", digest(body)];
  const receipt = ["host.ts", digest(source), digest(fragment), offset, end, [declaration]];
  const tokens = tokenize(source, "ts", assert.fail);
  const verify = (change, live = tokens, text = source) =>
    verifiedIndices(text, live, change);
  const site = tokens.findIndex(token => token.value === "export");
  assert.deepEqual(verify(receipt), new Set([site]));
  assert.ok(tokens.some((token, index) => token.value === "export" && index > site));
  assert.equal(verify(receipt, tokens, source.replace("Extra", "Other")), undefined);
  assert.equal(verify(receipt, tokens, source.replace("value", "price")), undefined);
  assert.equal(verify(receipt, tokens.slice(1)), undefined);
  assert.equal(verify(receipt, tokens.toSpliced(site + 2, 1, tokens[site])), undefined);
  for (const [index, replacement] of [
    [1, digest(fragment)], [2, digest(source)], [3, before.length], [4, end + 1],
    [5, [declaration, declaration]], [5, []],
  ]) assert.equal(verify(receipt.with(index, replacement)), undefined);
  for (const [index, replacement] of [
    [0, -1], [0, start + 1], [1, end + 1], [2, start + 1],
    [3, "Extra"], [4, digest(source)],
  ]) assert.equal(verify(receipt.with(5, [declaration.with(index, replacement)])), undefined);
  const prefix = "export interface Settings";
  const partial = [start, start + prefix.length, start, "Settings", digest(prefix)];
  assert.equal(verify(receipt.with(5, [partial])), undefined);
});

test("a nested method, a receiver or a sibling cannot inherit a projected method's site", () => {
  const method = "func (s Service) Fetch() { done() }";
  const source = method + "\nfunc (s Service) Other() {}";
  const row = [0, method.length, 0, "Fetch", digest(method)];
  const tokens = tokenize(source, "go", assert.fail);
  const check = item => verifiedIndices(source, tokens,
    ["service.go", digest(source), digest(method), 0, method.length, [item]]);
  assert.deepEqual(check(row), new Set([0]));
  for (const name of ["Service", "Other", "done"]) assert.equal(check(row.with(3, name)), undefined);
});

test("view calls require the reviewed descriptor reader and both exact hosted union anchors", () => {
  const driver = `
    function descriptorFiles() {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset)));
    }
    function projectDocumentMembers() {
      return [JSON.stringify(id.jsonName), JSON.stringify(forbidden), JSON.stringify(f.jsonName)];
    }
    function generateHostedResults() { return JSON.stringify(status); }
  `;
  const host = "packages/ts/src/hostedVerification.ts";
  const document = "packages/ts/src/documentMembers.ts";
  const members = 'export const forbidden = ["a", "b"] as const;';
  const names = ["ReallyMeHostedVerificationResult", "ReallyMeHostedVerificationWaitResult"];
  const expected = { driver: digest(driver), document: digest(members) };
  function check({ tool = driver, labels = names, output = members, pins = expected,
    generated = [document], issue = true } = {}) {
    let body = "";
    const rows = labels.map(label => {
      const start = body.length;
      const declaration = `export type ${label} = "ok" | "error";`;
      body += declaration + "\n";
      return [start, start + declaration.length, start, label, digest(declaration)];
    });
    const receipt = [host, digest(body), digest(body), 0, body.length, rows];
    const proof = (source, live) => verifiedIndices(source, live, receipt);
    return viewLiterals(parseTool(tool, 128), {
      trackedFiles: new Set([document, host]), generated: new Set(generated),
      projectedApi: new Map(issue ? [[host, proof]] : []),
      readText: file => file === document ? output : body,
    }, pins);
  }
  assert.equal(check()?.size, 5);
  for (const labels of [names.slice(1), names.slice(0, 1), names.toReversed(),
    names.with(0, "Other"), names.with(1, "Other"), [...names, "Extra"]]) {
    assert.equal(check({ labels }), undefined);
  }
  assert.equal(check({ issue: false }), undefined);
  assert.equal(check({ generated: [] }), undefined);
  assert.equal(check({ generated: [document, host] }), undefined);
  assert.equal(check({ output: members.replace('"b"', '"c"') }), undefined);
  assert.equal(check({ tool: driver + "\n" }), undefined);
  // Even a separately reviewed source digest cannot stand in for the exact
  // fatal decoder, descriptor input, unshadowed builtins or individual sinks.
  for (const [from, to] of [["true", "false"], ["offset", "limit"], ["status", "other"],
    ["id.jsonName", "id.name"], ["f.jsonName", "f.name"], ["forbidden", "other"],
    ["function descriptorFiles", "const JSON = fake; function descriptorFiles"]]) {
    const tool = driver.replace(from, to);
    assert.equal(check({ tool, pins: { ...expected, driver: digest(tool) } }), undefined);
  }
});

test("identical mixed fragments cannot authorize a different key generator or output inventory", () => {
  const fragments = "d2d4326e11d5b48ad3126e8b0b0d715e5c9bc3583b6717933f4d09ce07db4c24";
  const builds = [
    ["08a8f385ba9f842b483dd2a3b7214140d5d2e87912c3e8dcb580789c9fda20e8",
      "0c35d1a02f4dcdfcbfb7f308f334ab4549b4c80da82537c45c33df333bd7354e"],
    ["21c1969d938c502981b65b9ce77f994aacf77926dddfa27b30ba32e04e7191e2",
      "7676300eebb2aa85b0c3e2717f96abe47c9af0a8b1a46b9a3cd7f9b958e3576d"],
  ];
  for (const [inputs, outputs] of builds) {
    for (const [candidate, artifacts] of builds) {
      assert.equal(reviewedProjectionBuild(inputs, artifacts, fragments), candidate === inputs);
    }
    for (const missing of [undefined, "", "f".repeat(64), inputs + "\n"]) {
      assert.equal(reviewedProjectionBuild(missing, outputs, fragments), false);
      assert.equal(reviewedProjectionBuild(inputs, missing, fragments), false);
      assert.equal(reviewedProjectionBuild(inputs, outputs, missing), false);
      assert.equal(reviewedProjectionBuild(missing, missing, fragments), false);
    }
  }
});
