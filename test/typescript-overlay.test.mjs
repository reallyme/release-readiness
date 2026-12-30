// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { verifiedIndices } from "../scripts/mixed-projections.mjs";
import assert from "node:assert/strict";
import { internalCalls } from "../scripts/sdk-compiler-calls.mjs";
import test from "node:test";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import { reject, tokenize } from "../scripts/protobuf-lex.mjs";
import { parseTool } from "../scripts/typescript-compiler.mjs";
import { operations } from "../scripts/preview-bindings.mjs";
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

test("generated SDK modules inside src require exact declarations and unique unrenamed forwarding", () => {
  const schema = 'export interface Entry { id: number }';
  const caller = 'export type { Entry } from "./facade.js";';
  function verify(body, source = caller, tracked = true, extra = []) {
    const files = new Map([[root, source], [facade, body], ...extra]);
    return namedOverlayExports(files, new Set(tracked ? [facade] : []))?.get(root);
  }
  assert.deepEqual(verify(schema), new Set([0]));
  assert.deepEqual(verify("export const Entry = 1;", entry), new Set([0]));
  assert.equal(verify(schema, caller, false), undefined);
  assert.equal(verify(schema, entry), undefined);
  assert.equal(verify(schema, caller + caller), undefined);
  assert.equal(verify(schema, caller.replace("Entry", "Entry as Copy")), undefined);
  assert.equal(verify(schema, caller + "export const Entry = 1;"), undefined);
  assert.equal(verify(schema + schema), undefined);
  assert.equal(verify("export declare const Entry: number;", entry), undefined);
  assert.equal(verify(schema, caller, true, [["gen/typescript/facade.ts", schema]]), undefined);
  assert.equal(verify(forward, entry, true, [[generated, "export const Entry = 1;"]]), undefined);
});

test("mixed named lists link only residual declarations with complete proof for every generated name", () => {
  const model = "export interface Info { x: boolean }";
  const source = 'export { Entry, type Info } from "./facade.js";';
  const host = 'export const Entry = 1; export type { Info } from "./core.js";';
  function inspect(body, caller = source, known = true, other = []) {
    const files = new Map([[root, caller], [facade, body], [generated, model], ...other]);
    const links = new Map();
    const found = namedOverlayExports(files, new Set(known ? [generated] : []), links);
    assert.equal(found?.get(root), undefined, "an incomplete generated set must never approve the list");
    return links.get(root + ":0");
  }
  assert.deepEqual(inspect(host), [facade + ":0"]);
  assert.equal(inspect(host, source, false), undefined);
  assert.equal(inspect(host, source.replace("type Info", "Info")), undefined);
  assert.equal(inspect(host, source.replace("type Info", "type Absent")), undefined);
  assert.equal(inspect(host, source.replace("type Info", "type Info as Other")), undefined);
  assert.equal(inspect(host.replace("const Entry", "const Other")), undefined);
  assert.equal(inspect(host, source + "export const Info = 1;"), undefined);
  assert.equal(inspect(host + 'export * from "./core.js";'), undefined);
  assert.equal(inspect(host, source, true, [[local, model]]), undefined);
});

test("each preview adapter binds its declared handlers without aliases or substitutions", () => {
  for (const [caller, file, name, contract] of operations) {
    const specifier = "./generated/" + file;
    const members = contract.fields.map(([key]) => key).join(", ");
    const handlers = contract.fields.map(([, handler]) => "function " + handler + "() {}").join("\n");
    const args = contract.mode === "record"
      ? "{" + contract.fields.map(([key, handler]) => key + ": " + handler).join(", ") + "}"
      : contract.fields.map(([, handler]) => handler).join(", ");
    const source = [
      'import { ' + name + ' } from "' + specifier + '";', handlers,
      "const { " + members + " } = " + name + "(" + args + ");", "export { " + members + " };",
    ].join("\n");
    const inspect = text => boundExport(parseTool(text, 128, true), specifier, name, contract);
    assert.equal(inspect(source), source.indexOf("export {"), caller);
    for (const change of [
      source.replace("import {", "import type {"),
      source.replace(specifier, "./manual.ts"),
      source.replace("(" + args + ");", "(replacement);"),
      source.replace("export {", "export type {"),
      source + "\nregister(" + contract.fields[0][1] + ");",
    ]) assert.equal(inspect(change), undefined, caller);
  }
});

function helperSites({
  caller = 'import { parseRow } from "./facade.js"; export function run() { return parseRow(); }',
  helper = 'export function parseRow() { return 1; }',
  extras = [],
  reviewedBuild = false,
  roots = new Set([root]),
} = {}) {
  const files = new Map([[root, caller], [facade, helper], ...extras]);
  let result;
  namedOverlayExports(files, new Set(), undefined, program => { result = internalCalls(program, roots, new Set(), reviewedBuild); });
  return result?.get(facade);
}

test("private function proof requires a concrete package call and a closed binding", () => {
  const expected = new Map([[0, "parseRow"]]);
  assert.deepEqual(helperSites(), expected);
  assert.deepEqual(helperSites({ helper: "export async function parseRow() { return 1; }" }), expected);
  assert.deepEqual(helperSites({ caller: 'import { parseRow } from "./facade.js"; ' +
    'export async function run() { const fs: string = "node:fs/promises"; const mod = await import(fs); return parseRow(); }' }), expected);
  const original = 'import { parseRow } from "./facade.js"; export const value = parseRow();';
  for (const suffix of [
    'export { parseRow };',
    'export { parseRow as publicRow };',
    'export { parseRow as row } from "./facade.js";',
    'export * as rows from "./facade.js";',
    'export * from "./facade.js";',
    'export const result = { parseRow };',
    'export const result = { reader: parseRow };',
    'export const result = () => parseRow;',
    'export type Reader = typeof parseRow;',
    'export type Reader = typeof import("./facade.js");',
    'export const method = parseRow.bind(null);',
    'export const handlers = [parseRow];',
    'parseRow.call(null);',
    'import * as rows from "./facade.js"; export const entries = rows;',
    'import * as rows from "@reallyme/other"; export const entries = rows;',
    'import { hidden } from "./unresolved.js";',
    'export { hidden } from "./missing.js";',
    'export namespace Actions { export const invoke = parseRow; }',
    'const fs = "node:fs/promises"; function load() { return import(fs); }',
    'const fs = "node:fs/promises"; import(fs, {});',
    'export async function load(module: string) { return import(module); }',
    'const fs: string = "./facade.js"; import(fs);',
    'let fs: string = "node:fs/promises"; import(fs);',
    'const fs: string = "node:fs/promises"; function load(fs: string) { return import(fs); }',
    'const entry = require("./facade.js");',
    'eval("parseRow");',
  ]) {
    assert.equal(helperSites({ caller: original + suffix }), undefined, suffix);
  }
  for (const mutation of [
    { caller: 'import { parseRow } from "./facade.js";' },
    { caller: 'import type { parseRow } from "./facade.js"; export const result = parseRow();' },
    { caller: 'import { parseRow as call } from "./facade.js"; export const value = call();' },
    { caller: 'export const value = 1;', extras: [["packages/ts/src/unreachable.ts", original]] },
    { roots: new Set([root, facade]) },
    { roots: new Set([root, "missing.ts"]) },
    { helper: "export declare function parseRow(): number;" },
    { helper: "export default function parseRow() { return 1; }" },
    { helper: "export function parseRow(): number; export function parseRow() {return 1;}" },
    { helper: "export function parseRow() {return 1;} export const action = parseRow;" },
  ]) assert.equal(helperSites(mutation), undefined, JSON.stringify(mutation));
});

test("only the pinned loader may dynamically import the external codec", () => {
  const loader = "packages/ts/src/loadCodec.ts";
  const init = 'const codecModule = await import("@reallyme/codec/wasm/reallyme_codec_wasm.js");';
  function inspect(source, file = loader, reviewedBuild = true) {
    return helperSites({ reviewedBuild, extras: [[file, "async function initialize() {" + source + "}"]] });
  }
  assert.deepEqual(inspect(init), new Map([[0, "parseRow"]]));
  assert.equal(inspect(init, loader, false), undefined);
  assert.equal(inspect(init, "packages/ts/src/other.ts"), undefined);
  for (const source of [
    init.replace("const", "let"),
    init.replace("codecModule", "other"),
    init.replace("@reallyme", "other"),
    init.replaceAll('"', "`"),
    init.replace("await ", ""),
    init.replace(");", ", {});"),
    init.replace("import(", "import(name + "),
    init + 'const rows = await import("./facade.js");',
  ]) assert.equal(inspect(source), undefined, source);
});

test("local calls neither disqualify a private helper nor establish an external consumer", () => {
  const helper = "export function parseRow() { return 1; }\nfunction validate() { return parseRow(); }";
  const entry = 'import { parseRow } from "./facade.js";';
  const caller = entry + " export function run() { return parseRow(); }";
  const expected = new Map([[0, "parseRow"]]);
  assert.deepEqual(helperSites({ helper, caller }), expected);
  assert.deepEqual(helperSites({ helper: helper + "\nconst example = parseRow();", caller }), expected);
  for (const source of [
    entry,
    'import "./facade.js";',
    entry + " export function run(parseRow: () => number) { return parseRow(); }",
    'import type { parseRow } from "./facade.js"; export const result = parseRow();',
    'import { parseRow as read } from "./facade.js"; export const result = read();',
    caller + " export { parseRow };",
    caller + " export const copy = { parseRow };",
  ]) assert.equal(helperSites({ helper, caller: source }), undefined, source);
  for (const suffix of [
    "export const saved = parseRow;", "const another = { parseRow };",
    "register(parseRow);", "parseRow?.();", "parseRow.call(null);",
    "export function select() { return parseRow; }", "export type Callback = typeof parseRow;",
  ]) assert.equal(helperSites({ helper: helper + "\n" + suffix, caller }), undefined, suffix);
  assert.equal(helperSites({
    helper, caller: 'import "./facade.js";',
    extras: [["packages/ts/src/unreachable.ts", caller]],
  }), undefined);
});

test("a value forwarded through a type-only edge cannot prove a direct package call", () => {
  const body = 'import { parseRow } from "./relay.js"; export const result = parseRow();';
  for (const relay of [
    'export type { parseRow } from "./facade.js";',
    'export { parseRow } from "./facade.js";',
    'import { parseRow } from "./facade.js"; export { parseRow };',
  ]) {
    assert.equal(helperSites({
      caller: 'import "./facade.js"; ' + body,
      extras: [["packages/ts/src/relay.ts", relay]],
    }), undefined, relay);
  }
});

function mixedOverlay({ prefix = "// Δ🌍\n", body = "export interface Entry { field: string }",
  suffix = "\nexport interface Other {}", source = 'export type { Entry } from "./facade.js";',
  stale = false, proof = true, extra = [] } = {}) {
  const text = prefix + body + suffix;
  const size = Buffer.byteLength(body);
  const digest = value => createHash("sha256").update(value).digest("hex");
  const receipt = [facade, digest(text), digest(body), Buffer.byteLength(prefix), size,
    [[0, size, 0, "Entry", digest(body)]]];
  const files = new Map([[root, source], [facade, stale ? text + "\n" : text], ...extra]);
  const projected = new Map([[facade, (host, tokens, span) => verifiedIndices(host, tokens, receipt, span)]]);
  return namedOverlayExports(files, new Set(), undefined, undefined, proof ? projected : undefined)?.get(root);
}

test("direct type forwards require the whole declaration inside the mixed receipt", () => {
  assert.deepEqual(mixedOverlay(), new Set([0]));
  assert.deepEqual(mixedOverlay({ source: '// Δ\nexport { type Entry } from "./facade.js";',
    body: "export type Entry = Readonly<{ value: string }>;" }), new Set([5]));
  for (const change of [
    { proof: false }, { stale: true }, { suffix: "\nexport interface Entry { extra: number }" },
    { suffix: "\nexport const Entry = 3;" }, { suffix: "\nexport * from './other.js';" },
    { body: "export type Entry = { field: string }", suffix: " & { extra: boolean };" },
    { extra: [["gen/typescript/facade.ts", "export type Entry = string;"]] },
    { source: 'export type { Entry } from "./facade.js"; export type Entry = string;' },
    { source: 'export type { Entry } from "./facade.js"; export type { Entry } from "./facade.js";' },
    { source: 'export type * from "./facade.js";' },
    ...["{ Entry }", "type { Entry as Alias }", "type { Other }", "type { Entry, Other }",
      "type { Entry, Entry }", "type { Entry, Missing }"].map(list => ({ source: "export " + list + ' from "./facade.js";' })),
  ]) assert.equal(mixedOverlay(change), undefined, JSON.stringify(change));
});
