// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { consumerProbe, declarationIndex, matchingSite, rustItems, rustTokenGroups, rustTokens } from "./rust-native-declarations.mjs";

/** @typedef {Pick<import("./rust-targets.mjs").Sources,"readText"|"trackedFiles"|"generated">} Sources */
// Later inventories include stricter delivery and selection checks and
// refreshed SDK evidence. None can supply a compiler observation.
const sourceInventories = new Set([
  "8ecfdf18272390afa36f640129533cad299e71e7a2eb209f0429f843885e2780",
  "630cc58f4c009545f6a7f9b469796903be2a72541cab36e08a968ad163893963",
  "467e7047d20582d4ba9d6d0f9cca16f4fa74d1c2588627026ddb03899ea7e9a7",
]);

const files = [
  "executor/src/operation", "executor/src/presentation", "identity/src/zk/api",
  "provider/src/error", "openid4vp-product/src/error",
];
const tests = [
  "identity/tests/did_parse_facade_tests", "identity/tests/presentation_request_facade_tests",
  "identity/tests/wallet_assurance_example_tests", "provider/tests/provider_policy_tests",
  "openid4vp-product/src/tests",
];
const paths = [
  ...new Set(files.flatMap(file => {
    const pkg = "crates/" + file.split("/")[0];
    return [pkg + "/Cargo.toml", pkg + "/src/lib.rs"];
  })),
  ...[...files, ...tests, "provider/src/validate_configuration", "provider/src/provider_exports",
    "openid4vp-product/src/service", "identity/src/zk/mod"].map(path => "crates/" + path + ".rs"),
];

/** @param {Sources} src */
function reviewed(src) {
  const hash = createHash("sha256");
  for (const path of paths) {
    if (!src.trackedFiles.has(path) || src.generated?.has(path)) return false;
    hash.update(path).update("\0").update(createHash("sha256").update(src.readText(path)).digest());
  }
  return hash.digest("hex") === "46eadea21be4e8a2a43c53853b9bb7c99da86e40ad5a7a17a10344228e2a2edb";
}

// The error type, its reason enum, wire translations and every other
// method remain subject to independent ownership checks. These two calls
// only wrap and recover the same typed discriminant without interpretation.
/** @param {string} text @param {string} prefix */
export function reasonPair(text, prefix) {
  return pairSpec(text, prefix)?.checks ?? [];
}

/** @param {string} text @param {string} prefix */
function pairSpec(text, prefix) {
  const tokens = rustTokens(text);
  const source = tokens.map(t => t.value).join(" ");
  const match = [...source.matchAll(/pub struct (\w+Error) \{ reason : (\w+Reason) , \} impl \1 \{/gu)];
  if (match.length !== 1 || !match[0]) return;
  const [, error, reason] = match[0];
  if (!error || !reason) return;
  const attr = "# [ must_use ] pub const fn ";
  const create = attr + "new ( reason : " + reason + " ) - > Self { Self { reason } }";
  const get = attr + "reason ( self ) - > " + reason + " { self . reason }";
  if (!source.includes(match[0][0] + " " + create + " " + get + " }")) return;
  const split = source.split("pub enum " + reason + " { ");
  if (split.length !== 2 || !split[1]) return;
  const body = split[1].split(" }")[0]?.replaceAll("# [ error ( <literal> ) ] ", "");
  if (!body || !/^(?:[A-Z]\w* , )+[A-Z]\w* ,$/u.test(body)) return;
  const probe = "fn verify(value: " + prefix + reason + ") -> " + prefix + reason +
    " { " + prefix + error + "::reason(" + prefix + error + "::new(value)) }";
  const checks = [];
  const index = declarationIndex(text);
  for (const item of [create, get]) {
    const declaration = "impl " + error + " { " + item.split(" {")[0] + " {} }";
    const site = matchingSite(index, declaration);
    if (!site || !consumerProbe(probe, site)) return;
    checks.push({ declaration, probe, site });
  }
  return { checks, error, reason };
}

// A downstream caller has to reach both types through a single direct
// module. Reject aliases, glob exports and conditional module selection.
// rustc independently checks that both calls resolve to the marked methods.
/** @param {string} entry @param {string} moduleName @param {string} text */
export function directReasonPair(entry, moduleName, text) {
  const pair = pairSpec(text, "crate::");
  if (!pair) return [];
  const tokens = rustTokens(entry);
  const pairs = rustTokenGroups(tokens);
  if (!pairs) return [];
  let modules = 0;
  let exports = 0;
  for (const item of rustItems(tokens, pairs, 0, tokens.length)) {
    const names = tokens.slice(item.start, item.end).map(token => token.value);
    if (names.length === 3 && names.join(" ") === "mod " + moduleName + " ;") modules++;
    if (!names.includes("use")) continue;
    if (names.includes("*")) return [];
    if (!names.includes(pair.error) && !names.includes(pair.reason)) continue;
    if (names.slice(0, 6).join(" ") !== "pub use " + moduleName + " : : {" ||
        names.at(-1) !== "}" || tokens[item.end]?.value !== ";") return [];
    const members = names.slice(6, -1);
    if (members.some((name, index) => index % 2 ? name !== "," : !/^[a-zA-Z_]\w*$/u.test(name))) return [];
    const identifiers = members.filter((_, index) => index % 2 === 0);
    const unique = new Set(identifiers);
    if (unique.size !== identifiers.length || !unique.has(pair.error) || !unique.has(pair.reason)) return [];
    exports++;
  }
  return modules === 1 && exports === 1 ? pair.checks : [];
}

/** @param {Sources} src @param {ReadonlySet<string>} authored @param {ReadonlyMap<string,unknown>} roots */
function directConsumers(src, authored, roots) {
  const operation = "crates/proto/src/generated/buffa/reallyme.identity.v1.identity.rs";
  if (!src.generated?.has(operation)) return [];
  /** @type {Set<string>} */
  const packages = new Set();
  const checks = [];
  for (const source of authored) {
    const match = /^((?:crates|conformance)\/[^/]+)\/src\/(\w+)\.rs$/u.exec(source);
    if (!match?.[1] || !match[2] || files.some(file => source === "crates/" + file + ".rs")) continue;
    const root = match[1] + "/src/lib.rs";
    if (!authored.has(root) || !roots.has(root) || src.generated.has(source) || src.generated.has(root)) continue;
    const text = src.readText(source);
    if (!text.includes("pub const fn reason(")) continue;
    for (const call of directReasonPair(src.readText(root), match[2], text)) {
      packages.add(match[1]);
      checks.push({ ...call, root, scope: root, source, path: source, guard: "", retired: true, schema: "" });
    }
  }
  // Pin the participating packages' Rust sources, tests, callers and
  // manifests. A new matching method cannot authorize its own package.
  if (!checks.length) return [];
  const inputs = new Set(["Cargo.toml", "Cargo.lock", ".cargo/config.toml", operation,
    "contracts/public-api/operations.yaml", "contracts/coverage/conformance-evidence.yaml"]);
  for (const path of src.trackedFiles) {
    if (packages.has(path.split("/").slice(0, 2).join("/")) && /(?:\.rs|Cargo\.(?:toml|lock))$/u.test(path)) inputs.add(path);
  }
  const hash = createHash("sha256");
  for (const path of [...inputs].sort()) {
    if (!src.trackedFiles.has(path)) return [];
    hash.update(path).update("\0").update(createHash("sha256").update(src.readText(path)).digest());
  }
  return sourceInventories.has(hash.digest("hex")) ? checks : [];
}

/** @param {Sources} src @param {ReadonlySet<string>} authored @param {ReadonlyMap<string,unknown>} roots */
export function reasonConsumers(src, authored, roots) {
  if (!src.generated || !reviewed(src)) return [];
  const checks = directConsumers(src, authored, roots);
  for (const file of files) {
    const root = "crates/" + file.split("/")[0] + "/src/lib.rs";
    const source = "crates/" + file + ".rs";
    if (!authored.has(source) || !authored.has(root) || !roots.has(root)) continue;
    const prefix = file.startsWith("identity/") ? "crate::zk::" : "crate::";
    for (const call of reasonPair(src.readText(source), prefix)) {
      checks.push({ ...call, root, scope: root, source, path: source, guard: "", retired: true, schema: "" });
    }
  }
  return checks;
}
