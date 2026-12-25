// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import { createSchema } from "../scripts/core-schema.mjs";
import {
  scrubCommentsForAssertion,
  scrubHtmlComments,
  scrubJavaScriptCommentsAndStrings,
  scrubProtoCommentsAndStrings,
  scrubRustCommentsAndStrings,
  scrubSlashCommentsAndStrings,
  scrubSlashCommentsPreservingStrings,
} from "../scripts/core-scrub.mjs";
import { createFixture, createContext, runFixtureScript } from "./core-fixtures.mjs";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

test("protobuf contract accepts sparse stable identifiers and rejects reserved reuse", () => {
  const root = createFixture();
  const context = createContext(root);
  writeFileSync(
    join(root, "contract.proto"),
    `syntax = "proto3";
enum SignatureAlgorithm {
  SIGNATURE_ALGORITHM_UNSPECIFIED = 0;
  reserved 1 to 99;
  reserved "SIGNATURE_ALGORITHM_RETIRED";
  SIGNATURE_ALGORITHM_ED25519 = 100;
  SIGNATURE_ALGORITHM_ML_DSA_44 = 1000;
}
message Request {
  reserved 2;
  reserved "retired";
  bytes payload = 1;
  bytes context = 100;
}
`,
  );

  context.assertProtoContract("contract.proto");

  writeFileSync(
    join(root, "contract.proto"),
    `syntax = "proto3";
enum SignatureAlgorithm {
  SIGNATURE_ALGORITHM_UNSPECIFIED = 0;
  reserved 100;
  SIGNATURE_ALGORITHM_ED25519 = 100;
}
`,
  );
  const result = runFixtureScript(
    root,
    'context.assertProtoContract("contract.proto");',
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /reuses reserved number 100/u);
});

test("contract checks isolate nested declarations and preserve the containing oneof namespace", () => {
  const source = `
    message Adapter {
      reserved 2;
      string handle = 1;
      message Read {
        reserved "old";
        .sdk.Handle handle = 1;
        message Metadata { required bytes handle = 1; }
        oneof result { bytes ok = 2; string error = 3; }
      }
      message Write {
        reserved 1;
        option (label) = "message Pretend { reserved 2; }";
        map<string, bytes> old = 2 [(limits) = { bound: { size: 1 } }];
        enum Status { STATUS_UNSPECIFIED = 0; STATUS_READY = 0x10; reserved -3 to -1; }
      }
      string old = 3;
    }`;
  verifySchema(source);
  for (const [needle, replacement, reason] of [
    ["required bytes handle = 1;", "required bytes handle = 1; string handle = 2;", /Adapter\.Read\.Metadata defines field handle/u],
    ["bytes ok = 2", "bytes ok = 1", /Adapter\.Read reuses field number 1/u],
    ["bytes ok = 2", "bytes old = 2", /Adapter\.Read reuses reserved name old/u],
    ["string error = 3", "string ok = 3", /defines field ok/u],
    ["string old = 3", "string old = 2", /Adapter reuses reserved field number 2/u],
    ["string old = 3", "string handle = 3", /Adapter defines field handle/u],
    ["old = 2", "old = 1", /Adapter\.Write reuses reserved field number 1/u],
    ["STATUS_READY = 0x10", "STATUS_READY = -2", /Adapter\.Write\.Status reuses reserved number -2/u],
    ["STATUS_READY = 0x10", "STATUS_READY = 020; STATUS_BUSY = 16", /reuses number 16/u],
    ["STATUS_UNSPECIFIED", "STATUS_READY", /must start with an UNSPECIFIED/u],
  ]) assert.throws(() => verifySchema(source.replace(needle, replacement)), reason);
});

test("schema boundaries ignore literals and reject malformed and oversized scopes", () => {
  verifySchema('message M { option (x) = { a: { b: "};" } }; string x = 1 [default="}"]; }');
  verifySchema('message M { optional group Child = 1 { string parent = 1; } }');
  for (const [source, reason] of [
    ["message M { message Child {} ", /unbalanced braces/u],
    ["message M {} }", /unbalanced braces/u],
    ['message M { option (note) = "}', /unterminated literal/u],
    ["message M { bytes x = 0x10; string y = 020; }", /reuses field number 16/u],
    ["message M { reserved 0x10 to 020; bytes x = 16; }", /reuses reserved field number 16/u],
    ["message M { bytes x = 0 /* gap */ x10; }", /unsupported protobuf number/u],
    ["message M { bytes x = 09; }", /unsupported protobuf number/u],
    ["message M { optional group Child = 1 { string x = 1; } string y = 1; }", /reuses field number 1/u],
    ["message M { optional group Child = 1 { string x = 0; } }", /M\.Child field x has invalid number/u],
    ["message M {".repeat(257) + "}".repeat(257), /nesting limit/u],
    [" ".repeat(8 * 1024 * 1024 + 1), /size limit/u],
  ]) assert.throws(() => verifySchema(source), reason);
});

function verifySchema(source) {
  const { assertProtoContract } = createSchema({ readText: () => source, fail: assert.fail });
  assertProtoContract("nested.proto");
}

test("ReallyMe operation boundary contract requires generated response outcomes", () => {
  const root = createFixture();
  const context = createContext(root);
  writeFileSync(
    join(root, "contract.proto"),
    `syntax = "proto3";
message OperationRequest {
  oneof operation {
    SignRequest sign = 1;
  }
}
message OperationResult {
  oneof result {
    SignResult sign = 1;
  }
}
message OperationResponse {
  oneof outcome {
    OperationResult result = 1;
    CodecError error = 2;
  }
}
service OperationService {
  rpc Process(OperationRequest) returns (OperationResponse);
}
message CodecError {
  uint32 reason = 1;
}
message SignRequest {
  bytes payload = 1;
}
message SignResult {
  bytes signature = 1;
}
`,
  );
  writeFileSync(
    join(root, "README.md"),
    `This crate defines messages only; it intentionally declares no protobuf service.
JSON is a generated ProtoJSON request convenience. Results remain one fully discriminated operation response.
`,
  );
  writeFileSync(
    join(root, "buf.gen.yaml"),
    `version: v2
plugins:
  - local: protoc-gen-reallyme-buffa
    out: generated
    opt: [views=true,json=true]
  - local: protoc-gen-reallyme-buffa-packaging
    out: generated
`,
  );
  writeFileSync(
    join(root, "Cargo.toml"),
    '[features]\ngenerated = ["buffa/json", "zeroize"]\n',
  );
  writeFileSync(
    join(root, "wire.rs"),
    `use zeroize::Zeroizing;
type Output = Zeroizing<Vec<u8>>;
fn check(_: OperationRequest, _: OperationResponse) {
    let _ = DecodeOptions::new();
}
pub fn process_operation_response() {}
pub fn process_operation_response_json() {}
fn codec_error() {}
`,
  );
  writeFileSync(
    join(root, "swift.swift"),
    `private let operationResponseType = "OperationResponse"
private let zeroizingOutput = "ZEROIZING_OUTPUT"
public func processOperation(_ request: [UInt8]) {}
public func processOperationJson(_ requestJson: [UInt8]) {}
`,
  );

  context.assertReallyMeOperationBoundaryContract({
    protoPath: "contract.proto",
    operationRequest: "OperationRequest",
    operationResponse: "OperationResponse",
    operationResult: "OperationResult",
    protoReadme: "README.md",
    protoCargo: "Cargo.toml",
    wirePath: "wire.rs",
    codecPath: "wire.rs",
    binaryResponseNeedle: "codec_error",
    forbiddenCodecNeedles: ["CodecProtoResultEnvelope"],
    sdkAdapters: [
      {
        path: "swift.swift",
        processOperationNeedle: "public func processOperation(_ request: [UInt8])",
        processOperationJsonNeedle:
          "public func processOperationJson(_ requestJson: [UInt8])",
        requiredNeedles: ['private let zeroizingOutput = "ZEROIZING_OUTPUT"'],
      },
    ],
  });

  const serviceRejected = runFixtureScript(
    root,
    `context.assertReallyMeOperationBoundaryContract({
  protoPath: "contract.proto",
  operationRequest: "OperationRequest",
  operationResponse: "OperationResponse",
  operationResult: "OperationResult",
  protoReadme: "README.md",
  protoCargo: "Cargo.toml",
  wirePath: "wire.rs",
  allowServices: false,
});`,
  );
  assert.equal(serviceRejected.status, 1);
  assert.match(serviceRejected.stderr, /must define messages only and no protobuf service/u);

  writeFileSync(
    join(root, "contract.proto"),
    `syntax = "proto3";
message OperationRequest {
  oneof operation {
    SignRequest sign = 1;
  }
}
message OperationResult {
  oneof result {
    SignResult sign = 1;
  }
}
message OperationResponse {
  OperationResult result = 1;
}
message CodecError {
  uint32 reason = 1;
}
message SignRequest {
  bytes payload = 1;
}
message SignResult {
  bytes signature = 1;
}
`,
  );
  const result = runFixtureScript(
    root,
    `context.assertReallyMeOperationBoundaryContract({
  protoPath: "contract.proto",
  operationRequest: "OperationRequest",
  operationResponse: "OperationResponse",
  operationResult: "OperationResult",
  protoReadme: "README.md",
  protoCargo: "Cargo.toml",
  wirePath: "wire.rs",
});`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /OperationResponse must contain a generated result\/error outcome oneof/u);
});

test("granular provider boundary requires correlated typed turns and retired-path removal", () => {
  const root = createFixture();
  const context = createContext(root);
  writeFileSync(
    join(root, "provider.proto"),
    `syntax = "proto3";
enum IdentityProtocolVersion {
  IDENTITY_PROTOCOL_VERSION_UNSPECIFIED = 0;
  IDENTITY_PROTOCOL_VERSION_V1 = 1;
}
enum IdentityProviderCapability {
  IDENTITY_PROVIDER_CAPABILITY_UNSPECIFIED = 0;
  IDENTITY_PROVIDER_CAPABILITY_RESOLVE = 1;
}
enum IdentityProviderErrorReason {
  IDENTITY_PROVIDER_ERROR_REASON_UNSPECIFIED = 0;
  IDENTITY_PROVIDER_ERROR_REASON_REJECTED = 1;
}
message IdentityProviderDescriptor {
  IdentityProtocolVersion protocol_version = 1;
  repeated IdentityProviderCapability capabilities = 2;
  uint32 max_response_bytes = 3;
}
message IdentityProviderRequest {
  uint64 executor_id = 1;
  uint64 sequence = 2;
  oneof operation {
    ResolveRequest resolve = 10;
  }
}
message IdentityProviderResult {
  oneof result {
    ResolveResult resolve = 10;
  }
}
message IdentityProviderError {
  IdentityProviderErrorReason reason = 1;
}
message IdentityProviderResponse {
  uint64 executor_id = 1;
  uint64 sequence = 2;
  oneof outcome {
    IdentityProviderResult result = 3;
    IdentityProviderError error = 4;
  }
}
message ResolveRequest { string did = 1; }
message ResolveResult { bytes document = 1; }
`,
  );
  writeFileSync(
    join(root, "codec.rs"),
    "decode_provider_response validate_result unknown_fields\n",
  );
  writeFileSync(
    join(root, "runtime.rs"),
    "ProviderTransport response.executor_id != executor_id response.sequence != sequence\n",
  );
  writeFileSync(
    join(root, "adapter.ts"),
    "IdentityProviderRequest IdentityProviderResponse 2_097_152\n",
  );

  const policy = {
    protoPath: "provider.proto",
    codecPath: "codec.rs",
    runtimePath: "runtime.rs",
    requiredCodecNeedles: ["decode_provider_response", "validate_result", "unknown_fields"],
    requiredRuntimeNeedles: [
      "ProviderTransport",
      "response.executor_id != executor_id",
      "response.sequence != sequence",
    ],
    operations: [
      {
        fieldName: "resolve",
        requestType: "ResolveRequest",
        resultType: "ResolveResult",
        number: 10,
      },
    ],
    adapters: [
      {
        path: "adapter.ts",
        requiredNeedles: [
          "IdentityProviderRequest",
          "IdentityProviderResponse",
          "2_097_152",
        ],
        forbiddenNeedles: ["WholeOperationProvider"],
      },
    ],
    retiredPaths: ["deprecated-provider"],
  };
  context.assertGranularProviderBoundary(policy);

  mkdirSync(join(root, "deprecated-provider"));
  writeFileSync(join(root, "deprecated-provider", "tracker.yaml"), "strict: false\n");
  const retiredResult = runFixtureScript(
    root,
    `context.assertPathsAbsent(["deprecated-provider"]);`,
  );
  assert.equal(retiredResult.status, 1);
  assert.match(retiredResult.stderr, /deprecated-provider must not exist/u);
  rmSync(join(root, "deprecated-provider"), { recursive: true });

  symlinkSync("missing-retired-target", join(root, "deprecated-provider"));
  const brokenSymlinkResult = runFixtureScript(
    root,
    `context.assertPathsAbsent(["deprecated-provider"]);`,
  );
  assert.equal(brokenSymlinkResult.status, 1);
  assert.match(brokenSymlinkResult.stderr, /deprecated-provider must not exist/u);
  rmSync(join(root, "deprecated-provider"));

  const validProviderProto = readFileSync(join(root, "provider.proto"), "utf8");
  writeFileSync(
    join(root, "provider.proto"),
    validProviderProto.replace(
      "    ResolveRequest resolve = 10;",
      "    ResolveRequest resolve = 10;\n    ResolveRequest wallet = 11;",
    ),
  );
  const contaminatedOperationResult = runFixtureScript(
    root,
    `context.assertGranularProviderBoundary(${JSON.stringify(policy)});`,
  );
  assert.equal(contaminatedOperationResult.status, 1);
  assert.match(
    contaminatedOperationResult.stderr,
    /IdentityProviderRequest must define correlated granular operations/u,
  );

  writeFileSync(
    join(root, "provider.proto"),
    validProviderProto.replace(
      "  uint32 max_response_bytes = 3;",
      "  uint32 max_response_bytes = 3;\n  string provider_endpoint = 4;",
    ),
  );
  const descriptorExpansionResult = runFixtureScript(
    root,
    `context.assertGranularProviderBoundary(${JSON.stringify(policy)});`,
  );
  assert.equal(descriptorExpansionResult.status, 1);
  assert.match(
    descriptorExpansionResult.stderr,
    /must define version, capabilities, and response bound/u,
  );

  writeFileSync(
    join(root, "provider.proto"),
    validProviderProto.replace(
      "  uint32 max_response_bytes = 3;",
      "  uint32 max_response_bytes = 3;\n  map<string, string> provider_metadata = 4;",
    ),
  );
  const descriptorMapExpansionResult = runFixtureScript(
    root,
    `context.assertGranularProviderBoundary(${JSON.stringify(policy)});`,
  );
  assert.equal(descriptorMapExpansionResult.status, 1);
  assert.match(
    descriptorMapExpansionResult.stderr,
    /must define version, capabilities, and response bound/u,
  );

  writeFileSync(
    join(root, "provider.proto"),
    validProviderProto.replace(
      "  IdentityProtocolVersion protocol_version = 1;",
      "  bytes protocol_version = 1;",
    ),
  );
  const descriptorTypeResult = runFixtureScript(
    root,
    `context.assertGranularProviderBoundary(${JSON.stringify(policy)});`,
  );
  assert.equal(descriptorTypeResult.status, 1);
  assert.match(
    descriptorTypeResult.stderr,
    /must define version, capabilities, and response bound/u,
  );

  writeFileSync(
    join(root, "provider.proto"),
    validProviderProto.replace(
      "    IdentityProviderError error = 4;",
      "    IdentityProviderError error = 4;\n    bytes untyped = 5;",
    ),
  );
  const outcomeExpansionResult = runFixtureScript(
    root,
    `context.assertGranularProviderBoundary(${JSON.stringify(policy)});`,
  );
  assert.equal(outcomeExpansionResult.status, 1);
  assert.match(
    outcomeExpansionResult.stderr,
    /IdentityProviderResponse must echo correlation/u,
  );

  const duplicateOperationPolicy = {
    ...policy,
    operations: [...policy.operations, { ...policy.operations[0] }],
  };
  const duplicateOperationResult = runFixtureScript(
    root,
    `context.assertGranularProviderBoundary(${JSON.stringify(duplicateOperationPolicy)});`,
  );
  assert.equal(duplicateOperationResult.status, 1);
  assert.match(duplicateOperationResult.stderr, /operation field resolve is duplicated/u);

  writeFileSync(
    join(root, "provider.proto"),
    validProviderProto.replace(
      "  uint64 sequence = 2;\n  oneof outcome",
      "  oneof outcome",
    ),
  );
  policy.retiredPaths = [];
  const correlationResult = runFixtureScript(
    root,
    `context.assertGranularProviderBoundary(${JSON.stringify(policy)});`,
  );
  assert.equal(correlationResult.status, 1);
  assert.match(
    correlationResult.stderr,
    /IdentityProviderResponse must echo correlation/u,
  );
});

test("comment and literal removal preserves UTF-16 offsets and line numbers", () => {
  for (const [scan, source] of [
    [scrubRustCommentsAndStrings, '/* 🦀 /* still inside */ end */ r##"hidden"#\n//"## visible'],
    [scrubJavaScriptCommentsAndStrings, 'const pattern = /[/]hidden/; /* 🦀\n end */ visible'],
    [scrubProtoCommentsAndStrings, "option name = '🦀//hidden';\nvisible"],
    [scrubSlashCommentsAndStrings, '"""🦀 " // hidden\n""" /*a /*b*/ end */ visible'],
    [scrubHtmlComments, "<!-- 🦀 hidden\n--> visible"],
  ]) {
    const result = scan(source);
    assert.equal(result.length, source.length);
    assert.equal(result.indexOf("visible"), source.indexOf("visible"));
    assert.equal(result.indexOf("\n"), source.indexOf("\n"));
    assert.doesNotMatch(result, /hidden|still inside|end/u);
  }
});

test("Rust lifetimes and quoted characters cannot conceal executable source", () => {
  const source = `fn f<'a>(s: &'a str) { let c = '"'; let b = b'"'; let raw = cr#"//"#; s.get(0).unwrap() } // note`;
  const code = scrubRustCommentsAndStrings(source);
  assert.match(code, /f<'a>\(s: &'a str\)/u);
  assert.match(code, /s\.get\(0\)\.unwrap\(\)/u);
  assert.doesNotMatch(code, /note|"/u);
  assert.equal(scrubCommentsForAssertion("src/lib.rs", source).trimEnd(), source.split(" // note")[0]);
});

test("source scans distinguish string and comment retention through escapes and nested comments", () => {
  const source = 'const s = "\\\\"; const t = `//data`; //comment\nnext';
  assert.equal(scrubJavaScriptCommentsAndStrings(source, { preserveStrings: true }), source.replace("//comment", " ".repeat(9)));
  assert.equal(scrubJavaScriptCommentsAndStrings(source, { preserveComments: true }).includes("//comment"), true);
  const triple = '""" //one\n" /*two*/ """';
  assert.equal(scrubSlashCommentsPreservingStrings(triple + " //gone"), triple + " ".repeat(7));
  const nested = "/*".repeat(20000) + " */".repeat(20000);
  assert.equal(scrubRustCommentsAndStrings(nested + "active"), " ".repeat(nested.length) + "active");
  assert.equal(scrubProtoCommentsAndStrings("/*open"), " ".repeat(6));
});

test("JavaScript scrubbing preserves code after keyword regexes, brace divisions, and inside template expressions", () => {
  const afterReturn = 'function f(s) { return /"/.test(s); } const bad: any = 1;';
  const scrubbedReturn = scrubJavaScriptCommentsAndStrings(afterReturn);
  assert.equal(scrubbedReturn.length, afterReturn.length);
  assert.match(scrubbedReturn, /const bad: any = 1;/u);

  const braceDiv = "const a = {} / 2;\nconst ok = 1; // end";
  const scrubbedDiv = scrubJavaScriptCommentsAndStrings(braceDiv);
  assert.equal(scrubbedDiv.length, braceDiv.length);
  assert.match(scrubbedDiv, /const ok = 1;/u);
  assert.doesNotMatch(scrubbedDiv, /end/u);

  const nestedTemplate = "const x = `head ${f(`inner`, { k: a as any })} tail`; const y = 1;";
  const scrubbedTemplate = scrubJavaScriptCommentsAndStrings(nestedTemplate);
  assert.equal(scrubbedTemplate.length, nestedTemplate.length);
  assert.match(scrubbedTemplate, /f\(       , \{ k: a as any \}\)/u);
  assert.match(scrubbedTemplate, /const y = 1;/u);
  assert.doesNotMatch(scrubbedTemplate, /head|inner|tail/u);
});
