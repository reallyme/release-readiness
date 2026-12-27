// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { namedOverlayExports } from "../scripts/typescript-overlay.mjs";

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
