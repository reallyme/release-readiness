// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import { reject, tokenize } from "../scripts/protobuf-lex.mjs";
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

const local = "packages/ts/src/core.ts";
const hostSource = "// 👋\r\nexport interface Info {}\nexport const Entry = 1;";
const list = 'export { Entry, type Info } from "./core.js";';

function exportLinks(source = list, model = hostSource, extra = []) {
  const links = new Map();
  const files = new Map([[root, source], [local, model], ...extra]);
  const generatedSites = namedOverlayExports(files, new Set(), links);
  assert.equal(generatedSites?.get(root), undefined, "a link cannot authorize a handwritten declaration");
  return links;
}

test("group direct exports only for a unique concrete declaration of every unchanged name", () => {
  assert.deepEqual(exportLinks(), new Map([[root + ":0",
    [local + ":" + hostSource.indexOf("export const"), local + ":" + hostSource.indexOf("export interface")]]]));
  for (const [source, model] of [
    [list.replace("type Info", "Info")], [list.replace("type Info", "type Missing")],
    [list.replace("Entry,", "Entry as Copy,")], [list.replace("Entry,", "Entry as Entry,")],
    [list.replace("Entry,", "Entry, Entry,")], [list + list],
    [list, hostSource + "\nexport interface Info {}"],
    [list, hostSource + "\nexport class Entry {}"],
    [list, hostSource + '\nexport * from "./extra.js";'],
    [list + "\nexport const Entry = 2;"],
    [list, hostSource.replace("const Entry", "const Other = 2, Entry")],
    [list, hostSource.replace("export const", "export declare const")],
    [list, hostSource.replace("export interface", "export default interface")],
    [list, hostSource.replace("export const", "const") + "\nexport { Entry };"],
    ['export * from "./core.js";'], [list + '\nexport * from "./other.js";'],
    [list.replace("./core.js", "core")], [list + " const broken ="],
  ]) assert.equal(exportLinks(source, model).size, 0, source);
  assert.equal(exportLinks(list, hostSource, [[generated, hostSource]]).size, 0);
  const links = exportLinks(entry, hostSource, [[facade, forward]]);
  assert.equal(links.has(root + ":0"), false, "no transitive credit for a barrel");
  assert.equal(links.has(facade + ":0"), true);
  const approved = new Map();
  const sites = namedOverlayExports(new Map([[root, list], [generated, hostSource]]), new Set([generated]), approved);
  assert.deepEqual(sites.get(root), new Set([0]));
  assert.equal(approved.size, 0);
});

function reportExports(collector, scan, file, source, lines, failures = []) {
  for (const token of tokenize(source, "ts", assert.fail)) {
    if (token.value !== "export" || !lines.includes(token.line)) continue;
    const finding = reject(message => failures.push(message), file, token.line, "handwritten public API", collector);
    scan.record(finding, token.offset);
  }
}

test("grouping changes only the summary and preserves every failure in either scan order", () => {
  const links = exportLinks(list, hostSource, [[facade, forward]]);
  for (const hostFirst of [false, true]) {
    const collector = createDiagnosticCollector();
    const scan = collector.exportScan(links);
    const failures = [];
    const inputs = [[root, list, [1]], [facade, forward, [1]], [local, hostSource, [2, 3]]];
    if (hostFirst) inputs.unshift(inputs.pop());
    for (const args of inputs) reportExports(collector, scan, ...args, failures);
    const before = collector.toJsonReport();
    const sarif = collector.toSarifReport();
    assert.equal(before.rootCauses.length, 3);
    scan.finish();
    const { rootCauses, summary, diagnostics } = collector.toJsonReport();
    assert.deepEqual(diagnostics, before.diagnostics);
    assert.deepEqual(collector.toSarifReport(), sarif);
    assert.equal(sarif.runs[0].results.length, 4);
    assert.equal(failures.length, 4);
    assert.equal(collector.hasErrors(), true);
    assert.deepEqual(summary, { ...before.summary, total: 4, errors: 4, rootCauses: 1 });
    assert.deepEqual(rootCauses, collector.grouped());
    const [group] = rootCauses;
    const info = { file: local, line: 2 };
    const value = { file: local, line: 3 };
    assert.equal(group.relatedFindings, 4);
    assert.equal(group.authoritativeSource, null);
    assert.deepEqual(group.locations, [info, value, { file: root, line: 1 }, { file: facade, line: 1 }]);
    assert.deepEqual(group.reexports, [
      { file: root, line: 1, declarations: [value, info] },
      { file: facade, line: 1, declarations: [value] },
    ]);
    assert.ok(collector.formatHuman().includes("message: " + local + ":2 handwritten public API"));
    assert.match(collector.formatHuman(), /2 direct re-export/);
  }
});

test("partial findings, different scans, incorrect offsets and unrelated rules cannot supply a host", () => {
  for (const mode of ["missing", "prior", "wrong", "other", "unverified", "foreign", "warning"]) {
    const collector = createDiagnosticCollector();
    const links = exportLinks();
    if (mode === "prior") reportExports(collector, collector.exportScan(links), local, hostSource, [2]);
    const scan = collector.exportScan(links);
    reportExports(collector, scan, root, list, [1]);
    reportExports(collector, scan, local, hostSource, [3]);
    if (mode !== "missing" && mode !== "prior") {
      const sink = mode === "foreign" ? createDiagnosticCollector() : collector;
      const item = sink.add({
        rule: mode === "other" ? "CONTRACT-003" : "CONTRACT-002", file: local, line: 2,
        message: local + ":2 handwritten public API",
        classification: mode === "unverified" ? "insufficient-verification-evidence" : "policy-violation",
        severity: mode === "warning" ? "warning" : "error",
      });
      scan.record(item, hostSource.indexOf("export interface") + Number(mode === "wrong"));
    }
    scan.finish();
    assert.equal(collector.grouped().some(group => group.reexports), false, mode);
    assert.ok(collector.grouped().some(group => group.locations[0].file === root));
  }
});

test("ambiguous same-line diagnostics stay independent of the source group", () => {
  const source = 'export { Entry } from "./core.js"; export const unrelated = 2;';
  const collector = createDiagnosticCollector();
  const scan = collector.exportScan(exportLinks(source));
  reportExports(collector, scan, root, source, [1]);
  reportExports(collector, scan, local, hostSource, [3]);
  scan.finish();
  assert.equal(collector.grouped().length, 2);
});
