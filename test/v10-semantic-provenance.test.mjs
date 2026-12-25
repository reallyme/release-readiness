// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { provisionGenerator } from "./generator-fixtures.mjs";

import { verifyArchitectureCapabilities } from "../scripts/architecture-capabilities.mjs";
import {
  ARCHITECTURAL_OWNERS,
  extractProtoPrimitiveAnnotations,
  verifyNativePrimitiveMappings,
} from "../scripts/contract-primitives.mjs";
import {
  createDiagnosticCollector,
  groupDiagnosticsByRootCause,
  POLICY_ERROR_CODES,
  PolicyError,
  RULE_CATALOG,
  toSarifReport,
} from "../scripts/diagnostics.mjs";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";
import {
  generateProvenanceManifest,
  recheckProvenance,
  regeneratedPaths,
  validateProvenanceManifestShape,
  verifyProvenanceManifest,
} from "../scripts/provenance.mjs";
import {
  extractKotlinApiInventory,
  extractProtoDescriptorContract,
  extractRustdocPublicApi,
  extractSwiftSymbolGraphApi,
  extractTypeScriptPublishedApi,
  verifySemanticContracts,
} from "../scripts/semantic-analysis.mjs";

test("structured diagnostics emit stable rules, group by root cause, and render SARIF 2.1.0", () => {
  const collector = createDiagnosticCollector({ version: "0.10.0" });
  collector.add({
    rule: "CONTRACT-001",
    file: "crates/ssi/src/claims.rs",
    line: 12,
    symbol: "ClaimDefinition",
    authoritativeSource: "claims.proto",
    message: "duplicate ClaimDefinition",
  });
  collector.add({
    rule: "CONTRACT-001",
    file: "crates/ssi/src/verify.rs",
    line: 88,
    symbol: "ClaimDefinition",
    authoritativeSource: "claims.proto",
    message: "duplicate ClaimDefinition",
  });
  collector.add({
    rule: "CONTRACT-004",
    file: "crates/ssi/src/digest.rs",
    line: 4,
    symbol: "Digest",
    classification: "missing-generator-capability",
    message: "missing native primitive mapping",
  });

  const grouped = groupDiagnosticsByRootCause(collector.all());
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].rule, "CONTRACT-001");
  assert.equal(grouped[0].relatedFindings, 2);
  assert.equal(grouped[0].locations.length, 2);

  const json = collector.toJsonReport();
  assert.equal(json.version, "0.10.0");
  assert.equal(json.summary.total, 3);
  assert.equal(json.summary.rootCauses, 2);
  const unbound = createDiagnosticCollector();
  for (const [file, line] of [["a.rs", 1], ["a.rs", 2], ["b.rs", 1]]) {
    unbound.add({ rule: "CONTRACT-003", file, line });
  }
  assert.deepEqual(unbound.grouped().map(group => group.relatedFindings), [2, 1]);

  const sarif = toSarifReport(collector.all(), "0.10.0");
  assert.equal(sarif.version, "2.1.0");
  assert.equal(sarif.runs[0].tool.driver.rules.length, 2);
  assert.equal(sarif.runs[0].results.length, 3);
  assert.equal(sarif.runs[0].results[0].ruleId, "CONTRACT-001");
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.region.startLine, 12);
  assert.ok(RULE_CATALOG["PROVENANCE-001"]);
  assert.throws(
    () => collector.add({ rule: "UNKNOWN-999" }),
    (err) => err instanceof PolicyError && err.code === POLICY_ERROR_CODES.UNKNOWN_DIAGNOSTIC_RULE,
  );
});

test("semantic analysis ignores private RetryPolicy and catches public un-suffixed VerificationContext", () => {
  const descriptorSet = {
    file: [
      {
        name: "reallyme/ssi/v1/verify.proto",
        package: "reallyme.ssi.v1",
        messageType: [
          {
            name: "VerificationContext",
            field: [
              { name: "issuer_did", number: 1, type: "TYPE_STRING" },
              { name: "challenge_nonce", number: 2, type: "TYPE_BYTES" },
            ],
          },
        ],
        enumType: [{ name: "VerifyStatus", value: [{ name: "OK", number: 1 }] }],
        service: [{ name: "VerifyService", method: [{
          name: "VerifyCredential", inputType: ".reallyme.ssi.v1.VerificationContext",
          outputType: ".reallyme.ssi.v1.VerificationContext",
        }] }],
      },
    ],
  };
  const protoContract = extractProtoDescriptorContract(descriptorSet);
  assert.ok(protoContract.messages.has("reallyme.ssi.v1.VerificationContext"));
  assert.ok(protoContract.operations.has("verifycredential"));

  // Rustdoc JSON: RetryPolicy is private (visibility: "default"), VerificationContext is public.
  const rustApi = extractRustdocPublicApi({
    root: 0,
    index: {
      0: { name: "reallyme_ssi", visibility: "public", inner: { module: { items: [1, 2] } } },
      1: {
        name: "RetryPolicy",
        visibility: "default",
        span: { filename: "crates/ssi/src/retry.rs", begin: [5, 1] },
        inner: { struct: { kind: { plain: { fields: [] } } } },
      },
      2: {
        name: "VerificationContext",
        visibility: "public",
        span: { filename: "crates/ssi/src/context.rs", begin: [10, 1] },
        inner: { struct: { kind: { plain: { fields: [3, 4] } } } },
      },
      3: { name: "issuer_did", visibility: "public", inner: { struct_field: {} } },
      4: { name: "challenge_nonce", visibility: "public", inner: { struct_field: {} } },
    },
  });
  assert.equal(rustApi.symbols.length, 1);
  assert.equal(rustApi.symbols[0].name, "VerificationContext");

  const result = verifySemanticContracts({ protoContract, rustApis: [rustApi] });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics.length, 1);
  assert.equal(result.diagnostics[0].rule, "CONTRACT-001");
  assert.equal(result.diagnostics[0].symbol, "VerificationContext");
  assert.equal(result.diagnostics[0].authoritativeSource, "reallyme/ssi/v1/verify.proto");

  // TypeScript, Swift, and Kotlin semantic extractors resolve public symbols accurately.
  const tsApi = extractTypeScriptPublishedApi({
    packageJson: { name: "@reallyme/ssi", exports: { ".": { types: "./dist/index.d.ts" } } },
    readText: path => new Map([
      ["dist/gen/verify_pb.d.ts", "export declare enum VerifyStatus { OK }"],
      ["dist/index.d.ts", 'export interface VerificationContext { issuerDid: string; }\nexport { VerifyStatus } from "./gen/verify_pb.js";\n'],
    ]).get(path),
  });
  assert.equal(tsApi.symbols.length, 2);

  const swiftApi = extractSwiftSymbolGraphApi({
    module: { name: "ReallyMeSSI" },
    symbols: [
      { accessLevel: "internal", names: { title: "InternalRetryPolicy" }, kind: { identifier: "swift.struct" } },
      { accessLevel: "public", names: { title: "VerificationContext" }, kind: { identifier: "swift.struct" } },
    ],
  });
  assert.equal(swiftApi.symbols.length, 1);

  const kotlinApi = extractKotlinApiInventory(
    "public final class VerificationContext {\n  public fun verify(): Boolean\n}\n",
    "packages/kotlin/api/ssi.api",
  );
  assert.equal(kotlinApi.symbols.length, 2);

  const multiLang = verifySemanticContracts({
    protoContract,
    typescriptApis: [tsApi],
    swiftApis: [swiftApi],
    kotlinApis: [kotlinApi],
    approvedPlatformSymbols: new Set(["verify"]),
    generatedFiles: new Set(["dist/gen/verify_pb.d.ts"]),
  });
  assert.equal(multiLang.ok, false);
  assert.equal(multiLang.diagnostics.filter((d) => d.rule === "CONTRACT-001").length, 3);
});

test("native primitive mappings accept fixed-length Digest([u8; 32]) and reject weakened Vec<u8>", () => {
  assert.equal(ARCHITECTURAL_OWNERS["invariant-primitive"], "authoritative-shared-library");
  const protoText = `syntax = "proto3";
message Attestation {
  bytes digest = 1 [(reallyme.fixed_length) = 32, (reallyme.native_primitive) = "reallyme_crypto::Digest32"];
}`;
  const annotations = extractProtoPrimitiveAnnotations("proto/attestation.proto", protoText);
  assert.equal(annotations.length, 1);
  assert.equal(annotations[0].fixedLength, 32);

  const files = new Map([
    ["proto/attestation.proto", protoText],
    ["crates/crypto/src/digest.rs", "pub struct Digest32([u8; 32]);\n"],
    ["crates/proto/src/generated/attestation.rs", "pub struct Attestation { pub digest: reallyme_crypto::Digest32 }\n"],
  ]);
  const valid = verifyNativePrimitiveMappings({
    mappings: [
      {
        protoMessage: "Attestation",
        protoField: "digest",
        nativeType: "reallyme_crypto::Digest32",
        ownerCrate: "reallyme-crypto",
        invariant: "fixed-length:32",
        sourcePath: "crates/crypto/src/digest.rs",
      },
    ],
    protoFiles: ["proto/attestation.proto"],
    generatedRustPaths: ["crates/proto/src/generated/attestation.rs"],
    trackedFiles: new Set(files.keys()),
    readText: (p) => files.get(p),
  });
  assert.equal(valid.ok, true);
  assert.ok(valid.approvedSymbols.has("Digest32"));

  // Weakening Digest32 to Vec<u8> must be rejected!
  const weakenedFiles = new Map(files);
  weakenedFiles.set("crates/crypto/src/digest.rs", "pub struct Digest32 { pub bytes: Vec<u8> }\n");
  const weakened = verifyNativePrimitiveMappings({
    mappings: [
      {
        protoMessage: "Attestation",
        protoField: "digest",
        nativeType: "reallyme_crypto::Digest32",
        ownerCrate: "reallyme-crypto",
        invariant: "fixed-length:32",
        sourcePath: "crates/crypto/src/digest.rs",
      },
    ],
    protoFiles: ["proto/attestation.proto"],
    generatedRustPaths: ["crates/proto/src/generated/attestation.rs"],
    trackedFiles: new Set(weakenedFiles.keys()),
    readText: (p) => weakenedFiles.get(p),
  });
  assert.equal(weakened.ok, false);
  const issues = weakened.diagnostics.map(issue => issue.message).join("\n");
  assert.match(issues, /weakens fixed-length:32/u);
  assert.match(issues, /storage must be private/u);

  // Unowned crate must be rejected!
  const unowned = verifyNativePrimitiveMappings({
    mappings: [
      {
        protoMessage: "Attestation",
        protoField: "digest",
        nativeType: "random_crate::Digest32",
        ownerCrate: "random-crate",
        invariant: "fixed-length:32",
      },
    ],
    protoFiles: ["proto/attestation.proto"],
    trackedFiles: new Set(files.keys()),
    readText: (p) => files.get(p),
  });
  assert.equal(unowned.ok, false);
  assert.match(unowned.diagnostics[0].message, /not an authoritative shared library/u);
});

test("provenance manifest verifies digests, rejects tampering, and validates isolated empty-dir regeneration", (t) => {
  const root = mkdtempSync(join(tmpdir(), "reallyme-prov-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "proto"), { recursive: true });
  mkdirSync(join(root, "gen/rust"), { recursive: true });

  const schemaContent = 'syntax = "proto3";\nmessage Ping { string id = 1; }\n';
  const cfgContent = "version: v2\n";
  const genContent = "pub struct Ping { pub id: String }\n";
  writeFileSync(join(root, "proto/ping.proto"), schemaContent);
  writeFileSync(join(root, "buf.gen.yaml"), cfgContent);
  writeFileSync(join(root, "gen/rust/ping.rs"), genContent);

  const files = new Map([
    ["proto/ping.proto", schemaContent],
    ["buf.gen.yaml", cfgContent],
    ["gen/rust/ping.rs", genContent],
  ]);
  const readBytes = (p) => Buffer.from(files.get(p), "utf8");
  const { expectedGenerators, isolatedRegeneration, generator } = provisionGenerator(t, files,
    "buf.gen.yaml", "gen/rust", String.raw`
      const match = /message (\w+) \{ string (\w+) = 1; \}/u.exec(schema);
      if (!match || config.trim() !== "version: v2") process.exit(1);
      fs.mkdirSync("gen/rust", { recursive: true });
      fs.writeFileSync("gen/rust/ping.rs", "pub struct " + match[1] + " { pub " + match[2] + ": String }\n");
    `);
  const manifest = generateProvenanceManifest({
    schemas: ["proto/ping.proto"],
    generators: [generator],
    artifacts: [{ path: "gen/rust/ping.rs", publicSymbols: ["Ping"] }],
    readBytes,
  });
  files.set("gen/provenance.json", `${JSON.stringify(manifest, null, 2)}\n`);

  // Verify against tracked files + isolated regeneration in an empty temporary directory.
  const rebuild = {
    trackedFiles: new Set(files.keys()),
    readText: (p) => files.get(p),
    root,
    expectedGenerators,
    isolatedRegeneration,
  };
  for (const requireAllTrackedSchemas of [0, false, null, "false"]) {
    const partial = verifyProvenanceManifest({ ...rebuild, requireAllTrackedSchemas });
    assert.equal(partial.verifiedArtifacts.size, 0);
    assert.equal(partial.diagnostics[0].rule, "PROVENANCE-005");
    assert.match(partial.diagnostics[0].message, /complete tracked schema coverage/u);
  }
  for (const edit of [
    value => { value.generators[0].version = "   "; },
    value => { value.generators[0].additional = true; },
    value => { value.artifacts[0].extra = true; },
    value => { value.artifacts[0].publicSymbols.push("Ping"); },
    value => { value.schemas[0].ignored = true; },
  ]) {
    const invalid = structuredClone(manifest);
    edit(invalid);
    assert.ok(validateProvenanceManifestShape(invalid).length);
  }
  const authority = process.env.RELEASE_READINESS_GENERATOR_POLICY;
  const pin = expectedGenerators.get(generator.id);
  const copy = join(root, "copy");
  writeFileSync(copy, "#!/bin/sh\nmkdir -p gen/rust\ncp saved gen/rust/ping.rs\n", { mode: 0o700 });
  for (const change of [
    { commands: [[copy, []]] },
    { commands: [[process.execPath, ["-e", "process.exit(0)"]]] },
    { commands: [[pin.executablePath, ["buf.gen.yaml", "buf.gen.yaml"]]] },
    { env: { NODE_OPTIONS: "--require=./unreviewed.cjs" } },
  ]) {
    const result = verifyProvenanceManifest({ ...rebuild, isolatedRegeneration: { ...isolatedRegeneration, ...change } });
    assert.equal(result.diagnostics[0].rule, "PROVENANCE-005");
    assert.equal(result.verifiedArtifacts.size, 0);
  }
  const localPolicy = join(root, "pins.json");
  writeFileSync(localPolicy, readFileSync(authority));
  for (const path of [localPolicy, join(root, "missing")]) {
    process.env.RELEASE_READINESS_GENERATOR_POLICY = path;
    assert.equal(verifyProvenanceManifest(rebuild).diagnostics[0].rule, "PROVENANCE-005");
  }
  process.env.RELEASE_READINESS_GENERATOR_POLICY = authority;
  const ok = verifyProvenanceManifest(rebuild);
  assert.equal(ok.diagnostics.length, 0);
  assert.ok(ok.verifiedArtifacts.has("gen/rust/ping.rs"));

  const inputs = { trackedFiles: rebuild.trackedFiles, readText: rebuild.readText };
  const current = recheckProvenance(ok, inputs);
  assert.deepEqual([...regeneratedPaths(ok, current)], ["gen/rust/ping.rs"]);
  assert.equal(regeneratedPaths(ok, { ...current }).size, 0);
  assert.equal(regeneratedPaths(ok, { ...ok, diagnostics: [] }).size, 0);
  const stale = recheckProvenance(ok, {
    ...inputs, trackedFiles: new Set([...inputs.trackedFiles, "gen/rust/nested/extra.bin"]),
  });
  assert.match(stale.diagnostics[0].message, /output inventory changed/u);
  stale.diagnostics.length = 0;
  assert.equal(regeneratedPaths(ok, stale).size, 0);
  const missing = [];
  assertProtobufSources({
    ...inputs, trackedFiles: new Set(["gen/provenance.json", "gen/rust/ping.rs"]),
    fail: msg => missing.push(msg), provenanceEvidence: ok,
  });
  assert.match(missing.join(), /requires tracked protobuf schemas/u);

  // Provenance-verified artifact passes assertProtobufSources even without a legacy header banner!
  const errors = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()),
    readText: (p) => files.get(p),
    fail: (msg) => errors.push(msg),
    provenanceEvidence: ok,
  });
  assert.deepEqual(errors, []);

  // A legacy Buf output outside the exact rebuild cannot enlarge its scope.
  const withDecoy = new Map(files);
  withDecoy.set("other/buf.gen.yaml", "plugins:\n  - local: protoc-gen-buffa\n    out: generated\n");
  withDecoy.set("other/generated/decoy.rs",
    "// @generated by reallyme-buffa-codegen 0.1.6. DO NOT EDIT.\n// source: ping.proto\npub struct Ping { pub id: String }\n");
  const decoyErrors = [];
  assertProtobufSources({
    trackedFiles: new Set(withDecoy.keys()), readText: path => withDecoy.get(path),
    fail: message => decoyErrors.push(message), provenanceEvidence: ok,
  });
  assert.ok(decoyErrors.some(message => message.includes("other/generated/decoy.rs")));

  const custom = new Map(files);
  const manifestPath = "gen/proof.json";
  custom.set(manifestPath, custom.get("gen/provenance.json"));
  custom.delete("gen/provenance.json");
  const proof = verifyProvenanceManifest({
    ...rebuild, manifestPath, trackedFiles: new Set(custom.keys()), readText: path => custom.get(path),
  });
  assert.deepEqual(proof.diagnostics, []);
  const sourceErrors = () => {
    const messages = [];
    assertProtobufSources({
      trackedFiles: new Set(custom.keys()), readText: path => custom.get(path),
      fail: message => messages.push(message), provenanceEvidence: proof,
    });
    return messages;
  };
  assert.deepEqual(sourceErrors(), []);
  custom.set("gen/provenance.json", "{}");
  assert.match(sourceErrors().join(), /conflicting tracked provenance manifests/u);
  custom.delete("gen/provenance.json");
  const altered = structuredClone(manifest);
  delete altered.artifacts[0].publicSymbols;
  custom.set(manifestPath, JSON.stringify(altered));
  assert.match(sourceErrors().join(), /manifest changed after regeneration/u);
  custom.delete(manifestPath);
  assert.match(sourceErrors().join(), /is not tracked/u);

  const untrusted = verifyProvenanceManifest({ trackedFiles: new Set(files.keys()), readText: path => files.get(path) });
  assert.equal(untrusted.diagnostics.length, 0);
  assert.equal(untrusted.verifiedArtifacts.size, 0);
  untrusted.verifiedArtifacts.add("gen/rust/ping.rs");
  const forged = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()),
    readText: path => files.get(path), fail: message => forged.push(message), provenanceEvidence: untrusted,
  });
  assert.ok(forged.length > 0);
  const decoy = new Map(files);
  const replacement = 'pub struct PingOther; const NOTE: &str = "Ping";';
  decoy.set("gen/rust/ping.rs", replacement);
  const renamed = structuredClone(manifest);
  renamed.artifacts[0].sha256 = createHash("sha256").update(replacement).digest("hex");
  decoy.set("gen/provenance.json", JSON.stringify(renamed));
  const undeclared = verifyProvenanceManifest({
    trackedFiles: new Set(decoy.keys()), readText: path => decoy.get(path),
  });
  assert.ok(undeclared.diagnostics.some(d => d.rule === "PROVENANCE-004" && d.symbol === "Ping"));

  // Tampering with tracked artifact fails closed!
  // Declaration checks and digest checks must examine the same bytes.
  const inconsistent = verifyProvenanceManifest({
    trackedFiles: new Set(decoy.keys()),
    readText: path => path === "gen/rust/ping.rs" ? genContent : decoy.get(path),
    readBytes: path => Buffer.from(decoy.get(path)),
  });
  assert.ok(inconsistent.diagnostics.some(d => d.rule === "PROVENANCE-004"));
  const tampered = new Map(files);
  tampered.set("gen/rust/ping.rs", `${genContent}pub fn backdoor() {}\n`);
  const tamperedResult = verifyProvenanceManifest({
    trackedFiles: new Set(tampered.keys()),
    readText: (p) => tampered.get(p),
  });
  assert.ok(tamperedResult.diagnostics.some((d) => d.rule === "PROVENANCE-004"));
  assert.equal(tamperedResult.verifiedArtifacts.size, 0);

  // Divergent isolated regeneration fails PROVENANCE-005!
  const driftResult = verifyProvenanceManifest({
    trackedFiles: new Set(files.keys()),
    readText: (p) => files.get(p),
    root,
    expectedGenerators,
    isolatedRegeneration: {
      outputDirectories: ["gen/rust"],
      commands: [
        [
          process.execPath,
          [
            "-e",
            "const fs=require('fs');fs.mkdirSync('gen/rust',{recursive:true});fs.writeFileSync('gen/rust/ping.rs','pub struct Drifted;\\n');",
          ],
        ],
      ],
    },
  });
  assert.ok(driftResult.diagnostics.some((d) => d.rule === "PROVENANCE-005"));
});

test("general architecture capability contracts verify security properties without repo-specific hardcoding", () => {
  const files = new Map([
    [
      "crates/domain/src/secret_box.rs",
      `pub struct SecretKeyBox(Zeroizing<Vec<u8>>);
impl ZeroizeOnDrop for SecretKeyBox {}
impl core::fmt::Debug for SecretKeyBox { fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result { f.write_str("<redacted>") } }
impl serde::Serialize for SecretKeyBox { fn serialize<S: serde::Serializer>(&self, _: S) -> Result<S::Ok, S::Error> { Err(serde::ser::Error::custom(PROVIDER_ACCESS_DENIED)) } }`,
    ],
    [
      "crates/proto/proto/ssi.proto",
      "syntax = \"proto3\";\nmessage SsiRequest {}\nmessage SsiResponse {}\nmessage CanonicalDoc {}\n",
    ],
    [
      "crates/domain/src/decode_doc.rs",
      `fn decode(input: &[u8]) {
  if input.len() > MAX_INPUT_BYTES { return; }
  let next = depth.checked_add(1);
  reject_duplicate_keys(input);
  let _ = CanonicalDoc::default();
}`,
    ],
    [
      "crates/domain/src/execute_op.rs",
      "pub fn execute_ssi(req: SsiRequest) -> SsiResponse { todo!() }\n",
    ],
    [
      "packages/ts/package.json",
      JSON.stringify({ name: "@reallyme/ssi", exports: { ".": { default: "./dist/index.js", types: "./dist/index.d.ts" } } }),
    ],
    ["packages/ts/src/gen/ssi_pb.ts", "export declare function executeSsi(): void;"],
    ["packages/ts/src/index.ts", 'export { executeSsi } from "./gen/ssi_pb.js";\n'],
    ["packages/ts/src/encode_wire.ts", "export const encodeWire = () => new Uint8Array(0);\n"],
  ]);

  const good = verifyArchitectureCapabilities({
    contract: {
      schema: 1,
      capabilities: [
        {
          kind: "guarded-storage",
          path: "crates/domain/src/secret_box.rs",
          typeName: "SecretKeyBox",
          forbidRawSerialize: true,
          requireDenySerializeImpl: true,
          requireRedactedDebug: true,
        },
        {
          kind: "canonical-serialization-boundary",
          path: "crates/domain/src/decode_doc.rs",
          schemaPath: "crates/proto/proto/ssi.proto",
          targetGeneratedMessage: "CanonicalDoc",
        },
        {
          kind: "schema-derived-operation",
          path: "crates/domain/src/execute_op.rs",
          schemaPath: "crates/proto/proto/ssi.proto",
          requestMessage: "SsiRequest",
          responseMessage: "SsiResponse",
          entrypoint: "execute_ssi",
        },
        {
          kind: "private-adapter-boundary",
          path: "packages/ts/src/encode_wire.ts",
          exports: ["encodeWire"],
          packageManifestPath: "packages/ts/package.json",
          publicEntrypoints: ["packages/ts/src/index.ts"],
        },
      ],
    },
    trackedFiles: new Set(files.keys()),
    readText: (p) => files.get(p),
  });
  assert.equal(good.ok, true, JSON.stringify(good.diagnostics));

  // Leaking the private adapter in index.ts must fail CONTRACT-005!
  const leaky = new Map(files);
  leaky.set("packages/ts/src/index.ts", 'export { encodeWire } from "./encode_wire.js";\n');
  const bad = verifyArchitectureCapabilities({
    contract: {
      schema: 1,
      capabilities: [
        {
          kind: "private-adapter-boundary",
          path: "packages/ts/src/encode_wire.ts",
          exports: ["encodeWire"],
          packageManifestPath: "packages/ts/package.json",
          publicEntrypoints: ["packages/ts/src/index.ts"],
        },
      ],
    },
    trackedFiles: new Set(leaky.keys()),
    readText: (p) => leaky.get(p),
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.diagnostics[0].rule, "CONTRACT-005");
});

test("adversarial checks reject comment spoofing, enforce scoped capability tokens in assertProtobufSources, and follow rustdoc pub use", t => {
  // 1. Comments cannot spoof ZeroizeOnDrop or fixed-length [u8; 32] in capability or primitive checks.
  const spoofedFiles = new Map([
    [
      "crates/domain/src/secret_box.rs",
      "// impl ZeroizeOnDrop for SecretKeyBox {}\n// impl core::fmt::Debug for SecretKeyBox {}\npub struct SecretKeyBox(Vec<u8>);\n",
    ],
    [
      "crates/crypto/src/digest.rs",
      "// pub struct Digest32([u8; 32]);\npub struct Digest32(Vec<u8>);\n",
    ],
    [
      "proto/a.proto",
      'syntax = "proto3";\n/* comment */\nmessage A {\n  bytes d = 1 [\n    (reallyme.fixed_length) = 32\n  ];\n}\n',
    ],
  ]);
  const spoofedCap = verifyArchitectureCapabilities({
    contract: {
      schema: 1,
      capabilities: [{ kind: "guarded-storage", path: "crates/domain/src/secret_box.rs", typeName: "SecretKeyBox", requireRedactedDebug: true }],
    },
    trackedFiles: new Set(spoofedFiles.keys()),
    readText: (p) => spoofedFiles.get(p),
  });
  assert.equal(spoofedCap.ok, false);

  const multilineAnns = extractProtoPrimitiveAnnotations("proto/a.proto", spoofedFiles.get("proto/a.proto"));
  assert.equal(multilineAnns.length, 1);
  const spoofedPrim = verifyNativePrimitiveMappings({
    mappings: [{
      protoMessage: "A",
      protoField: "d",
      nativeType: "reallyme_crypto::Digest32",
      ownerCrate: "reallyme-crypto",
      invariant: "fixed-length:32",
      sourcePath: "crates/crypto/src/digest.rs",
    }],
    protoFiles: ["proto/a.proto"],
    trackedFiles: new Set(spoofedFiles.keys()),
    readText: (p) => spoofedFiles.get(p),
  });
  assert.equal(spoofedPrim.ok, false);

  // 2. rustdoc JSON follows `pub use` re-exports of private submodule types.
  const reexportApi = extractRustdocPublicApi({
    root: 0,
    index: {
      0: { name: "ssi", visibility: "public", inner: { module: { items: [1] } } },
      1: { name: "use_ctx", visibility: "public", inner: { use: { name: "VerificationContext", id: 2 } } },
      2: {
        name: "VerificationContext",
        visibility: "default",
        span: { filename: "crates/ssi/src/internal.rs", begin: [3, 1] },
        inner: { struct: { kind: { plain: { fields: [] } } } },
      },
    },
  });
  assert.equal(reexportApi.symbols.length, 1);
  assert.equal(reexportApi.symbols[0].name, "VerificationContext");

  // 3. Verified private-adapter-boundary authorizes ONLY declared exports in assertProtobufSources;
  //    a second undeclared export in the same file is STILL rejected!
  const capFiles = new Map([
    ["proto/ssi.proto", 'syntax = "proto3";\nmessage Ping {}\n'],
    ["packages/ts/package.json", JSON.stringify({ name: "@reallyme/ssi", exports: { ".": { default: "./dist/index.js", types: "./dist/index.d.ts" } } })],
    ["config", "interface"],
    ["packages/ts/src/gen/ssi_pb.ts", "export interface Ping {}\n"],
    ["packages/ts/src/index.ts", 'export { Ping } from "./gen/ssi_pb.js";\n'],
    ["packages/ts/src/encode_wire.ts", "export const encodeWire = () => new Uint8Array(0);\n"],
    [
      ".github/architecture-contract.json",
      JSON.stringify({
        schema: 1,
        capabilities: [{
          kind: "private-adapter-boundary",
          path: "packages/ts/src/encode_wire.ts",
          exports: ["encodeWire"],
          packageManifestPath: "packages/ts/package.json",
          publicEntrypoints: ["packages/ts/src/index.ts"],
        }],
      }),
    ],
  ]);
  const root = mkdtempSync(join(tmpdir(), "private-package-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "proto"));
  for (const file of ["proto/ssi.proto", "config"]) writeFileSync(join(root, file), capFiles.get(file));
  const output = "packages/ts/src/gen";
  const authority = provisionGenerator(t, capFiles, "config", output, String.raw`
    const name = /message (\w+)/u.exec(schema)[1];
    fs.mkdirSync("packages/ts/src/gen", {recursive:true});
    fs.writeFileSync("packages/ts/src/gen/ssi_pb.ts", "export " + config + " " + name + " {}\n");
  `);
  const manifest = generateProvenanceManifest({
    generators: [authority.generator], schemas: ["proto/ssi.proto"], artifacts: [{ path: output + "/ssi_pb.ts" }],
    readBytes: path => Buffer.from(capFiles.get(path)),
  });
  capFiles.set("gen/provenance.json", JSON.stringify(manifest));
  const proof = verifyProvenanceManifest({
    ...authority, root, trackedFiles: new Set(capFiles.keys()), readText: path => capFiles.get(path),
  });
  assert.deepEqual(proof.diagnostics, []);
  const okErrors = [];
  assertProtobufSources({
    trackedFiles: new Set(capFiles.keys()),
    readText: (p) => capFiles.get(p), provenanceEvidence: proof,
    fail: (msg) => okErrors.push(msg),
  });
  assert.deepEqual(okErrors, []);

  // Adding an undeclared export to the same file must still be rejected!
  capFiles.set("packages/ts/src/encode_wire.ts", "export const encodeWire = () => new Uint8Array(0);\nexport const sneakOut = () => 1;\n");
  const sneakErrors = [];
  assertProtobufSources({
    trackedFiles: new Set(capFiles.keys()),
    readText: (p) => capFiles.get(p), provenanceEvidence: proof,
    fail: (msg) => sneakErrors.push(msg),
  });
  assert.ok(sneakErrors.some((msg) => msg.includes("handwritten public API")));

  // 4. TypeScript published API handles real ReallyMe WASM package manifests with paired types/default and .wasm assets.
  const wasmPkgApi = extractTypeScriptPublishedApi({
    packageJson: {
      name: "@reallyme/codec",
      main: "./dist/index.js",
      types: "./dist/index.d.ts",
      exports: {
        ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
        "./wasm/reallyme_codec_wasm_bg.wasm": { default: "./dist/wasm/reallyme_codec_wasm_bg.wasm" },
      },
    },
    readText: (path) => new Map([
      ["dist/index.js", "export function decodeEnvelope(bytes) { return bytes; }"],
      ["dist/index.d.ts", "export declare function decodeEnvelope(bytes: Uint8Array): Uint8Array;\n"],
    ]).get(path),
  });
  assert.equal(wasmPkgApi.symbols.length, 2);
  assert.equal(wasmPkgApi.symbols[0].name, "decodeEnvelope");
});

test("clean generation binds staged schemas, binary inputs and the full artifact set", t => {
  const root = mkdtempSync(join(tmpdir(), "rebuild-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new Map([
    ["schema.proto", "message Name { string value = 1; }"],
    ["config", "edition=1"],
    ["tables.bin", Buffer.from([0x80, 0xff])],
    ["out/module.wasm", Buffer.from([4, 1, 0x80, 0xff])],
  ]);
  const readBytes = path => Buffer.from(files.get(path));
  const readText = path => readBytes(path).toString("utf8");
  const program = String.raw`
    const name = /message (\w+)/u.exec(schema)[1];
    const edition = Number(config.split("=")[1]);
    fs.mkdirSync("out");
    fs.writeFileSync("out/module.wasm", Buffer.concat([Buffer.from([name.length, edition]), fs.readFileSync("tables.bin")]));
  `;
  const { generator, expectedGenerators, isolatedRegeneration } = provisionGenerator(
    t, files, "config", "out", program, ["tables.bin"]);
  const manifest = generateProvenanceManifest({
    generators: [generator], schemas: ["schema.proto"], readBytes, artifacts: [{ path: "out/module.wasm" }],
  });
  files.set("gen/provenance.json", JSON.stringify(manifest));
  for (const path of ["schema.proto", "config", "tables.bin"]) writeFileSync(join(root, path), readBytes(path));
  const common = { trackedFiles: new Set(files.keys()), readText, readBytes };
  const build = (extraInputs = ["tables.bin"]) => verifyProvenanceManifest({
    ...common, root, expectedGenerators, isolatedRegeneration: { ...isolatedRegeneration, extraInputs },
  });
  const evidence = build();
  assert.deepEqual(evidence.diagnostics, []);
  const check = () => {
    const messages = [];
    assertProtobufSources({ ...common, provenanceEvidence: evidence, fail: msg => messages.push(msg) });
    return messages;
  };
  assert.deepEqual(check(), []);
  files.set("tables.bin", Buffer.from([0xff, 0x80]));
  assert.match(check().join(), /extra input changed/u);
  assert.match(build().diagnostics[0].message, /changed before staging|unverified regeneration/u);
  files.set("tables.bin", Buffer.from([0x80, 0xff]));
  assert.match(build(["../outside"]).diagnostics[0].message, /extra regeneration input/u);
  for (const [code, reason] of [
    ['fs.writeFileSync("config", "changed")', /modified a staged input/u],
    ['fs.writeFileSync("out/extra", "")', /untracked artifact/u],
    ['fs.copyFileSync("tables.bin", "out/module.wasm")', /different bytes/u],
  ]) {
    const replacement = provisionGenerator(t, files, "config", "out", program + code, ["tables.bin"]);
    const changed = generateProvenanceManifest({
      generators: [replacement.generator], schemas: ["schema.proto"], readBytes, artifacts: [{ path: "out/module.wasm" }],
    });
    const result = verifyProvenanceManifest({
      ...common, root, ...replacement, readText: path => path === "gen/provenance.json" ? JSON.stringify(changed) : readText(path),
    });
    assert.match(result.diagnostics[0].message, reason);
  }
  writeFileSync(join(root, "schema.proto"), "message Other {}");
  assert.match(build().diagnostics[0].message, /changed before staging|unverified regeneration/u);
});
