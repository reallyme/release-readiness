// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { posix } from "node:path";
import { MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { consumerProbe, declarationIndex } from "./rust-native-declarations.mjs";

/** @typedef {Pick<import("./rust-targets.mjs").Sources,"readText"|"trackedFiles"|"generated">} Sources
 * @typedef {{root:string, path:string, crate:string, schema:string, tests:string,
 *   signatures:string, modules:readonly string[]}} Review
 * @typedef {{source:string, site:import("./rust-native-declarations.mjs").Site, identity:string}} Entry
 */

/** @param {string} value */
function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

// The probe programs are the external consumers in 4b8de77. The independent
// signature digests come from the pre-migration public declarations at
// 2420e31. Neither the current checkout nor its build scripts supply approvals.
/** @type {readonly Review[]} */
const reviews = [
  {
    root: "contract/src/lib.rs", path: "contract/tests/storage_api.rs", crate: "reallyme_authz_contract",
    schema: "contract/proto/reallyme/authz/v1/storage.proto",
    tests: "a46731bc55cb12558aee12f97590b7a95037ea691f9a0a43282732139b25a5e4",
    signatures: "32cb18974ea81c1981fd5dde1e21f455744420eb21c3a7210d0b0fc43a81a4d3",
    modules: ["history", "snapshot", "wire"],
  },
  {
    root: "src/lib.rs", path: "tests/ports_api.rs", crate: "reallyme_authz_app",
    schema: "contract/proto/reallyme/authz/v1/authorization.proto",
    tests: "3b4105401536ff2fbbd89b0b627e9fb6b581bec63bb2541116a1fb74c8becf6f",
    signatures: "1ef37bcbece5b57187002960e24ce6847fff040799a971b011b675b4959814f6",
    modules: [
      "app/caller", "ports/repository", "ports/key_value", "app/evaluation_time", "adapters/in_process",
      "adapters/key_value/snapshot_store", "conformance/fixture_clock", "conformance/storage_fault_store",
      "conformance/run_fixture", "conformance/backup_fixture", "conformance/recovery_fixture",
      "conformance/network_partition", "app/descriptor", "app/config_document", "app/context",
      "app/delegation", "adapters/connect/router", "adapters/http/router", "adapters/server/runtime",
      "adapters/postgres/store", "adapters/foundationdb/backend", "adapters/recovery/snapshot_store",
      "adapters/connect/transport", "adapters/system_clock", "ports/clock",
    ],
  },
];

/** @param {Sources} sources @param {ReadonlySet<string>} authored @param {Review} review */
function declarations(sources, authored, review) {
  /** @type {Map<string,Entry | undefined>} */
  const entries = new Map();
  for (const module of review.modules) {
    const source = posix.join(posix.dirname(review.root), module + ".rs");
    if (!authored.has(source) || !sources.trackedFiles.has(source)) return;
    const text = sources.readText(source);
    if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return;
    for (const [identity, site] of declarationIndex(text)) {
      if (!site || site.unsafe || site.projected) continue;
      const name = posix.basename(module) + "_" + site.name.toLowerCase();
      entries.set(name, entries.has(name) ? undefined : { source, site, identity });
    }
  }
  return entries;
}

// The external test uses the package name. Compile the same calls inside the
// instrumented crate, expanding the two local tuple aliases so that the probe
// grammar still accepts only imports followed by one verifying function.
/** @param {string} body @param {string} crate */
function localProbe(body, crate) {
  const probe = body.replaceAll(crate + "::", "crate::").replace("fn _verify", "fn verify");
  const alias = /^    type _Calls<'a> = (\([^;]+\));\n/mu.exec(probe);
  return alias ? probe.replace(alias[0], "").replace(" -> _Calls<'a>", " -> " + alias[1]) : probe;
}

/** @param {Sources} sources @param {ReadonlySet<string>} authored @param {Review} review */
export function checkedAdapterConsumers(sources, authored, review) {
  if (!sources.trackedFiles.has(review.path) || !sources.trackedFiles.has(review.root) ||
      !sources.trackedFiles.has(review.schema) || sources.generated?.has(review.path)) return;
  const text = sources.readText(review.path);
  if (Buffer.byteLength(text) > MAX_SOURCE_BYTES || digest(text) !== review.tests) return;
  const sites = declarations(sources, authored, review);
  if (!sites) return;
  const identities = [];
  const checks = [];
  for (const [, condition, name, body] of text.matchAll(/^(?:#\[(cfg\([^\]]+\))\]\n)?mod (\w+) \{\n([^]*?)^\}$/gmu)) {
    if (!name || !body) return;
    const entry = sites.get(name);
    if (!entry) return;
    sites.delete(name);
    const { source, site, identity } = entry;
    const probe = localProbe(body, review.crate);
    if (!consumerProbe(probe, site)) return;
    const guard = condition ? "#[" + condition + "]" : "";
    identities.push([name, source, identity]);
    checks.push({ source, site, probe, guard, root: review.root, scope: review.root,
      path: review.path, schema: review.schema, declaration: identity });
  }
  if (checks.length && digest(JSON.stringify(identities)) === review.signatures) return checks;
}

// A public signature is insufficient evidence for a storage codec. Require
// the reviewed bounded implementations, package roots and source schemas in
// addition to independent regeneration of every wire and service binding.
/** @param {Sources} sources */
function storageBoundary({ trackedFiles, generated, readText }) {
  if (!generated?.has("contract/src/generated/connect/storage_limits.rs")) return false;
  const paths = ["Cargo.toml", "contract/Cargo.toml", "contract/src/lib.rs", "src/lib.rs",
    "contract/src/history.rs", "contract/src/snapshot.rs", "contract/src/wire.rs"];
  const outputs = [];
  for (const path of trackedFiles) {
    if (path.startsWith("contract/proto/") && path.endsWith(".proto")) paths.push(path);
    if (path.startsWith("contract/src/generated/") && path.endsWith(".rs")) {
      if (!generated.has(path)) return false;
      outputs.push(path);
    }
  }
  if (digest(outputs.sort().join("\n") + "\n") !== "14ea870e345e9374e5e8b8e82c9e0bae5f2bbf22c4d7b877ab3bd5ad8ce1fa14" ||
      !paths.every(path => trackedFiles.has(path))) return false;
  const inputs = [];
  for (const path of paths.sort()) {
    const text = readText(path);
    if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return false;
    inputs.push([path, text]);
  }
  return digest(JSON.stringify(inputs)) === "6b092e83221167de435d27dc8a90cdf717ce4334be68301b2f04ffeb2fb23627";
}

/** @param {Sources} sources @param {ReadonlySet<string>} authored @param {ReadonlyMap<string, unknown>} roots */
export function adapterConsumers(sources, authored, roots) {
  if (!storageBoundary(sources)) return [];
  return reviews.flatMap(review => roots.has(review.root) ? checkedAdapterConsumers(sources, authored, review) ?? [] : []);
}
