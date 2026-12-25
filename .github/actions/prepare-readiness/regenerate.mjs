// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { approvals } from "./approvals.mjs";
import { POLICY_ERROR_CODES, PolicyError } from "../../../scripts/diagnostics.mjs";

// The runner provides an empty workspace containing only approved inputs.
// Keep compiler state out of the exact file comparison.
const [project, tools] = process.argv.slice(2);
const state = mkdtempSync(join(tools, "state-"));
const modules = join(tools, "node_modules");
const env = { PATH: join(tools, "bin"), HOME: state, TMPDIR: state, CARGO_NET_OFFLINE: "true" };
const run = (command, ...args) => execFileSync(command, args, { env, stdio: "inherit" });
const generate = script => run("node", script);

function withModules(operation, directory = "packages/ts") {
  const link = join(directory, "node_modules");
  symlinkSync(modules, link, "dir");
  try {
    operation();
  } finally {
    unlinkSync(link);
  }
}

function generateJose() {
  // Resolve the exact remote plugin versions locally. The generation sandbox
  // has no credentials and must never need a registry.
  const config = readFileSync("buf.gen.yaml", "utf8")
    .replace("remote: buf.build/bufbuild/es:v2.17.0", "local: " + join(modules, ".bin/protoc-gen-es"))
    .replace("remote: buf.build/apple/swift:v1.44.0", "local: protoc-gen-swift")
    .replace(/remote: buf\.build\/protocolbuffers\/(java|kotlin):v37\.0/gu, "protoc_builtin: $1\n    protoc_path: protoc");
  if (config.includes("remote:")) {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_POLICY_CONFIG, "unapproved remote plugin");
  }
  run("buf", "lint");
  run("buf", "generate", "--template", config);
  withModules(() => generate("scripts/generate-descriptor-reader.mjs"));
  generate("scripts/generate-contract-values.mjs");
  generate("scripts/harden-generated-jose-jvm.mjs");
  generate("scripts/harden-generated-jose-swift.mjs");
  run("cargo", "fmt", "--package", "reallyme-jose-proto");
}

function generateAuth(project) {
  const options = { cwd: "contract", env, stdio: "inherit" };
  const buf = (...args) => execFileSync("buf", args, options);
  buf("lint");
  if (project === "authz") {
    // The reviewed wrapper was built outside the checkout. Replace Cargo
    // invocation with that exact executable, never a build from staged input.
    const config = readFileSync(approvals.authz.buf, "utf8");
    const start = config.indexOf("  - local:\n      - cargo\n");
    const end = config.indexOf("    out: src/generated/connect\n", start);
    if (start < 0 || end <= start) throw new PolicyError(POLICY_ERROR_CODES.INVALID_POLICY_CONFIG, "invalid Connect plugin");
    buf("generate", "--template", config.slice(0, start) + "  - local: protoc-gen-reallyme-connect-owned\n" + config.slice(end));
    return;
  }
  env.PYTHONPATH = join(tools, "python");
  env.PYTHONSAFEPATH = "1";
  env.PYTHONDONTWRITEBYTECODE = "1";
  env.PYTHONNOUSERSITE = "1";
  const vault = "proto/reallyme/auth/vault/v1";
  buf("generate", "--exclude-path", vault);
  buf("generate", "--template", "buf.gen.vault.yaml", "--path", vault);
  for (const [name, type] of [["oauth_clients", "OauthClientRegistry"], ["authentication_policy", "AuthenticationDeploymentPolicy"]]) {
    buf("convert", "--type", "reallyme.auth.v1." + type, "--from", "../config/" + name + ".json", "--to", "../config/" + name + ".binpb");
  }
  env.PATH += ":/usr/bin:/bin";
  run("/bin/bash", "scripts/generate_recommendation_contract.sh");
  withModules(() => {
    run("/bin/bash", "integrations/passkey/generate.sh");
    generate("integrations/passkey/build.mjs");
  }, "integrations/passkey");
}

try {
  switch (project) {
    case "authn":
    case "authz":
      generateAuth(project);
      break;
    case "ssi":
      env.PATH += ":/usr/bin:/bin";
      env.DIDME_PROTO_ROOT = join(tools, "didme");
      env.CRYPTO_PROTO_ROOT = join(tools, "reallyme-crypto-proto-0.6.1/proto");
      mkdirSync("crates/delivery/contact/core/src/cbor", { recursive: true });
      run("/bin/sh", "scripts/generate-protos.sh", "--isolated");
      break;
    case "platform":
      execFileSync("/bin/bash", ["scripts/generation/regenerate-isolated.sh", tools], {
        env: { HOME: process.cwd(), TMPDIR: process.cwd(), REALLYME_PROVENANCE_ISOLATED: "1" },
        stdio: "inherit",
      });
      break;
    case "crypto":
      for (const crate of ["proto", "hpke"]) mkdirSync("crates/" + crate + "/src/generated", { recursive: true });
      withModules(() => {
        generate("scripts/generate_descriptor_reader.mjs");
        generate("scripts/generate_error_contract.mjs");
        generate("scripts/generate_protobuf.mjs");
      });
      break;
    case "cose":
      withModules(() => generate("scripts/generate_descriptor_reader.mjs"));
      generate("scripts/generate_cose_contract.mjs");
      withModules(() => {
        generate("packages/ts/scripts/generate-proto.mjs");
        generate("packages/ts/scripts/generate-mobile-proto.mjs");
      });
      break;
    case "jose":
      generateJose();
      break;
    default: {
      const template = Object.hasOwn(approvals, project) && approvals[project].buf;
      if (!template) throw new PolicyError(POLICY_ERROR_CODES.INVALID_POLICY_CONFIG, "unsupported generator project");
      const options = { cwd: dirname(template), env, stdio: "inherit" };
      execFileSync("buf", ["lint"], options);
      execFileSync("buf", ["generate"], options);
    }
  }
} finally {
  rmSync(state, { recursive: true, force: true });
}
