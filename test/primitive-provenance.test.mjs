// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import { assertProtobufSources, generatorPolicy } from "../scripts/protobuf-source.mjs";
import { buildGeneratorPolicy, generateProvenanceManifest, generatorEnvironment, verifyProvenanceManifest } from "../scripts/provenance.mjs";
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

test("buildGeneratorPolicy pins the reviewed inputs for independent clean regeneration", t => {
  const root = mkdtempSync(join(tmpdir(), "policy-builder-"));
  const tools = mkdtempSync(join(tmpdir(), "policy-tools-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(tools, { recursive: true, force: true });
  });
  const tool = join(tools, "schema-tool");
  const script = `#!${process.execPath}
const fs = require("node:fs");
fs.mkdirSync("out", { recursive: true });
fs.writeFileSync("out/model.rs", "pub struct Record;\\n");
`;
  writeFileSync(tool, script, { mode: 0o700 });
  writeFileSync(join(root, "schema.proto"), "message Record {}");
  writeFileSync(join(root, "buf.gen.yaml"), "version: v2\nplugins:\n  - local: protoc-gen-test\n    out: out\n");
  writeFileSync(join(root, "extra.txt"), "seed");
  const built = buildGeneratorPolicy({
    root,
    generators: [{ id: "schema-tool", version: "1.2.3", executablePath: tool, configPath: "buf.gen.yaml" }],
    commands: [[tool, []]],
    outputDirectories: ["out"],
    extraInputs: ["extra.txt"],
  });
  const policyPath = join(tools, "policy.json");
  writeFileSync(policyPath, JSON.stringify(built));
  const previous = process.env.RELEASE_READINESS_GENERATOR_POLICY;
  process.env.RELEASE_READINESS_GENERATOR_POLICY = policyPath;
  t.after(() => {
    if (previous === undefined) delete process.env.RELEASE_READINESS_GENERATOR_POLICY;
    else process.env.RELEASE_READINESS_GENERATOR_POLICY = previous;
  });
  const loaded = generatorPolicy(root);
  assert.ok(loaded);
  const files = new Map([
    ["schema.proto", "message Record {}"],
    ["buf.gen.yaml", "version: v2\nplugins:\n  - local: protoc-gen-test\n    out: out\n"],
    ["extra.txt", "seed"],
    ["out/model.rs", "pub struct Record;\n"],
  ]);
  const manifest = generateProvenanceManifest({
    generators: [{ id: "schema-tool", ...built.generators["schema-tool"] }],
    schemas: ["schema.proto"],
    artifacts: [{ path: "out/model.rs" }],
    readBytes: path => Buffer.from(files.get(path)),
  });
  files.set("gen/provenance.json", JSON.stringify(manifest));
  const verified = verifyProvenanceManifest({
    ...loaded, root, trackedFiles: new Set(files.keys()), readText: path => files.get(path),
  });
  assert.deepEqual(verified.diagnostics, []);
  assert.throws(() => buildGeneratorPolicy({
    root,
    generators: [{ id: "schema-tool", version: "1.2.3", executablePath: join(root, "buf.gen.yaml"), configPath: "buf.gen.yaml" }],
    commands: [[tool, []]],
    outputDirectories: ["out"],
  }), /invalid generator pin/u);
});

test("trusted CI derives the complete inventory and binds the receipt to the original bytes", t => {
  const home = mkdtempSync(join(tmpdir(), "ci-regeneration-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "repository");
  const tool = join(home, "compiler");
  mkdirSync(join(root, "gen"), { recursive: true });
  writeFileSync(join(root, "schema.proto"), "message Entry {}");
  writeFileSync(join(root, "config"), "export");
  writeFileSync(join(root, "gen/api.ts"), "export interface Entry {}");
  writeFileSync(join(root, "saved"), "export interface Entry {}");
  const spec = {
    root, generators: [{ id: "compiler", version: "1", executablePath: tool, configPath: "config" }],
    commands: [[tool, []]], outputDirectories: ["gen"],
  };
  const check = `
    import { readFileSync } from "node:fs";
    import { generatorPolicy } from ${JSON.stringify(new URL("../scripts/isolated-regeneration.mjs", import.meta.url).href)};
    import { verifyProvenanceManifest, recheckProvenance, regeneratedPaths } from
      ${JSON.stringify(new URL("../scripts/provenance.mjs", import.meta.url).href)};
    const root = process.cwd();
    const trackedFiles = new Set(["schema.proto", "config", "gen/api.ts", "saved"]);
    const input = { trackedFiles, readText: path => readFileSync(path, "utf8") };
    const proof = verifyProvenanceManifest({ ...input, root, ...generatorPolicy(root) });
    const paths = args => [...regeneratedPaths(proof, recheckProvenance(proof, args))];
    const verified = paths(input);
    const changed = paths({ ...input, readText: p => p === "gen/api.ts" ? "edited" : input.readText(p) });
    trackedFiles.add("gen/extra.ts");
    const extra = paths(input);
    process.stdout.write(JSON.stringify({ verified, changed, extra, errors: proof.diagnostics.map(d => d.rule) }));
  `;
  function run(body, replace = false) {
    writeFileSync(tool, "#!" + process.execPath + "\nconst fs = require('node:fs');\n" + body, { mode: 0o700 });
    const env = generatorEnvironment(spec);
    if (replace) writeFileSync(tool, "#!" + process.execPath + "\nprocess.exit(0);");
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", check], {
      cwd: root, env, encoding: "utf8", timeout: 15_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const generate = `
    if (fs.existsSync("saved") || fs.existsSync("gen")) process.exit(2);
    fs.mkdirSync("gen");
    const name = fs.readFileSync("schema.proto", "utf8").split(" ")[1];
    fs.writeFileSync("gen/api.ts", fs.readFileSync("config", "utf8") + " interface " + name + " {}");
  `;
  assert.deepEqual(run(generate), { verified: ["gen/api.ts"], changed: [], extra: [], errors: [] });
  for (const result of [
    run(""), run("fs.mkdirSync('gen')"), run("fs.mkdirSync('gen'); fs.copyFileSync('saved', 'gen/api.ts')"),
    run(generate + "fs.writeFileSync('gen/extra.ts', '');"), run(generate + "fs.writeFileSync('side.ts', '');"),
    run(generate, true),
  ]) {
    assert.deepEqual(result.verified, []);
    assert.ok(result.errors.includes("PROVENANCE-005"));
  }

  // The receipt for a file must neither cover nor require its siblings.
  spec.outputDirectories = ["gen/api.ts"];
  assert.deepEqual(run(generate), { verified: ["gen/api.ts"], changed: [], extra: ["gen/api.ts"], errors: [] });
  for (const body of [
    "", generate.replace("api.ts", "other.ts"), generate.replace("interface", "class"),
    generate + "fs.writeFileSync('gen/extra.ts', '');", generate + "fs.writeFileSync('side.ts', '');",
    "fs.mkdirSync('gen/api.ts', {recursive:true});", "fs.mkdirSync('gen'); fs.copyFileSync('saved', 'gen/api.ts');",
  ]) {
    const result = run(body);
    assert.deepEqual(result.verified, []);
    assert.ok(result.errors.includes("PROVENANCE-005"));
  }
});

test("named Buf templates can target the project or repository without trusting unrelated output keys", () => {
  const template = [
    "version: v2", "plugins:", "  - local: tool", "    out: './bindings/' # package",
    "    opt:", "      out: nested", "  - local: tool", "    out: ../escape",
    "  - local: tool", "    out: /absolute", "  - local: tool", "    out: .",
    "  - local: tool", "    out: 'broken", "inputs:", "  - directory: .", "    out: unrelated",
  ].join("\r\n");
  const files = new Map([
    ["schema.proto", "message Transfer {}"],
    ["contract/buf.gen.http.yml", template],
    ["contract/buf.gen.worker-mcp.yaml", template.replace("bindings", "other")],
    ["contract/config.yaml", template.replace("bindings", "unlisted")],
    ["bindings/manual.ts", "export const data = JSON.parse(input);"],
  ]);
  const candidates = ["bindings/api.ts", "contract/bindings/api.ts", "other/api.ts"];
  const authored = ["bindings-shadow", "contract", "nested", "escape", "absolute", "broken", "unrelated", "unlisted"]
    .map(dir => dir + "/api.ts");
  for (const path of [...candidates, ...authored]) files.set(path, "// @generated\nexport const x = JSON.parse(input);");
  const collector = createDiagnosticCollector();
  const errors = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: p => files.get(p), collector, fail: m => errors.push(m),
  });
  const proof = collector.all().filter(d => d.rule === "PROVENANCE-005");
  assert.equal(proof.length, 1);
  assert.equal(proof[0].severity, "error");
  assert.deepEqual(proof[0].relatedLocations.map(d => d.file), candidates);
  assert.ok(errors.some(m => m.includes("clean regeneration is required")));
  assert.deepEqual(collector.all().filter(d => d.rule === "CONTRACT-003").map(d => d.file).sort(),
    [...authored, "bindings/manual.ts"].sort());
});

test("missing Buf evidence groups potential artifacts but cannot authorize duplicates or unmarked siblings", () => {
  const files = new Map([
    ["schema.proto", "message Transfer {}"],
    ["pkg/buf.gen.yaml", "version: v2\nplugins:\n  - local: tool\n    out: bindings\n"],
    ["pkg/bindings/one.ts", "// @generated\nexport const first = JSON.parse(input);"],
    ["pkg/bindings/two.ts", "// @generated by protoc-gen-es\nexport class Transfer {}"],
    ["pkg/bindings/manual.ts", "export const data = JSON.parse(input);"],
    ["pkg/manual.ts", "// @generated\nexport class Transfer {}"],
  ]);
  const collector = createDiagnosticCollector();
  const issues = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: p => files.get(p), collector, fail: m => issues.push(m),
  });
  const entries = collector.all();
  const proof = entries.filter(entry => entry.rule === "PROVENANCE-005");
  assert.equal(proof.length, 1);
  assert.equal(proof[0].severity, "error");
  assert.equal(proof[0].relatedFindings, 2);
  for (const path of ["pkg/bindings/one.ts", "pkg/bindings/two.ts"]) {
    assert.ok(proof[0].message.includes(path));
    assert.ok(!entries.some(entry => entry.file === path && ["CONTRACT-002", "CONTRACT-003"].includes(entry.rule)));
  }
  assert.ok(issues.some(m => m.includes("clean regeneration is required")));
  const duplicate = entries.find(entry => entry.file === "pkg/bindings/two.ts" && entry.rule === "CONTRACT-001");
  assert.equal(duplicate.severity, "error");
  assert.equal(duplicate.classification, "insufficient-verification-evidence");
  assert.equal(duplicate.authoritativeSource, "gen/provenance.json");
  assert.match(duplicate.message, /Prove clean regeneration/u);
  assert.ok(issues.some(message => message.includes("pkg/bindings/two.ts") && message.includes("contract type")));
  assert.ok(entries.some(entry => entry.file === "pkg/manual.ts" && entry.rule === "CONTRACT-001" &&
    entry.classification === "policy-violation"));
  assert.ok(entries.some(entry => entry.file === "pkg/bindings/manual.ts" && entry.rule === "CONTRACT-003"));
  assert.ok(entries.some(entry => entry.file === "pkg/manual.ts" && entry.rule === "CONTRACT-002"));
  // Keep the console preview short without truncating the affected file list.
  for (let i = 0; i < 15; i++) files.set("pkg/bindings/helper" + i + ".ts", "// @generated\nexport const x = 1;");
  const report = createDiagnosticCollector();
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: p => files.get(p), collector: report, fail: m => issues.push(m),
  });
  const expected = [...files.keys()].filter(path => files.get(path).startsWith("// @generated") &&
    path.startsWith("pkg/bindings/")).sort();
  const [group] = report.toJsonReport().diagnostics.filter(d => d.rule === "PROVENANCE-005");
  assert.match(group.message, /\(\+7 more\)/u);
  assert.deepEqual(group.relatedLocations.map(site => site.file), expected);
  const sarif = report.toSarifReport().runs[0].results.find(result => result.ruleId === "PROVENANCE-005");
  assert.deepEqual(sarif.relatedLocations.map(site => site.physicalLocation.artifactLocation.uri), expected);
  assert.ok(report.all().some(d => d.file === "pkg/bindings/two.ts" && d.rule === "CONTRACT-001"));
  files.delete("schema.proto");
  assert.throws(() => assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: p => files.get(p), fail: assert.fail,
  }), /generated provenance requires tracked protobuf schemas/u);
});
