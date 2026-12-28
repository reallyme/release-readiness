// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { workerTargets } from "./rust-worker-profile.mjs";

/** @typedef {import("./rust-targets.mjs").Sources & { checkoutRoot?: string }} Sources */

const transport = "contract/src/generated/transport/";
const header = transport + "header_names.rs";
const workerTest = "integrations/workers/auth-webauthn/app-adapter/src/worker_api_tests.rs";
const reference = "b9fddca564cdf5b17a62db8e45dad76587da3ab4";
const groups = [
  "account", "authority", "ceremony_flow", "challenge", "client_assertion", "core", "credential", "delegation",
  "device", "grant", "host", "hosted_pages", "http", "logout", "managed_store", "mcp_access", "oauth", "oauth_http",
  "oidc", "oidc_service", "oidc_validation", "operation_grants", "permission_client", "renewal", "session",
  "session_storage", "settings", "signing", "sso", "storage", "vault", "verification", "worker",
];

/** @param {string | Buffer} bytes */
function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// The reference contains the earlier public declarations and their compile
// probes. Read only fixed Git objects. Authenticate the whole ordered batch
// before parsing any probe. No historical schema or generator is executed.
/** @param {string} root */
function baseline(root) {
  const input = groups.map(name => reference + ":" + transport + name + ".native-api.json\n").join("");
  const result = spawnSync("git", ["--no-replace-objects", "--no-optional-locks", "cat-file", "--batch"], {
    cwd: root, input, maxBuffer: 512 * 1024, timeout: 30_000,
    env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "file" },
  });
  if (result.error || result.status !== 0 ||
      digest(result.stdout) !== "d21f78bcdddb5c2157becb91aedf31001aa5b9d7c33bf563a52c6ef29afd767f") return;
  const blobs = [];
  let offset = 0;
  for (const name of groups) {
    const start = result.stdout.indexOf(10, offset) + 1;
    const match = /^[a-f0-9]{40} blob (\d+)$/u.exec(result.stdout.toString("ascii", offset, start - 1));
    if (!match) return;
    const end = start + Number(match[1]);
    if (result.stdout[end] !== 10) return;
    blobs.push({ name, text: result.stdout.toString("utf8", start, end) });
    offset = end + 1;
  }
  if (offset === result.stdout.length) return blobs;
}

// Require the separate Rust callers retained in da99ff6. The header model
// moved to the wire projection and no longer needs Rust-only evidence.
/** @param {Sources} sources */
export function authnConsumers(sources) {
  if (!workerTargets(sources) || !sources.generated?.has(transport + "worker_exports.tsv") ||
      sources.generated.has(transport + "worker.native-api.json")) return [];
  const root = sources.checkoutRoot;
  if (!root || !isAbsolute(root) || !sources.generated.has(header) ||
      digest(sources.readText(header)) !== "af744276143b1aac6171d428fe3f04d77cad39a63bd01fb7b7866fd2da4294ca") return;
  const tests = [...sources.trackedFiles].filter(path => path === workerTest || /(?:^|\/)tests\/\w+_api\.rs$/u.test(path));
  if (tests.length !== groups.length) return;
  const receipts = [];
  for (const path of tests.sort()) {
    const source = sources.readText(path);
    if (sources.generated.has(path) || Buffer.byteLength(source) > MAX_SOURCE_BYTES) return;
    receipts.push([path, digest(source)]);
  }
  if (digest(JSON.stringify(receipts)) !== "645a68050555e3d5bc319fb3ce5c84b9063241bc32a4fcab8bcddce9f7a52b12") return;
  return baseline(root);
}

// The registry entry point in da99ff6 retains its previous contract. Both
// the forwarding body and the generated decoder are independently pinned.
// A different body must not inherit permission to parse arbitrary JSON.
/** @param {Sources} sources */
export function registryConsumer(sources) {
  const source = "crates/authn-oidc/oauth/src/sso/register_clients.rs";
  const decoder = transport + "operator_registry.rs";
  const path = "crates/authn-oidc/oauth/tests/sso_api.rs";
  if (!sources.generated?.has(decoder) || !sources.trackedFiles.has(source) ||
      !sources.trackedFiles.has(path) || sources.generated.has(path) ||
      digest(sources.readText(decoder)) !== "43baf12299777afc42fd08aa7ded6605cae633a745c59f32ed5644e1755f80c6" ||
      digest(sources.readText(source)) !== "ac54928cbdfb0539491524b20d2bee1359f40b175e7d70c33ad35a5b1711ecf0") return;
  const caller = /^fn _from_json\([^]*?^\}$/mu.exec(sources.readText(path))?.[0];
  if (!caller) return;
  const probe = [
    "use crate::sso::DeploymentEnvironment;", "use crate::sso::SsoClientRegistry;",
    "use crate::sso::SsoError;", "use crate::sso::ClientCredentialSource;",
    caller.replace("fn _from_json(", "fn verify("),
  ].join("\n");
  const declaration = "impl SsoClientRegistry { pub fn from_json(document: &str, environment: DeploymentEnvironment, " +
    "credentials: &dyn ClientCredentialSource,) -> Result<Self, SsoError> {} }";
  return { path, root: "crates/authn-oidc/oauth/src/lib.rs", item: { source, guard: "", declaration, probe } };
}
