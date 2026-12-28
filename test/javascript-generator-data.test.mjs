// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { generatorDataExport, sdkDescriptorOffset, sdkGenerationData } from "../scripts/javascript-generator-data.mjs";
import { privateScriptHelpers } from "../scripts/protobuf-typescript.mjs";
import { MAX_SOURCE_BYTES } from "../scripts/protobuf-lex.mjs";

const entry = "scripts/generate-consent-views.mjs";
const schema = "crates/proto/proto/reallyme/wallet/v1/status.proto";
const target = "crates/store/src/define_state.rs";

function fixture(records = false) {
  const path = records ? "scripts/native/operations_records.mjs" : "scripts/native/status.mjs";
  const parent = records ? "scripts/generate-domain-records.mjs" : "scripts/generate-domain-enums.mjs";
  const access = records
    ? 'schema: "status", fields: [[1, "active", "BOOL", "bool"], [null, "observed", null, "bool"]]'
    : 'variants: [[1, "ACTIVE", "The current state."]], open: true';
  const driver = records
    ? 'export function domainRecords(descriptor) { for (const view of [...data]) emit(descriptor, view); }'
    : 'const groups = new Map([["status", data]]); export function domainEnums(descriptor) { emit(descriptor, groups); }';
  const files = new Map([
    [path, `// Table\nexport default [{name: "Status", nativeName: "State", target: "${target}", ${access}}];`],
    [parent, `import data from "./${path.slice(8)}"; ${driver}`],
    [entry, `import { ${records ? "domainRecords" : "domainEnums"} as build } from "./${parent.slice(8)}"; build(image);`],
    [schema, 'syntax = "proto3"; ' + (records
      ? 'message Status { bool active = 1 [deprecated = false]; }'
      : 'enum Status { STATUS_UNSPECIFIED = 0; STATUS_ACTIVE = 1; }')],
    [target, records ? "pub(crate) struct State { active: bool, observed: bool }" : "pub enum State { Active, }"],
  ]);
  const sources = {
    readText: file => files.get(file),
    trackedFiles: new Set(files.keys()),
    generatorInputs: new Set([entry, parent, path, schema]),
    generated: new Set([target]),
    commands: new Set([entry]),
  };
  const graph = {
    roles: new Map([entry, parent, path].map(p => [p, "tool"])),
    edges: new Map([[entry, new Set([parent])], [parent, new Set([path])]]),
  };
  const check = () => generatorDataExport(sources, graph, path);
  return { path, parent, files, sources, graph, check };
}

function rejectsChanges(data, path, changes) {
  const source = data.files.get(path);
  for (const [before, after] of changes) {
    const changed = source.replace(before, after);
    assert.notEqual(changed, source);
    data.files.set(path, changed);
    assert.equal(data.check(), undefined, after);
  }
  data.files.set(path, source);
}

test("only the private literal table export consumes the generator role", () => {
  for (const records of [false, true]) {
    const { check, path, files, sources } = fixture(records);
    const expected = new Set([files.get(path).indexOf("export")]);
    assert.deepEqual(check(), expected);
    const sites = () => privateScriptHelpers(sources).assertions(path, [])?.independent;
    assert.deepEqual(sites(), expected);
    sources.trackedFiles.add("src/index.mjs");
    files.set("src/index.mjs", `export { default as exposed } from "../${path}";`);
    assert.equal(sites(), undefined);
  }
});

test("private generator inputs need one verified consumer, its driver, schema and reproduced output", () => {
  for (const records of [false, true]) {
    const { check, graph, sources, path, parent } = fixture(records);
    for (const input of [entry, parent, path, schema]) {
      sources.generatorInputs.delete(input);
      assert.equal(check(), undefined);
      sources.generatorInputs.add(input);
    }
    for (const input of [entry, parent, path]) {
      graph.roles.delete(input);
      assert.equal(check(), undefined);
      graph.roles.set(input, "tool");
    }
    graph.edges.set("scripts/other.mjs", new Set([path]));
    assert.equal(check(), undefined);
    graph.edges.delete("scripts/other.mjs");
    graph.edges.get(entry).clear();
    assert.equal(check(), undefined);
    graph.edges.get(entry).add(parent);
    sources.generated.clear();
    assert.equal(check(), undefined);
    sources.generated.add(target);
    sources.trackedFiles.delete(target);
    assert.equal(check(), undefined);
    sources.trackedFiles.add(target);
    assert.ok(check());
  }
});

test("computed or executable projection data cannot claim a private export", () => {
  const data = fixture();
  const original = data.files.get(data.path);
  rejectsChanges(data, data.path, [
    ["export default", "export const views ="],
    ["export default", "export function extra() {} export default"],
    ["name:", 'name: "Other", name:'], ["name:", "get name() { return value; }, name:"],
    ["name:", "__proto__: {}, name:"], ["name:", "...other, name:"], ["name:", '["name"]:'],
    ["true", "run()"], ["true", "1"], ["true", 'true, error: {doc: "text", field: run()}'],
    ['"ACTIVE"', "execute()"], ['"ACTIVE"', "`ACTIVE`"], ['"ACTIVE"', '...["ACTIVE"]'],
    ["1,", "0x1,"], ["1,", "1.0,"], ["1,", "2,"], ["1,", '1, run(),'],
    ["variants:", "unexpected: 1, variants:"], ["variants:", "fields:"],
    ["[[1,", '[[1, "ACTIVE"], [1,'], [target, "crates/store/src/../src/define_state.rs"],
    ["export default", "export default " + "[".repeat(300)],
    ["export default", "export default " + "(".repeat(300) + "1" + ")".repeat(300) + ";"],
  ]);
  data.files.set(data.path, original.replace("];", ", " + original.slice(original.indexOf("[") + 1)));
  assert.equal(data.check(), undefined);
  data.files.set(data.path, " ".repeat(MAX_SOURCE_BYTES + 1) + original);
  assert.equal(data.check(), undefined);
});

test("projection imports must bind exactly once at the reviewed collection site", () => {
  const data = fixture();
  rejectsChanges(data, data.parent, [
    ["import data", "import other"], ["import data", "import data, { other }"],
    ["./native/", "../native/"], ['"status", data', '"another", data'],
    ["new Map", "new Codec"], ["data]]", "data, 2]]"], ["data]]", "encode(data)]]"],
    ["const groups", "export { data }; const groups"], ["const groups", "collect(data); const groups"],
    ["const groups", "const entries"], ["const groups", "export const groups"], ["const groups", "let groups"],
    ["const groups", "class Map {} const groups"],
  ]);
  const record = fixture(true);
  rejectsChanges(record, record.parent, [
    ["...data", "data"], ["...data", "...data.slice()"], ["domainRecords", "other"],
    ["...data", "...data, ...data"],
  ]);
});

test("selected fields and variants need matching schema numbers and top-level generated declarations", () => {
  const data = fixture();
  rejectsChanges(data, schema, [
    ["STATUS_ACTIVE", "STATUS_OTHER"], ["ACTIVE = 1", "ACTIVE = 2"],
    ["ACTIVE = 1", "ACTIVE = 0"], ["ACTIVE = 1", "ACTIVE = 1; STATUS_ACTIVE = 2"],
    ["enum Status", "enum Other"], ["enum Status", "message Nested { enum Status"], ["enum Status", "message Status"],
    ["STATUS_ACTIVE = 1;", "/* STATUS_ACTIVE = 1; */"],
  ]);
  rejectsChanges(data, target, [
    ["enum", "struct"], ["pub enum", "enum"], ["State", "Stateful"],
    ["pub enum", "// pub enum"], ["pub enum", "mod inner { pub enum"], ["Active, }", "Active, } pub enum State {}"],
  ]);
  const record = fixture(true);
  rejectsChanges(record, record.path, [
    ['"active"', '"other"'], ['"observed"', '"active"'], ['null, "bool"', '"BOOL", "bool"'],
    ["fields:", 'scalar: "BOOL", fields:'], ["1,", "null,"],
  ]);
  record.files.set(target, "mod inner { pub struct State; }");
  assert.equal(record.check(), undefined);
});

test("scalar storage needs an exact single wire field at number one", () => {
  const data = fixture(true);
  const source = data.files.get(data.path);
  data.files.set(data.path, source.slice(0, source.indexOf("fields:")) + 'scalar: "BOOL", member: "active"}];');
  data.files.set(target, "pub struct State(bool);");
  assert.ok(data.check());
  rejectsChanges(data, schema, [
    ["active = 1", "active = 2"], ["active", "other"], ["bool active", "bool extra = 2; bool active"],
  ]);
});

test("SDK descriptor readers require the direct stdin binding and the correct top-level sink", () => {
  const input = 'import { readFileSync } from "node:fs";\n';
  const body = 'JSON.parse(readFileSync(0, "utf8"))';
  const did = "for (const file of " + body + ".file) {}";
  const native = "const { file: files } = " + body + ";";
  for (const [target, statement] of [["did", did], ["native", native]]) {
    const text = input + statement;
    assert.equal(sdkDescriptorOffset(text, target), text.indexOf("JSON"));
    assert.equal(sdkDescriptorOffset(text, target === "did" ? "native" : "did"), undefined);
    for (const changed of [
      text.replace("node:fs", "other"), text.replace("0,", "arg,"),
      text.replace("JSON.parse", "JSON.stringify"), text.replace("utf8", "utf16le"),
      text.replace(".file)", ".data)").replace("file:", "data:"), input + "const JSON = globalThis.other; " + statement,
      input + "function parse() {" + statement + "}", text + "\nJSON.parse(payload);",
      text + "\nimport('./other.mjs');", statement,
    ]) assert.equal(sdkDescriptorOffset(changed, target), undefined);
  }
  const sources = { trackedFiles: new Set(), generated: new Set(), readText: assert.fail };
  assert.equal(sdkGenerationData(sources).size, 0);
});
