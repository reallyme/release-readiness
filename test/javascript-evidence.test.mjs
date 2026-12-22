// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import { analyzeProtobufBindings, assertProtobufSources } from "../scripts/protobuf-source.mjs";
import { generateProvenanceManifest, verifyProvenanceManifest } from "../scripts/provenance.mjs";
import { provisionGenerator } from "./generator-fixtures.mjs";

const script = "scripts/verify.mjs";
const schema = ["schema.proto", "message Entry {}"];
const main = "if (import.meta.main) process.exitCode = 0;\n";
const codec = /handwritten JSON/u;

function inspect(files, proof, projection = false) {
  const failures = [];
  const inputs = {
    trackedFiles: new Set(files.keys()), readText: name => files.get(name),
    fail: message => failures.push(message),
  };
  if (projection) analyzeProtobufBindings(inputs, new Set(), { generatorInputs: new Set([script]) });
  else assertProtobufSources({ ...inputs, provenanceEvidence: proof });
  return failures;
}

test("counted ranges must reach the built-in RegExp exclusively", () => {
  const scan = (source, others = []) => inspect(new Map([schema, [script, main + source], ...others]));
  const wrapper = [
    'const check = (key, range) => new RegExp(`^${key} = "(${range})"$`, "mu");',
    'check("digest", "[0-9a-f]{64}");',
  ].join("\n");
  assert.deepEqual(scan(wrapper), []);
  assert.deepEqual(scan('new RegExp("[0-9]{12}");'), []);
  for (const invalid of [
    wrapper.replace("new RegExp", "send"),
    wrapper.replace("new RegExp", "new transport.RegExp"),
    wrapper.replace("const check", "let check"),
    wrapper.replace("new RegExp", "send({range}) || new RegExp"),
    wrapper.replace("new RegExp", "send(range) || new RegExp"),
    wrapper.replace("check(\"digest\"", "check(...args"),
    wrapper.replace("[0-9a-f]{64}", "[0,1]"),
    wrapper + ' send("[0-9a-f]{64}");',
    wrapper + " JSON.parse(payload);",
    "const RegExp = Foreign; " + wrapper,
    "globalThis.RegExp = Foreign; " + wrapper,
    "RegExp = Foreign; " + wrapper,
    wrapper + " const =",
  ]) assert.match(scan(invalid).join(), codec, invalid);
  assert.match(scan(wrapper, [["src/index.ts", 'import "../scripts/verify.mjs";']]).join(), codec);
});

const runner = "scripts/check_release_readiness.mjs";
const helper = "scripts/policy.mjs";
const caller = main + [
  "const { createReleaseReadinessContext } = await import(process.env.RELEASE_READINESS_CORE_URL);",
  "const context = createReleaseReadinessContext({scriptUrl: import.meta.url, requireTrackedFiles: true});",
  'const { verify } = await import("./policy.mjs");',
  "verify(context);",
].join("\n");
const policy = `export function verify(ctx) {
  ctx.assertSwiftSourcePolicy({
    configuration: {files: [{path: ".swift-format", required: ['"ForbidTrap": true']}]}
  });
}`;
const config = [".swift-format", '{"ForbidTrap": true}'];

test("configuration assertions require a tracked match and a direct shared policy call", () => {
  function scan(source = policy, parent = caller, other = [config]) {
    return inspect(new Map([schema, [runner, parent], [helper, source], ...other]));
  }
  assert.deepEqual(scan(), []);
  assert.deepEqual(scan(policy.replace("Swift", "Kotlin")), []);
  assert.deepEqual(scan(policy.replace("Swift", "TypeScript").replace("configuration", "staticAnalysis")), []);
  const shared = caller.replace("verify(context);",
    'const { other } = await import("./other.mjs"); other(context); verify(context);');
  const second = body => scan(policy, shared, [config, ["scripts/other.mjs", "export function other(ctx) {" + body + "}"]]);
  assert.deepEqual(second("const { readText } = ctx;"), []);
  assert.match(second("ctx.assertSwiftSourcePolicy = send;").join(), codec);
  assert.match(second("const proxy = ctx; proxy.assertSwiftSourcePolicy = send;").join(), codec);
  for (const change of [
    policy.replace("ctx.assert", "other.assert"),
    policy.replace("assertSwiftSourcePolicy", "post"),
    policy.replace("required:", "ignored:"),
    policy.replace("files:", "files: [], files:"),
    policy.replace("files:", "...options, files:"),
    policy.replace("ctx.assert", "ctx.assertSwiftSourcePolicy = send; ctx.assert"),
    policy.replace("ctx.assert", "return ctx.assert"),
    policy + "\nverify(untrusted);",
    policy + '\nsend(\'"ForbidTrap": true\');',
    policy + '\nconst response = await result.json();',
  ]) assert.match(scan(change).join(), codec, change);
  for (const change of [
    caller.replace("process.env.RELEASE_READINESS_CORE_URL", '"./fake.mjs"'),
    caller.replace("requireTrackedFiles: true", "requireTrackedFiles: false"),
    caller.replace("verify(context)", "verify(fake)"),
    caller.replace("verify(context)", "context.assertSwiftSourcePolicy = send; verify(context)"),
    caller.replace("verify(context)", "const second = context; second.assertSwiftSourcePolicy = send; verify(context)"),
    caller + "\nverify(fake);",
    caller + '\nconst second = await import("./policy.mjs"); second.verify(fake);',
    caller.replace("{ verify }", "{ verify, verify: alias }") + "\nalias(fake);",
    "process.env[chosen] = proxy; " + caller,
    "process.env.RELEASE_READINESS_CORE_URL = substitute; " + caller,
    "const process = proxy; " + caller,
  ]) assert.match(scan(policy, change).join(), codec, change);
  for (const others of [
    [], [[".swift-format", '{"ForbidTrap": false}']],
    [config, ["src/public.ts", 'export * from "../scripts/policy.mjs";']],
    [config, ["scripts/other.mjs", main + 'import { verify } from "./policy.mjs"; verify(fake);']],
  ]) assert.match(scan(policy, caller, others).join(), codec);
});

const matchSource = 'const arms = rows.map(row => `Self::${row.name} => ${JSON.stringify(row[key])},`).join("\\n");';
const fields = [
  "const keys = fields.map(({name}) => JSON.stringify(name));",
  'lines.push("export const " + set + ": ReadonlySet<string> = new Set([" + keys.join(", ") + "]);");',
].join("\n");
const labels = [
  "const quote = JSON.stringify;",
  'const labels = values.map(({token}) => `  ${quote(text(token))}: ${type}.${token},`).join("\\n");',
  'const arms = values.map(({token}) => `  [Kind.${token}]: ${quote(kebab(token))},`).join("\\n");',
  'const cases = values.map(({token}) => `  case ${token}${flag ? ` = ${quote(token.replaceAll("_", " "))}` : ""}`).join("\\n");',
  'const types = values.map(({token}) => `  ${token}${flag ? `(${quote(token.replaceAll("_", " "))})` : ""},`).join("\\n");',
  'const names = values.map(({token}) => `  Kind.${token} -> ${quote(words(token).join(" "))}`).join("\\n");',
].join("\n");

test("source quoting is local to a verified field projection or enum arm", () => {
  const scan = (source, extras = []) => inspect(new Map([schema, [script, main + source], ...extras]), undefined, true);
  for (const source of [matchSource, fields, labels]) {
    assert.deepEqual(scan(source), []);
    assert.match(scan(source + " JSON.stringify(data);").join(), codec);
    assert.match(scan(source + " read.json();").join(), codec);
    assert.match(scan(source, [["src/entry.ts", 'import "../scripts/verify.mjs";']]).join(), codec);
  }
  for (const invalid of [
    fields.replace("stringify(name)", "stringify(data)"),
    fields.replace("const keys", "export const keys"),
    fields.replace("lines.push", "send"),
    fields + " send(keys);", fields + " export {keys};",
    fields.replace("keys.join", "other.join"),
    matchSource.replace("row[key]", "request[key]"),
    matchSource.replace("row.name", "JSON.parse(request)"),
    matchSource.replace("row[key]", "row[key], replacer"),
    matchSource.replace("Self::", "payload: "),
    matchSource.replace("const arms =", "export const arms ="),
    matchSource.replace("const arms = ", "send(").replace(";", ");"),
    labels + " send(quote(data));", labels + " const copy = quote;",
    labels + " export {quote};", labels + " export {quote as encode};",
    labels.replace("text(token)", "text(payload)"),
    labels.replace("text(token)", "value"),
    labels.replace("text(token)", "text(...args)"),
    labels.replace("text(token)", "text(token, other)"),
    labels.replace("quote(text(token))", 'quote(text(token), replacer)'),
    labels.replace("case ", "body "),
    labels.replace('${quote(text(token))}: ${type}', '${type}: ${quote(text(token))}'),
    labels.replace("const labels", "export const labels"),
    labels.replace("const quote", "let quote"),
  ]) assert.match(scan(invalid).join(), codec, invalid);
});

test("only a rechecked generator input receives source quoting evidence", t => {
  const root = mkdtempSync(join(tmpdir(), "quoted-generator-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = main + matchSource;
  const files = new Map([schema, [script, source], ["compiler.cfg", "interface"], ["bindings/api.ts", "interface Entry {}"]]);
  for (const [name, text] of files) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  const authority = provisionGenerator(t, files, "compiler.cfg", "bindings", `
    const program = fs.readFileSync("scripts/verify.mjs", "utf8");
    if (!program.includes("Self::")) process.exit(1);
    fs.mkdirSync("bindings");
    fs.writeFileSync("bindings/api.ts", config + " " + schema.split(" ")[1] + " {}");
  `, [script]);
  files.set("gen/provenance.json", JSON.stringify(generateProvenanceManifest({
    schemas: [schema[0]], generators: [authority.generator], artifacts: [{ path: "bindings/api.ts" }],
    readBytes: path => Buffer.from(files.get(path)),
  })));
  const proof = verifyProvenanceManifest({
    ...authority, root, trackedFiles: new Set(files.keys()), readText: name => files.get(name),
  });
  assert.deepEqual(proof.diagnostics, []);
  assert.deepEqual(inspect(files, proof), []);
  assert.match(inspect(files).join(), codec);
  assert.match(inspect(files, { ...proof }).join(), codec);
  files.set(script, source + "\n// changed");
  assert.match(inspect(files, proof).join(), codec);
  files.set(script, source);
  files.set("bindings/api.ts", "interface Edited {}");
  assert.match(inspect(files, proof).join(), codec);
});

test("an inventory comparison consumes two direct, unmodified built-in calls", () => {
  const match = "JSON.stringify(actual) !== JSON.stringify(expected)";
  const scan = (source, extra = []) => inspect(new Map([schema, [script, main + source], ...extra]));
  assert.deepEqual(scan(match), []);
  assert.deepEqual(scan(match.replace("!==", "===")), []);
  for (const invalid of [
    "JSON.stringify(actual) !== expected", "JSON.stringify(actual) == JSON.stringify(expected)",
    match.replace("actual", "...items"), match.replace("expected", "data, callback"),
    match.replace("expected", "JSON.parse(request)"), match.replace("JSON.", "JSON?."),
    "const JSON = transport; " + match, "JSON.stringify = send; " + match,
    "const bytes = JSON.stringify(actual); bytes !== JSON.stringify(expected);",
    match + "; send(JSON.stringify(actual))",
  ]) assert.match(scan(invalid).join(), codec, invalid);
  assert.match(scan(match, [["src/service.mjs", 'import "../scripts/verify.mjs";']]).join(), codec);
});

test("direct policy bindings require the managed context and matching tracked settings", () => {
  const source = main + [
    "const url = process.env.RELEASE_READINESS_CORE_URL;",
    "const { createReleaseReadinessContext } = await import(url);",
    "const { assertSwiftSourcePolicy } = createReleaseReadinessContext({scriptUrl: import.meta.url, requireTrackedFiles: true});",
    policy.slice(policy.indexOf("ctx.") + 4, policy.lastIndexOf("}")),
  ].join("\n");
  const scan = program => inspect(new Map([schema, config, [runner, program]]));
  assert.deepEqual(scan(source), []);
  assert.deepEqual(scan(source + "run({ ...process.env });"), []);
  assert.match(scan(source + "run(process.env);").join(), codec);
  for (const invalid of [
    source.replace("import(url)", 'import("./untrusted.mjs")'),
    source.replace("const url", "let url"), source.replace("const { assert", "let { assert"),
    source.replace("{ assert", "{ forward: assert"), source.replace("true});", "false});"),
    source.replace("ForbidTrap", "Other"), source.replace(".swift-format", ".untracked"),
    source.replace("configuration:", "...options, configuration:"), source.replace("required:", "other:"),
    source + "send(JSON.stringify(config));",
  ]) assert.match(scan(invalid).join(), codec, invalid);
});

test("test imports do not invalidate independently verified generator projections", () => {
  const files = new Map([schema, [script, main + matchSource], ["scripts/verify.test.mjs",
    'import { test } from "node:test"; import "./verify.mjs"; test("generator", () => {});']]);
  assert.deepEqual(inspect(files, undefined, true), []);
  assert.match(inspect(files).join(), codec);
  files.set("src/consumer.mjs", 'import "../scripts/verify.mjs";');
  assert.match(inspect(files, undefined, true).join(), codec);
});

test("Node package fixtures require bound file operations and an isolated suite", () => {
  const path = "scripts/check.test.mjs";
  const source = [
    'import test from "node:test"; import assert from "node:assert/strict";',
    'import { readFileSync, writeFileSync } from "node:fs";',
    'test("package", () => {',
    '  const manifest = { exports: { root: "./entry.js" } };',
    '  writeFileSync(path, JSON.stringify(manifest));',
    '  const exports = new Map();',
    '  assert.deepEqual(JSON.parse(readFileSync(path)), manifest);',
    '  assert.equal(exports.get(path), manifest.exports);',
    '});',
  ].join("\n");
  const scan = (body, extra = []) => inspect(new Map([schema, [path, body], ...extra]));
  assert.deepEqual(scan(source), []);
  for (const invalid of [
    source.replace("node:fs", "./transport.mjs"), source.replace("node:test", "./runner.mjs"),
    source.replace("readFileSync(path)", "payload"), source.replace("stringify(manifest)", "stringify(manifest, replacer)"),
    source + "\nmodule.exports = value;", source + "\nexports.api = value;",
    source + "\nexport const api = 1;", source + "\nJSON.parse(userInput);",
  ]) assert.match(scan(invalid).join(), codec, invalid);
  assert.match(scan(source, [["src/app.mjs", 'import "../scripts/check.test.mjs";']]).join(), codec);
});

test("verified generator case labels require a consistent loop binding", () => {
  const scan = (body, proof = true) => inspect(new Map([schema, [script, main + body]]), undefined, proof);
  const cases = [
    'for (const key of keys) lines.push("Self::" + name(key) + " => " + JSON.stringify(label(key)) + ",");',
    'for (const row of entries) lines.push(" case " + JSON.stringify(row.name) + ":");',
    'for (const row of entries) lines.push("case " + row.type + "." + row.variant + ": return " + JSON.stringify(row.name) + ";");',
    'const zeros = "[0; " + width + "]";',
  ];
  for (const body of cases) {
    assert.deepEqual(scan(body), []);
    assert.match(scan(body, false).join(), codec);
    assert.match(scan(body + " send(JSON.stringify(payload));").join(), codec);
  }
  for (const bad of [
    cases[0].replace("label(key)", "label(payload)"), cases[0].replace("name(key)", "name(other)"),
    cases[1].replace("case ", "field "), cases[1].replace("const row", "let row"),
    cases[2].replace("row.variant", "payload.variant"), cases[2].replace("lines.push", "send"),
    cases[3].replace("[0;", "[0,"), cases[3].replace("width", "JSON.stringify(payload)"),
  ]) assert.match(scan(bad).join(), codec, bad);
});

test("a tracked configuration assertion must resolve every interpolated value", () => {
  const source = main + [
    "const url = process.env.RELEASE_READINESS_CORE_URL;",
    "const { createReleaseReadinessContext } = await import(url);",
    "const { assertContains } = createReleaseReadinessContext({scriptUrl: import.meta.url, requireTrackedFiles: true});",
    'const version = "1.2.3"; const expected = version;',
    'assertContains("lock.json", `"version": "${expected}"`);',
  ].join("\n");
  const scan = body => inspect(new Map([schema, ["lock.json", '{"version": "1.2.3"}'], [runner, body]]));
  assert.deepEqual(scan(source), []);
  assert.deepEqual(scan(source.replace("${expected}", "1.2.3")), []);
  for (const invalid of [
    source.replace("import(url)", 'import("./untrusted.mjs")'), source.replace("const version", "let version"),
    source.replace("1.2.3", "1.2.4"), source.replace("${expected}", "${input}"),
    source.replace('assertContains("lock', 'send("lock'), source.replace("lock.json", "other.json"),
    source.replace("const { assertContains", "const { other: assertContains"),
    source.replace("true});", "false});"),
  ]) assert.match(scan(invalid).join(), codec, invalid);
});

test("private module markers require a fresh temporary package and bound Node builtins", () => {
  const source = main + [
    'import { writeFileSync, mkdtempSync } from "node:fs";',
    'import { tmpdir } from "node:os"; import { join } from "node:path";',
    'const dir = mkdtempSync(join(tmpdir(), "package-"));',
    'writeFileSync(join(dir, "package.json"), \'{"private":true,"type":"module"}\\n\');',
  ].join("\n");
  const scan = body => inspect(new Map([schema, [script, body]]));
  assert.deepEqual(scan(source), []);
  for (const invalid of [
    source.replace("node:fs", "./fs.mjs"), source.replace("node:path", "./path.mjs"),
    source.replace("node:os", "./os.mjs"), source.replace("package-", "../publish"),
    source.replace("const dir", "let dir"), source.replace("join(dir", "join(other"),
    source.replace("package.json", "message.json"), source.replace("true", "false"),
    source.replace('"type"', '"value":1,"type"'), source + '\nsend(\'{"private":true,"type":"module"}\');',
  ]) assert.match(scan(invalid).join(), codec, invalid);
});

test("generator measurements, type projections and Rust patterns retain their exact sinks", () => {
  const scan = (body, proof = true) => inspect(new Map([schema, [script, main + body]]), undefined, proof);
  const length = 'lines.push("const SIZE: usize = " + Buffer.byteLength(JSON.stringify(skeleton)) + ";");';
  const union = 'lines.push("export type Key = " + values.map(v => JSON.stringify(v.name)).join(" | ") + ";");';
  const pick = 'const tags = rows.map(([key]) => JSON.stringify(key)).join(" | "); const code = ["type Data = Pick<All, " + tags + ">;"];';
  const arms = 'function emit() { function keys() { return values.map(v => JSON.stringify(v.key)).join(" | "); } return `matches!(key, ${keys("keys")})`; }';
  const names = 'const src = `pub const KEYS: &[&str] = &[${values.map(v => JSON.stringify(v.key)).join(", ")}];`;';
  const label = 'for (const {text} of rows) cases.push(" case " + JSON.stringify(text) + ":");';
  for (const body of [length, union, pick, arms, names, label]) {
    assert.deepEqual(scan(body), [], body);
    assert.match(scan(body, false).join(), codec, body);
    assert.match(scan(body + " send(JSON.stringify(payload));").join(), codec, body);
  }
  for (const invalid of [
    length.replace("byteLength", "from"), length.replace("skeleton", "skeleton, replacer"),
    "const Buffer = transport; " + length, length.replace("lines.push", "send"),
    union.replace("v.name", "request.name"), union.replace("export type", "record"),
    union.replace(" | ", ","), pick + " send(tags);", pick.replace("const tags", "export const tags"),
    arms.replace("matches!", "publish"), arms.replace("return `", "send(keys); return `"),
    names.replace("v.key", "body"), names.replace("];", "]; ${JSON.stringify(payload)}"),
    label.replace("const {text}", "const text"), label.replace("const", "let"),
  ]) assert.match(scan(invalid).join(), codec, invalid);
});

test("only matching labels and binding arguments in generated source receive evidence", () => {
  const scan = (body, proof = true) => inspect(new Map([schema, [script, main + body]]), undefined, proof);
  const binding = 'render(document, name => { lines.push("  const " + name + " = resolve(" + JSON.stringify(name) + ");"); });';
  const named = 'const item = label(key) + "Open"; const lines = ["export const sample = " + JSON.stringify(item) + ";"];';
  const branch = 'const lines = [...rows.map(({key}) => " case " + JSON.stringify(key) + ":")];';
  const union = 'const lines = [...rows.map(({key}, i) => " | " + JSON.stringify(key) + (i === rows.length - 1 ? ";" : ""))];';
  const result = 'const lines = [...rows.flatMap(({key}) => [" return " + JSON.stringify(key) + ";"])];';
  for (const body of [binding, named, branch, union, result]) {
    assert.deepEqual(scan(body), [], body);
    assert.match(scan(body, false).join(), codec);
    assert.match(scan(body + " JSON.stringify(payload);").join(), codec);
  }
  for (const bad of [
    binding.replace(' + name + ', ' + other + '), binding.replace("lines.push", "send"),
    named.replace('label(key) + "Open"', "payload"), branch.replace("stringify(key)", "stringify(payload)"),
    branch.replace("...rows.map", "...rows.forEach"), union.replace('";" : ""', '";" : value'),
    result.replace("return ", "payload "), result.replace("...rows.flatMap", "rows.flatMap"),
  ]) assert.match(scan(bad).join(), codec, bad);
});

test("tracked source assertions also accept exact command lists and header literals", () => {
  const direct = main + `const {createReleaseReadinessContext} = await import(process.env.RELEASE_READINESS_CORE_URL);
const {assertContains} = createReleaseReadinessContext({scriptUrl: import.meta.url, requireTrackedFiles: true});`;
  for (const text of ['["verify", "--strict"]', '"If-None-Match": "*"']) {
    const source = direct + "\nassertContains('other.mjs', '" + text + "');";
    const scan = body => inspect(new Map([schema, [runner, source], ["other.mjs", "// " + body]]));
    assert.deepEqual(scan(text), []);
    assert.match(scan("other").join(), codec);
  }
});

test("a shared enum label stays inside type and switch projections", () => {
  const table = [
    'const rows = [...keys].map(k => ({text: JSON.stringify(k.toLowerCase().replaceAll("_", "-")), value: "State." + k}));',
    'if (!rows.length) throw new TypeError("empty");',
    'const lines = ["export type State = " + rows.map(r => r.text).join(" | ") + ";",',
    '  ...rows.map(({text, value}) => "  case " + text + ": return " + value + ";"),',
    '  ...rows.map(({text, value}) => "  case " + value + ": return " + text + ";")];',
  ].join("\n");
  const scan = (body, verified = true) => inspect(new Map([schema, [script, main + body]]), undefined, verified);
  assert.deepEqual(scan(table), []);
  assert.match(scan(table, false).join(), codec);
  for (const invalid of [
    table.replace("k.toLowerCase", "body.toLowerCase"), table.replace("k.toLowerCase()", "encode(k)"),
    table.replace("map(k =>", "map(async k =>"), table.replace("map(k =>", "map((k = body) =>"),
    table.replace('value: "State."', 'text: "State."'), table.replace('value: "State."', '__proto__: "State."'),
    table.replace("rows.map", "rows?.map"), table.replace("r.text", "r.value"),
    table.replace("case ", "body "), table.replace(" + text + ", " + payload + "),
    table.replace("const rows", "export const rows"), table.replace("const rows", "let rows"),
    table.replace("[...keys]", "transport"),
    table + "\nsend(rows);", table + "\nsend({rows});", table + "\nexport {rows as payload};",
    table + "\nrows[0].text = body;", table + "\nrows.length = 0;", table + "\nJSON.stringify(body);",
  ]) assert.match(scan(invalid).join(), codec, invalid);
});

test("generated method names must agree with the indexed type and the Pick return type", () => {
  const source = [
    "const methods = [];",
    'const name = group === "special" ? "verify" : operation.name;',
    "const signature = 'Operations[\"' + name + '\"]';",
    "methods.push(JSON.stringify(name));",
    'lines.push("export function bind():", "  Pick<Operations, " + methods.join(" | ") + "> {");',
  ].join("\n");
  const scan = (body, verified = true) => inspect(new Map([schema, [script, main + body]]), undefined, verified);
  assert.deepEqual(scan(source), []);
  assert.match(scan(source, false).join(), codec);
  for (const invalid of [
    source.replace("Pick<Operations", "Pick<Other"), source.replace("Operations[", "Other["),
    source.replace("stringify(name)", "stringify(payload)"), source.replace("operation.name", "packet"),
    source.replace("export function", "payload"), source.replace(" | ", ", "),
    source.replace("const methods", "export const methods"), source.replace("[]", "stream"),
    source + "send(methods);", source + "const data = {methods};", source + "methods.push(data);",
  ]) assert.match(scan(invalid).join(), codec, invalid);
});

test("Swift case tables require a single string column with a closed reader", () => {
  const source = [
    "const rows = [], kind = entry.id;",
    'const text = kind === "one" ? "One" : label(kind);',
    "rows.push({member, title: JSON.stringify(text)});",
    'for (const [field, type] of [["title", "String"], ["size", "Int"]]) {',
    '  lines.push(...rows.map(row => "  case ." + row.member + ": " + row[field]));',
    "}",
  ].join("\n");
  const scan = (body, verified = true) => inspect(new Map([schema, [script, main + body]]), undefined, verified);
  assert.deepEqual(scan(source), []);
  assert.match(scan(source, false).join(), codec);
  for (const invalid of [
    source.replace("label(kind)", "label(payload)"), source.replace("String", "Data"),
    source.replace("title:", "wire:"), source.replace("size", "title"),
    source.replace("row[field]", "payload[field]"), source.replace("row[field]", "row[other]"),
    source.replace("row.member", "body.member"), source.replace("case .", "body ."),
    source.replace("member,", "...data,"), source.replace("const rows", "let rows"),
    source + "send({rows});", source + "rows[0].title = key;", source + "JSON.stringify(payload);",
  ]) assert.match(scan(invalid).join(), codec, invalid);
});

test("a quoted call argument is a fixed source label only for closed literal callers", () => {
  const source = [
    "function emit() {",
    '  const invoke = (arg, reason) => (alternate ? "other(" + arg : "execute(" + arg + ", " + JSON.stringify(reason)) + ", ...args)";',
    '  lines.push("  return " + invoke("provider", "invalid-input") + ";");',
    '  methods.push("  " + name + ": (...args) => " + invoke("resolve", "unsupported") + ",");',
    "}",
  ].join("\n");
  const scan = (body, verified = true) => inspect(new Map([schema, [script, main + body]]), undefined, verified);
  assert.deepEqual(scan(source), []);
  assert.match(scan(source, false).join(), codec);
  for (const invalid of [
    source.replace('"unsupported"', "body"), source.replace('"unsupported"', '"{}"'),
    source.replace("stringify(reason)", "stringify(payload)"), source.replace("arg, reason", "arg, ...reason"),
    source.replace("execute(", "wire="), source.replace('"execute(" + arg', '"execute(" + payload'),
    source.replace("return ", "wire "), source.replace("...args)", "data)"), source.replace("const invoke", "let invoke"),
    source.replace("lines.push", "send"), source.replace("lines.push", "send(invoke); lines.push"),
    source.replace("lines.push", 'send(invoke("a", "b")); lines.push'),
  ]) assert.match(scan(invalid).join(), codec, invalid);
});

test("a quoted option exported between generators must end in source constants at every call", () => {
  const helper = "scripts/option.mjs";
  const option = [
    "export function prefix(file) {",
    '  const value = file?.options?.["[sample.v1.prefix]"];',
    '  if (typeof value !== "string") throw new TypeError("invalid option");',
    "  return JSON.stringify(value);",
    "}",
  ].join("\n");
  const caller = main + [
    'import {prefix} from "./option.mjs";',
    "function project(data) {",
    '  lines.push("const PREFIX: &str = " + prefix(data) + ";");',
    "  const name = prefix(data);",
    '  swift += "enum Names {\\n  static let prefix = " + name + "\\n}";',
    '  kotlin += "internal object Names {\\n  const val PREFIX = " + name + "\\n}";',
    '  lines.push("export const keys = Object.freeze({\\n  prefix: " + name + ",\\n});");',
    "}",
  ].join("\n");
  const scan = (body = option, consumer = caller, extra = [], approved = [script, helper]) => {
    const files = new Map([schema, [helper, body], [script, consumer], ...extra]);
    const errors = [];
    analyzeProtobufBindings({ trackedFiles: new Set(files.keys()), readText: path => files.get(path),
      fail: message => errors.push(message) }, new Set(), { generatorInputs: new Set(approved) });
    return errors;
  };
  assert.deepEqual(scan(), []);
  assert.deepEqual(scan(option, caller.replace("{prefix}", "{prefix as projectName}")
    .replaceAll("prefix(data)", "projectName(data)")), []);
  for (const body of [
    option.replace("value !==", "other !=="), option.replace("options", "body"),
    option.replace("stringify(value)", "stringify(data)"), option.replace("const value", "let value"),
    option + "send(prefix(data));", option + "export {prefix as encode};",
  ]) assert.match(scan(body).join(), codec, body);
  for (const consumer of [
    caller.replace("const PREFIX", "payload"), caller.replace("static let", "header"),
    caller.replace("const val", "body"), caller.replace("name = prefix(data);", "name = prefix(data); send(name);"),
    caller + "send(prefix(data));", caller + "expose({prefix});", caller + "export {prefix};",
    caller + 'import * as other from "./option.mjs";', caller + 'await import("./option.mjs");',
  ]) assert.match(scan(option, consumer).join(), codec, consumer);
  for (const approved of [[helper], [script], []]) assert.match(scan(option, caller, [], approved).join(), codec);
  for (const file of ["src/index.mjs", "scripts/second.mjs"]) {
    assert.match(scan(option, caller, [[file, main + 'export * from "../scripts/option.mjs";']]).join(), codec);
  }
});

test("an indexed access in a generated parameter list is distinct from a JSON array", () => {
  const source = [
    "function project(native) {",
    '  const parameters = rows.map(r => r.property + ": " + native + \'["\' + r.field + \'"]\').join(", ");',
    '  lines.push("export function " + name + "(" + parameters + "): " + native + " {}");',
    "}",
  ].join("\n");
  const scan = (body, verified = true) => inspect(new Map([schema, [script, main + body]]), undefined, verified);
  assert.deepEqual(scan(source), []);
  assert.match(scan(source, false).join(), codec);
  for (const invalid of [
    source.replace("r.field", "payload.field"), source.replace("r.property", "external.property"),
    source.replace("export function ", "record "),
    source.replace(' + native + \'["\'', ' + \'["\''), source.replace(' + native + " {}"', ' + other + " {}"'),
    source.replace("lines.push", "send"), source.replace("lines.push", "send(parameters); lines.push"),
    source + 'send(\'["\' + input + \'"]\');',
  ]) assert.match(scan(invalid).join(), codec, invalid);
});

test("a reverse Rust match must use the mapped label, variant and fallback", () => {
  const source = [
    'let code = "";',
    'code += `impl ${kind} { match value {\\n` +',
    '  cases.map(({variant, item}) => `  ${JSON.stringify(item.key)} => Some(Self::${variant}),`).join("\\n") +',
    '  "\\n  _ => None, } }";',
  ].join("\n");
  const scan = (body, verified = true) => inspect(new Map([schema, [script, main + body]]), undefined, verified);
  assert.deepEqual(scan(source), []);
  assert.match(scan(source, false).join(), codec);
  for (const invalid of [
    source.replace("item.key", "payload.key"), source.replace("${variant}", "${other}"),
    source.replace("match value", "body"), source.replace("Some(Self::", "encode("),
    source.replace("_ => None", "payload"), source + "send(JSON.stringify(data));",
  ]) assert.match(scan(invalid).join(), codec);
});

test("verified generator labels must decorate or compare the same mapped Rust variant", () => {
  const rename = [
    'let source = "enum Selector {";',
    'source += rows.map(({variant, properties}) => {',
    '  const tag = visible ? `#[serde(rename = ${JSON.stringify(properties.key)})]\\n` : "";',
    '  return `${tag} ${variant},`;',
    '}).join("\\n") + "}";',
  ].join("\n");
  const guard = [
    'let source = "";',
    'source += `impl ${type} { match (self, key) {` + rows.map(({variant, properties}) => {',
    '  const member = check ? "label" : "other";',
    '  const value = check ? properties.key : properties.name;',
    '  return `(Self::${variant}, crate::Key::${properties.kind}(key)) => key.${member} == ${JSON.stringify(value)},`;',
    '}).join("\\n") + "_ => false, } }";',
  ].join("\n");
  const scan = (body, proof = true) => inspect(new Map([schema, [script, main + body]]), undefined, proof);
  for (const body of [rename, guard]) {
    assert.deepEqual(scan(body), []);
    assert.match(scan(body, false).join(), codec);
    assert.match(scan(body + "send(JSON.stringify(payload));").join(), codec);
    assert.match(scan(body.replace("properties.key", "payload.key")).join(), codec);
    assert.match(scan(body.replace("${variant}", "${other}")).join(), codec);
  }
  for (const invalid of [
    rename.replace("return ", "send(tag); return "), rename.replace("rename =", "data ="),
    rename.replace("properties.key", "properties.key, replacer"), rename.replace(' + "}"', ' + "payload"'),
    guard.replace("false,", "true,"), guard.replace(" == ", " = "), guard.replace("properties.kind", "input.kind"),
    guard.replace("const value", "let value"), guard.replace('"other"', "getField()"),
  ]) assert.match(scan(invalid).join(), codec, invalid);
});

test("a Rust string method consumes all callback values in its own generated body", () => {
  const emitter = [
    'const rows = metadata.rows;',
    'let source = "";',
    'const emit = (name, type, expression) => {',
    '  const values = rows.map(row => expression(row));',
    '  source += `impl ${kind} { ${access} const fn ${name}(self) -> ${type} {\\n`;',
    '  if (values.every(value => value === values[0])) source += `  ${values[0]}\\n`;',
    '  else source += "match self {" + rows.map((item, i) => `Self::${item.variant} => ${values[i]},`).join("\\n") + "}";',
    '  source += "}}";',
    '};',
  ].join("\n");
  const direct = 'emit("text", "&\'static str", ({info}) => JSON.stringify(info.key));';
  const optional = 'emit("name", "Option<&\'static str>", ({info}) => info.key === undefined ? "None" : `Some(${JSON.stringify(info.key)})`);';
  const scan = (source, proof = true) => inspect(new Map([schema, [script, main + source]]), undefined, proof);
  for (const call of [direct, optional]) {
    const source = emitter + call;
    assert.deepEqual(scan(source), []);
    assert.match(scan(source, false).join(), codec);
    for (const invalid of [
      source.replace("const rows = metadata.rows;", ""), source.replace("const values", "let values"),
      source.replace("expression(row)", "expression(payload)"), source.replace("emit(", "emit(...external, "),
      source.replace("expression(row)", "expression(row, other)"), source.replace("expression(row)", "send(expression(row))"),
      source.replace("source += `impl", "send(values); source += `impl"),
      source.replace("source += `impl", "forward(expression); source += `impl"),
      source.replace("else source", "else other"), source.replace("item.variant", "other.variant"),
      source.replace("values[i]", "values[j]"), source.replace("rows.map((item", "payload.map((item"),
      source.replace("stringify(info.key)", "stringify(payload)"), source.replace("&'static str", "Bytes"),
      source.replace("JSON.stringify(info.key)", "send(JSON.stringify(info.key))"),
      source + 'emit("header", "&\'static str", ({info}) => JSON.stringify({ name: info.key }));',
    ]) assert.match(scan(invalid).join(), codec, invalid);
  }
});

test("a descriptor quote alias requires closed Rust field names and values at every use", () => {
  const program = [
    'function emit(fields, tag, kinds) {',
    '  const quote = JSON.stringify;',
    '  const label = tag.jsonName;',
    '  const kind = kinds.get("name").jsonName;',
    '  const decoded = [], encoded = [];',
    '  decoded.push(`${quote(label)} => Ok(Self::${tag.name} { ${fields.map(f => `${f.name}: get(obj, ${quote(f.jsonName)})?,`).join(" ")} }),`);',
    '  const pairs = fields.map(f => [f.jsonName, f.name]);',
    '  pairs.push([kind, quote(label)]);',
    '  pairs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);',
    '  const columns = pairs.map(([key, value]) => ({key, value, id: key === kind ? "tag" : value}));',
    '  encoded.push(`struct Entry<\'a> { ${columns.map(({key, id}) => `#[serde(rename = ${quote(key)})] ${id}: &\'a str,`).join("\\n")} }',
    '    let entry = Entry { ${columns.map(({id, value}) => id === value ? id : id + ": " + value).join(", ")} };`);',
    '  const names = `const KEYS: &[&str] = &[${fields.map(f => quote(f.jsonName)).join(", ")}];',
    '    ${fields.map(f => `pub(crate) const KEY_${f.name.toUpperCase()}: &str = ${quote(f.jsonName)};`).join("\\n")}`;',
    '  const reader = `match get(obj, ${quote(kind)})? { ${decoded.join("\\n")} }`;',
    '  return names + reader + encoded.join("\\n");',
    '}',
  ].join("\n");
  const scan = (body, proof = true) => inspect(new Map([schema, [script, main + body]]), undefined, proof);
  assert.deepEqual(scan(program), []);
  assert.match(scan(program, false).join(), codec);
  for (const invalid of [
    program.replace("const quote", "let quote"), program.replace("const pairs", "send(quote); const pairs"),
    program.replace("const pairs", "send(quote(payload)); const pairs"),
    program.replace("get(obj, ${quote(f.jsonName)", "get(obj, ${quote(other.jsonName)"),
    program.replace("tag.jsonName", "tag.payload"), program.replace("quote(kind)", "quote(kind, replacer)"),
    program.replace("pairs.sort", "send(pairs); pairs.sort"), program.replace("([a],", "([a, extra],"),
    program.replace("([a],", "([...a],"), program.replace("fields.map(f => [", "external.map(f => ["),
    program.replace("[f.jsonName, f.name]", "[packet, f.name]"),
    program.replace('"tag" : value', '"tag" : send(value)'),
    program.replace("encoded.push", "send(columns); encoded.push"),
    program.replace("encoded.push", "send"), program.replace("rename =", "other ="),
    program.replace("let entry = Entry", "let entry = Other"),
    program.replace('const reader = `match', 'send(`match').replace('")} }`;', '")} }`);'),
    program.replace(' + ": " + value', ' + ": " + send(value)'),
    program.replace("quote(key)", "quote(value)"), program.replace("const names", "const copy = quote; const names"),
    program.replace("f.name.toUpperCase", "other.name.toUpperCase"),
    program.replace("quote(label)]", "quote(payload)]"),
  ]) assert.match(scan(invalid).join(), codec, invalid);
});

test("uncertain generator projections block release and leave direct codecs independently actionable", () => {
  function findings(body, approved = true) {
    const files = new Map([schema, [script, main + body]]);
    const collector = createDiagnosticCollector();
    const failures = [];
    analyzeProtobufBindings({
      trackedFiles: new Set(files.keys()), readText: key => files.get(key),
      fail: message => failures.push(message), collector,
    }, new Set(), { generatorInputs: new Set(approved ? [script] : []) });
    const issues = collector.all().filter(issue => issue.rule === "CONTRACT-003");
    assert.ok(failures.length >= issues.length);
    assert.ok(issues.every(issue => issue.severity === "error"));
    return issues;
  }
  const statements = [
    "const names = rows.map(row => JSON.stringify(row.name));",
    "const keys = members.map(key => JSON.stringify(table.get(key)));",
    "for (const {label} of rows) lines.push('label: ' + JSON.stringify(label) + ',');",
    "for (const node of nodes) { const name = node.slice(1); lines.push('kind: ' + JSON.stringify(name.toUpperCase())); }",
  ].join("\n");
  const candidates = findings(statements);
  assert.equal(candidates.length, 4);
  for (const issue of candidates) {
    assert.equal(issue.classification, "insufficient-verification-evidence");
    assert.equal(issue.rootCause, "unverified-generator-quote");
  }
  const paired = findings("for (const {key, value} of rows) { const entry = " +
    "JSON.stringify(mode ? key : value) + JSON.stringify(key); }");
  assert.equal(paired.length, 1);
  assert.equal(paired[0].rootCause, "unverified-generator-quote");
  const unverified = findings(statements, false);
  assert.equal(unverified.length, 4);
  assert.ok(unverified.every(issue => issue.classification === "policy-violation"));
  for (const codec of [
    "JSON.parse(body);", "rows.map(x => JSON.stringify({key: x.name}));",
    "rows.map(x => JSON.stringify(payload));", "rows.map(x => JSON.stringify(x.name, replacer));",
    "for (const {label} of rows) send(JSON.stringify(label));",
    "for (const {label} of rows) body = JSON.stringify(mode ? payload : label);",
    "for (const {label} of rows) body = JSON.stringify(mode ? label : { key: label });",
    "for (const item of rows) { const body = {item}; wire = JSON.stringify(body); }",
  ]) {
    const issues = findings(statements + "\n" + codec);
    assert.equal(issues.length, 5, codec);
    assert.equal(issues.at(-1).classification, "policy-violation", codec);
  }
});

test("tracked fragments explain an unverified assertion without trusting its loader", () => {
  const body = main + [
    "const context = fetchPolicy();",
    "const { assertContains, assertTypeScriptSourcePolicy } = context;",
    "assertContains('lock.json', '\"pinned\": true');",
    "const policy = { mode, typescriptSource: { staticAnalysis: { files: [",
    "  { path: 'lock.json', required: ['\"pinned\": true'] },",
    "] } } };",
    "assertTypeScriptSourcePolicy(policy.typescriptSource);",
    "assertContains('lock.json', '\"stale\": true');",
    "assertContains('lock.json', JSON.stringify(payload));",
    "send('\"pinned\": true');",
  ].join("\n");
  const files = new Map([schema, [runner, body], ["lock.json", '{"pinned": true}']]);
  const collector = createDiagnosticCollector();
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: p => files.get(p), collector, fail: () => {},
  });
  const findings = collector.all().filter(d => d.rule === "CONTRACT-003");
  assert.equal(findings.length, 5);
  assert.ok(findings.every(d => d.severity === "error"));
  assert.deepEqual(findings.filter(d => d.message.includes("RELEASE_READINESS_CORE_URL")).map(d => d.line), [4, 6]);
  assert.equal(findings.filter(d => d.rootCause === "unverified-codec-fragment").length, 4);
  assert.equal(findings.find(d => d.line === 10).classification, "policy-violation");
});

test("shared policy fragments require a stable assertion binding and no other readers", () => {
  const source = main + [
    'process.env.NO_COLOR = "1";',
    "const url = process.env.RELEASE_READINESS_CORE_URL;",
    "const { createReleaseReadinessContext } = await import(url);",
    "const context = createReleaseReadinessContext({scriptUrl: import.meta.url, requireTrackedFiles: true});",
    "const { assertContains, assertTypeScriptSourcePolicy } = context;",
    "assertContains('lock.json', '\"enabled\": true');",
    "const policy = { mode, typescriptSource: { staticAnalysis: { files: [",
    "  { path: 'lock.json', required: ['\"enabled\": true'] },",
    "] } } };",
    "if (check) assertTypeScriptSourcePolicy(policy.typescriptSource);",
  ].join("\n");
  const check = body => inspect(new Map([schema, [runner, body], ["lock.json", '{"enabled": true}']]));
  assert.deepEqual(check(source), []);
  for (const bad of [
    source.replace("process.env.NO_COLOR", "process.env.RELEASE_READINESS_CORE_URL"),
    source.replace("const url", "const process = local; const url"),
    source.replace("import(url)", "import('./unreviewed.mjs')"),
    source.replace("const { assertContains", "patch(context); const { assertContains"),
    source.replace("requireTrackedFiles: true", "requireTrackedFiles: false"),
    source.replace("const policy", "let policy"),
    source.replace("{ mode,", "{ ...mode,"),
    source.replace("enabled", "missing"),
    source + "\nsend(policy);", source + "\nsend(policy.typescriptSource);",
    source + "\nconst assertNoTemplateMarkers = send; assertNoTemplateMarkers(policy);",
    source + "\nJSON.stringify(policy);",
  ]) assert.match(check(bad).join(), codec, bad);
});

test("package fixture writes require a proven local receiver and a closed callback", () => {
  const path = "scripts/metadata.test.mjs";
  const source = [
    'import test from "node:test"; import assert from "node:assert/strict";',
    'function build(run) { const data = { exports: {} }; run({ data }); }',
    'test("metadata", () => build(({ data }) => { data.exports = { default: data.exports }; assert.ok(data.exports); }));',
  ].join("\n");
  const scan = (body) => inspect(new Map([schema, [path, body]]));
  assert.deepEqual(scan(source), []);
  assert.deepEqual(scan(source.replace("run({ data })", "run({ path: join(root), data })")), []);
  assert.deepEqual(scan(source.replace("build(({ data }) => {", "build(() => { const data = { exports: {} };")), []);
  assert.match(scan(source.replace("{ exports: {} }", "module").replace("data.exports =", 'data["exports"] =')).join(), /public API/u);
  for (const invalid of [
    source.replace("run({ data })", "run({ data, data: other })"),
    source.replace("run({ data })", "run({ data, ...other })"),
    source.replace("{ exports: {} }", "module"), source.replace("{ exports: {} }", "unknown"),
    source.replace("const data", "let data"), source.replace("run({ data })", "run({ data: other })"),
    source.replace("run({ data })", "run({ data }); run(other)"),
    source.replace("data.exports =", "data = other; data.exports ="),
    source.replace("data.exports =", "globalThis.exports ="), source + "\nbuild = other;",
    source + "\nmodule.exports = handler;", source + "\nexports.api = handler;",
  ]) assert.match(scan(invalid).join(), /public API/u, invalid);
});
