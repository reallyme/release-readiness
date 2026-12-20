// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { detectDependencyCycles } from "../scripts/architecture-graph.mjs";
import { extractProtoPrimitiveAnnotations, verifyNativePrimitiveMappings } from "../scripts/contract-primitives.mjs";
import { extractKotlinApiInventory, extractProtoDescriptorContract, verifySemanticContracts } from "../scripts/semantic-analysis.mjs";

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
    { "key.rs": "pub struct Key32([u8; 32]); pub struct Other(Zeroizing<[u8; 32]>);" },
    { "key.rs": "pub struct Key32 { data: Vec<u8> } pub struct Other { data: Zeroizing<[u8; 32]> }" },
    { "key.proto": "message Key { bytes k = 1; }" },
  ]) assert.equal(check({}, files).ok, false);
});

test("public API exemptions stay scoped to their declaration", () => {
  const protoContract = extractProtoDescriptorContract({ file: [{ name: "key.proto", messageType: [{ name: "Key32" }] }] });
  const rust = { name: "Key32", kind: "struct", originalName: "Key32" };
  const result = verifySemanticContracts({
    protoContract,
    rustApis: [{ symbols: [{ ...rust, file: "key.rs" }, { ...rust, file: "other.rs" }] }],
    approvedPrimitives: new Set(["Key32", "key.rs#Key32"]),
    approvedPlatformSymbols: new Set(["Key32"]),
  });
  assert.deepEqual(result.diagnostics.map(d => d.file), ["other.rs"]);
  const api = extractKotlinApiInventory("public final class org/API {\n public static final fun verify ()Z\n}");
  assert.deepEqual(api.symbols.map(symbol => symbol.name), ["API", "verify"]);
  assert.throws(() => extractKotlinApiInventory("public unknown x"), { code: "INVALID_COMPILER_INVENTORY" });
});

test("long acyclic dependency paths cannot exhaust the checker stack", () => {
  const adjacency = new Map();
  for (let i = 0; i < 20000; i++) adjacency.set(i, new Set([i + 1]));
  adjacency.set(20000, new Set([19999]));
  assert.deepEqual(detectDependencyCycles(adjacency), [[19999, 20000, 19999]]);
});
