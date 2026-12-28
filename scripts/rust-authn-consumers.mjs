// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { consumerProbe, rustItems, rustTokenGroups, rustTokens } from "./rust-native-declarations.mjs";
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

// These are Rust-only dependency injection points. The pre-migration
// grant_ports.rs and account_ports.rs at b9fddca supply the trait hashes.
// The independent external callers at da99ff6 supply the call hashes.
const grant = "crates/authn-grant-policy/";
const account = "crates/authn-user/";
const oauth = "integrations/workers/auth-oauth/src/";
const ports = [
  {
    base: grant, name: "AuthorizationPolicyEngine", method: "evaluate",
    signature: "7743959a2a217ffcf516e2656156327d773f3c6fc891a335507fc467b2a04763",
    caller: "d07fd9222086d509746ac82d18dcb12d20966c72150969a28087d263f48ce9ea",
    imports: "use crate::traits::AuthorizationPolicyEngine; use crate::error::GrantPolicyError; " +
      "use crate::model::{PolicyDecision, PolicyEvaluationInput};",
  },
  {
    base: account, name: "SubjectDirectory", method: "resolve_subject",
    signature: "01de81fd9c6001872abf65cd3dc66977da96c436d77ff9545b556b1a0950e7c9",
    caller: "133125a1c0b3529fef71199aeababb0616aa67c28e987f6089df61936367b706",
    imports: "use ::authn_oidc_core::identifiers::SubjectId; use crate::{AuthnUserError, SubjectBinding, SubjectDirectory};",
  },
  {
    base: account, name: "UserClaimsRepository", method: "get_claims",
    signature: "1eed0099dc2afecddee7f65ccc6b58c872ebe3b0292e3c85ed04a17113e8fb43",
    caller: "ea7330e4790f8192e489c5701cfb111660c54e40c10091a81bc7555152f09942",
    imports: "use crate::{AuthnUserError, ClaimRecord, UserClaimsRepository, UserId};",
  },
  {
    base: account, name: "UserStatusProvider", method: "get_status",
    signature: "c3e38fab759615435d13bbae182027743428b9a688974fe39b068a0397089ca4",
    caller: "9aadaa40412adf4abe00db3b93e13b7d70efe37b420e2cb3dd5a03c0194af0b0",
    imports: "use crate::{AuthnUserError, UserId, UserStatus, UserStatusProvider};",
  },
];

// Keep the macro, its ?Send argument, all parameter names and types, and
// every trait item. Rustfmt removed a trailing parameter comma in two
// declarations. No other punctuation can be elided, even inside a tuple.
/** @param {string} name @param {string} text @param {string} tests */
export function checkedRuntimePort(name, text, tests) {
  const port = ports.find(entry => entry.name === name);
  if (!port || Buffer.byteLength(text) > MAX_SOURCE_BYTES || Buffer.byteLength(tests) > MAX_SOURCE_BYTES) return;
  const tokens = rustTokens(text), pairs = rustTokenGroups(tokens);
  if (!pairs) return;
  const items = [...rustItems(tokens, pairs, 0, tokens.length)].filter(({ item }) =>
    tokens[item]?.value === "pub" && tokens[item + 1]?.value === "trait" && tokens[item + 2]?.value === name);
  const [item] = items;
  if (items.length !== 1 || !item || tokens[item.body + 4]?.value !== "(") return;
  const close = pairs.get(item.body + 4);
  const offset = tokens[item.item]?.offset;
  if (close === undefined || offset === undefined) return;
  const declaration = tokens.slice(item.start, item.end);
  if (declaration.some(t => t.literal !== undefined)) return;
  const shape = declaration.map(t => t.value);
  if (tokens[close - 1]?.value === ",") shape.splice(close - 1 - item.start, 1);
  const source = port.base + "src/traits.rs";
  const identity = JSON.stringify([source, shape]);
  if (digest(identity) !== port.signature) return;
  const matches = [...tests.matchAll(/^async fn _\w+\([^{}]*\) -> [^{}]+\{[^{}]+^\}/gmu)]
    .filter(match => digest(match[0]) === port.caller);
  if (matches.length !== 1 || !matches[0]) return;
  const probe = port.imports + "\n" + matches[0][0].replace(/^async fn _\w+/u, "async fn verify");
  const site = { index: item.item, offset, name, kind: "trait", methods: [port.method] };
  if (!consumerProbe(probe, site)) return;
  const root = port.base + "src/lib.rs";
  const path = port.base + (port.base === grant ? "tests/grant_api.rs" : "tests/account_api.rs");
  const host = port.base === grant ? grant + "src/strict.rs" : oauth + "state/resolve_userinfo.rs";
  return { root, source, path, host, probe, site, scope: root, declaration: identity, guard: "", retired: true, schema: "" };
}

// The approved implementations are the local policy evaluator and the
// OAuth worker's directory and account adapters. Pin their module routes,
// imports, model bindings and schemas independently of the trait hashes.
// Only the four trait sites are eligible, never their models or codecs.
/** @param {Sources} sources @param {ReadonlySet<string>} authored @param {ReadonlyMap<string,unknown>} roots */
export function authnRuntimePorts(sources, authored, roots) {
  const generated = ["grant_policy_records", "oidc_identifiers", "user_claims", "user_status"]
    .map(name => transport + name + ".rs");
  if (generated.some(path => !sources.generated?.has(path)) || !roots.has(oauth + "lib.rs")) return [];
  const files = [
    "Cargo.toml", ...generated, grant + "src/strict.rs", account + "src/service.rs",
    oauth + "lib.rs", oauth + "state/mod.rs", oauth + "state/resolve_userinfo.rs",
    "crates/authn-oidc/core/Cargo.toml", "crates/authn-oidc/core/src/lib.rs", "crates/authn-oidc/core/src/validate_identifiers.rs",
    grant + "tests/grant_api.rs", account + "tests/account_api.rs",
    ...[grant, account].flatMap(base =>
      ["Cargo.toml", "src/lib.rs", "src/error.rs", "src/model.rs", "src/traits.rs"].map(path => base + path)),
    ...[...sources.trackedFiles].filter(path => path.endsWith(".proto")),
  ];
  if (files.length !== 82) return [];
  const inputs = [];
  for (const path of files.sort()) {
    if (!sources.trackedFiles.has(path) || (!generated.includes(path) && sources.generated?.has(path))) return [];
    const text = sources.readText(path);
    if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return [];
    inputs.push([path, digest(text)]);
  }
  if (digest(JSON.stringify(inputs)) !== "a2fbc64a8025766556a34cec72051d43656d7925440382abd4054a69e636171c") return [];
  const checks = [];
  for (const { base, name } of ports) {
    const test = base + (base === grant ? "tests/grant_api.rs" : "tests/account_api.rs");
    const check = checkedRuntimePort(name, sources.readText(base + "src/traits.rs"), sources.readText(test));
    if (!check || !roots.has(check.root) || !authored.has(check.source) || !authored.has(check.host)) return [];
    checks.push(check);
  }
  return checks;
}
