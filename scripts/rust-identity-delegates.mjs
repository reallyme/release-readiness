// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { declarationIndex, rustTokens } from "./rust-native-declarations.mjs";

/** @typedef {Pick<import("./rust-targets.mjs").Sources,"readText"|"trackedFiles"|"generated">} Sources */
const base = "crates/proto-codec/src/";
const root = base + "lib.rs";
const source = base + "operation/codec.rs";
const owner = base + "operation/own_proto.rs";

// Only fully qualified generated types enter the consumer. These are the
// module imports in the reviewed operation module and DID re-export.
const identity = "::reallyme_identity_proto::generated::proto::reallyme::identity::v1::";
const ssi = "::reallyme_ssi_proto::generated::proto::";
const namespaces = new Map([
  ["pb", identity], ["credential_pb", ssi + "identity::credential::v1::"],
  ["status_pb", ssi + "identity::status::v1::"],
]);

/** @param {string} type */
function message(type) {
  if (type === "DidMeDocument") return ssi + "meid::did::v1::DIDDocument";
  const [, alias, name] = /^(\w+)::([A-Z]\w*)$/u.exec(type) ?? [];
  const path = alias && namespaces.get(alias);
  if (path && name) return path + name;
}

/** @param {string} result @param {string} shapes */
function decoded(result, shapes) {
  const raw = message(result);
  if (raw) return { output: raw, generated: raw, borrow: "&value" };
  const name = /^Sensitive([A-Z]\w*)$/u.exec(result)?.[1];
  if (!name) return;
  for (const [alias, path] of namespaces) {
    if (shapes.includes("pubstruct" + result + "{inner:" + alias + "::" + name + ",}")) {
      return { output: "crate::" + result, generated: path + name, borrow: "value.as_proto()" };
    }
  }
}

/** @param {string} input @param {string} result @param {string} shapes */
function route(input, result, shapes) {
  if (input === "[u8]" || input === "str") {
    const types = decoded(result, shapes);
    if (types) return { ...types, arg: input };
    return;
  }
  const generated = message(input);
  if (!generated || !["Zeroizing<Vec<u8>>", "Zeroizing<String>"].includes(result)) return;
  return { output: "::zeroize::" + result, generated, arg: generated, borrow: "input" };
}

// Reconstruct only the constrained type grammar. The compiler independently
// checks nominal identity, borrowing, result and error types at the crate
// root. A generated sibling must participate on exactly one side.
/** @param {string} signature @param {string} shapes */
export function messageProbe(signature, shapes) {
  const match = /^pubfn(\w+)\(\w+:&([\w:[\]]+),?\)->Result<([\w:<>]+),IdentityProtoCodecError>$/u.exec(signature);
  const [, name, input, result] = match ?? [];
  if (!name || !input || !result) return;
  const types = route(input, result, shapes);
  if (!types) return;
  const { output, generated, arg, borrow } = types;
  return `fn verify(input: &${arg}) -> Result<(), crate::IdentityProtoCodecError> {
    fn message<T: ::buffa::Message>(_: &T) {}
    let call: fn(&${arg}) -> Result<${output}, crate::IdentityProtoCodecError> = crate::${name};
    let value = call(input)?;
    message::<${generated}>(${borrow});
    drop(value);
    Ok(())
  }`;
}

// Bind implementation as well as signature. This includes private validators,
// failure translation, unknown-field policy, canonical comparison, size and
// recursion limits, bounded allocation and the generated message owners.
// A change requires replaying the malformed-input and round-trip consumers.
/** @param {Sources} sources @param {string} ownerText */
function reviewed(sources, ownerText) {
  let body;
  const hash = createHash("sha256");
  for (const path of [...sources.trackedFiles].sort()) {
    if (!path.startsWith(base) || !path.endsWith(".rs")) continue;
    if (sources.generated?.has(path)) return;
    const text = path === owner ? ownerText : sources.readText(path);
    if (path === source) body = text;
    hash.update(path).update("\0").update(createHash("sha256").update(text).digest());
  }
  if (hash.digest("hex") === "012a6b67246f70ef5f6d83858a582540b07759433ce11c801cea2fb470853925") return body;
}

/** @param {Sources} sources @param {string} ownerText */
export function identityDelegates(sources, ownerText) {
  const text = reviewed(sources, ownerText);
  if (!text) return [];
  const tokens = rustTokens(text);
  const shapes = rustTokens(ownerText).map(token => token.value).join("");
  const checks = [];
  for (const [declaration, site] of declarationIndex(text)) {
    if (!site || site.kind !== "fn" || site.fn === undefined || site.unsafe) continue;
    const start = site.fn;
    const end = tokens.findIndex((token, i) => i >= start && token.value === "{");
    if (end < 0) return [];
    const signature = tokens.slice(site.index, end).map(token => token.value).join("");
    const probe = messageProbe(signature, shapes);
    if (!probe) return [];
    checks.push({ source, root, scope: root, site, declaration, path: source,
      probe, guard: "", retired: true, schema: "" });
  }
  return checks;
}
