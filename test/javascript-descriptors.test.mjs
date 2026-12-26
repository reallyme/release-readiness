// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { generatorCommand } from "../scripts/javascript-descriptors.mjs";
import { toolEvidence } from "../scripts/javascript-evidence.mjs";
import { tokenize } from "../scripts/protobuf-lex.mjs";

const driver = "scripts/generate.mjs";
const proto = "crates/proto/src/model.proto";
const output = "crates/proto/src/model.rs";

function fixture(source, other = new Map()) {
  const files = new Map([[driver, source], [proto, 'syntax = "proto3"; message Entry {}'], [output, "pub struct Entry;"], ...other]);
  const inputs = new Set([driver, proto]);
  const generated = new Set([output]);
  const sources = { trackedFiles: new Set(files.keys()), generatorInputs: inputs, generated, readText: f => files.get(f) };
  const roles = new Map([[driver, "tool"]]);
  function scan(text = source) {
    files.set(driver, text);
    const tokens = tokenize(text, "mjs", assert.fail);
    const proof = toolEvidence(sources, roles, new Map([[driver, new Set()]]))(driver, tokens);
    return tokens.filter(t => t.value === "JSON" && proof?.sites.has(t.offset)).map(t => t.offset);
  }
  return { scan, inputs, generated, sources, roles };
}

function rejects(source, changes, scan) {
  for (const [before, after] of changes) {
    const changed = source.replace(before, after);
    assert.notEqual(changed, source);
    assert.deepEqual(scan(changed), [], changed);
  }
}

const buf = 'import { execFileSync } from "node:child_process";\n';
const command = 'execFileSync("buf", ["build", "--as-file-descriptor-set", "-o", "-#format=json"], { encoding: "utf8" })';

test("descriptor reads require authenticated generator input, a schema and the bound Buf process", () => {
  const source = buf + "const bytes = " + command + ";\nconst descriptor = JSON.parse(bytes);";
  const { scan, inputs, generated, roles } = fixture(source);
  assert.deepEqual(scan(), [source.indexOf("JSON")]);
  assert.deepEqual(scan(source + "JSON.parse(payload);"), [source.indexOf("JSON")]);
  rejects(source, [
    ["node:child_process", "./process.mjs"], ['"buf"', '"other"'], ['"build"', '"convert"'],
    ["-#format=json", "-#format=binpb"], ["--as-file-descriptor-set", "--exclude-imports"],
    ["const bytes", "let bytes"], ["JSON.parse(bytes)", "JSON.parse(bytes, reviver)"],
    ["encoding:", "shell: true, encoding:"], ["encoding:", "...options, encoding:"],
    ["const descriptor", "send(bytes); const descriptor"], ["const descriptor", "const JSON = other; const descriptor"],
    ["const descriptor", "globalThis.JSON = other; const descriptor"],
  ], scan);
  inputs.delete(driver);
  assert.deepEqual(scan(), []);
  inputs.add(driver);
  inputs.delete(proto);
  assert.deepEqual(scan(), []);
  inputs.add(proto);
  generated.clear();
  assert.deepEqual(scan(), []);
  generated.add(output);
  roles.clear();
  assert.deepEqual(scan(), []);
});

test("inline module configuration is confined to the --config position", () => {
  const source = buf + [
    'const config = {version: "v2", modules: [{path: "crates/proto/native"}]};',
    'const image = JSON.parse(execFileSync("buf", ["build", ".", "--config", JSON.stringify(config),',
    '"--as-file-descriptor-set", "-o", "-#format=json"], { encoding: "utf8" }));',
  ].join("\n");
  const { scan } = fixture(source);
  assert.deepEqual(scan(), [source.indexOf("JSON"), source.lastIndexOf("JSON")]);
  rejects(source, [
    ["--config", "--path"], ["JSON.stringify(config)", "JSON.stringify(config, replacer)"],
    ["modules:", "extra: true, modules:"], ['"crates/proto/native"', "request.path"],
    ["const image", "config.modules = other; const image"], ["const image", "expose(config); const image"],
    ["const config", "let config"], ["const image", "const JSON = other; const image"],
  ], scan);
});

test("spread arguments cannot inject non-descriptor flags or alternate process options", () => {
  const source = buf + [
    'const args = ["build", "--as-file-descriptor-set", "-o"];',
    'const options = { cwd: root };',
    'const image = JSON.parse(execFileSync("buf", [...args, "-#format=json"], { ...options, encoding: "utf8" }));',
  ].join("\n");
  const { scan } = fixture(source);
  assert.equal(scan().length, 1);
  rejects(source, [
    ["const image", "args.push(flag); const image"], ["const image", "options.shell = true; const image"],
    ['"build"', "...external"], ["cwd: root", "cwd: root, ...overrides"],
  ], scan);
});

test("a file input must match the independently regenerated descriptor and checked digest", () => {
  const file = "crates/proto/contract.descriptor.json";
  const body = '{"file":[{"name":"model.proto"}]}';
  const hash = createHash("sha256").update(body).digest("hex");
  const source = [
    'import {readFileSync} from "node:fs"; import {createHash} from "node:crypto";',
    'const digest = "' + hash + '";',
    'const bytes = readFileSync(input);',
    'if (bytes.length > 16_384 || createHash("sha256").update(bytes).digest("hex") !== digest)',
    '  throw new TypeError("Wrong image");',
    'const { file } = JSON.parse(bytes.toString("utf8"));',
  ].join("\n");
  const { generated, scan } = fixture(source, [[file, body]]);
  assert.deepEqual(scan(), []);
  generated.add(file);
  assert.equal(scan().length, 1);
  rejects(source, [
    [hash, "0".repeat(64)], ["node:crypto", "./unsafe.mjs"], ["!== digest", "=== digest"],
    ["throw new", "void new"], ["const { file }", "bytes.fill(0); const { file }"],
    ["readFileSync(input)", "fetchBody(input)"],
  ], scan);
});

test("stdin must be a verified descriptor pipe from a declared shell driver", () => {
  const source = 'import {readFileSync} from "node:fs"; const data = JSON.parse(readFileSync(0, "utf8")); data.file.find(lookup);';
  const shell = "scripts/build.sh";
  const pipeline = [
    "set -euo pipefail",
    'buf build --as-file-descriptor-set --exclude-source-info --path ' + proto +
      ' --output \'-#format=json\' | node "${repository_root}/' + driver + '" > ' + output,
  ].join("\n");
  const { sources, inputs, scan } = fixture(source, [[shell, pipeline]]);
  assert.deepEqual(scan(), []);
  inputs.add(shell);
  assert.equal(generatorCommand(sources, driver, true), true);
  assert.equal(scan().length, 1);
  for (const changed of [pipeline.replace("pipefail", "other"), pipeline.replace("buf build", "cat"),
    pipeline.replace(proto, "other.proto"), pipeline.replace(output, "other.rs"), pipeline.replace("| node", "| sed x | node"),
    pipeline + "\nnode " + driver + " < user.input", "cat <<'EXAMPLE'\n" + pipeline + "\nEXAMPLE"]) {
    assert.equal(generatorCommand({ ...sources, readText: () => changed }, driver, true), false);
  }
  assert.deepEqual(scan(source.replace('0, "utf8"', 'request, "utf8"')), []);
});

test("source templates need a reproduced destination, ordered literal bytes and inert interpolation", () => {
  const file = "scripts/conformance/oidf_suite_json.py";
  const prefix = "def read(data):\n    # " + "bounded ".repeat(32) + "\n    return ";
  const suffix = "(data)\n";
  const source = "function suiteProjection() { return `" + prefix + "${reader}" + suffix + "`; }";
  const body = prefix + "typed_reader" + suffix;
  function observed(code, outputBody = body) {
    const { sources, generated, roles } = fixture(code, [[file, outputBody]]);
    generated.add(file);
    const proof = toolEvidence(sources, roles, new Map([[driver, new Set()]]))(driver, tokenize(code, "mjs", assert.fail));
    return proof?.sites.has(code.indexOf("`")) ?? false;
  }
  assert.equal(observed(source), true);
  assert.equal(observed(source, suffix + prefix), false);
  assert.equal(observed(source, body.replace("read(data)", "read(request)")), false);
  for (const expression of ["JSON.stringify(payload)", "read(request)", "input.toJSON()", "a ? b : c"]) {
    assert.equal(observed(source.replace("${reader}", "${" + expression + "}")), false);
  }
  assert.equal(observed(source.replace("suiteProjection", "unrelated")), false);
  assert.equal(observed(source.replace("return `", "return send`")), false);
});

test("native inventories require a verified destination, canonical contents and a tracked source", () => {
  const inventory = "scripts/native/transport.native-api.json";
  const item = { source: "src/lib.rs", declaration: "pub struct Item;", probe: "fn probe(value: crate::Item) {}", guard: "" };
  const data = JSON.stringify({ version: 1, schema: proto, root: "src/lib.rs", items: [item] });
  const source = [
    'import {resolve} from "node:path";',
    'const outputs = new Map();',
    'function transportParser() {',
    '  const inventory = {version: 1, schema: "crates/proto/src/model.proto", root: "src/lib.rs", items: [item]};',
    '  outputs.set(resolve(root, "' + inventory + '"), JSON.stringify(inventory, null, 2) + "\\n");',
    '}',
  ].join("\n");
  const { scan, generated, sources } = fixture(source, [[inventory, data], ["src/lib.rs", "pub struct Item;"]]);
  assert.deepEqual(scan(), []);
  generated.add(inventory);
  assert.equal(scan().length, 1);
  rejects(source, [
    ["node:path", "./path.mjs"], ["outputs.set", "send"], ["inventory, null", "inventory, replacer"],
    [inventory, "scripts/native/missing.native-api.json"], ["version: 1", "version: 2"], ["root: ", "other: "],
    ["new Map()", "sink"], ["new Map()", "new AlternateMap()"], ["items: [item]", "items: data"],
    ["outputs.set", "rewrite(inventory); outputs.set"], ["model.proto", "untracked.proto"],
  ], scan);
  sources.trackedFiles.delete("src/lib.rs");
  assert.deepEqual(scan(), []);
  const duplicate = data.replace('"version":1', '"version":2,"version":1');
  const malformed = fixture(source, [[inventory, duplicate], ["src/lib.rs", "pub struct Item;"]]);
  malformed.generated.add(inventory);
  assert.deepEqual(malformed.scan(), []);
});
