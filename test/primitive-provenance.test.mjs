// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { assertProtobufSources, generatorPolicy } from "../scripts/protobuf-source.mjs";
import { generateProvenanceManifest, verifyProvenanceManifest } from "../scripts/provenance.mjs";
import { provisionGenerator } from "./generator-fixtures.mjs";

const mapping = {
  protoMessage: "Attestation",
  protoField: "digest",
  nativeType: "reallyme_crypto::Digest32",
  ownerCrate: "reallyme-crypto",
  invariant: "fixed-length:32",
  sourcePath: "crates/crypto/src/lib.rs",
};
const schema = `syntax = "proto3";
message Attestation {
  bytes digest = 1 [(reallyme.fixed_length) = 32, (reallyme.native_primitive) = "reallyme_crypto::Digest32"];
}`;
const primitive = "pub struct Digest32([u8; 32]);";
const cargo = "crates/crypto/Cargo.toml";

function fixture(t, mappings = [mapping], field = mapping.nativeType) {
  const root = mkdtempSync(join(tmpdir(), "primitive-contract-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new Map([
    ["schema.proto", schema],
    ["generator.conf", field],
    [cargo, '[package]\nname = "reallyme-crypto"\nversion = "1.0.0"\n'],
    [mapping.sourcePath, primitive],
    ["out/attestation.rs", `pub struct Attestation { pub digest: ${field} }\n`],
  ]);
  for (const path of ["schema.proto", "generator.conf"]) writeFileSync(join(root, path), files.get(path));
  const authority = provisionGenerator(t, files, "generator.conf", "out", String.raw`
    const message = /message (\w+)/u.exec(schema)[1];
    const field = /bytes (\w+) = 1/u.exec(schema)[1];
    fs.mkdirSync("out");
    fs.writeFileSync("out/attestation.rs", "pub struct " + message + " { pub " + field + ": " + config + " }\n");
  `);
  const manifest = generateProvenanceManifest({
    generators: [authority.generator], schemas: ["schema.proto"], artifacts: [{ path: "out/attestation.rs" }],
    nativePrimitiveMappings: mappings, readBytes: path => Buffer.from(files.get(path)),
  });
  files.set("gen/provenance.json", JSON.stringify(manifest));
  const inputs = { trackedFiles: new Set(files.keys()), readText: path => files.get(path) };
  const proof = verifyProvenanceManifest({ ...inputs, ...authority, root });
  const check = () => {
    const failures = [];
    assertProtobufSources({ ...inputs, provenanceEvidence: proof, fail: issue => failures.push(issue) });
    return failures;
  };
  return { files, proof, check };
}

test("a verified primitive binds only its own declaration and private invariant storage", t => {
  const { files, proof, check } = fixture(t);
  assert.deepEqual(proof.diagnostics, []);
  assert.deepEqual(check(), []);
  for (const source of [
    "pub struct Digest32(pub [u8; 32]);",
    "pub struct Digest32([u8; 16]);",
    "pub struct Digest32(Vec<u8>);",
    primitive + "\npub fn transmit() {}",
    primitive + "\nstruct Attestation { digest: Digest32 }",
  ]) {
    files.set(mapping.sourcePath, source);
    assert.ok(check().length, source);
  }
  files.set(mapping.sourcePath, primitive);
  files.set(cargo, files.get(cargo).replace("reallyme-crypto", "local-helper"));
  assert.match(check().join("\n"), /another crate/u);
});

test("native annotations still require evidence if an inventory omits the mapping", t => {
  const { proof, check } = fixture(t, []);
  assert.deepEqual(proof.diagnostics, []);
  assert.match(check().join("\n"), /requires verified native primitive mappings/u);
});

test("generator output must use the exact mapped native type", t => {
  const { proof, check } = fixture(t, [mapping], "Vec<u8>");
  assert.deepEqual(proof.diagnostics, []);
  assert.match(check().join("\n"), /generated field Attestation.digest/u);
});

test("an incomplete primitive manifest fails before any declaration is authorized", t => {
  const { proof, check } = fixture(t, [{ ...mapping, sourcePath: "../lib.rs" }]);
  assert.ok(proof.diagnostics.length);
  assert.match(check().join("\n"), /nativePrimitiveMappings/u);
});

test("Buf regeneration requires a matching independent pin for each plugin", t => {
  const root = mkdtempSync(join(tmpdir(), "plugin-project-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new Map([
    ["schema.proto", "message Record {}"], ["config", "struct"], ["out/model.rs", "pub struct Record;\n"],
  ]);
  for (const path of ["schema.proto", "config"]) writeFileSync(join(root, path), files.get(path));
  provisionGenerator(t, files, "config", "out", String.raw`
    const name = /message (\w+)/u.exec(schema)[1];
    fs.mkdirSync("out");
    fs.writeFileSync("out/model.rs", "pub " + config + " " + name + ";\n");
  `);
  const policy = process.env.RELEASE_READINESS_GENERATOR_POLICY;
  const plan = JSON.parse(readFileSync(policy, "utf8"));
  const local = plan.generators["schema-compiler"].executablePath;
  const buf = join(dirname(local), "buf");
  const driver = `#!${process.execPath}
const template = JSON.parse(process.argv[4]);
require("node:child_process").execFileSync(template.plugins[0].local, ["schema.proto", "config"]);
`;
  writeFileSync(buf, driver, { mode: 0o700 });
  plan.generators.buf = {
    ...plan.generators["schema-compiler"], executablePath: buf,
    executableDigest: createHash("sha256").update(driver).digest("hex"),
  };
  const verify = (plugins, generators = plan.generators) => {
    const args = ["generate", "--template", JSON.stringify({ version: "v2", plugins })];
    writeFileSync(policy, JSON.stringify({ ...plan, generators, commands: [[buf, args]] }));
    const manifest = generateProvenanceManifest({
      generators: Object.entries(generators).map(([id, pin]) => ({ id, ...pin })),
      schemas: ["schema.proto"], artifacts: [{ path: "out/model.rs" }],
      readBytes: path => Buffer.from(files.get(path)),
    });
    files.set("gen/provenance.json", JSON.stringify(manifest));
    return verifyProvenanceManifest({
      ...generatorPolicy(root), root, trackedFiles: new Set(files.keys()), readText: path => files.get(path),
    });
  };
  assert.deepEqual(verify([{ local }]).diagnostics, []);
  assert.equal(verify([{ local }], { buf: plan.generators.buf }).diagnostics[0].rule, "PROVENANCE-005");
  for (const plugin of [{ local: "schema-compiler" }, { remote: "external" }, { local, remote: "external" }]) {
    assert.equal(verify([plugin]).diagnostics[0].rule, "PROVENANCE-005");
  }
  writeFileSync(local, driver);
  assert.equal(verify([{ local }]).diagnostics[0].rule, "PROVENANCE-005");
});
