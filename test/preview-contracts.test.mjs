// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { assertionOperand, licensingSites, workspaceQuotes } from "../scripts/javascript-release-observations.mjs";
import test from "node:test";
import { classSurface, constructorService, previewContracts } from "../scripts/preview-contracts.mjs";
import { observedReleaseImports, packageChecks } from "../scripts/preview-package.mjs";
import { compiledFiles } from "../scripts/preview-compiler.mjs";
import { compiler, parseTool } from "../scripts/typescript-compiler.mjs";

test("a class needs both a fieldless handle and its own creation operation", () => {
  const schema = "message Engine {} message SessionCreation { string label = 1; } " +
    "service SessionMethods { rpc Create(SessionCreation) returns (Engine); }";
  const inspect = text => constructorService(text, "SessionMethods", "Engine");
  assert.equal(inspect(schema), true);
  for (const change of [
    schema.replace("Engine {}", "Engine { bytes payload = 1; }"),
    schema.replace("SessionCreation)", "Other)"), schema.replace("returns (Engine)", "returns (Other)"),
    schema.replace("rpc Create", "rpc Read"), schema + " message Engine {}",
    "message Other {" + schema + "}", "// " + schema, 'option java_package = "' + schema + '";',
    "}" + schema, schema.slice(0, -1),
  ]) assert.equal(inspect(change), false, change);
});

test("class evidence checks the implementation and the entire generated equality test", () => {
  const ts = compiler();
  const parse = text => ts.createSourceFile("host.ts", text, ts.ScriptTarget.Latest, true);
  const implementation = "export class Engine implements SessionMethods { #value: string; " +
    "constructor(value: string) { this.#value = value; } read() { return this.#value; } }";
  const proof = "type SessionMethodsCheck = EqualSurface<Exact<" +
    "[keyof Engine, ConstructorParameters<typeof Engine>, CallSignatures<Engine>], " +
    "[keyof SessionMethods, [value: string], CallSignatures<SessionMethods>]>>;";
  const verify = (source, evidence) => classSurface(parse(source).statements[0], parse(evidence), "SessionMethods");
  assert.equal(verify(implementation, proof), true);
  for (const change of [
    implementation.replace("#value:", "value:"), implementation.replace("read()", "toJSON()"),
    implementation.replace("read()", "static read()"), implementation.replace("value: string)", "public value: string)"),
    implementation.replace("implements", "extends"), implementation.replace("SessionMethods", "Other"),
    implementation.replace("export class", "export default class"),
  ]) assert.equal(verify(change, proof), false, change);
  for (const change of [
    proof.replace("typeof Engine", "typeof Other"), proof.replace("keyof Engine", "keyof Other"),
    proof.replace("[value: string]", "any"), proof.replace("[value: string]", "[value: unknown]"),
    proof.replace("CallSignatures<SessionMethods>", "CallSignatures<Engine>"),
    proof.replace("Exact", "Partial"), proof + proof, "// " + proof,
  ]) assert.equal(verify(implementation, change), false, change);
});

test("source names alone cannot certify a preview package or mutate existing binder proofs", () => {
  const path = "scripts/check-package.mjs";
  const trackedFiles = new Set([path, "scripts/contracts/reallyme/agents/native/v1/workflow_ports.proto"]);
  const input = { trackedFiles, generated: new Set(), readText: assert.fail };
  const bindings = new Map([["original.ts", new Set([9])]]);
  assert.equal(previewContracts(input, bindings), undefined);
  assert.deepEqual([...bindings], [["original.ts", new Set([9])]]);
  assert.equal(packageChecks(input, path), undefined);
});

test("both strict builds must actually compile every reviewed source in the isolated root", () => {
  const root = "/private/isolated";
  const required = ["generated/ports.ts", "implementation.ts"];
  const list = required.map(name => root + "/" + name).join("\n");
  assert.equal(compiledFiles(list, root, required), true);
  for (const change of [
    "", list.split("\n")[0], list.replace("ports.ts", "ports.d.ts"),
    list + "\n/tmp/ambient.d.ts", list + "\n" + root + "/../other.ts",
    list.replace(root, root + "-other"),
  ]) assert.equal(compiledFiles(change, root, required), false);
});

// Test the inner proof without the package digest. Otherwise any source
// mutation would fail before checking the consumer's actual control flow.
function exercise(source) {
  const tool = parseTool(source, 128);
  assert.ok(tool);
  return [...observedReleaseImports(tool, "./mode.mjs")].sort();
}

test("only directly registered tests observe a release operation", () => {
  const imports = `import test from "node:test";
    import assert from "node:assert/strict";
    import { use } from "./mode.mjs";`;
  const run = body => imports + `\ntest("exercise", (t) => { ${body} });`;
  const check = "assert.equal(use(), true);";
  const direct = run(check);
  assert.deepEqual(exercise(direct), ["use"]);
  assert.deepEqual(exercise(run("assert.throws(() => use());")), ["use"]);
  assert.deepEqual(exercise(run("assert.doesNotThrow(() => { use(); });")), ["use"]);
  assert.deepEqual(exercise(direct.replace("import test", "import {test}")), ["use"]);
  for (const altered of [
    imports + "void use;", imports + "const unused = () => use();", imports + check,
    direct.replace('test("exercise"', 'test.skip("exercise"'),
    direct.replace('test("exercise"', 'test.todo("exercise"'),
    direct.replace("(t) =>", "{ skip: true }, (t) =>"),
    direct.replace('test("exercise"', 'if (false) test("exercise"'),
    direct.replace("node:test", "./test.mjs"), direct.replace("node:assert/strict", "./assert.mjs"),
    direct.replace("./mode.mjs", "./other.mjs"), direct.replace("{ use }", "{ other as use }"),
    run("void use;"), run("const unused = () => use();"), run("const ignored = use();"),
    run("const alias = use; assert.equal(alias(), true);"), run("assert.equal(use, use);"),
    run("assert.equal(true, true, use());"), run("assert.equal(false && use(), false);"),
    run("assert.equal(use?.(), true);"), run("assert.throws(() => () => use());"),
    run("assert.throws(async () => use());"), run("assert.throws(() => { return; use(); });"),
    run("const use = () => true; " + check), run("const assert = fake; " + check),
    run("if (false) " + check), run("return; " + check), run("throw problem; " + check),
    run("t.skip(); " + check), run("t.after(() => { " + check + " });"),
  ]) assert.deepEqual(exercise(altered), [], altered);
});

test("mode, sequence and typed error evidence requires an observed operand", () => {
  const imports = `import test from "node:test";
    import assert from "node:assert/strict";
    import { shouldRunArtifactChecks, ReleaseReadinessMode, validatePublishInventory,
      APPROVED_PUBLISH_SEQUENCE, CratesReleaseError } from "./mode.mjs";`;
  const source = imports + `
    test("mode", () => {
      assert.equal(shouldRunArtifactChecks(ReleaseReadinessMode.full), true);
      assert.deepEqual(validatePublishInventory([]), APPROVED_PUBLISH_SEQUENCE.map(x => x.name));
      assert.throws(() => validatePublishInventory(null),
        e => e instanceof CratesReleaseError && e.code === "invalid");
    });`;
  assert.deepEqual(exercise(source), [
    "APPROVED_PUBLISH_SEQUENCE", "CratesReleaseError", "ReleaseReadinessMode",
    "shouldRunArtifactChecks", "validatePublishInventory",
  ]);
  for (const [expression, replacement, missing] of [
    ["ReleaseReadinessMode.full", "ReleaseReadinessMode.other", "ReleaseReadinessMode"],
    ["shouldRunArtifactChecks(", "unrelated(", "ReleaseReadinessMode"],
    ["validatePublishInventory([])", "[]", "APPROVED_PUBLISH_SEQUENCE"],
    ["e instanceof", "other instanceof", "CratesReleaseError"],
    ["e.code", "other.code", "CratesReleaseError"],
    ["validatePublishInventory(null)", "null", "CratesReleaseError"],
  ]) assert.ok(!exercise(source.replace(expression, replacement)).includes(missing));
});

test("a release test context can register cleanup but cannot skip, escape or be captured", () => {
  const imports = `import { test } from "node:test";
    import assert from "node:assert/strict";
    import { use } from "./mode.mjs";`;
  const run = body => imports + `\ntest("observe", t => { ${body} assert.equal(use(), true); });`;
  const cleanup = "t.after(() => remove());";
  const fixture = `function fixture(t) { ${cleanup} return 1; }\n`;
  const withFixture = fixture + run("const root = fixture(t);");
  assert.deepEqual(exercise(run(cleanup)), ["use"]);
  assert.deepEqual(exercise(withFixture), ["use"]);
  for (const source of [
    run("const unused = t.skip();"), run("const unused = t.todo();"),
    run("const unused = () => t.skip();"), run("const alias = t;"),
    run("const value = t['after'](() => {});"), run("const value = { t };"),
    run("const {skip} = t;"), run("const ignored = consume(t);"),
    run("const probe = Reflect.get(t, 'skip');"), run('const result = eval("t.skip()");'),
    run("t.after(() => t.todo());"), run("t.after?.(() => {});"),
    run("").replace("true);", "true); t.skip();"),
    withFixture.replace(cleanup, "t.skip();"), withFixture.replace(cleanup, "t.todo();"),
    withFixture.replace(cleanup, cleanup + " const alias = t;"),
    withFixture.replace(cleanup, cleanup + " arguments[0].skip();"),
    withFixture.replace(cleanup, cleanup + " t = fake;"),
    withFixture.replace(cleanup, cleanup + " const fn = () => t.todo();"),
    withFixture.replace(cleanup, "returnValue(t);"),
    withFixture.replace("fixture(t);", "(() => fixture(t))();"),
    withFixture + "const copy = fixture;", withFixture + "fixture = replacement;",
    withFixture + "function leak(t) { fixture(t); }", withFixture + "fixture(fake);",
    "function second(t) { " + cleanup + " }" + withFixture.replace(cleanup, "second(t);"),
  ]) assert.deepEqual(exercise(source), [], source);
});

test("a throw from an argument expression cannot prove the operation ran", () => {
  const run = argument => `import test from "node:test";
    import assert from "node:assert/strict";
    import { use } from "./mode.mjs";
    const stable = getInput();
    test("observe", () => {
      const local = fixture();
      assert.throws(() => use(${argument}));
    });`;
  assert.deepEqual(exercise(run('stable, local, [1, { name: "value", flag: true }], null')), ["use"]);
  for (const argument of [
    "(() => {throw 1})()", "throwing()", "stable.value", "local['key']", "missing",
    "...stable", "[...local]", "{ ...local }", "{ [throwing()]: 1 }", "{ n: [throwing()] }",
    "stable && throwing()", "new Error()", "1n / 0n",
  ]) assert.deepEqual(exercise(run(argument)), [], argument);
});

test("release vector comparisons cannot authorize emitted bytes or a reusable adapter", () => {
  const used = source => {
    const tool = parseTool("function check(label, ok, details) {}\n" + source, 100);
    assert.ok(tool);
    const id = tool.names.find(node => node.text === "JSON" && tool.ts.isPropertyAccessExpression(node.parent));
    assert.ok(id && tool.ts.isCallExpression(id.parent.parent));
    return assertionOperand(tool, id.parent.parent);
  };
  const compare = 'check("field order", JSON.stringify(keys) === expected);';
  const helper = "const attNorm = arr => JSON.stringify(arr.map(a => a.sig));";
  const calls = 'check("signatures", attNorm(doc) === attNorm(proof));';
  assert.equal(used(compare), true);
  assert.equal(used(helper + calls), true);
  assert.equal(used('check("proof", complete, JSON.stringify(Object.keys(proof)));'), true);
  for (const source of [
    compare.replace("check(", "emit("),
    compare.replace("stringify", "parse"),
    compare.replace("stringify(keys)", "stringify(keys, replacer)"),
    "check = emit; " + compare,
    "const expose = check; " + compare,
    "{ function check() {} " + compare + " }",
    "function shadow(JSON) { " + compare + " }",
    helper.replace("const", "let") + calls,
    compare.replace(" === expected", ""),
    compare.replace(" === expected", " == expected"),
    compare.replace("JSON.stringify(keys)", "sign(JSON.stringify(keys))"),
    'check("proof", complete, JSON.stringify(proof));',
    'const encoded = JSON.stringify(keys); check("keys", encoded === expected);',
    helper + calls + "emit(attNorm(item));",
    helper + calls + "const escape = attNorm;",
    helper + calls.replace("attNorm(doc)", "send(attNorm(doc))"),
  ]) assert.equal(used(source), false);
  const path = "scripts/release-readiness/validate_didme_vectors.mjs";
  const files = new Set([path]);
  assert.equal(packageChecks({ trackedFiles: files, commands: files, readText: () => compare }, path), undefined);
});

test("licensing sites require all seven local initializers and the exact quickstart search term", () => {
  const declarations = [
    'const matrix = JSON.parse(readFileSync(matrixPath, "utf8"));',
    'const record = JSON.parse(readFileSync(resolve(root, path), "utf8"));',
    'const metadata = JSON.parse(metadataResult.stdout);',
    'const tsManifest = JSON.parse(readFileSync(resolve(root, "packages/ts/package.json"), "utf8"));',
    'const npmLock = JSON.parse(readFileSync(resolve(root, "packages/ts/package-lock.json"), "utf8"));',
    'const tsRuntimeManifest = JSON.parse(readFileSync(resolve(root, "packages/ts-runtime/package.json"), "utf8"));',
    'const serializedTsManifest = JSON.stringify(tsManifest);',
    'requireMetadata("examples/quickstart/typescript/package.json", [',
    '  `"license": "SEE LICENSE IN ../../../${sdkLicenseFile}"`,',
    ']);',
  ].join("\n");
  const inspect = source => licensingSites(parseTool(source, 128));
  assert.equal(inspect(declarations)?.size, 8);
  for (const [from, to] of [
    ["const matrix", "let matrix"], ["metadataResult.stdout", "response.body"],
    ["ts-runtime/package.json", "other/package.json"], ["stringify(tsManifest)", "stringify(body)"],
    ["metadataResult.stdout)", "metadataResult.stdout, reviver)"], ["JSON.parse", "JSON?.parse"],
    ["requireMetadata", "publish"], ["sdkLicenseFile", "userValue"],
  ]) assert.equal(inspect(declarations.replace(from, to)), undefined, from);
  assert.equal(inspect("const JSON = custom;\n" + declarations), undefined);
  assert.ok(!inspect("JSON.parse(wire);\n" + declarations)?.has(0));
});

test("temporary Cargo paths require the two workspace positions and one private binding", () => {
  const source = [
    'const directory = `${entry.name}-${entry.version}`;',
    'memberLines.push(`  ${JSON.stringify(directory)},`);',
    'patchLines.push(`${entry.name} = { path = ${JSON.stringify(directory)} }`);',
  ].join("\n");
  const inspect = text => workspaceQuotes(parseTool(text, 128));
  assert.equal(inspect(source)?.size, 2);
  for (const change of [
    source.replace("memberLines", "output"), source.replace("patchLines", "output"),
    source.replace("const", "let"), source.replace("entry.version", "input"),
    source.replace("JSON.stringify", "JSON.parse"), "const JSON = other;\n" + source,
    "{ " + source.replace("memberLines.push", "voidFn.push") + " } { " +
      source.replace("patchLines.push", "voidFn.push") + " }",
    source + "\nsend(directory);", source.replace("memberLines", "return memberLines"),
  ]) assert.equal(inspect(change), undefined);
});
