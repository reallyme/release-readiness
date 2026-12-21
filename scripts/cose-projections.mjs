// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";

export const coseInventory = "gen/projections/cose.json";
const schema = "crates/proto/proto/reallyme/cose/v1/cose.proto";
const workflow = ".github/workflows/protobuf-ci.yml";
const native = "crates/cose/src/generated_contract/";
const companion = "crates/proto/src/contract_extensions.rs";
// Derive eligible destinations independently. An inventory cannot grant
// generated status to a new file just by listing its name and current hash.
function destinations(source) {
  const outputs = new Set([companion]);
  if (/^\/\/ (?:Mobile ABI version:|ABI )/mu.test(source)) {
    outputs.add("packages/ts/src/wasm-loader.d.ts");
    for (const lane of ["ffi", "wasm"]) outputs.add("crates/" + lane + "/src/generated_contract/abi.rs");
  }
  for (const [, owner] of source.matchAll(/^\/\/ Rust callbacks: [a-z_0-9/]+\.rs#([A-Z]\w*)$/gmu)) {
    const path = native + callbackFile(owner);
    if (outputs.has(path)) return undefined;
    outputs.add(path);
  }
  for (const [, file] of source.matchAll(/^\/\/ Rust signatures: ([a-z0-9_]+\/[a-z0-9_]+\.rs)$/gmu)) {
    const path = native + "check_" + file.replace("/", "_");
    if (outputs.has(path)) return undefined;
    outputs.add(path);
  }
  if (/^\/\/ Rust alias:/mu.test(source)) outputs.add(native + "alias_checks.rs");
  if (source.includes("// Rust adapter: generated_contract/sign1_verify.rs#")) outputs.add(native + "sign1_verify.rs");
  if (source.includes("// Rust adapter: generated_contract/sign1_create.rs#")) outputs.add(native + "sign1_create.rs");
  for (const [, module] of source.matchAll(/^\/\/ Rust transport adapter: (api|wire)\.rs#/gmu)) {
    outputs.add(native + module + "_transport.rs");
  }
  for (const file of ["mod.rs", "constants.rs", "error_aliases.rs"]) outputs.add(native + file);
  for (const [prefix, ext] of [
    ["packages/swift/Sources/", ".swift"],
    ["packages/kotlin/src/main/kotlin/me/really/cose/", ".kt"],
  ]) {
    outputs.add(prefix + "CoseErrorReason" + ext);
    outputs.add(prefix + "Sign1Contract" + ext);
  }
  if (source.includes("// WASM factory: createCose => CoseOperationRequest CoseOperationResponseV2\n")) {
    if (!sdkBranches(source)) return undefined;
    outputs.add("packages/ts/src/wasm-contract.ts");
  }
  const adapters = /^  (?:selectors|payloads|borrowed) \{\n    file: "([a-z0-9_]+\.rs)"\n    name: "\w+"$/gmu;
  const records = /^\/\/ Rust (?:closed value: |byte limits: |projection: \{"binding":"[a-z0-9_/]+\.rs#)(\w+)(?:"|$)/gmu;
  for (const [, file] of source.matchAll(adapters)) {
    if (outputs.has(native + file)) return undefined;
    outputs.add(native + file);
  }
  for (const [, name] of source.matchAll(records)) {
    const file = native + name.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase() + ".rs";
    if (outputs.has(file)) return undefined;
    outputs.add(file);
  }
  return outputs;
}

// The inventory checks the independently determined destinations and hashes.
// Only a regeneration receipt can establish ownership of those bytes.
export function coseProjections(files, readText, fail) {
  if (!files.has(coseInventory)) return [];
  const invalid = () => {
    fail("invalid or stale COSE schema projection inventory");
    return [];
  };
  const inputs = [
    "buf.yaml", "buf.gen.yaml", "rust-toolchain.toml",
    "scripts/generate_cose_contract.mjs", "scripts/generate_mobile_errors.mjs", "scripts/generate_native_abi.mjs",
    "scripts/generate_native_projections.mjs", "scripts/generate_native_records.mjs",
    "scripts/generate_sdk_sign1.mjs", "scripts/native_adapter_bindings.mjs",
    "scripts/schema_contract.mjs", "scripts/release-readiness/operation-contract-routing.mjs",
    ...[...files].filter(path => /^crates\/proto\/proto\/.+\.proto$/u.test(path)),
  ];
  if (!inputs.includes(schema) || !inputs.every(path => files.has(path)) || !files.has(workflow) ||
      !/^      - name: Check release readiness generated freshness\n        run: node \.release-readiness\/scripts\/run-consumer-check\.mjs --generated-freshness$/mu.test(readText(workflow))) {
    return invalid();
  }
  if (Buffer.byteLength(readText(schema)) > 8 * 1024 * 1024) return invalid();
  const outputs = destinations(readText(schema));
  if (!outputs || outputs.size > 512 || Buffer.byteLength(readText(coseInventory)) > 128 * 1024) return invalid();
  for (const path of outputs) {
    if (!files.has(path)) return invalid();
    const text = readText(path);
    if (Buffer.byteLength(text) > 8 * 1024 * 1024 ||
        /[\0\uFFFD]|\b(?:no_mangle|export_name|wasm_bindgen|link_name|_cdecl|_silgen_name)\b/u.test(text)) return invalid();
  }
  const loader = "packages/ts/src/wasm-loader.d.ts";
  if (outputs.has(loader)) {
    const symbols = [...readText(schema).matchAll(/^\/\/ ABI wasm: #\[wasm_bindgen\(js_name = ([a-zA-Z_]\w*)\)\]/gmu)].map(match => match[1]);
    const expected = ['declare module "*reallyme_cose_wasm.js" {', "  const init: unknown;", "  export default init;",
      ...symbols.map(name => "  export const " + name + ": unknown;"), "}", ""].join("\n");
    const declaration = readText(loader).replace(/^(?:\/\/[^\n]*\n|\s*\n)*/u, "");
    if (!symbols.length || new Set(symbols).size !== symbols.length || declaration !== expected) return invalid();
  }
  const entries = paths => [...paths].sort().map(path => [path, createHash("sha256").update(readText(path)).digest("hex")]);
  const expected = { version: 1, inputs: entries(inputs), outputs: entries(outputs) };
  if (readText(coseInventory) !== JSON.stringify(expected, null, 2) + "\n") return invalid();
  return [...outputs];
}

function envelope(source, message, field) {
  const body = new RegExp("^message " + message + " \\{([\\s\\S]*?)^\\}", "mu").exec(source)?.[1] ?? "";
  return new RegExp("^  oneof " + field + " \\{\\n([\\s\\S]*?)^  \\}", "mu").exec(body)?.[1] ?? "";
}

// A generator digest cannot prove that an input and its output use the same
// oneof tag. Resolve each mobile and WASM route inside its own envelope.
function sdkBranches(source) {
  if (source.includes("/*")) return false;
  const operation = envelope(source, "CoseOperationRequest", "operation");
  const result = envelope(source, "CoseOperationResult", "result");
  const call = envelope(source, "CoseProviderCallRequest", "call");
  const reply = envelope(source, "CoseProviderCallResult", "result");
  const outcome = envelope(source, "CoseOperationResponseV2", "outcome");
  function number(body, type, field) {
    const rows = body.split("\n").filter(line => line.startsWith("    " + type + " " + field + " = "));
    return rows.length === 1 ? / = ([1-9]\d*);$/u.exec(rows[0])?.[1] : undefined;
  }
  const tags = new Set();
  for (const [branch, input, output] of [
    ["sign1_prepare_external", "CoseSign1PrepareExternalRequest", "CoseSign1SignatureStructureResult"],
    ["sign1_finish_external", "CoseSign1FinishExternalRequest", "CoseSign1CreateResult"],
    ["sign1_verify_external", "CoseSign1VerifyProfileRequest", "CoseSign1X5ChainResult"],
  ]) {
    const tag = number(operation, input, branch);
    if (!tag || tags.has(tag) || tag !== number(result, output, branch)) return false;
    tags.add(tag);
  }
  const sign = number(call, "CoseSigningInput", "sign");
  return sign && sign === number(reply, "CoseOpaqueBytes", "sign") &&
    number(envelope(source, "CoseSigningInput", "input"), "CoseOpaqueBytes", "message") &&
    number(outcome, "CoseOperationResult", "result") === "1" && number(outcome, "CoseError", "error") === "2";
}

function callbackFile(owner) {
  return "callback_" + owner.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase() + ".rs";
}

export { companion, schema, native, envelope, callbackFile };
