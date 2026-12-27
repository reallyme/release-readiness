// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseTool } from "../scripts/typescript-compiler.mjs";
import { boundExport, namedOverlayExports } from "../scripts/typescript-overlay.mjs";

const root = "packages/ts/src/index.ts";
const facade = "packages/ts/src/facade.ts";
const generated = "gen/typescript/core.ts";
const forward = 'export { Entry } from "./core.js";';
const entry = 'export { Entry } from "./facade.js";';
function sites({ source = entry, middle = forward, model = "export enum Entry { SET }", verified = true, extra = [] } = {}) {
  const files = new Map([[root, source], [facade, middle], [generated, model], ...extra]);
  return namedOverlayExports(files, new Set(verified ? [generated] : []))?.get(root);
}

test("clean generated overlay preserves unaltered direct and transitive names", () => {
  assert.deepEqual(sites(), new Set([0]));
  assert.deepEqual(sites({ source: "// header\n" + forward }), new Set([10]));
  assert.deepEqual(sites({ source: 'export type { Entry } from "./core.js";' }), new Set([0]));
});

test("overlay requires a unique verified declaration and explicit unchanged names at every hop", () => {
  for (const input of [
    { verified: false },
    { model: "export const Other = 0;" },
    { model: "export interface Entry {} export interface Entry {}" },
    { middle: "export const Entry = 0;" },
    { middle: 'export * from "./core.js";' },
    { middle: 'import { Entry } from "./core.js"; export { Entry };' },
    { middle: 'export { Entry } from "./index.js";' },
    { middle: 'export { Entry as Other } from "./core.js";', source: 'export { Other as Entry } from "./facade.js";' },
    { middle: forward + forward },
    { source: 'export { Entry, Unknown } from "./facade.js";' },
    { source: 'export { Entry as Copy } from "./facade.js";' },
    { source: 'export { Entry } from "core";' },
    { source: 'export { Entry } from "./core.js"; const broken =' },
    { extra: [["packages/ts/src/core.ts", "export const Entry = 1;"]] },
  ]) assert.equal(sites(input), undefined);
});

test("a type-only hop cannot prove a runtime export under verbatim module emit", () => {
  const source = 'export type { Entry } from "./facade.js";';
  const model = "export interface Entry {}";
  for (const middle of ['export type { Entry } from "./core.js";', 'export { type Entry } from "./core.js";']) {
    assert.equal(sites({ middle }), undefined);
    assert.deepEqual(sites({ source, middle, model }), new Set([0]));
  }
  assert.equal(sites({ model }), undefined);
  assert.equal(sites({ model, source }), undefined);
  assert.equal(sites({ source: forward, model }), undefined);
  assert.deepEqual(sites({ source: 'export { type Entry } from "./core.js";', model }), new Set([0]));
  assert.equal(sites({ source: 'export { Entry, Other } from "./core.js";',
    model: "export const Entry = 1; export interface Other {}" }), undefined);
});

const fields = [["issue", "issueHandler"], ["poll", "pollHandler"]];
const record = "{ issue: issueHandler, poll: pollHandler }";
const pair = "issueHandler, pollHandler";

function binderSource(args) {
  return 'import { bind } from "./generated.ts";\n' +
    'function issueHandler() {}\nasync function pollHandler() {}\n' +
    `const { issue, poll } = bind(${args});\nexport { issue, poll };`;
}

function site(text, mode = "record") {
  const tool = parseTool(text, 128, true);
  assert.ok(tool);
  return boundExport(tool, "./generated.ts", "bind", { mode, fields });
}

test("only the unchanged values of a generated binder own a local export", () => {
  const source = binderSource(record);
  assert.equal(site(source), source.indexOf("export"));
  for (const [from, to] of [
    ["import {", "import type {"],
    ["{ bind }", "{ wrap as bind }"],
    ["./generated.ts", "./other.ts"],
    ["const", "let"],
    ["const", "issueHandler = pollHandler; const"],
    ["issue, poll } =", "issue: poll, poll: issue } ="],
    ["issue, poll } =", "issue, poll = fallback } ="],
    ["issue, poll } =", "issue, ...poll } ="],
    ["= bind(", "= wrap("],
    [" } = bind(", " }: never = bind("],
    ["export {", "export type {"],
    ["export { issue", "export { type issue"],
    ["issue, poll };", "issue as other, poll };"],
    ["issue, poll };", "issue, poll } from './other.ts';"],
    ["issue, poll };", "issue, poll, other };"],
  ]) assert.equal(site(source.replace(from, to)), undefined, to);
});

test("binder calls require the exact number, kind and order of local handlers", () => {
  for (const [mode, args] of [["record", record], ["positional", pair]]) {
    const source = binderSource(args);
    assert.equal(site(source, mode), source.indexOf("export"));
    for (const invocation of [
      "bind()", "bind(operations)", "bind(extra, operations)", "bind?.(operations)",
      "bind(operations as unknown as never)", "bind(operations!)",
      `bind?.(${args})`, `bind<never>(${args})`, `bind(${args}, extra)`,
      `bind(extra, ${args})`, `bind(...[${args}])`, `wrap(bind(${args}))`,
      `bind(${args.replace("issueHandler", "issueHandler as unknown as never")})`,
      `bind(${args.replace("issueHandler", "<never>issueHandler")})`,
      `bind(${args.replace("issueHandler", "issueHandler!")})`,
      `bind(${args.replace("issueHandler", "pollHandler")})`,
      `bind(${args.replace("issueHandler", "handlers.issueHandler")})`,
    ]) {
      const mutated = source.replace(`bind(${args})`, invocation);
      assert.notEqual(mutated, source);
      assert.equal(site(mutated, mode), undefined, invocation);
    }
    for (const replacement of ["", "declare function issueHandler(): void;", "const issueHandler = other;",
      'import { issueHandler } from "./other.ts";', "function issueHandler() {} function issueHandler() {}"]) {
      assert.equal(site(source.replace("function issueHandler() {}", replacement), mode), undefined, replacement);
    }
  }
});

test("binder inputs reject partial, computed, spread, shadowed and swapped members", () => {
  for (const args of [pair, "{}", "{ issue: issueHandler }", "{ ...operations, " + record.slice(1),
    "{ issue: issueHandler, poll: pollHandler, other }", "{ poll: pollHandler, issue: issueHandler }",
    "{ ['issue']: issueHandler, poll: pollHandler }", "{ issue: issueHandler, issue: pollHandler }",
    "{ get issue() { return issueHandler; }, poll: pollHandler }"]) {
    assert.equal(site(binderSource(args)), undefined, args);
  }
  for (const args of [record, "issueHandler", "pollHandler, issueHandler", "issueHandler, ...others"]) {
    assert.equal(site(binderSource(args), "positional"), undefined, args);
  }
});
