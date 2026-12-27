// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { aliasExposures, generatedPackageExports, privateLocalImports } from "../scripts/javascript-module-scope.mjs";
import { exposedModules, javascriptRoles, localModuleNames, roleExport } from "../scripts/javascript-roles.mjs";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";
import { tokenize } from "../scripts/protobuf-lex.mjs";

test("only a closed test can consume an awaited JSON response directly in a strict assertion", () => {
  const helper = "support/observe.mjs";
  const files = new Map([
    ["api.proto", "message Item {}"],
    ["package.json", '{"private":true,"exports":{}}'],
    ["tests/items.mjs", 'import assert from "node:assert/strict"; import { observe } from "../support/observe.mjs"; assert.ok(await observe());'],
  ]);
  const body = 'import assert from "node:assert/strict"; export async function observe() { ' +
    'const response = await fetch(url); assert.deepEqual(await response.json(), {ok: true}); }';
  function scan(text) {
    files.set(helper, text);
    const found = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: p => files.get(p), fail: m => found.push(m) });
    return found.filter(m => m.includes(helper) && m.includes("handwritten JSON"));
  }
  assert.deepEqual(scan(body), []);
  const observation = body.replace("assert.deepEqual(await response.json()", "const record = await response.json(); assert.deepEqual(record");
  assert.deepEqual(scan(observation), []);
  for (const change of [
    observation.replace("const record", "let record"),
    observation.replace("assert.deepEqual", "save(record); assert.deepEqual"),
    observation.replace("assert.deepEqual", "retain({record}); assert.deepEqual"),
    observation.replace("assert.deepEqual", "const writer = () => record; assert.deepEqual"),
  ]) assert.equal(scan(change).length, 1);
  assert.deepEqual(scan(body.replace("deepEqual(await response.json()", "equal((await response.json()).ok")), []);
  assert.deepEqual(scan(body.replace("response.json()", "(await fetch(url)).json()")), []);
  const presence = body.replace("await response.json()", 'Object.hasOwn(await response.json(), "ok")');
  assert.deepEqual(scan(presence), []);
  assert.deepEqual(scan(body.replace("await fetch(url)", "flag ? await fetch(url) : await other()")), []);
  for (const change of [
    presence.replace("observe()", "observe(Object)"),
    presence.replace("const response", "Object.hasOwn = consume; const response"),
    body.replace("await fetch(url)", "flag ? await fetch(url) : other"),
    body.replace("node:assert/strict", "./fake.mjs"),
    body.replace("observe()", "observe(assert)"),
    body.replace("const response", "assert.deepEqual = consume; const response"),
    body.replace("const response", "let response"),
    body.replace("await fetch(url)", "codec"),
    body.replace("response.json()", "response.json(payload)"),
    body.replace("await response.json()", "decode(await response.json())"),
    body.replace("await response.json()", "JSON.parse(input)"),
    body.replace("await response.json()", "JSON.stringify(payload)"),
    body.replace("assert.deepEqual", "return assert.deepEqual"),
    body.replace("assert.deepEqual", "return await response.json(); assert.deepEqual"),
  ]) assert.equal(scan(change).length, 1, change);
  files.set("src/app.ts", 'import { observe } from "../support/observe.mjs";');
  assert.equal(scan(body).length, 1);
  files.delete("src/app.ts");
  files.delete("tests/items.mjs");
  assert.equal(scan(body).length, 1);
});

test("an isolated test vector can be named for its RPC without declaring that RPC", () => {
  const path = "vectors/account.mjs";
  const entry = "tests/roundtrip.mjs";
  const files = new Map([
    ["package.json", '{"private":true,"exports":{}}'],
    [entry, 'import assert from "node:assert/strict"; import { READ_ACCOUNT } from "../vectors/account.mjs"; assert.ok(READ_ACCOUNT);'],
    [path, ""],
    ["service.proto", "message Item {} service Accounts { rpc ReadAccount (Item) returns (Item); }"],
  ]);
  const vector = 'export const READ_ACCOUNT = "CgFh";';
  function scan(source) {
    files.set(path, source);
    const found = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: p => files.get(p), fail: m => found.push(m) });
    return found.filter(m => m.includes(path)).join("\n");
  }
  assert.equal(scan(vector), "");
  assert.equal(scan("export const READ_ACCOUNT = 'CgFh';"), "");
  assert.match(scan(vector + " JSON.parse(input);"), /handwritten JSON/u);
  assert.match(scan(`export const READ_ACCOUNT = '{"id":1}';`), /handwritten JSON/u);
  for (const changed of [
    'export function READ_ACCOUNT() {}', 'export const READ_ACCOUNT = () => "CgFh";',
    'export const READ_ACCOUNT = handler;', 'export const READ_ACCOUNT = `value`;',
    'export const READ_ACCOUNT = "CgFh" && handler;', 'export const READ_ACCOUNT = "CgFh", expose = handler;',
    'export const ITEM = "CgFh";',
  ]) assert.match(scan(changed), /handwritten public API/u, changed);
  files.set("app.js", 'import { READ_ACCOUNT } from "./vectors/account.mjs";');
  assert.match(scan(vector), /handwritten public API/u);
  files.delete("app.js");
  files.set("package.json", '{"private":true,"exports":{"./account":"./vectors/account.mjs"}}');
  assert.match(scan(vector), /handwritten public API/u);
  files.set("package.json", '{"private":true,"exports":{}}');
  files.delete(entry);
  files.set("scripts/build.mjs", 'import { READ_ACCOUNT } from "../vectors/account.mjs"; process.stdout.write(READ_ACCOUNT);');
  assert.match(scan(vector), /handwritten public API/u);
});

test("private package conditions require tracked and package-local branches", () => {
  const files = new Set(["examples/cli/platform/node.mjs", "examples/cli/platform/web.mjs"]);
  const safe = { "#platform": { default: "./platform/node.mjs", browser: "./platform/web.mjs" } };
  assert.equal(privateLocalImports(safe, "examples/cli", files), true);
  for (const mapped of [
    { "#platform": "./platform/*.mjs" },
    { "#platform": "../cli/platform/node.mjs" },
    { "#platform": { browser: "./platform/missing.mjs", default: "./platform/node.mjs" } },
    { "#platform": { default: "./platform/node.mjs", browser: "some-external-package" } },
  ]) assert.equal(privateLocalImports(mapped, "examples/cli", files), false);
  assert.equal(privateLocalImports(safe, "", files), false);
  assert.equal(privateLocalImports(safe, "examples/cli", files, file => !file.endsWith("node.mjs")), false);
  files.add("examples/cli/platform/package.json");
  assert.equal(privateLocalImports(safe, "examples/cli", files), false);
});

test("explicit exports close a private tools package only with verified leaf files", () => {
  const files = new Set(["out/contract.ts", "out/contract.js"]);
  const generated = { "./contract": { types: "./out/contract.ts", import: "./out/contract.js" } };
  assert.equal(generatedPackageExports(generated, ".", files), true);
  assert.equal(generatedPackageExports(generated, ".", new Set(["out/contract.js"])), false);
  assert.equal(generatedPackageExports({ "./*": { import: "./out/contract.js" } }, ".", files), false);
});

test("configuration aliases expose only their possible targets and ambiguous targets fail closed", () => {
  const candidates = new Set(["scripts/support.mjs", "apps/docs/helper.mjs", "scripts/fixture/index.mjs"]);
  const find = options => [...aliasExposures("apps/docs/tsconfig.json", JSON.stringify({ compilerOptions: options }), candidates)];
  assert.deepEqual(find({ paths: { "@/*": ["./*"] }, plugins: [{ name: "editor" }] }), ["apps/docs/helper.mjs"]);
  assert.deepEqual(find({ paths: { "@fixture": ["../../scripts/fixture"] } }), ["scripts/fixture/index.mjs"]);
  assert.deepEqual(find({ paths: { "@bufbuild/protobuf": ["./node_modules/@bufbuild/protobuf/dist/esm/index.d.ts"] } }), []);
  assert.deepEqual(find({ paths: { "test/*": ["./@scope/../*"] } }), [...candidates]);
  candidates.add("apps/docs/@scope/check.mjs");
  assert.deepEqual(find({ paths: { "test/*": ["./@scope/*"] } }), ["apps/docs/@scope/check.mjs"]);
  assert.deepEqual(find({ baseUrl: "../../scripts" }), ["scripts/support.mjs", "scripts/fixture/index.mjs"]);
  assert.deepEqual(find({ paths: { "@fixture/*": ["./*/../fixture"] } }), [...candidates]);
  assert.deepEqual([...aliasExposures("apps/docs/tsconfig.json", '{"extends":"external"}', candidates)], [...candidates]);
});

test("member calls named export do not publish an assertion runner or its helpers", () => {
  const entry = "tests/exercise.mjs";
  const helper = "tests/compare.mjs";
  const source = 'import assert from "node:assert/strict"; import { check } from "./compare.mjs"; ' +
    'import { generateKeyPairSync } from "node:crypto"; const { publicKey } = generateKeyPairSync("ed25519"); ' +
    'assert.ok(check(publicKey.export({format:"jwk"})));';
  const files = new Map([
    ["package.json", '{"private":true,"exports":{}}'],
    [helper, "export function check(value) { return value !== null; }"],
  ]);
  function role(body) {
    files.set(entry, body);
    return javascriptRoles({
      trackedFiles: new Set(files.keys()), readText: path => files.get(path),
      generated: new Set(), commands: new Set(), decode: value => value,
    })?.roles.get(helper);
  }
  assert.equal(role(source), "test");
  for (const declaration of [
    "export { check };", "export default publicKey;", 'export * from "./compare.mjs";',
    "export async function run() {}", "export const compare = check;",
  ]) assert.equal(role(source + declaration), undefined, declaration);
  files.set("src/service.mjs", 'import "../tests/compare.mjs";');
  assert.equal(role(source), undefined);
  files.set("src/service.mjs", "await import(process.env.MODULE);");
  assert.equal(role(source), undefined);
});

test("fixed URL imports expose their targets and transitive helpers without exposing unrelated tests", () => {
  const helper = "tests/support.mjs";
  const caller = "src/main.ts";
  const wrapper = "tests/wrapper.mjs";
  const roles = new Set([helper, wrapper]);
  const edges = new Map([[wrapper, new Set([helper])]]);
  const source = `const base = new URL("../services/", import.meta.url);
    await import(new URL("storage/reader.mjs", base).href);
    await import(new URL("../other/runtime.mjs", import.meta.url).href);`;
  function exposed(body) {
    return exposedModules({
      trackedFiles: new Set([caller, ...roles]), generated: new Set(), commands: new Set(),
      readText: name => name === caller ? body : "", decode: text => text,
    }, roles, edges).has(helper);
  }
  assert.equal(exposed(source), false);
  for (const change of [
    source.replace("reader.mjs", "support.mjs"), source.replace("runtime.mjs", "wrapper.mjs"),
    source.replace("reader.mjs", "wra\\u0070per.mjs"),
    source.replace("const base", "let base"), source.replace("import.meta.url", "settings.root"),
    source.replace('"storage/reader.mjs"', "settings.module"),
    source.replace('"storage/reader.mjs"', '"storage/" + file'),
    source.replace(".href", ".pathname"), source.replace("base).href", "other).href"),
    "import { URL } from 'other'; " + source, source + " URL.prototype.href = name;",
    source + " base.pathname = input;", source + " save(base);",
    source + " await import(variable);", source + " require(variable);",
    source + " { const URL = custom; await import(new URL('other.mjs', base).href); }",
  ]) assert.ok(exposed(change), change);
});

test("private generator helpers still lose their role when reached by public modules", () => {
  const files = new Map([
    ["package.json", '{"private":true,"exports":{"./contract":{"import":"./gen/contract.js"}}}'],
    ["gen/contract.js", "export const generated = 1;"],
    ["scripts/tool.mjs", 'import value from "./support.mjs"; process.stdout.write(String(value));'],
    ["scripts/support.mjs", "const adapter = { enabled: true }; export default adapter;"],
    ["apps/docs/tsconfig.json", '{"compilerOptions":{"paths":{"@/*":["./*"]}}}'],
  ]);
  const roles = generated => javascriptRoles({
    trackedFiles: new Set(files.keys()), generated, commands: new Set(["scripts/tool.mjs"]),
    readText: path => files.get(path) ?? "", decode: text => text,
  })?.roles ?? new Map();
  const verified = new Set(["gen/contract.js"]);
  assert.equal(roles(verified).get("scripts/support.mjs"), "tool");
  assert.equal(roles(new Set()).has("scripts/support.mjs"), false);
  const manifest = files.get("package.json") ?? "";
  files.set("package.json", '{"private":true,"exports":{},"imports":{"#helper":"./scripts/support.mjs"}}');
  assert.equal(roles(verified).has("scripts/support.mjs"), false);
  files.set("package.json", manifest);
  files.set("sdk/src/module.ts", 'export { default } from "../../scripts/support.mjs";');
  assert.equal(roles(verified).has("scripts/support.mjs"), false);
});

test("closed tooling recognizes only local default objects and read-only exports metadata", () => {
  const parse = text => tokenize(text, "mjs", (line, reason) => assert.fail(`${line}: ${reason}`));
  const schema = { operations: new Set(), names: new Map() };
  const allows = text => {
    const tokens = parse(text);
    return roleExport(tokens, tokens.findIndex(token => token.value === "export"), "tool", schema);
  };
  assert.equal(allows("const adapter = { enabled: true }; export default adapter;"), true);
  assert.equal(allows("const adapter = { enabled: true }.enabled; export default adapter;"), false);
  assert.equal(allows("function build() { const adapter = {}; } export default adapter;"), false);
  assert.equal(allows('import adapter from "./service.mjs"; export default adapter;'), false);
  const metadata = parse("const values = descriptor.exports.flatMap(binding => binding.values);");
  const mutation = parse("module.exports.some(callback); descriptor.exports.push(binding);");
  assert.equal(localModuleNames(metadata).size, 1);
  assert.equal(localModuleNames(mutation).size, 0);
});

test("Cargo config path quoting requires a bound string and an isolated TOML assignment", () => {
  const file = "scripts/inspect.mjs";
  const scan = text => {
    const files = new Map([
      ["schema.proto", "message Entry {}"],
      [file, text],
      [".github/workflows/verify.yml", "jobs:\n  verify:\n    steps:\n      - run: node " + file + "\n"],
    ]);
    const messages = [];
    assertProtobufSources({
      trackedFiles: new Set(files.keys()), readText: name => files.get(name), fail: message => messages.push(message),
    });
    return messages;
  };
  const body = [
    'import path from "node:path"; import { spawnSync as run } from "node:child_process";',
    'const args = []; const dir = path.join(root, folder);',
    'args.push("--config", `patch.crates-io.\'${dep.name}\'.path=${JSON.stringify(dir)}`);',
    'run("cargo", ["check", ...args]);',
  ].join("\n");
  const wrapped = body.replace("spawnSync as run", "spawnSync")
    .replace('run("cargo", ["check", ...args]);', [
      "function run(cmd, argv) { return spawnSync(cmd, argv); }",
      'const fetchArgs = ["fetch", ...args];',
      'if (args.length === 0) fetchArgs.push("--locked");',
      'run("cargo", fetchArgs);',
    ].join("\n"));
  assert.deepEqual(scan(body), []);
  assert.deepEqual(scan(wrapped), []);
  const returned = body.replace("const args", "function patch() { const args")
    .replace('run("cargo"', 'return args; } const args = patch(); run("cargo"');
  assert.deepEqual(scan(returned), []);
  assert.match(scan(returned + "send(patch());").join(), /handwritten JSON/u);
  assert.match(scan(returned + "send(args);").join(), /handwritten JSON/u);
  for (const bad of [
    wrapped + "send(fetchArgs);", wrapped + "run = send;", wrapped.replace("return spawnSync", "send(argv); return spawnSync"),
    body.replace("node:path", "./path.mjs"), body.replace("dir)", "payload)"),
    body.replace("dep.name", "JSON.stringify(dep)"), body.replace("--config", "--data"),
    body.replace("const dir", "let dir"), body + "send(args);", body + "path.join = other;",
    body + "send(JSON.stringify(dir));", body.replace("cargo", "other"), body.replace("run(", "send("),
    body + 'import other from "node:path"; other.join = send;',
  ]) assert.match(scan(bad).join(), /handwritten JSON/u, bad);
});

test("a declared nested output root preserves source and emitted exports with root conditions and licenses", () => {
  const output = "src/generated/package";
  const entry = "./" + output + "/src/generated/index";
  const pkg = { type: "module", files: [output, "LICENSE-MIT", "LICENSE-APACHE"],
    exports: { import: entry + ".js", types: entry + ".d.ts" } };
  const compile = { compilerOptions: { rootDir: ".", outDir: output, declaration: true } };
  const index = 'export { api } from "../../helper.js";';
  const files = new Map([
    ["api.proto", "message Transfer {}"], ["client/package.json", JSON.stringify(pkg)],
    ["client/tsconfig.package.json", JSON.stringify(compile)],
    ["client/src/generated/index.ts", index],
    ["client/helper.ts", "export function helper() {}\nexport function api() {}\nexport type Mode = 'x' | 'y';"],
  ]);
  const artifacts = new Map([
    ["client/" + output + "/src/generated/index.js", index],
    ["client/" + output + "/src/generated/index.d.ts", index],
    ["client/" + output + "/helper.js", "export function api() {} export function helper() {}"],
    ["client/" + output + "/helper.d.ts", "export declare function api(): void; export declare function helper(): void;"],
  ]);
  const scan = () => {
    const found = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: p => files.get(p),
      readPackageModule: p => artifacts.get(p), fail: m => found.push(m) });
    return found.filter(m => m.includes("helper.ts")).map(m => Number(m.match(/helper.ts":(\d+)/u)[1]));
  };
  assert.deepEqual(scan(), [2]);
  for (const change of [
    { exports: { ...pkg.exports, ".": pkg.exports } }, { files: [output, "source"] },
    { exports: { import: "./outside.js" } }, { main: "./helper.ts" },
  ]) {
    files.set("client/package.json", JSON.stringify({ ...pkg, ...change }));
    assert.ok(scan().includes(1));
  }
  files.set("client/package.json", JSON.stringify(pkg));
  files.set("client/src/generated/index.ts", 'export { helper as api, type Mode } from "../../helper.js";');
  assert.deepEqual(scan(), [1, 2, 3]);
  files.set("client/src/generated/index.ts", index);
  files.delete("client/tsconfig.package.json");
  assert.ok(scan().includes(1));
});

test("a local configuration base and a managed core import cannot conceal additional loaders", () => {
  const file = "scripts/release/inspect.mjs";
  const runner = "scripts/check.mjs";
  const source = "const url = process.env.RELEASE_READINESS_CORE_URL; const {createReleaseReadinessContext} = await import(url);";
  const files = new Map([
    [file, "export function inspect() {}"], [runner, source],
    ["app/tsconfig.json", '{"compilerOptions":{"strict":true}}'],
    ["app/tsconfig.package.json", '{"extends":"./tsconfig.json","compilerOptions":{"declaration":true}}'],
  ]);
  const roles = () => javascriptRoles({ trackedFiles: new Set(files.keys()), generated: new Set(),
    commands: new Set([file]), readText: p => files.get(p), decode: text => text })?.roles;
  assert.equal(roles().get(file), "tool");
  for (const loader of [source + "await import(other);", source + "require(other);",
    "process.env.RELEASE_READINESS_CORE_URL = url; " + source, source.replace("CORE_URL", "CUSTOM")]) {
    files.set(runner, loader);
    assert.equal(roles().has(file), false);
  }
  files.set(runner, source);
  files.set("app/tsconfig.json", '{"compilerOptions":{"paths":{"*":["../scripts/release/*"]}}}');
  assert.equal(roles().has(file), false);
});

test("a Zod JSON validator accepts existing data and confers no codec authority", () => {
  const validator = 'import {z} from "zod"; const result = z.json().safeParse(value);';
  const run = body => {
    const files = new Map([["schema.proto", "message Entry {}"], ["package.json", '{"dependencies":{"zod":"4.1.0"}}'], ["src/code.ts", body]]);
    const found = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: p => files.get(p), fail: m => found.push(m) });
    return found.join();
  };
  assert.equal(run(validator), "");
  for (const bad of [validator.replace('"zod"', '"other"'), validator.replace("safeParse", "stringify"),
    validator + " z.json = decode;", validator + " response.json();", validator + " JSON.parse(input);"]) {
    assert.match(run(bad), /JSON/u);
  }
});

function workerPackage() {
  const pkg = {
    type: "module", exports: { import: "./out/index.js", types: "./out/index.d.ts" }, files: ["out"],
    scripts: { test: "tsc --project tsconfig.test.json && node --test .build/tests/*.test.js" },
  };
  const build = { compilerOptions: { rootDir: ".", outDir: "out", declaration: true }, exclude: ["tests"] };
  const suite = { compilerOptions: { rootDir: ".", outDir: ".build", noEmit: false }, include: ["tests/**/*.ts"] };
  const files = new Map([
    ["api.proto", "message Transfer {}"], ["client/package.json", JSON.stringify(pkg)],
    ["client/tsconfig.package.json", JSON.stringify(build)], ["client/tsconfig.test.json", JSON.stringify(suite)],
    ["client/index.ts", 'export function api() {}'], ["client/guard.ts", "export function check() {}"],
    ["client/tests/check.test.ts", 'import { test } from "node:test"; import { run } from "./helper.ts"; test("check", run);'],
    ["client/tests/helper.ts", "export async function run() {}"],
  ]);
  const artifacts = new Map([
    ["client/out/index.js", "export function api() {}"], ["client/out/index.d.ts", "export declare function api(): void;"],
    ["client/out/guard.js", "export function check() {}"], ["client/out/guard.d.ts", "export declare function check(): void;"],
  ]);
  function scan() {
    const found = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: p => files.get(p),
      readPackageModule: p => artifacts.get(p), fail: m => found.push(m) });
    return found.join("\n");
  }
  return { files, artifacts, scan };
}

test("only isolated fixtures reached from real tests can export test helpers", () => {
  const { files, scan } = workerPackage();
  const worker = "client/tests/worker.ts";
  files.set(worker, 'import module from "./native.wasm"; export class LocalFixture { fetch() {} } export default { fetch() {} };');
  files.set("client/tests/wasm.d.ts", "declare module '*.wasm' { const module: WebAssembly.Module; export default module; }");
  files.set("host/tests/provider.mjs", 'import test from "node:test"; test("worker", () => new URL("../../client/tests/worker.ts", import.meta.url));');
  assert.doesNotMatch(scan(), /tests\/.*handwritten public API/u);
  files.set("client/guard.ts", 'import "./tests/worker.js"; export function check() {}');
  assert.match(scan(), /worker.ts.*handwritten public API/u);
  files.set("client/tests/helper.ts", "export async function run() { return JSON.parse(input); }");
  assert.match(scan(), /helper.ts.*handwritten JSON/u);
  files.delete("client/tests/check.test.ts");
  assert.match(scan(), /helper.ts.*handwritten public API/u);
});

test("fixture exports are checked against RPCs even when the schema is indexed last", () => {
  const { files, scan } = workerPackage();
  const helper = "client/tests/helper.ts";
  files.set(helper, "export function* run() { yield 1; }");
  assert.doesNotMatch(scan(), /helper.ts.*handwritten public API/u);
  files.set("service.proto", "service Actions { rpc Run (Transfer) returns (Transfer); }");
  assert.match(scan(), /helper.ts.*handwritten public API/u);
  files.set(helper, "export async function* run() { yield 1; }");
  assert.match(scan(), /helper.ts.*handwritten public API/u);
});

test("test compilation proof fails closed without a distinct build or with an exposed module", () => {
  for (const key of ["tsconfig.test.json", "tsconfig.package.json", "package.json"]) {
    const { files, scan } = workerPackage();
    files.delete("client/" + key);
    assert.match(scan(), /helper.ts.*handwritten public API/u);
  }
  const { files, scan } = workerPackage();
  files.set("client/index.ts", 'export { run } from "./tests/helper.js";');
  assert.match(scan(), /helper.ts.*handwritten public API/u);
});

test("HTTP handle alternatives must be private return annotations, without a schema duplicate", () => {
  const { files, scan } = workerPackage();
  const alias = "type CheckedRequest = Readonly<{status: 'ok'; request: Request}> | Readonly<{status: 'bad'; response: Response}>;";
  const body = alias + " export function check(): CheckedRequest { throw failure; }";
  files.set("client/guard.ts", body);
  assert.doesNotMatch(scan(), /guard.ts.*contract type/u);
  for (const source of [body.replace("Response", "string"), "export " + body,
    body.replace("check()", "check(x: CheckedRequest)"), body + " type Leak = CheckedRequest;"]) {
    files.set("client/guard.ts", source);
    assert.match(scan(), /guard.ts.*contract type/u);
  }
  files.set("client/guard.ts", body);
  files.set("api.proto", "message CheckedRequest {}");
  assert.match(scan(), /guard.ts.*contract type/u);
});

const vectorFixture = `
    import { createHash } from "node:crypto";
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    const input = readFileSync(join(root, "vectors/input.binpb"));
    const result = JSON.parse(readFileSync(join(root, "vectors/result.protojson"), "utf8"));
    if (createHash("sha256").update(input).digest("base64") !== result.digest) { throw new VectorError(); }
  `;

test("a ProtoJSON vector field can only feed a single independent binary digest assertion", () => {
  const fixture = vectorFixture;
  const scan = (source, file = "scripts/verify_vectors.mjs") => {
    const files = new Map([
      ["schema.proto", "message Transfer {}"], [file, source],
      [".github/workflows/verify.yml", "jobs:\n  verify:\n    steps:\n      - run: node " + file + "\n"],
    ]);
    const found = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: p => files.get(p), fail: m => found.push(m) });
    return found.join("\n");
  };
  assert.equal(scan(fixture), "");
  for (const source of [
    fixture + "use(result);", fixture.replace("node:crypto", "./crypto.mjs"),
    fixture.replace("throw new VectorError()", "consume()"), fixture.replace("result.protojson", "result.json"),
    fixture.replace("input.binpb", "input.json"), fixture.replace("sha256", "sha1"),
    fixture.replace("!==", "==="), fixture.replace("const result", "let result"),
  ]) assert.match(scan(source), /handwritten JSON/u);
  assert.match(scan(fixture, "src/codec.mjs"), /handwritten JSON/u);
});

test("a missing compiler pin blocks tool verification without asserting a confirmed codec", async t => {
  const root = mkdtempSync(join(tmpdir(), "tool-compiler-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(new URL("../scripts", import.meta.url), join(root, "scripts"), { recursive: true });
  // Force an unverified compiler even if node_modules exists above the fixture.
  const dependency = join(root, "node_modules", "typescript-compiler-api");
  mkdirSync(dependency, { recursive: true });
  writeFileSync(join(dependency, "index.js"), "module.exports = {};");
  const isolated = file => import(pathToFileURL(join(root, "scripts", file)).href);
  const { assertProtobufSources: inspect } = await isolated("protobuf-source.mjs");
  const { createDiagnosticCollector } = await isolated("diagnostics.mjs");
  const collector = createDiagnosticCollector();
  const files = new Map([
    ["schema.proto", "message Transfer {}"],
    ["scripts/verify.mjs", vectorFixture],
    ["src/codec.mjs", vectorFixture],
    [".github/workflows/verify.yml", "jobs:\n  test:\n    steps:\n      - run: node scripts/verify.mjs\n"],
  ]);
  const errors = [];
  inspect({ trackedFiles: new Set(files.keys()), readText: path => files.get(path), collector,
    fail: message => errors.push(message) });
  assert.equal(errors.length, 2);
  const tool = collector.all().find(d => d.file === "scripts/verify.mjs");
  assert.equal(tool.rule, "CONTRACT-003");
  assert.equal(tool.severity, "error");
  assert.equal(tool.classification, "insufficient-verification-evidence");
  assert.match(tool.message, /pinned TypeScript compiler/u);
  assert.equal(collector.all().find(d => d.file === "src/codec.mjs").rootCause, "handwritten-wire-codec");
});
