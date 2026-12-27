// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { classSurface, constructorService, previewContracts } from "../scripts/preview-contracts.mjs";
import { packageChecks } from "../scripts/preview-package.mjs";
import { compiledFiles } from "../scripts/preview-compiler.mjs";
import { compiler } from "../scripts/typescript-compiler.mjs";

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
