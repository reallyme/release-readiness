// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { consumerProbe, declarationIndex, matchingSite, rustTokens } from "./rust-native-declarations.mjs";

/** @typedef {Pick<import("./rust-targets.mjs").Sources,"readText"|"trackedFiles"|"generated">} Sources */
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
  const tokens = rustTokens(text);
  const source = tokens.map(t => t.value).join(" ");
  const match = [...source.matchAll(/pub struct (\w+Error) \{ reason : (\w+Reason) , \} impl \1 \{/gu)];
  if (match.length !== 1 || !match[0]) return [];
  const [, error, reason] = match[0];
  const attr = "# [ must_use ] pub const fn ";
  const create = attr + "new ( reason : " + reason + " ) - > Self { Self { reason } }";
  const get = attr + "reason ( self ) - > " + reason + " { self . reason }";
  if (!source.includes(match[0][0] + " " + create + " " + get + " }")) return [];
  const split = source.split("pub enum " + reason + " { ");
  if (split.length !== 2 || !split[1]) return [];
  const body = split[1].split(" }")[0]?.replaceAll("# [ error ( <literal> ) ] ", "");
  if (!body || !/^(?:[A-Z]\w* , )+[A-Z]\w* ,$/u.test(body)) return [];
  const probe = "fn verify(value: " + prefix + reason + ") -> " + prefix + reason +
    " { " + prefix + error + "::reason(" + prefix + error + "::new(value)) }";
  const checks = [];
  const index = declarationIndex(text);
  for (const item of [create, get]) {
    const declaration = "impl " + error + " { " + item.split(" {")[0] + " {} }";
    const site = matchingSite(index, declaration);
    if (!site || !consumerProbe(probe, site)) return [];
    checks.push({ declaration, probe, site });
  }
  return checks;
}

/** @param {Sources} src @param {ReadonlySet<string>} authored @param {ReadonlyMap<string,unknown>} roots */
export function reasonConsumers(src, authored, roots) {
  if (!src.generated || !reviewed(src)) return [];
  const checks = [];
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
