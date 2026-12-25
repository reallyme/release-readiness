// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { fromJson, toBinary, toJsonString } from "@bufbuild/protobuf";
import { FileDescriptorSetSchema } from "@bufbuild/protobuf/wkt";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTempRepo, initGit, runCoreSnippet } from "./core-improvement-fixtures.mjs";
import { verifyArchitectureCapabilities } from "../scripts/architecture-capabilities.mjs";
import {
  buildCargoDependencyGraph, detectDependencyCycles, measureForwardingLayer, verifyArchitectureGraph,
} from "../scripts/architecture-graph.mjs";
import { extractProtoPrimitiveAnnotations, verifyNativePrimitiveMappings } from "../scripts/contract-primitives.mjs";
import { resolveNpmReexports } from "../scripts/npm-declarations.mjs";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";
import {
  compileProtoDescriptorSet, extractKotlinApiInventory, extractProtoDescriptorContract,
  extractRustdocPublicApi, extractSwiftSymbolGraphApi, extractTypeScriptPublishedApi, verifySemanticContracts,
} from "../scripts/semantic-analysis.mjs";

const schema = `syntax = "proto3"; package sample;
message Outer { message Key { bytes k = 1 [
  (reallyme.fixed_length) = 32, (reallyme.guarded) = true,
  (reallyme.native_primitive) = "reallyme_crypto::Key32"
]; string unrelated = 2 [json_name = "};(reallyme.fixed_length)=1;"]; } }`;
const mapping = {
  protoMessage: "sample.Outer.Key", protoField: "k", ownerCrate: "reallyme-crypto",
  nativeType: "reallyme_crypto::Key32", sourcePath: "key.rs", invariant: "fixed-length:32", guarded: true,
};

function check(overrides = {}, files = {}) {
  const sources = new Map(Object.entries({
    "key.proto": schema,
    "key.rs": "pub struct Key32(Zeroizing<[u8; 32]>);",
    "gen.rs": "pub struct Key { pub k: reallyme_crypto::Key32 }",
    ...files,
  }));
  return verifyNativePrimitiveMappings({
    mappings: [{ ...mapping, ...overrides }], trackedFiles: new Set(sources.keys()),
    protoFiles: ["key.proto"], generatedRustPaths: ["gen.rs"], readText: path => sources.get(path),
  });
}

test("inline nested fields bind only the declared primitive and actual generated field", () => {
  const annotations = extractProtoPrimitiveAnnotations("key.proto", schema);
  assert.deepEqual(annotations.map(a => a.message), ["sample.Outer.Key"]);
  assert.equal(check().ok, true);
  for (const overrides of [
    { protoField: "other" }, { sourcePath: null }, { invariant: "fixed-length:8" },
    { guarded: false }, { ownerCrate: "reallyme-codec" }, { nativeType: "reallyme_crypto::Other" },
  ]) {
    const result = check(overrides);
    assert.equal(result.ok, false);
    assert.equal(result.approvedSymbols.size, 0);
  }
  for (const files of [
    { "gen.rs": "pub struct Key { pub k: Vec<u8>, pub other: reallyme_crypto::Key32 }" },
    { "gen.rs": "pub struct Key { #[cfg(test)] pub k: reallyme_crypto::Key32 }" },
    { "gen.rs": "#[cfg(test)] mod fixture { pub struct Key { pub k: reallyme_crypto::Key32 } }" },
    { "key.rs": "#[cfg(any())] pub struct Key32(Zeroizing<[u8; 32]>);" },
    { "key.rs": "#![cfg(test)] use zeroize::Zeroizing; pub struct Key32(Zeroizing<[u8; 32]>);" },
    { "key.rs": "pub struct Key32([u8; 32]); impl ZeroizeOnDrop for Key32 {}" },
    { "key.rs": "pub struct Key32([u8; 32]); pub struct Other(Zeroizing<[u8; 32]>);" },
    { "key.rs": "pub struct Key32 { data: Vec<u8> } pub struct Other { data: Zeroizing<[u8; 32]> }" },
    { "key.proto": "message Key { bytes k = 1; }" },
  ]) assert.equal(check({}, files).ok, false);
});

test("primitive annotations preserve token boundaries and reject unsafe length evidence", () => {
  for (const value of ["3 2", "3/* split */2", "9007199254740992", "032", "0"]) {
    const source = schema.replace("= 32,", "= " + value + ",");
    assert.throws(() => extractProtoPrimitiveAnnotations("key.proto", source), { code: "INVALID_DESCRIPTOR_SET" });
  }
  assert.equal(check({ guarded: "true" }).ok, false);
  assert.equal(check({ sourcePath: "gen.rs" }, {
    "gen.rs": "pub struct Key32(Zeroizing<[u8; 32]>); pub struct Key { pub k: reallyme_crypto::Key32 }",
  }).ok, false);
});

test("public API exemptions stay scoped to their declaration", () => {
  const protoContract = extractProtoDescriptorContract({ file: [{ name: "key.proto", messageType: [{ name: "Key32" }] }] });
  const rust = { name: "Key32", kind: "struct", originalName: "Key32", crateName: "reallyme_crypto" };
  const result = verifySemanticContracts({
    protoContract,
    rustApis: [{ symbols: [
      { ...rust, file: "key.rs" }, { ...rust, file: "other.rs" },
      { ...rust, file: "key.rs", crateName: "unrelated" },
    ] }],
    approvedPrimitives: new Set(["Key32", "key.rs#Key32", "reallyme_crypto#key.rs#Key32"]),
    approvedPlatformSymbols: new Set(["Key32"]),
  });
  assert.deepEqual(result.diagnostics.map(d => d.file), ["other.rs", "key.rs"]);
  const api = extractKotlinApiInventory("public final class org/API {\n public static final fun verify ()Z\n}");
  assert.deepEqual(api.symbols.map(symbol => symbol.name), ["API", "verify"]);
  assert.throws(() => extractKotlinApiInventory("public unknown x"), { code: "INVALID_COMPILER_INVENTORY" });
});

test("Swift graphs preserve source positions and reject incomplete public declarations", () => {
  const symbol = {
    accessLevel: "open", pathComponents: ["Client", "read()"], kind: { identifier: "swift.method" },
    location: { uri: "file:///src/api.swift", position: { line: 0 } },
  };
  const inspect = other => extractSwiftSymbolGraphApi({ module: { name: "SDK" }, symbols: [symbol, other] });
  const api = inspect({ accessLevel: "package" });
  assert.deepEqual(api.symbols, [{
    moduleName: "SDK", name: "read()", path: "Client.read()", kind: "swift.method",
    file: "file:///src/api.swift", line: 1,
  }]);
  for (const other of [
    null, { ...symbol, accessLevel: "future" }, { ...symbol, kind: {} },
    { ...symbol, pathComponents: [] }, { ...symbol, pathComponents: [null] },
    { ...symbol, names: { title: 7 } }, { ...symbol, location: { uri: "bad" } },
    ...[-1, 0.5, Number.MAX_SAFE_INTEGER, "1"].map(line => ({
      ...symbol, location: { uri: "file:///src/api.swift", position: { line } },
    })),
  ]) assert.throws(() => inspect(other), { code: "INVALID_COMPILER_INVENTORY" });
});

test("Kotlin inventories reject truncated or unsupported declarations alongside valid classes", () => {
  const complete = "public final class sdk/Reader {\n public fun read ()Z\n}\n";
  for (const suffix of [
    "public final class sdk/Other {", "}", "public fun read ()Z", "garbage",
    "public class sdk/X {\npublic class sdk/Y {\n}", "public final class sdk/Other",
  ]) assert.throws(() => extractKotlinApiInventory(complete + suffix), { code: "INVALID_COMPILER_INVENTORY" });
  assert.throws(() => extractKotlinApiInventory(null), { code: "INVALID_COMPILER_INVENTORY" });
});

test("long acyclic dependency paths cannot exhaust the checker stack", () => {
  const adjacency = new Map();
  for (let i = 0; i < 20000; i++) adjacency.set(i, new Set([i + 1]));
  adjacency.set(20000, new Set([19999]));
  assert.deepEqual(detectDependencyCycles(adjacency), [[19999, 20000, 19999]]);
});

test("private execution policies require neither a wire schema nor a rename", () => {
  const check = source => {
    const files = new Map([
      ["api.proto", "message Transfer { string id = 1; bytes value = 2; }"],
      ["src/lib.rs", source],
    ]);
    const issues = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: path => files.get(path), fail: m => issues.push(m) });
    return issues;
  };
  assert.deepEqual(check("struct RetryPolicy { attempts: usize }"), []);
  assert.ok(check("pub struct RetryPolicy { attempts: usize }").length);
  assert.ok(check("struct RetryPolicy { id: String, value: Vec<u8> }").length);
  assert.ok(check("struct Transfer { id: String }").length);
});

test("the TypeScript compiler evaluates both runtime and declaration exports", () => {
  const files = new Map([
    ["dist/index.d.ts", "export declare function verify(): boolean;"],
    ["dist/index.js", 'export * from "./runtime.js";'],
    ["dist/runtime.d.ts", "export declare function verify(): boolean;"],
    ["dist/runtime.js", "export function verify() { return true; } export const hidden = 1;"],
  ]);
  const inspect = () => extractTypeScriptPublishedApi({
    packageJson: { exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } } },
    trackedFiles: new Set(files.keys()), readText: path => files.get(path),
  });
  const inventory = inspect();
  assert.deepEqual(inventory.entrypoints, ["dist/index.d.ts", "dist/index.js"]);
  assert.equal(inventory.symbols.find(s => s.name === "hidden")?.file, "dist/runtime.js");
  files.delete("dist/runtime.js");
  assert.throws(inspect, { code: "INVALID_COMPILER_INVENTORY" });
});

test("guarded storage cannot borrow another type's wiping or serialization denial", () => {
  const path = "secret.rs";
  const contract = { schema: 1, capabilities: [{
    kind: "guarded-storage", path, typeName: "Secret",
    requireRedactedDebug: true, requireDenySerializeImpl: true,
  }] };
  const result = verifyArchitectureCapabilities({
    contract, trackedFiles: new Set([path]),
    readText: () => `
      struct Secret(Vec<u8>);
      struct Other(Zeroizing<Vec<u8>>);
      impl Debug for Secret { fn fmt(&self, f: &mut Formatter) -> Result { f.write_str(self.raw()) } }
      impl Serialize for Secret { fn serialize(&self) -> Result { Ok(self.raw()) } }
      impl Serialize for Other { fn serialize(&self) -> Result { Err(serde::ser::Error::custom(ACCESS_DENIED)) } }
    `,
  });
  assert.equal(result.diagnostics.length, 3);
  assert.equal(result.verifiedCapabilities.guardedStorage.size, 0);
});

test("TypeScript shape matching resolves inherited properties before allowing a platform binding", () => {
  const api = extractTypeScriptPublishedApi({
    packageJson: { types: "./api.d.ts" },
    readText: path => path === "api.d.ts" ? `
      interface Parent { issuerId: string; }
      export interface RecordFields extends Parent { readonly status: number; verify(): boolean; }
      export type LocalResult = RecordFields;
      export declare class Handle {
        private cache;
        protected source: string;
        readonly token: string;
      }
    ` : undefined,
  });
  assert.deepEqual(api.symbols.find(s => s.name === "Handle").fields, ["token"]);
  const protoContract = extractProtoDescriptorContract({ file: [{
    name: "credential.proto",
    messageType: [{ name: "Credential", field: [{ name: "issuer_id", number: 1, type: "TYPE_STRING" }, { name: "status", number: 2, type: "TYPE_INT32" }] }],
  }] });
  const result = verifySemanticContracts({
    protoContract, typescriptApis: [api],
    approvedPlatformSymbols: new Set(api.symbols.map(s => ["TypeScript", s.file, s.kind, s.name].join("#"))),
  });
  assert.deepEqual(result.diagnostics.map(d => [d.rule, d.symbol]), [
    ["CONTRACT-001", "RecordFields"], ["CONTRACT-001", "LocalResult"],
  ]);
});

test("published modules stay within the package even when build outputs are ignored", t => {
  const root = createTempRepo(t);
  const dir = join(root, "sdk");
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), '{"files":["dist"],"main":"./dist/index.js"}');
  writeFileSync(join(dir, ".gitignore"), "/dist/\n");
  initGit(root);
  const module = join(dir, "dist/index.js");
  mkdirSync(join(dir, "dist"));
  writeFileSync(module, "export function init() {}");
  const check = (packageDir = "sdk") => runCoreSnippet(root, `
    context.assertSemanticContractPolicy({
      descriptorSet: { file: [{ name: "sample.proto" }] },
      typescriptPackages: [{ packageJsonPath: "sdk/package.json", packageDir: "${packageDir}" }],
      approvedPlatformSymbols: ["TypeScript#sdk/dist/index.js#FunctionDeclaration#init"],
    });
  `, { requireTrackedFiles: true });
  const ok = check();
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(check("other").stderr, /directory must match/u);
  writeFileSync(module, "export function init() {} export function extra() {}");
  assert.match(check().stderr, /CONTRACT-002/u);
  writeFileSync(join(dir, "local.js"), "export function init() {}");
  writeFileSync(module, 'export { init } from "../local.js";');
  assert.match(check().stderr, /outside the verified module inventory/u);
  symlinkSync(join(dir, "local.js"), join(dir, "dist/linked.js"));
  writeFileSync(module, 'export { init } from "./linked.js";');
  assert.match(check().stderr, /symbolic links/u);
});

test("architecture checks reject incomplete Cargo inventories and invalid ceilings", () => {
  const client = { id: "client", name: "client", dependencies: [
    { name: "transport", rename: "network" }, { name: "testing", kind: "dev" },
  ] };
  const transport = { id: "transport", name: "transport", dependencies: [] };
  const metadata = { workspace_members: ["client", "transport"], packages: [client, transport] };
  const invalid = { code: "INVALID_GRAPH_INPUT" };
  for (const changes of [
    { packages: [] }, { workspace_members: [] }, { workspace_members: ["client", "client"] },
    { packages: [client, client, transport] }, { packages: [client, { ...transport, name: client.name }] },
    { packages: [transport, { ...client, dependencies: [null] }] },
    { packages: [transport, { ...client, dependencies: [{ name: "transport", kind: "unknown" }] }] },
  ]) assert.throws(() => buildCargoDependencyGraph({ ...metadata, ...changes }), invalid);

  const graph = buildCargoDependencyGraph(metadata);
  const componentLayers = { client: "domain", transport: "transport" };
  const verify = policy => verifyArchitectureGraph({ graph, componentLayers, ...policy });
  assert.deepEqual([...graph.directDeps.get("client")], ["transport"]);
  assert.deepEqual(verify({ maxFanOut: 0 }).diagnostics.map(d => d.rule), ["ARCH-001", "ARCH-004"]);
  for (const policy of [
    { maxFanOut: -1 }, { maxFanOut: "1" }, { maxPublicSymbolsByComponent: NaN },
    { forwardingChecks: [{ file: "lib.rs", sourceText: "", maxForwardingRatio: 2 }] },
    { forbiddenFrameworksByLayer: { domain: "axum" } },
  ]) assert.throws(() => verify(policy), invalid);
  graph.workspaceDeps.get("client").clear();
  assert.throws(() => verify({}), invalid);
});

test("forwarding checks distinguish pass-through calls from conversions and reordered arguments", () => {
  const stats = measureForwardingLayer(`
    pub fn send(x: T, y: T) -> R { inner::send(x, y) }
    pub fn reverse(x: T, y: T) -> R { send(y, x) }
    pub fn checked(x: T) -> R { send(validate(x)?) }
    pub fn bounded(x: T) -> R { send(x, LIMIT) }
    export function execute(request: Request) { return api.execute(request); }
  `);
  assert.deepEqual(stats, { totalFunctions: 5, forwardingFunctions: 2, ratio: 0.4 });
});

test("descriptor inventories agree on binary, ProtoJSON and compiled in-memory input", () => {
  const file = {
    name: "request.proto", package: "example",
    messageType: [{ name: "Request", field: [
      { name: "id", type: "TYPE_STRING", number: 1 }, { name: "bytes", type: "TYPE_BYTES", number: 2 },
    ] }],
    service: [{ name: "Reader", method: [
      { name: "Read", inputType: ".example.Request", outputType: ".example.Request" },
    ] }],
  };
  const input = { file: [file] };
  const compiled = fromJson(FileDescriptorSetSchema, input);
  const result = extractProtoDescriptorContract(input);
  assert.equal(result.services.get("example.Reader").methods[0].inputType, ".example.Request");
  assert.deepEqual(extractProtoDescriptorContract(toBinary(FileDescriptorSetSchema, compiled)), result);
  assert.deepEqual(extractProtoDescriptorContract(toJsonString(FileDescriptorSetSchema, compiled)), result);
});

test("invalid compiler output never yields a partial descriptor inventory", () => {
  const field = { name: "id", type: "TYPE_INT32", number: 1 };
  const file = { name: "request.proto", messageType: [{ name: "Request", field: [field] }] };
  const recursive = { name: "Recursive" };
  recursive.nestedType = [recursive];
  const malformed = [
    { file: [file, structuredClone(file)] },
    { file: [{ ...file, name: "../unexpected.proto" }] },
    { file: [{ ...file, unknownDefinition: true }] },
    { file: [{ ...file, dependency: ["missing.proto"] }] },
    { file: [{ ...file, messageType: [recursive] }] },
    { file: [{ ...file, messageType: [{ name: "A", field: "invalid" }] }] },
    { file: [{ ...file, enumType: [{ name: "Request", value: [{ name: "OK", number: 0 }] }] }] },
    { file: [{ ...file, service: [{ name: "Reader", method: [{ name: "Read", inputType: ".Missing" }] }] }] },
    Uint8Array.of(0x0a, 0xff), "{",
  ];
  for (const invalid of [
    { name: "second", number: 1 }, { name: "id", number: 2 }, { name: "second", number: 0 },
    { name: "second", number: 19_000 }, { name: "second", number: 2, oneofIndex: 9 },
  ]) {
    malformed.push({ file: [{ ...file, messageType: [{ name: "Test", field: [field, { ...field, ...invalid }] }] }] });
  }
  for (const input of malformed) {
    assert.throws(() => extractProtoDescriptorContract(input), { code: "INVALID_DESCRIPTOR_SET" });
  }
});

test("Buf targets must be local to the checked repository", t => {
  const root = createTempRepo(t);
  symlinkSync(join(root, ".."), join(root, "outside"));
  for (const target of ["../", "outside", "https://example.invalid/module", "--help", "/tmp", "missing"]) {
    const result = compileProtoDescriptorSet({ cwd: root, target });
    assert.equal(result.ok, false);
    assert.match(result.error, /within the repository/u);
  }
});

test("named external exports remain visible and blocking without dependency evidence", () => {
  const inspect = (text, dependencies = { "@sample/runtime": "1.0.0" }) => extractTypeScriptPublishedApi({
    packageJson: { dependencies, types: "./index.d.ts" },
    readText: path => path === "index.d.ts" ? text : undefined,
  });
  const statement = 'export { create, read as decode } from "@sample/runtime";';
  const api = inspect(statement + "export interface Local {}");
  assert.deepEqual(api.symbols.map(s => s.name).sort(), ["Local", "create", "decode"]);
  assert.equal(api.symbols.find(s => s.name === "decode").originalName, "read");
  const result = verifySemanticContracts({
    protoContract: extractProtoDescriptorContract({ file: [{ name: "example.proto" }] }),
    typescriptApis: [api], generatedFiles: new Set(["index.d.ts"]),
    approvedPlatformSymbols: new Set(["TypeScript#index.d.ts#ExportSpecifier#decode"]),
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.diagnostics.map(d => d.rule), ["EVIDENCE-002", "EVIDENCE-002"]);
  assert.throws(() => inspect(statement, {}), { code: "INVALID_COMPILER_INVENTORY" });
  for (const source of ['export * from "@sample/runtime";', 'export { read } from "./missing.js";']) {
    assert.throws(() => inspect(source), { code: "INVALID_COMPILER_INVENTORY" });
  }
});

test("Rust re-exports require their own declaration evidence even from a generated module", () => {
  const external = {
    root: 0,
    index: {
      0: { name: "adapter", inner: { module: { items: [1, 2] } } },
      1: {
        visibility: "public", span: { filename: "gen.rs", begin: [6, 1] },
        inner: { use: { name: "Record", id: 3, is_glob: false } },
      },
      2: { name: "Local", visibility: "public", span: { filename: "gen.rs" }, inner: { struct: { kind: "unit" } } },
    },
    paths: { 3: { crate_id: 1, kind: "struct", path: ["other", "Record"] } },
  };
  const inspect = () => verifySemanticContracts({
    protoContract: extractProtoDescriptorContract({ file: [{ name: "types.proto" }] }),
    rustApis: [extractRustdocPublicApi(external)], generatedFiles: new Set(["gen.rs"]),
    approvedPlatformSymbols: new Set(["Rust#gen.rs#struct#Record"]),
  });
  for (const indexed of [false, true]) {
    if (indexed) external.index[3] = { ...external.index[2], name: "Record", crate_id: 1 };
    const result = inspect();
    assert.equal(result.ok, false);
    assert.deepEqual(result.diagnostics.map(d => [d.rule, d.symbol, d.line]), [["EVIDENCE-002", "Record", 6]]);
  }
  external.index[1].inner.use.is_glob = true;
  assert.throws(inspect, { code: "INVALID_COMPILER_INVENTORY" });
  external.index[1].inner.use.is_glob = false;
  external.paths[3].crate_id = 0;
  assert.throws(inspect, { code: "INVALID_COMPILER_INVENTORY" });
});

test("rustdoc follows public traits and inherent implementations while retaining private module boundaries", () => {
  const input = {
    root: 0,
    index: {
      0: { name: "adapter", inner: { module: { items: [1, 2, 3] } } },
      1: { name: "private", visibility: "default", inner: { module: { items: [4, 5] } } },
      2: { visibility: "public", inner: { use: { name: "Boundary", id: 4 } } },
      3: { name: "Owned", visibility: "public", inner: { struct: { kind: { plain: { fields: [9, 10] } }, impls: [8] } } },
      4: { name: "Boundary", visibility: "public", inner: { trait: { items: [6, 7] } } },
      5: { name: "Hidden", visibility: "public", inner: { enum: {} } },
      6: { name: "Input", visibility: "default", inner: { assoc_type: {} } },
      7: { name: "verify", visibility: "default", inner: { function: {} } },
      8: { inner: { impl: { trait: null, items: [11, 12] } } },
      9: { name: "value", visibility: "public", inner: { struct_field: {} } },
      10: { name: "private", visibility: "default", inner: { struct_field: {} } },
      11: { name: "read", visibility: "public", inner: { function: {} } },
      12: { name: "helper", visibility: "default", inner: { function: {} } },
    },
  };
  const inspect = () => extractRustdocPublicApi(input);
  const api = inspect();
  assert.deepEqual(api.symbols.map(s => s.name).sort(), ["Boundary", "Input", "Owned", "read", "verify"]);
  assert.deepEqual(api.symbols.find(s => s.name === "Owned").fields, ["value"]);
  for (const id of [4, 6, 8, 9, 11]) {
    const incomplete = structuredClone(input);
    delete incomplete.index[id];
    assert.throws(() => extractRustdocPublicApi(incomplete), { code: "INVALID_COMPILER_INVENTORY" });
  }
  delete input.index[2].visibility;
  assert.throws(inspect, { code: "INVALID_COMPILER_INVENTORY" });
});

test("rustdoc module globs terminate on cycles and expose only public children", () => {
  const input = {
    root: 0,
    index: {
      0: { name: "api", inner: { module: { items: [1, 2] } } },
      1: { visibility: "public", inner: { use: { is_glob: true, id: 2 } } },
      2: { visibility: "default", inner: { module: { items: [1, 3, 4] } } },
      3: { name: "PORT", visibility: "public", inner: { static: {} } },
      4: { name: "internal", visibility: "default", inner: { function: {} } },
    },
  };
  assert.deepEqual(extractRustdocPublicApi(input).symbols.map(s => s.name), ["PORT"]);
  input.index[1].inner.use.id = 3;
  assert.throws(() => extractRustdocPublicApi(input), { code: "INVALID_COMPILER_INVENTORY" });
});

test("Rust aliases preserve the original declaration and enum globs expose the variants", () => {
  const input = {
    root: 0,
    index: {
      0: { name: "api", inner: { module: { items: [1, 2, 3] } } },
      1: { visibility: "public", inner: { use: { name: "Status", id: 4 } } },
      2: { visibility: "public", inner: { use: { name: "State", id: 4 } } },
      3: { visibility: "public", inner: { use: { is_glob: true, id: 4 } } },
      4: { name: "Status", span: { filename: "types.rs" }, inner: { enum: { variants: [5] } } },
      5: { name: "Ready", visibility: "default", span: { filename: "types.rs" }, inner: { variant: {} } },
    },
  };
  const api = extractRustdocPublicApi(input);
  assert.deepEqual(api.symbols.map(s => s.name).sort(), ["Ready", "State", "Status"]);
  assert.equal(api.symbols.find(s => s.name === "State").originalName, "Status");
  const result = verifySemanticContracts({
    protoContract: extractProtoDescriptorContract({ file: [{ name: "types.proto" }] }),
    rustApis: [api], generatedFiles: new Set(["types.rs"]),
  });
  assert.deepEqual(result.diagnostics.map(d => d.symbol), ["State"]);
});

test("a separate rustdoc derive path requires exactly one matching public root macro", () => {
  const compiler = { target: { triple: "aarch64-apple-darwin" }, format_version: 61, includes_private: false };
  const path = ["macros", "Record"];
  const client = {
    ...compiler, root: 0, external_crates: { 1: { name: "macros" } },
    index: {
      0: { name: "client", inner: { module: { items: [1] } } },
      1: { visibility: "public", inner: { use: { id: 9, name: "Record" } } },
    },
    paths: { 9: { crate_id: 1, path, kind: "proc_derive" } },
  };
  const derive = { name: "Record", visibility: "public", inner: { proc_macro: { kind: "derive" } } };
  const exported = { crate_id: 0, path, kind: "proc_derive" };
  const inspect = (item, paths = { 2: exported }, items = [1]) => {
    const owner = {
      ...compiler, root: 0, paths,
      index: { 0: { name: "macros", inner: { module: { items } } }, 1: item, 3: derive },
    };
    return verifySemanticContracts({
      protoContract: extractProtoDescriptorContract({ file: [{ name: "types.proto" }] }),
      rustApis: [client, owner].map(extractRustdocPublicApi),
    }).diagnostics;
  };
  assert.deepEqual(inspect(derive).map(d => d.rule), ["CONTRACT-002"]);
  for (const diagnostics of [
    inspect({ ...derive, visibility: "default" }),
    inspect({ ...derive, inner: { proc_macro: { kind: "attr" } } }),
    inspect({ ...derive, name: "Other" }), inspect(derive, {}),
    inspect(derive, { 2: { ...exported, path: ["macros", "inner", "Record"] } }),
    inspect(derive, { 2: exported, 4: exported }), inspect(derive, undefined, [1, 3]),
  ]) assert.ok(diagnostics.some(d => d.rootCause === "unresolved-external-export"));
});

test("rustdoc resolves re-exports only through the checked owner and canonical public declaration", () => {
  const compiler = { target: { triple: "aarch64-apple-darwin" }, format_version: 61, includes_private: false };
  const path = ["owner", "internal", "Value"];
  const client = {
    ...compiler, root: 0,
    index: {
      0: { name: "client", inner: { module: { items: [1] } } },
      1: { visibility: "public", span: { filename: "client.rs" }, inner: { use: { name: "Value", id: 42 } } },
    },
    external_crates: { 4: { name: "owner" } },
    paths: { 42: { crate_id: 4, path, kind: "struct" } },
  };
  const owner = {
    ...compiler, root: 0,
    index: {
      0: { name: "owner", inner: { module: { items: [2] } } },
      2: { visibility: "public", inner: { use: { name: "Value", id: 3 } } },
      3: { name: "Value", visibility: "public", span: { filename: "owner.rs" }, inner: { struct: { kind: "unit" } } },
    },
    paths: { 3: { crate_id: 0, path, kind: "struct" } },
  };
  const inspect = (inventories, generated = ["owner.rs", "client.rs"]) => verifySemanticContracts({
    protoContract: extractProtoDescriptorContract({ file: [{ name: "types.proto" }] }),
    rustApis: inventories.map(extractRustdocPublicApi), generatedFiles: new Set(generated),
  });
  assert.equal(inspect([client, owner]).ok, true);
  assert.deepEqual(inspect([client, owner], ["client.rs"]).diagnostics.map(d => d.file), ["owner.rs"]);
  for (const inventories of [
    [client], [client, owner, structuredClone(owner)], [client, { ...owner, includes_private: true }],
    [client, { ...owner, target: { triple: "wasm32-unknown-unknown" } }],
    [client, { ...owner, format_version: 57 }],
    [client, { ...owner, paths: { 3: { crate_id: 0, path: ["owner", "Value"], kind: "struct" } } }],
    [client, { ...owner, paths: { 3: { crate_id: 0, path, kind: "enum" } } }],
    [{ ...client, external_crates: { 4: { name: "owner" }, 5: { name: "owner" } } }, owner],
  ]) assert.equal(inspect(inventories).diagnostics[0].rule, "EVIDENCE-002");
  client.index[1].inner.use.name = "Alias";
  assert.deepEqual(inspect([client, owner]).diagnostics.map(d => [d.rule, d.symbol]), [["CONTRACT-002", "Alias"]]);
});

test("offline npm evidence links actual declarations without granting a platform exemption", () => {
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  const module = "@bufbuild/protobuf";
  const target = "node_modules/" + module;
  const entry = { ...lock.packages[target] };
  delete entry.dev;
  const pkg = { name: "fixture", type: "module", version: "1.0.0", dependencies: { [module]: entry.version } };
  const pinned = { lockfileVersion: 3, packages: { "": pkg, [target]: entry } };
  const api = extractTypeScriptPublishedApi({
    packageJson: { ...pkg, types: "./index.d.ts" },
    readText: path => path === "index.d.ts"
      ? 'export { create as build, missing } from "@bufbuild/protobuf";' : undefined,
  });
  const inspect = lockfile => resolveNpmReexports(api, JSON.stringify(pkg), JSON.stringify(lockfile), JSON.parse);
  const result = inspect(pinned);
  const symbol = result.symbols.find(item => item.name === "build");
  assert.equal(symbol.externalVersion, entry.version);
  assert.equal(symbol.unresolvedExternal, false);
  assert.equal(result.symbols.find(item => item.name === "missing").unresolvedExternal, true);
  const verify = approvals => verifySemanticContracts({
    protoContract: extractProtoDescriptorContract({ file: [{ name: "types.proto" }] }),
    typescriptApis: [result], generatedFiles: new Set(["index.d.ts"]), approvedPlatformSymbols: new Set(approvals),
  });
  const approval = "TypeScript#index.d.ts#ExportSpecifier#build";
  const failures = verify([approval]).diagnostics;
  assert.deepEqual(failures.map(d => d.rule).sort(), ["CONTRACT-002", "EVIDENCE-002"]);
  assert.deepEqual(verify([[approval, module, entry.version, "create"].join("#")]).diagnostics.map(d => d.symbol), ["missing"]);
  for (const unsafe of [
    { link: true }, { integrity: "missing" }, { resolved: "file:../../foreign" },
    { dependencies: { other: "git+https://example.invalid/test" } }, { version: "1.0.0" },
  ]) {
    const invalid = structuredClone(pinned);
    Object.assign(invalid.packages[target], unsafe);
    assert.equal(inspect(invalid), api);
  }
  const mismatch = structuredClone(pinned);
  mismatch.packages[""].dependencies[module] = "1.0.0";
  assert.equal(inspect(mismatch), api);
});

test("rustdoc follows signature types, generic arguments, aliases, fields and associated types by crate ID", () => {
  const type = id => ({ resolved_path: { id } });
  const input = {
    root: 0, paths: { 30: { crate_id: 1, path: ["dependency", "Wrapper"], kind: "struct" } },
    index: {
      0: { name: "sdk", inner: { module: { items: [1, 2, 3] } } },
      1: { name: "execute", visibility: "public", inner: { function: { sig: {
        inputs: [["input", type(11)]], output: { resolved_path: { id: 30, args: { type: type(12) } } },
      } } } },
      2: { name: "Alias", visibility: "public", inner: { type_alias: { type: type(13) } } },
      3: { name: "Owner", visibility: "public", inner: { struct: { kind: { tuple: [4, 5] }, impls: [6] } } },
      4: { visibility: "public", inner: { struct_field: type(14) } },
      5: { visibility: "default", inner: { struct_field: type(15) } },
      6: { inner: { impl: { trait: { id: 30 }, items: [7] } } },
      7: { name: "Item", inner: { assoc_type: { type: type(16) } } },
      ...Object.fromEntries([11, 12, 13, 14, 15, 16].map(id => [id, {
        name: "Type" + id, visibility: "public", inner: { struct: { kind: "unit" } },
      }])),
    },
  };
  assert.deepEqual(extractRustdocPublicApi(input).symbols.map(s => s.name).sort(),
    ["Alias", "Owner", "Type11", "Type12", "Type13", "Type14", "Type16", "execute"]);
  delete input.index[12];
  assert.throws(() => extractRustdocPublicApi(input), { code: "INVALID_COMPILER_INVENTORY" });
});

test("Rust sources staged outside Cargo retain blocking target evidence and independent contract errors", () => {
  const file = "inputs/observer.rs";
  const manifest = '[package]\nname = "consumer"\nversion = "0.1.0"\nedition = "2024"\n';
  const scan = (body, extra = [], target = "") => {
    const files = new Map([
      ["schema.proto", "message Request { string label = 1; } service Gate { rpc Verify(Request) returns (Request); }"],
      ["Cargo.toml", manifest + target], ["src/lib.rs", ""], [file, body], ...extra,
    ]);
    const collector = createDiagnosticCollector();
    const failures = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: p => files.get(p),
      collector, fail: message => failures.push(message) });
    const findings = collector.all();
    assert.equal(failures.length, findings.length);
    assert.ok(findings.every(d => d.severity === "error"));
    return findings;
  };
  const source = "pub struct Snapshot {\n pub count: u32,\n}\npub fn verify<T>(value: T) -> T { value }";
  const detached = scan(source);
  const missing = detached.find(d => d.rule === "EVIDENCE-004");
  assert.equal(missing.classification, "insufficient-verification-evidence");
  assert.match(missing.message, /no tracked Cargo target/u);
  assert.deepEqual(missing.relatedLocations.map(l => l.line), [1, 2, 4]);
  assert.equal(detached.find(d => d.rule === "CONTRACT-001").rootCause, "unverified-operation-role");
  const contract = scan("struct Request { label: String }\npub fn verify(r: Request) { serde_json::to_string(&r); }");
  assert.equal(contract.filter(d => d.rule === "CONTRACT-001" && d.classification === "policy-violation").length, 2);
  assert.ok(contract.some(d => d.rootCause === "handwritten-wire-codec"));
  const bin = '\n[[bin]]\nname = "engine"\npath = "inputs/root.rs"\n';
  for (const load of ['mod observer;', 'include!("observer.rs");', '#[path="observer.rs"] mod nested;']) {
    const attached = scan(source, [["inputs/root.rs", load]], bin);
    assert.ok(attached.some(d => d.rule === "CONTRACT-002" && d.classification === "policy-violation"));
    assert.ok(attached.every(d => d.classification === "policy-violation"));
  }
  assert.deepEqual(scan("pub fn check() {}", [], '\n[[test]]\nname = "inspect"\npath = "inputs/observer.rs"\n'), []);
});

test("staged Cargo evidence identifies the copy site without authorizing the copied declarations", () => {
  const source = `import tempfile
import subprocess
from pathlib import Path
HERE = Path(__file__).resolve().parent
def stage(dest):
    (dest / "module.rs").write_bytes((HERE / "observer.rs").read_bytes())
def main():
    with tempfile.TemporaryDirectory() as location:
        output = Path(location)
        stage(output)
        source = HERE / "input.rs"
        (output / "tests" / source.name).write_bytes(source.read_bytes())
        subprocess.run(["cargo", "test"], cwd=output, check=True)
if __name__ == "__main__":
    main()
`;
  function scan(driver, observer = "pub fn verify() {}", lib = "") {
    const files = new Map([
      ["schema.proto", "message Request { string label = 1; } service Gate { rpc Verify(Request) returns (Request); }"],
      ["Cargo.toml", '[package]\nname="app"\nversion="0.1.0"\nedition="2024"\n'],
      ["src/lib.rs", lib], ["probes/observer.rs", observer],
      ["probes/input.rs", "pub struct Capture;"], ["probes/build.py", driver],
    ]);
    const collector = createDiagnosticCollector();
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: p => files.get(p),
      collector, fail: () => {} });
    return collector.all().filter(d => d.file.endsWith(".rs"));
  }
  const staged = scan(source);
  assert.equal(staged.length, 3);
  for (const issue of staged) {
    assert.equal(issue.classification, "insufficient-verification-evidence");
    assert.equal(issue.severity, "error");
    assert.ok(issue.message.includes('"probes/build.py":' + (issue.file === "probes/input.rs" ? 12 : 6)));
  }
  for (const invalid of [
    source.replace("HERE =", "HERE = other\nHERE ="), source.replace("import tempfile", "import other as tempfile"),
    source.replaceAll("write_bytes", "publish"), source.replaceAll("read_bytes", "payload"),
  ]) {
    const issues = scan(invalid);
    assert.equal(issues.length, 3);
    assert.ok(issues.every(d => d.severity === "error" && !d.message.includes("probes/build.py")));
  }
  const actual = scan(source, "pub fn verify(value: Request) { serde_json::to_vec(&value); }");
  for (const rule of ["CONTRACT-001", "CONTRACT-003"]) {
    assert.ok(actual.some(d => d.rule === rule && d.classification === "policy-violation"));
  }
  const live = scan(source, "pub fn exposed() {}", 'include!("../probes/observer.rs");');
  assert.ok(live.some(d => d.file === "probes/observer.rs" && d.rule === "CONTRACT-002"));
});

test("unverified options identify the blocking crate without granting schema duplicates a visibility exception", () => {
  const check = (name, arch) => {
    const files = new Map([
      ["service.proto", "message NetworkOptions { string address = 1; }"],
      ["tool/Cargo.toml", '[package]\nname="tool"\nversion="0.1.0"\nedition="2024"\n'],
      ["tool/src/lib.rs", `#[cfg(not(target_arch = "${arch}"))] mod args;`],
      ["tool/src/args.rs", "pub(super) struct " + name + " { path: std::path::PathBuf }"],
    ]);
    const collector = createDiagnosticCollector();
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: p => files.get(p), collector, fail: () => {} });
    return collector.all().find(d => d.rule === "CONTRACT-001");
  };
  // Proving target coverage alone does not establish the options' role.
  for (const arch of ["wasm32", "wasm64"]) {
    const pending = check("LocalOptions", arch);
    assert.equal(pending.rootCause, "unverified-options-role");
    if (arch === "wasm64") assert.match(pending.message, /tool\/src\/lib.rs.*cfg/u);
    assert.equal(check("NetworkOptions", arch).classification, "policy-violation");
  }
});

test("matching RPC type paths require evidence and cannot authorize a handwritten API", () => {
  const scan = signature => {
    const files = new Map([
      ["schema.proto", "message Input {} message Output {} service Auth { rpc CheckPermission(.auth.Input) returns (.auth.Output); }"],
      ["src/lib.rs", "pub mod app; pub use app::check_permission;"],
      ["src/app.rs", "use crate::local as pb; pub async fn check_permission" + signature],
    ]);
    const collector = createDiagnosticCollector();
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: f => files.get(f), fail() {}, collector });
    return collector.all();
  };
  const matching = scan("(caller: &Caller, request: &pb::Input) -> Result<pb::Output> { todo!() }");
  const rpc = matching.find(d => d.rootCause === "unverified-rpc-binding");
  assert.equal(rpc?.classification, "insufficient-verification-evidence");
  assert.equal(rpc?.severity, "error");
  assert(matching.some(d => d.rule === "EVIDENCE-004"));
  for (const signature of ["(r: &pb::Input) -> Other {}", "(r: &pb::Other) -> pb::Output {}", "() {}"]) {
    assert(scan(signature).some(d => d.rule === "CONTRACT-001" && d.classification === "policy-violation"));
  }
});

test("reading a Cargo installation receipt does not authorize adjacent protocol codecs", () => {
  const receipt = `import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const home = process.env.CARGO_HOME || join(homedir(), ".cargo");
const file = join(home, ".crates2.json");
const { default: receipt } = await import(pathToFileURL(file).href, { with: { type: "json" } });
const installs = receipt?.installs;
if (!installs || typeof installs !== "object" || Array.isArray(installs) ||
    !Object.hasOwn(installs, "tool")) process.exitCode = 1;`;
  const scan = body => {
    const files = new Map([["api.proto", "message Input {}"], ["scripts/verify.mjs", body]]);
    const collector = createDiagnosticCollector();
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: path => files.get(path), fail() {}, collector });
    return collector.all();
  };
  assert.deepEqual(scan(receipt), []);
  for (const call of ["JSON.parse(wire);", "JSON.stringify(installs);"]) {
    assert(scan(receipt + "\n" + call).some(d => d.rule === "CONTRACT-003" && d.severity === "error"));
  }
});
