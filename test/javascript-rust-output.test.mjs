// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import { analyzeProtobufBindings } from "../scripts/protobuf-source.mjs";

const script = "scripts/project.mjs";
const utility = "scripts/format.mjs";
const format = `import { spawnSync } from "node:child_process";
function format(lines) {
  const result = spawnSync("rustfmt", ["--edition", "2021", "--emit", "stdout"],
    {input: lines.join("\\n"), encoding: "utf8"});
  if (result.status !== 0) throw new TypeError("invalid source");
  return result.stdout;
}`;

function quotes(body, { helper, approved = [script] } = {}) {
  const files = new Map([["schema.proto", "message Options {}"],
    [script, "if (import.meta.main) process.exitCode = 0;\n" + body]]);
  if (helper) files.set(utility, helper);
  const collector = createDiagnosticCollector();
  analyzeProtobufBindings({ trackedFiles: new Set(files.keys()), readText: key => files.get(key),
    collector, fail: () => {} }, new Set(), { generatorInputs: new Set(approved) });
  const issues = collector.all().filter(d => d.rule === "CONTRACT-003" && d.file === script);
  assert.ok(issues.every(d => d.severity === "error"));
  return issues.map(d => d.rootCause);
}

const arms = `function files(rows) {
  const code = ["fn from(label: &str) -> Result<Action, ()> { match label {"];
  for (const {label, variant} of rows) {
    const tag = JSON.stringify(label);
    code.push(tag + " => Ok(Action::" + variant + "),");
  }
  return new Map([["parse.rs", format([...code, "_ => Err(()), }}"])]]);
}`;

test("Rust match labels require a checked formatter and exclusive source consumers", () => {
  const source = format + "\n" + arms;
  assert.deepEqual(quotes(source), []);
  assert.deepEqual(quotes(source, { approved: [] }), ["handwritten-wire-codec"]);
  assert.deepEqual(quotes(source + "\nJSON.stringify(payload);"), ["handwritten-wire-codec"]);
  for (const invalid of [
    source.replace("node:child_process", "./exec.mjs"), source.replace("rustfmt", "echo"),
    source.replace('"--emit"', '"--config"'), source.replace('encoding: "utf8"', 'encoding: "utf8", ...options'),
    source.replace("input: lines", "input: other"), source.replace("result.status !== 0", "result.status === 0"),
    source.replace("result.status", "other.status"), source.replace("result.stdout", "lines"),
    source.replace('new TypeError("invalid source")', 'send(result)'), source.replace("return result", "save(result); return result"),
    source.replace("function files", "format = send; function files"), source.replace("format([...code", "send([...code"),
    source.replace("function files(rows)", "function files(rows, format)"), source.replace("parse.rs", "body.json"),
    source.replace("const code", "const Map = Remote; const code"), source.replace("const code", "let code"),
    source.replace("code.push", "send(tag); code.push"), source.replace("code.push", "send(code); code.push"),
    source.replace("code.push", "const data = {code}; code.push"), source.replace("code.push", "code[0] = tag; code.push"),
    source.replace("code.push", "code.push = send; code.push"), source.replace("code.push", "send"),
    source.replace("code.push(tag", "code.push('// ' + tag"), source.replace("code.push(tag", "code.push('r#' + tag"),
    source.replace(" => Ok(Action::", " => "), source.replace("new Map([", "new Map(other, ["),
    source.replace(/function files\(rows\) \{\s*const code = (.*);/u, "export const code = $1;\nfunction files(rows) {"),
  ]) assert.equal(quotes(invalid).length, 1, invalid);
});

test("the named formatter must resolve to the same approved input and exported function", () => {
  const helper = format.replace("function format", "export function render")
    .replace("result.status !== 0", "result.status !== 0 || !result.stdout").replace('encoding: "utf8"', 'encoding: "utf8", timeout: 3000');
  const source = 'import {render as format} from "./format.mjs";\n' + arms;
  const approved = [script, utility];
  assert.deepEqual(quotes(source, { helper, approved }), []);
  assert.equal(quotes(source, { helper }).length, 1);
  assert.equal(quotes(source, { approved }).length, 1);
  for (const invalid of [
    helper.replace("export function", "function"), helper.replace("render", "other"),
    helper.replace("!result.stdout", "!other.stdout"), helper.replace("spawnSync(", "send("),
    helper + "\nrender = send;", helper + "\ninvalid(",
  ]) assert.equal(quotes(source, { helper: invalid, approved }).length, 1);
});

const grouped = `function emit(rows) {
  const modules = new Map();
  for (const {file, label, mode, owned} of rows) {
    const code = modules.get(file) ?? [];
    const value = JSON.stringify(mode) + ".to_owned()";
    const include = owned ? "Some(" + value + ")" : "flags." + mode + ".then(|| " + value + ")";
    code.push("name: " + JSON.stringify(label) + (owned ? ".to_owned()" : "") + ",");
    code.push("mode: " + include + ", kind: opts.kind.take(), }) }");
    modules.set(file, code);
  }
  return [...modules].map(([key, lines]) => [key + ".rs", format(lines)]);
}`;

test("grouped Rust fields require the same table, key, buffer and returned formatter result", () => {
  const source = format + "\n" + grouped;
  assert.deepEqual(quotes(source), []);
  for (const invalid of [
    source.replace("modules.get", "other.get"), source.replace("modules.set", "other.set"),
    source.replace("modules.set(file", "modules.set(other"), source.replace("modules.get(file)", "modules.get(file, data)"),
    source.replace("modules.set", "send(modules); modules.set"), source.replace("modules.set", "send(code); modules.set"),
    source.replace("[...modules]", "[...other]"), source.replace("format(lines)", "format(records)"),
    source.replace("key +", "other +"), source.replace('".rs"', '".json"'),
    source.replace("new Map()", "new Map(entries)"), source.replace("format(lines)]", "send(lines)]"),
  ]) assert.equal(quotes(invalid).length, 2, invalid);
  for (const invalid of [
    source.replace("const include", "emitWire(value); const include"),
    source.replace("modules.set", "emitWire(include); modules.set"),
    source.replace("Some(", "send("), source.replace("flags.", "body: "),
    source.replace('".to_owned()" : ""', '"raw" : ""'),
  ]) assert.equal(quotes(invalid).length, 1, invalid);
});

test("a projected slice must flow through one join and a private line builder", () => {
  const source = format + '\n' + [
    'function make(rows) {',
    '  const arms = [];',
    '  const fields = rows.map(key => { return JSON.stringify(labels.get(key)); });',
    '  arms.push(`"${kind}" => Some(&[${fields.join(", ")}]),`);',
    '  return ["match kind {", ...arms, "_ => None, }"];',
    '}',
    'function files(rows) { return new Map([["map.rs", format([...make(rows)])]]); }',
  ].join("\n");
  assert.deepEqual(quotes(source), []);
  for (const invalid of [
    source.replace("arms.push", "send(fields); arms.push"), source.replace("arms.push", "send(arms); arms.push"),
    source.replace("Some(&[", "send(["), source.replace("function make", "export function make"),
    source + "\nsend(make);", source.replace("...make(rows)", "...external(rows)"),
  ]) assert.equal(quotes(invalid).length, 1, invalid);
});
