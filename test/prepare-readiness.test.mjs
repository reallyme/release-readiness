// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { approvals } from "../.github/actions/prepare-readiness/approvals.mjs";
import { isolatedAuthzTemplate } from "../.github/actions/prepare-readiness/auth.mjs";
import { pluginVersion, checkoutRoot, stageDidSchema, verifySsiSchemas, environmentText, review, stageCompiler, verifyBufProfile, verifyInputs, verifyPlan, verifySdkSchemas } from "../.github/actions/prepare-readiness/prepare.mjs";
import { isSafeRepoPath } from "../scripts/isolated-regeneration.mjs";
import { PolicyError } from "../scripts/diagnostics.mjs";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "readiness-inputs-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("the action accepts only supported repositories and disjoint generator and output paths", () => {
  for (const name of ["crypto", "other/crypto", "reallyme/crypto/extra", "reallyme/unknown"]) {
    assert.throws(() => review(name, "."), PolicyError);
  }
  assert.deepEqual(Object.keys(approvals).sort(), ["agents", "authn", "authz", "cose", "crypto", "jose", "openid4vci", "openid4vp", "platform", "rmdoc", "ssi", "wallet"]);
  for (const { outputs, generators, data, driver, digest, buf, config } of Object.values(approvals)) {
    assert.match(digest, /^[a-f0-9]{64}$/u);
    assert(generators.includes(config ?? buf ?? "buf.gen.yaml"));
    if (generators === approvals.ssi.generators) {
      for (const file of ["buf.lock", "scripts/proto-workspace.sh", "scripts/generate-protos.sh",
        "crates/proto/native/buf.gen.yaml", "scripts/architecture/inspector/buf.gen.yaml"]) assert(generators.includes(file));
    } else assert(generators.some(path => path === "buf.yaml" || path.endsWith("/buf.yaml")));
    assert(outputs.length > 0);
    const paths = [...outputs, ...generators, ...data, ...driver];
    assert(paths.every(isSafeRepoPath));
    assert.equal(paths.length, new Set(paths).size);
    for (const path of [...data, ...generators]) {
      assert(!outputs.some(output => path === output || path.startsWith(output + "/")));
    }
  }
});

test("plugin installation and regeneration require an exact reviewed Buffa version", () => {
  for (const approval of Object.values(approvals)) {
    if (approval === approvals.agents) assert.throws(() => pluginVersion(approval), PolicyError);
    else assert.equal(pluginVersion(approval), "0.1.7");
  }
  for (const buffa of [undefined, null, 7, "0.1.6", "0.2.0", "^0.1.7", "0.1.7-rc.1", "0.1.7+dev", "0.1.7\n"]) {
    assert.throws(() => pluginVersion({ buffa }), PolicyError);
  }
});

test("review binds tracked paths, configuration, code and staged driver bytes", t => {
  const root = fixture(t);
  const staging = fixture(t);
  const files = new Set(["buf.gen.yaml", "driver.py", "generate.mjs"]);
  const hash = createHash("sha256");
  for (const path of files) {
    writeFileSync(join(root, path), path);
    hash.update(path + "\0").update(createHash("sha256").update(path).digest());
  }
  const approval = { generators: ["buf.gen.yaml", "generate.mjs"], driver: ["driver.py"], digest: hash.digest("hex") };
  verifyInputs(root, files, approval);
  writeFileSync(join(root, "build.rs"), "unapproved");
  stageCompiler(root, staging, { files, approval });
  assert.deepEqual(readdirSync(join(staging, "compiler")).sort(), [...files].sort());
  writeFileSync(join(root, "driver.py"), "changed");
  assert.throws(() => stageCompiler(root, fixture(t), { files, approval }), PolicyError);
  writeFileSync(join(root, "driver.py"), "driver.py");
  writeFileSync(join(staging, "driver.py"), "changed");
  assert.throws(() => verifyInputs(root, files, approval, staging), PolicyError);
  assert.throws(() => verifyInputs(root, new Set(approval.generators), approval), PolicyError);
  for (const path of files) {
    writeFileSync(join(root, path), "changed");
    assert.throws(() => verifyInputs(root, files, approval), PolicyError);
    writeFileSync(join(root, path), path);
  }
  symlinkSync(join(root, "driver.py"), join(staging, "linked.py"));
  assert.throws(() => verifyInputs(root, new Set([...files, "linked.py"]),
    { ...approval, driver: ["linked.py"] }, staging), /regular in-tree input/u);
});

test("isolated Authz generation preserves both the strict envelope and Connect projections", () => {
  const local = "  - local: protoc-gen-reallyme-connect-owned\n";
  const command = `  - local:
      - cargo
      - run
      - --quiet
      - --locked
      - --offline
      - --manifest-path
      - ../tools/connect-owned-codegen/Cargo.toml
      - --bin
      - protoc-gen-reallyme-connect-owned
`;
  const prefix = "version: v2\nplugins:\n  - local: protoc-gen-reallyme-buffa\n";
  const envelope = "    out: src/generated/buffa\n    opt: [platform_envelope=reallyme.authz.config.v1.AppConfig]\n";
  const connect = "    out: src/generated/connect\n    strategy: all\n";
  const config = prefix + command + envelope + command + connect;
  assert.equal(isolatedAuthzTemplate(config), prefix + local + envelope + local + connect);
  for (const invalid of [
    prefix + command + connect, config.replace("--offline", "--release"),
    config.replace(envelope, connect), config + command + connect, config + "  - local:\n      - cargo\n",
  ]) assert.throws(() => isolatedAuthzTemplate(invalid), PolicyError);
});

test("generator settings are single assignments within the Linux environment limit", () => {
  assert.equal(environmentText({ PLAN: "a=b" }), "PLAN=a=b\n");
  for (const value of ["a\nOTHER=b", "a\rOTHER=b", "é".repeat(65536)]) {
    assert.throws(() => environmentText({ PLAN: value }), PolicyError);
  }
});

test("the regeneration process rejects unknown projects and remote plugins before invoking tools", t => {
  const root = fixture(t);
  const tools = fixture(t);
  const script = fileURLToPath(new URL("../.github/actions/prepare-readiness/regenerate.mjs", import.meta.url));
  writeFileSync(join(root, "buf.gen.yaml"), "plugins:\n  - remote: buf.build/unknown/plugin:v1\n");
  for (const [project, reason] of [
    ["unknown", "unsupported generator project"],
    ["jose", "unapproved remote plugin"],
  ]) {
    const result = spawnSync(process.execPath, [script, project, tools], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert(result.stderr.includes("PolicyError: " + reason), result.stderr);
    assert.match(result.stderr, /INVALID_POLICY_CONFIG/u);
    assert.deepEqual(readdirSync(tools), []);
  }
});

test("a shared Buf profile binds a nested schema root, both configurations and exact output roots", () => {
  const profile = {
    buf: "contract/buf.gen.yaml",
    generators: ["contract/buf.gen.yaml", "contract/buf.yaml"],
    data: [], driver: [], outputs: ["contract/src/generated"],
  };
  const files = new Set([...profile.generators, "contract/proto/v1/auth.proto"]);
  verifyBufProfile(profile, files);
  for (const invalid of [
    { buf: "../contract/buf.gen.yaml" }, { generators: ["contract/buf.gen.yaml"] },
    { outputs: ["contract/proto"] }, { outputs: [] }, { outputs: ["../copies"] },
  ]) assert.throws(() => verifyBufProfile({ ...profile, ...invalid }, files), PolicyError);
  assert.throws(() => verifyBufProfile(profile, new Set(profile.generators)), PolicyError);
  assert.throws(() => verifyBufProfile(profile, new Set([...files, "elsewhere.proto"])), PolicyError);
});

test("the launcher rejects a generator or config swapped between review and plan creation", t => {
  const root = fixture(t);
  const generators = ["buf.gen.yaml", "buf.yaml", "generator.mjs"];
  const hash = createHash("sha256");
  for (const file of generators) {
    writeFileSync(join(root, file), file);
    hash.update(file + "\0").update(createHash("sha256").update(file).digest());
  }
  const approval = { generators, driver: [], digest: hash.digest("hex") };
  const reviewed = verifyInputs(root, new Set(generators), approval);
  const plan = {
    generators: { node: { configPath: "buf.gen.yaml", configDigest: reviewed.get("buf.gen.yaml") } },
    inputs: Object.fromEntries(reviewed),
  };
  const verify = () => verifyPlan({ RELEASE_READINESS_CI_GENERATORS: JSON.stringify(plan) }, reviewed, approval, "buf.gen.yaml");
  verify();
  plan.inputs["generator.mjs"] = "0".repeat(64);
  assert.throws(verify, PolicyError);
  plan.inputs["generator.mjs"] = reviewed.get("generator.mjs");
  plan.generators.node.configDigest = "0".repeat(64);
  assert.throws(verify, PolicyError);
});

test("additional Buf modules require reviewed configurations, schema inputs and dedicated outputs", () => {
  const profile = approvals.authn;
  const schemas = new Set(["contract/proto/service.proto", "integrations/recommendations/contract/proto/service.proto"]);
  verifyBufProfile(profile, schemas);
  assert.throws(() => verifyBufProfile(profile, new Set([...schemas, "other/proto/service.proto"])), PolicyError);
  assert.throws(() => verifyBufProfile(profile, new Set(["contract/proto/service.proto"])), PolicyError);
  for (const key of ["outputs", "generators"]) {
    const subset = profile[key].filter(file => !file.startsWith("integrations/recommendations/contract/") ||
      file.endsWith("buf.yaml"));
    assert.throws(() => verifyBufProfile({ ...profile, [key]: subset }, schemas), PolicyError);
  }
});

test("SSI stages only a real checkout and a separately pinned external DID schema", t => {
  const workspace = fixture(t);
  const repository = "reallyme/ssi";
  const nested = join(workspace, repository);
  assert.throws(() => checkoutRoot(repository, workspace), PolicyError);
  mkdirSync(join(nested, ".git"), { recursive: true });
  assert.equal(checkoutRoot(repository, workspace), nested);
  assert.equal(checkoutRoot("reallyme/other", workspace), workspace);
  const other = fixture(t);
  symlinkSync(join(workspace, "reallyme"), join(other, "reallyme"), "dir");
  assert.throws(() => checkoutRoot(repository, other), PolicyError);
  mkdirSync(join(workspace, ".git"));
  assert.equal(checkoutRoot(repository, workspace), workspace);
  const tools = fixture(t);
  assert.throws(() => stageDidSchema(workspace, tools, nested), PolicyError);
  writeFileSync(join(other, "ssi-did.proto"), "message Unverified {}");
  assert.throws(() => stageDidSchema(workspace, tools, other), PolicyError);
  const links = fixture(t);
  symlinkSync(join(other, "ssi-did.proto"), join(links, "ssi-did.proto"));
  assert.throws(() => stageDidSchema(workspace, tools, links), PolicyError);
  assert.deepEqual(readdirSync(tools), []);
});

test("SSI requires every reviewed schema family and rejects unbound modules", () => {
  const files = [
    "crates/proto/proto/identity/a.proto", "crates/proto/proto/reallyme/b.proto",
    "crates/proto/native/identity/c.proto", "crates/proto/tools/plugin/transport.proto",
    "crates/proto/tools/inspection/ssi/inspection/v1/syntax.proto",
  ];
  verifySsiSchemas(new Set(files));
  const evidence = "crates/proto/tools/release/ssi/release/v1/evidence.proto";
  verifySsiSchemas(new Set([...files, evidence]));
  assert.throws(() => verifySsiSchemas(new Set([...files, evidence + ".proto"])), PolicyError);
  for (const omitted of files) {
    assert.throws(() => verifySsiSchemas(new Set(files.filter(file => file !== omitted))), PolicyError);
  }
  for (const extra of ["other.proto", "crates/proto/native/identity/../other.proto",
    "scripts/architecture/inspector/proto/ssi/inspection/v1/syntax.proto"]) {
    assert.throws(() => verifySsiSchemas(new Set([...files, extra])), PolicyError);
  }
  const { driver, outputs } = approvals.ssi;
  assert(driver.includes("scripts/architecture/generator/Cargo.lock"));
  assert(driver.includes("crates/proto/tools/generate_legacy_projections.rs"));
  assert(!outputs.includes("crates/proto/native/generated"));
  for (const file of ["crates/audit/src/generated", "crates/claims/src/generated",
    "crates/delivery/contact/core/src/cbor/contact_projection.rs", "scripts/architecture/inspector/src/generated"]) {
    assert(outputs.includes(file));
  }
});

test("SDK approval closes every schema root, including private descriptors", () => {
  for (const project of ["agents", "openid4vci", "openid4vp", "rmdoc", "wallet"]) {
    const approval = approvals[project];
    const files = new Set([...approval.generators, ...approval.data, ...approval.outputs]);
    verifySdkSchemas(approval, files);
    const schemas = approval.generators.filter(path => path.endsWith(".proto"));
    assert(schemas.length > 1);
    for (const path of schemas) {
      const changed = new Set(files);
      changed.delete(path);
      assert.throws(() => verifySdkSchemas(approval, changed), PolicyError);
      changed.add("other/duplicate.proto");
      assert.throws(() => verifySdkSchemas(approval, changed), PolicyError);
    }
    files.add("unreviewed.proto");
    assert.throws(() => verifySdkSchemas(approval, files), PolicyError);
  }
});

test("SDK launch rejects invalid external inputs before running any consumer code", t => {
  const script = fileURLToPath(new URL("../.github/actions/prepare-readiness/regenerate.mjs", import.meta.url));
  for (const [project, file, size] of [
    ["wallet", "codec/reallyme/codec/v1/codec.proto", 77265],
    ["openid4vci", "codec/reallyme/codec/v1/codec.proto", 77265],
    ["openid4vp", "conformance/scripts/oidf_wallet_control.pb.hex", 9301],
  ]) {
    const root = fixture(t);
    const tools = fixture(t);
    const base = project === "openid4vp" ? root : tools;
    const path = join(base, file);
    mkdirSync(dirname(path), { recursive: true });
    const reject = () => {
      const result = spawnSync(process.execPath, [script, project, tools], { cwd: root, encoding: "utf8" });
      assert.equal(result.status, 1);
      assert(result.stderr.includes("PolicyError: unexpected SDK dependency"));
      assert(!readdirSync(tools).some(entry => entry.startsWith("state-")));
    };
    reject();
    writeFileSync(path, Buffer.alloc(size + 1));
    reject();
    writeFileSync(path, Buffer.alloc(size));
    reject();
    renameSync(path, path + ".copy");
    symlinkSync(path + ".copy", path);
    reject();
  }
});
