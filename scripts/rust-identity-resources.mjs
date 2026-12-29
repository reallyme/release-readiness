// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { consumerProbe, declarationIndex, matchingSite, rustTokens } from "./rust-native-declarations.mjs";

/** @typedef {Pick<import("./rust-targets.mjs").Sources,"readText"|"trackedFiles"|"generated">} Sources */
const sdk = "crates/identity/src/";
const root = sdk + "lib.rs";
const facade = sdk + "facade.rs";
const trust = "crates/runtime/tests/issuer_trust_diagnostics_tests.rs";
const configuration = new Set([".cargo/config.toml", "Cargo.toml", "Cargo.lock",
  "crates/identity/Cargo.toml", "crates/executor/Cargo.toml", trust]);

// Only the reviewed SDK and its actual callers qualify. Do not infer that
// other namespaces or other methods on these handles are transparent.
/** @param {Sources} src */
function reviewed(src) {
  const digest = createHash("sha256");
  for (const path of [...src.trackedFiles].sort()) {
    if (!configuration.has(path) && !/^crates\/(?:identity\/(?:src|tests)|executor\/src)\/.+\.rs$/u.test(path)) continue;
    digest.update(path).update("\0").update(createHash("sha256").update(src.readText(path)).digest());
  }
  return digest.digest("hex") === "d6bf69817d7fda1849a186960611cd7c5d8daf0002549bc9dd6a2de7755b885b";
}

/** @param {string} input */
function flatten(input) {
  return rustTokens(input).map(token => token.value).join(" ");
}

// The receiver and the returned handle must share exactly the same borrow.
// The consumer names the public type, requiring rustc to resolve its export,
// lifetime and executor type on every active configuration.
/** @param {string} owner @param {string} body @param {string} namespace */
export function resourcePair(owner, body, namespace) {
  const constructor = /impl < ' a , E(?: : OperationExecutor)? > (\w+) < ' a , E > \{ pub \( crate \) const fn new \( identity : & ' a Identity < E > \) - > Self \{ Self (\( identity \)|\{ identity \}) \}/gu;
  const text = flatten(body);
  const matches = [...text.matchAll(constructor)];
  const name = matches[0]?.[1];
  if (!name || matches.length !== 1) return [];
  const tuple = matches[0]?.[2] === "( identity )";
  const prefix = "pub struct " + name + " < ' a , E > ";
  if (tuple ? !text.includes(prefix + "( & ' a Identity < E > ) ;") :
    ![prefix + "{ identity : & ' a Identity < E > , }", prefix + "{ pub ( super ) identity : & ' a Identity < E > , }"]
      .some(shape => text.includes(shape))) return [];
  const resource = prefix + (tuple ? "();" : "{}");
  const method = name.replace(/([a-z])([A-Z])/gu, "$1_$2").toLowerCase();
  const signature = "#[must_use] pub const fn " + method + "(&self) -> " + name + "<'_, E>";
  const call = signature + " { " + name + "::new(self) }";
  if (flatten(owner).split(flatten(call)).length !== 2) return [];
  const accessor = "impl<E: OperationExecutor> Identity<E> { " + signature + " {} }";
  const probe = "fn verify<'a, E: crate::OperationExecutor>(sdk: &'a crate::Identity<E>) -> crate::" +
    namespace + "::" + name + "<'a, E> { crate::Identity::" + method + "(sdk) }";
  const getter = matchingSite(declarationIndex(owner), accessor);
  const handle = matchingSite(declarationIndex(body), resource);
  if (!getter || !handle || !consumerProbe(probe, getter) || !consumerProbe(probe, handle)) return [];
  return [{ declaration: accessor, site: getter, source: facade, probe },
    { declaration: resource, site: handle, source: "", probe }];
}

/** @param {Sources} src @param {ReadonlySet<string>} authored @param {ReadonlyMap<string,unknown>} roots */
export function resourceConsumers(src, authored, roots) {
  if (!roots.has(root) || !authored.has(root) || !authored.has(facade) ||
      !src.generated?.has("crates/proto/src/generated/buffa/reallyme.identity.v1.identity.rs") || !reviewed(src)) return [];
  const calls = [...src.trackedFiles].sort().filter(path => /^crates\/(identity|runtime)\/(src|tests)\/.*tests?\.rs$/u.test(path) && /\.with_wallet_\w+_executor\(/u.test(src.readText(path)));
  const hash = createHash("sha256");
  for (const path of calls) hash.update(path).update("\0").update(createHash("sha256").update(src.readText(path)).digest());
  if (hash.digest("hex") !== "339859161d76ca4ed1cc6814d3b6014ae6a780c1f485be44e9c776b828f1fc2b") return [];
  const checks = executorSetters(src.readText(facade), calls.map(path => flatten(src.readText(path))));
  for (const file of ["credentials/operations", "credentials/verifier", "status_resolution",
    "dids/operations", "eudi/operations", "presentations/operations", "trust"]) {
    const source = sdk + file + ".rs";
    if (!authored.has(source) || src.generated.has(source)) continue;
    const namespace = file.split("/")[0];
    if (!namespace) continue;
    for (const check of resourcePair(src.readText(facade), src.readText(source), namespace)) {
      const location = check.source || source;
      checks.push({ ...check, root, scope: root, source: location, path: location, guard: "", retired: true, schema: "" });
    }
  }
  return checks;
}

// The compiler must resolve the bound through the executor crate. Only the
// move into the private slot is considered here. Its borrowers, interface,
// and all operations performed through that interface need separate review.
/** @param {string} text @param {readonly string[]} callers */
export function executorSetters(text, callers) {
  const flat = flatten(text);
  const storage = flat.split("pub struct Identity < E > { ");
  if (storage.length !== 2) return [];
  const fields = storage[1]?.split(" }")[0];
  if (!fields) return [];
  const checks = [];
  const index = declarationIndex(text);
  const pattern = /# \[ must_use \] pub fn (with_wallet_\w+_executor) \( mut self , executor : impl (Wallet\w+Executor) \+ ' static , \) - > Self \{ self \. (wallet_\w+) = Some \( Box : : new \( executor \) \) ; self \}/gu;
  for (const match of flat.matchAll(pattern)) {
    const [, method, trait, field] = match;
    if (!method || !trait || !field) continue;
    if (method !== "with" + trait.replace(/[A-Z]/gu, c => "_" + c.toLowerCase())) continue;
    if (!fields.includes(", " + field + " : Option < Box < dyn " + trait + " > > ,")) continue;
    if (flat.split("self . " + field + " . as_deref ( )").length !== 2) continue;
    if (!callers.some(tokens => tokens.includes(". " + method + " ("))) continue;
    const declaration = "impl<E: OperationExecutor> Identity<E> { #[must_use] pub fn " +
      method + "(mut self, executor: impl " + trait + " + 'static,) -> Self {} }";
    const site = matchingSite(index, declaration);
    const probe = "fn verify<E: crate::OperationExecutor, T: ::reallyme_identity_executor::" +
      trait + " + 'static>(sdk: crate::Identity<E>, value: T) -> crate::Identity<E> { crate::Identity::" +
      method + "(sdk, value) }";
    if (!site || !consumerProbe(probe, site)) continue;
    checks.push({ declaration, site, probe, root, scope: root, source: facade, path: facade,
      guard: "", retired: true, schema: "" });
  }
  return checks;
}
