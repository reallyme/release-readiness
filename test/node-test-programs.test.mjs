// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { javascriptRoles } from "../scripts/javascript-roles.mjs";
import { analyzeProtobufBindings } from "../scripts/protobuf-source.mjs";
import { decodeReference } from "../scripts/typescript-entrypoints.mjs";

const directory = "integrations/ui/";
const helper = directory + "browser.ts";
const suite = directory + "host.test.ts";
const fixture = "integrations/api/fixture.mjs";
const pkg = {
  type: "module", private: true, exports: {}, devDependencies: {},
  scripts: { test: "node --test --test-concurrency=1 host.test.ts" },
};
const compilerOptions = {
  strict: true, noEmit: true, moduleResolution: "NodeNext", module: "NodeNext",
  allowImportingTsExtensions: true, erasableSyntaxOnly: true,
};
const start = `import { test } from "node:test";
import { launch } from "./browser.ts";
test("checks the hosted site", async () => { await launch(); });`;
const launch = `export async function launch() {
  const remote = await import(new URL("../api/fixture.mjs", import.meta.url).href);
  await remote.inspect();
}`;

function input() {
  return new Map([
    ["schema.proto", "message Record {}"],
    [directory + "package.json", JSON.stringify(pkg)],
    [directory + "tsconfig.json", JSON.stringify({ compilerOptions, include: ["*.ts"] })],
    [suite, start], [helper, launch],
    ["integrations/api/package.json", JSON.stringify({ private: true, exports: {} })],
    [fixture, "export async function inspect() {}"],
  ]);
}

function errors(files) {
  const found = [];
  analyzeProtobufBindings({
    trackedFiles: new Set(files.keys()), readText: file => files.get(file), fail: m => found.push(m),
  }, new Set());
  return found.filter(m => m.includes(helper) || m.includes(fixture));
}

test("a verified Node test owns private TypeScript helpers and their literal URL imports", () => {
  assert.deepEqual(errors(input()), []);
  const second = input().set(directory + "options.test.ts", start);
  assert.deepEqual(errors(second), []);
  for (const [name, body] of [
    [suite, start.replace("node:test", "fake-test")],
    [suite, start.replace("test(\"checks", "register(\"checks")],
    [suite, start.replace("await launch();", "")],
    [suite, start + "\nexport const run = launch;"],
    [helper, launch.replace("new URL", "new Other")],
    ["src/ui.ts", 'import {launch} from "../integrations/ui/browser.ts";'],
    ["src/load.mjs", "export const load = target => import(target);"],
  ]) assert.ok(errors(input().set(name, body)).some(m => m.includes(fixture)), name);
  const wrong = input().set(helper, launch + "\nexport function payload(s: string) {return JSON.parse(s);}");
  assert.ok(errors(wrong).some(m => m.includes("handwritten JSON")));
});

test("published packages, alternate entrypoints and mutable module resolution stay in scope", () => {
  for (const change of [
    { private: false }, { exports: { ".": "./browser.ts" } }, { main: "browser.ts" },
    { scripts: { test: "node --test host.test.ts && node browser.ts" } },
    { scripts: { test: "node --test host.test.ts", build: "tsc" } },
  ]) assert.ok(errors(input().set(directory + "package.json", JSON.stringify({ ...pkg, ...change }))).length);
  for (const change of [{ noEmit: false }, { module: "commonjs" }, { paths: {} }, { strict: false }]) {
    const config = { include: ["*.ts"], compilerOptions: { ...compilerOptions, ...change } };
    assert.ok(errors(input().set(directory + "tsconfig.json", JSON.stringify(config))).length);
  }
});

test("a process entry requires a proven Rust test and a fixed client invocation", () => {
  const test = "crate/tests/controller.rs", root = "crate/tests/sdk/";
  const controller = 'use tokio::process::Command; fn check() { Command::new("node")' +
    '.current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/sdk")).arg("client.ts").spawn(); }';
  function role(text, proven = true, prod = false) {
    const files = new Map([
      [test, text], [root + "package.json", JSON.stringify({ ...pkg, scripts: { check: "tsc --noEmit" } })],
      [root + "tsconfig.json", JSON.stringify({ compilerOptions, include: ["*.ts"] })],
      [root + "client.ts", 'import { go } from "./helper.ts"; go();'],
      [root + "helper.ts", "export function go() {}"],
    ]);
    if (prod) files.set("src/run.ts", 'import "../crate/tests/sdk/client.ts";');
    return javascriptRoles({
      trackedFiles: new Set(files.keys()), readText: file => files.get(file), decode: decodeReference,
      generated: new Set(), commands: new Set(), rustTests: new Set(proven ? [test] : []),
    })?.roles.get(root + "helper.ts");
  }
  assert.equal(role(controller), "test");
  assert.equal(role(controller.replace(".spawn()", "")), undefined);
  assert.equal(role(controller.replace(".spawn()", '.current_dir("src").spawn()')), undefined);
  assert.equal(role(controller, false), undefined);
  assert.equal(role(controller, true, true), undefined);
  assert.equal(role(controller.replace('"client.ts"', "input")), undefined);
  assert.equal(role(controller.replace("tokio", "other")), undefined);
});

test("immutable URL bases preserve local edges and reject caller-controlled imports", () => {
  const source = 'const directory = new URL("../api/", import.meta.url);\n' +
    launch.replace('"../api/fixture.mjs", import.meta.url', '"fixture.mjs", directory');
  assert.deepEqual(errors(input().set(helper, source)), []);
  for (const change of [
    source.replace("const directory", "let directory"),
    source + '\ndirectory.pathname = "/production";',
    source.replace('"fixture.mjs"', "input"),
  ]) assert.ok(errors(input().set(helper, change)).length);
});

test("development branch policy is a closed CLI input, never a runtime export", () => {
  const source = `import { defineConfig } from "@neon/config/v1";
    export default defineConfig({ auth: false, branch: (branch) => {
      if (branch.isDefault) { return {}; }
      if (!branch.exists) { return { ttl: "7d" }; }
      return {};
    }, });`;
  function findings(text, caller = "", noEmit = true) {
    const files = new Map([
      ["schema.proto", "message Record {}"],
      ["neon.ts", text],
      ["package.json", JSON.stringify({
        private: true, exports: {}, type: "module", dependencies: { "@neon/config": "1.0.0" },
        scripts: { "check:typescript": "tsc --project tsconfig.neon.json --noEmit" },
      })],
      ["tsconfig.neon.json", JSON.stringify({ include: ["neon.ts"], compilerOptions: { ...compilerOptions, noEmit } })],
      ["src/load.ts", caller],
    ]);
    const found = [];
    analyzeProtobufBindings({
      trackedFiles: new Set(files.keys()), readText: file => files.get(file), fail: m => found.push(m),
    }, new Set());
    return found.filter(message => message.includes("neon.ts"));
  }
  assert.deepEqual(findings(source), []);
  assert.ok(findings(source, 'import deployment from "../neon.js";').length);
  assert.ok(findings(source, "", false).length);
  assert.ok(findings(source.replace("@neon/config", "unknown")).length);
  assert.ok(findings(source.replace('ttl: "7d"', "ttl: JSON.parse(text)")).length);
  assert.ok(findings(source + "\nexport const settings = {};").length);
});

test("a literal timeout with direct cleanup is test-only and cannot mask skipped or forwarded callbacks", () => {
  const valid = start.replace("async () => {", `{ timeout: 90_000 }, async (t) => {
    t.after(async () => { await launch(); });
    t.diagnostic("checking");`);
  assert.deepEqual(errors(input().set(suite, valid)), []);
  for (const change of [
    "timeout: 0", "timeout: 2_147_483_648", "timeout: limit", "get timeout() { return 10; }",
    "timeout: 10, skip: true", "timeout: 10, todo: true", "timeout: 1, ...extra", "[key]: 1",
  ]) {
    const findings = errors(input().set(suite, valid.replace("timeout: 90_000", change)));
    assert.ok(findings.some(message => message.includes(fixture)), change);
  }
  for (const change of [
    "t.skip()", "t.todo()", "t[method]()", "t.skip?.()", "const alias = t", "leak(t)",
    "t.diagnostic.call(t)", "const { skip } = t", "const fn = t.after", "void { t }",
  ]) {
    const findings = errors(input().set(suite, valid.replace('t.diagnostic("checking")', change)));
    assert.ok(findings.some(message => message.includes(fixture)), change);
  }
});
