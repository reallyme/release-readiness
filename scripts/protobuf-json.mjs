// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import {
  guardedViewRefusal,
  checkWireGuard,
  secretBoxOwner,
  secretVisitor,
  coseAdmission,
  cryptoBytesJsonPolicy,
  cryptoTextJsonPolicy,
  cryptoDeserializeSensitive,
  cryptoJwkDeserialize,
} from "./guarded-json.mjs";
import { owners, matcher, storage, decodePath, messages, framing } from "./codec-framing.mjs";
import {
  jsonValueCleanup,
  joseBoundedSerialize,
  joseDuplicateMemberGuard,
  verifiedProjectionSerdeImports,
  verifiedProjectionJsonValue,
} from "./jose-json.mjs";
export { codecEvidence } from "./codec-framing.mjs";

export function codecPrimitives(path, tokens, contract, lex, rejectAt) {
  if (path === "crates/proto/src/guarded_view.rs") return guardedViewRefusal(tokens, lex);
  if (path === "crates/proto/src/wire.rs") checkWireGuard(tokens, contract.fieldsByName, rejectAt);
  const kind = owners.get(path);
  let ranges;
  const secretBox = secretBoxOwner(path, tokens, contract, lex);
  if (secretBox) {
    ranges = secretBox.primitives;
  } else if (path === "crates/jose/src/zeroize_json.rs") {
    ranges = jsonValueCleanup(tokens, lex);
  } else if (path === "crates/jose/src/serialize_bounded.rs") {
    ranges = joseBoundedSerialize(tokens, lex);
  } else if (path === "crates/jose/src/reject_duplicate_json_members.rs") {
    ranges = joseDuplicateMemberGuard(tokens, lex);
  } else if (path === "crates/proto/src/secret_json_bytes.rs" || path === "crates/proto/src/secret_json_string.rs") {
    ranges = secretVisitor(path, tokens, contract, lex);
  } else if (path === "crates/cose/src/wire.rs" && contract.codec?.coseRequest &&
      contract.names.has("coseoperationrequest") && contract.codec.customPolicies.has("SecretBytes") &&
      contract.codec.customPolicies.has("SecretString")) {
    ranges = coseAdmission(matcher(tokens, lex));
  } else if (kind) {
    if (!contract.codec?.policies.has(kind)) return undefined;
    ranges = storage(matcher(tokens, lex), kind);
  } else if (path === "crates/proto/src/guarded/json.rs") {
    if (!contract.codec?.customPolicies?.has("PrivateBytes") ||
        !contract.codec?.customPolicies?.has("SecretBytes")) return undefined;
    ranges = cryptoBytesJsonPolicy(tokens, lex);
  } else if (path === "crates/proto/src/guarded/text.rs") {
    if (!contract.codec?.customPolicies?.has("SecretString")) return undefined;
    ranges = cryptoTextJsonPolicy(tokens, lex);
  } else if (path === "crates/proto/src/deserialize_sensitive.rs") {
    if (!contract.codec?.customPolicies?.has("PrivateBytes") ||
        !contract.codec?.customPolicies?.has("SecretBytes")) return undefined;
    ranges = cryptoDeserializeSensitive(tokens, lex);
  } else if (path === "crates/jwk/src/jwk/deserialize.rs") {
    if (!contract.codec?.customPolicies?.has("SecretString") ||
        !contract.names.has("publicjwkjsonfields") ||
        !contract.names.has("publicjwksjsonfields")) return undefined;
    ranges = cryptoJwkDeserialize(tokens, lex);
  } else if (path === decodePath && contract.codec?.framing &&
      messages.every((name) => contract.names.has(name.toLowerCase()))) {
    ranges = framing(matcher(tokens, lex));
  } else {
    const projectionImports = verifiedProjectionSerdeImports(path, tokens, contract.projections, lex);
    const projectionJson = verifiedProjectionJsonValue(tokens, contract.projections);
    ranges = [...projectionImports, ...projectionJson];
    if (ranges.length === 0) return undefined;
  }
  const allowed = new Set();
  for (const range of ranges) {
    if (!range) return undefined;
    for (let i = range.start; i < range.end; i++) {
      allowed.add(i);
    }
  }
  // Importing Serde also makes trait calls available elsewhere in the file.
  // Only the scalar dispatch and the bounded visitors/seed may use them.
  for (let i = 0; i < tokens.length; i++) {
    if (!allowed.has(i) && tokens[i - 1]?.value === "." && /^(?:de)?serialize(?:_|$)/u.test(tokens[i].value)) {
      rejectAt(tokens[i].line, "handwritten JSON codec");
    }
  }
  return allowed;
}

function cryptoStorageBindings(path, tokens, contract, lex, bindings) {
  const custom = contract.codec?.customPolicies;
  if (!custom?.size) return;
  if (path === "crates/proto/src/guarded/bytes.rs" &&
      custom.get("SecretBytes")?.scalar === "bytes" &&
      custom.get("PrivateBytes")?.scalar === "bytes") {
    const allowedAttrs = ["#[derive(Default)]", "#[must_use]"].map(lex);
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].value !== "#") continue;
      const isDocAttr = tokens[i + 1]?.value === "[" && tokens[i + 2]?.value === "doc" &&
        tokens[i + 3]?.value === "=" && tokens[i + 4]?.value === "$doc" &&
        tokens[i + 5]?.value === "]";
      if (!isDocAttr && !allowedAttrs.some((pattern) =>
        pattern.every(({ value }, offset) => tokens[i + offset]?.value === value))) return;
    }
    const { find, body } = matcher(tokens, lex);
    const dep = find("use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};");
    if (!dep) return;
    let importing = false;
    for (let i = 0; i < tokens.length; i++) {
      const name = tokens[i].value;
      const previous = tokens[i - 1]?.value;
      if (name === "use") importing = true;
      if (name === ";") importing = false;
      if (importing && name === "*") return;
      if (name === "Drop" && previous !== "impl") return;
      if (name === "zeroize" && i !== dep.start + 1 && previous !== "." && previous !== "fn") return;
    }
    const macroBody = body(find("macro_rules! byte_owner {"));
    if (!macroBody) return;
    const structure = find("pub struct $name(pub(super) Zeroizing<Vec<u8>>);", macroBody, false);
    const implementation = body(find("impl $name {", macroBody, false));
    if (!structure || !implementation ||
        !find("impl Zeroize for $name { fn zeroize(&mut self) { self.clear(); } }", macroBody, false) ||
        !find("impl ZeroizeOnDrop for $name {}", macroBody, false) ||
        !find("impl ProtoBytes for $name {", macroBody, false) ||
        !find("byte_owner!(SecretBytes,", undefined, true) ||
        !find("byte_owner!(PrivateBytes,", undefined, true)) return;
    bindings.add(structure.start);
    const methods = [
      "pub fn as_slice(&self) -> &[u8] { self.0.as_slice() }",
      "pub fn as_mut_slice(&mut self) -> &mut [u8] { self.0.as_mut_slice() }",
      "pub fn try_from_slice(value: &[u8]) -> Result<Self, CryptoError> {",
      "pub fn try_reserve_exact(&mut self, additional: usize) -> Result<(), CryptoError> {",
      "pub fn extend_from_slice(&mut self, value: &[u8]) -> Result<(), CryptoError> {",
      "pub fn resize(&mut self, length: usize, value: u8) -> Result<(), CryptoError> {",
      "pub fn push(&mut self, value: u8) -> Result<(), CryptoError> {",
      "pub fn clear(&mut self) { self.0.zeroize(); }",
      "pub fn into_zeroizing(self) -> Zeroizing<Vec<u8>> { self.0 }",
    ];
    for (const method of methods) {
      const item = find(method, implementation);
      if (item) bindings.add(item.start);
    }
    return;
  }
  if (path === "crates/proto/src/guarded/text.rs" && custom.get("SecretString")?.scalar === "string") {
    const allowedAttrs = ["#[derive(Default)]", "#[must_use]"].map(lex);
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].value === "#" && !allowedAttrs.some((pattern) =>
        pattern.every(({ value }, offset) => tokens[i + offset]?.value === value))) return;
    }
    const { find, body } = matcher(tokens, lex);
    const dep = find("use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};");
    if (!dep) return;
    let importing = false;
    for (let i = 0; i < tokens.length; i++) {
      const name = tokens[i].value;
      const previous = tokens[i - 1]?.value;
      if (name === "use") importing = true;
      if (name === ";") importing = false;
      if (importing && name === "*") return;
      if (name === "Drop" && previous !== "impl") return;
      if (name === "zeroize" && i !== dep.start + 1 && previous !== "." && previous !== "fn" && tokens[i + 1]?.value !== ":") return;
    }
    const structure = find("pub struct SecretString(Zeroizing<String>);");
    const implementation = body(find("impl SecretString {"));
    if (!structure || !implementation ||
        !find("impl Zeroize for SecretString { fn zeroize(&mut self) { self.0.zeroize(); } }") ||
        !find("impl ZeroizeOnDrop for SecretString {}") ||
        !find("impl ProtoString for SecretString {")) return;
    bindings.add(structure.start);
    const asStr = find("pub fn as_str(&self) -> &str { self.0.as_str() }", implementation);
    if (asStr) bindings.add(asStr.start);
  }
}

function guardedViewBindings(tokens, lex, bindings) {
  if (!guardedViewRefusal(tokens, lex)) return;
  const { find, body, ordered } = matcher(tokens, lex);
  if (!find("use buffa::sensitive::{GuardedOwnedView as BuffaOwnedView, GuardedViewError};") ||
      !find("impl<V: zeroize::ZeroizeOnDrop> zeroize::ZeroizeOnDrop for GuardedOwnedView<V> {}")) return;
  const structure = find("pub struct GuardedOwnedView<V> { inner: BuffaOwnedView<V>, }");
  const decodeImpl = body(find("impl<V: ViewLifetimeParametric> GuardedOwnedView<V> {"));
  const reborrowImpl = body(find("impl<V: ViewReborrow> GuardedOwnedView<V> {"));
  const decodeWithOptionsHeader = find("pub fn decode_with_options(bytes: Bytes, options: &DecodeOptions) -> Result<Self, DecodeError> {", decodeImpl);
  const decodeWithOptionsBody = body(decodeWithOptionsHeader);
  const admissionBody = body(find("fn admission_options() -> DecodeOptions {"));
  const countIn = (scope, name) => tokens.slice(scope.start, scope.end).filter((token) => token.value === name).length;
  const exactLimits = (scope) =>
    countIn(scope, "with_max_message_size") === 1 &&
    countIn(scope, "with_recursion_limit") === 1 &&
    countIn(scope, "reject_unknown_fields") === 1 &&
    countIn(scope, "allow_unknown_fields") === 0;
  if (!structure || !decodeImpl || !reborrowImpl || !decodeWithOptionsBody || !admissionBody ||
      !exactLimits(decodeWithOptionsBody) || !exactLimits(admissionBody) ||
      !ordered(decodeWithOptionsBody,
        "options.max_message_size().min(MAX_CRYPTO_PROTO_MESSAGE_BYTES)",
        ".with_max_message_size(limit)",
        ".with_recursion_limit(options.recursion_limit().min(CRYPTO_PROTO_RECURSION_LIMIT))",
        ".reject_unknown_fields()",
        "BuffaOwnedView::decode(&bytes, &options)") ||
      !ordered(admissionBody,
        ".with_recursion_limit(CRYPTO_PROTO_RECURSION_LIMIT)",
        ".with_max_message_size(MAX_CRYPTO_PROTO_MESSAGE_BYTES)",
        ".reject_unknown_fields()")) return;
  bindings.add(structure.start);
  const decodeFn = find("pub fn decode(bytes: Bytes) -> Result<Self, DecodeError> { Self::decode_with_options(bytes, &admission_options()) }", decodeImpl);
  const fromOwnedFn = find("pub fn from_owned(message: &V::Owned) -> Result<Self, DecodeError> {", decodeImpl);
  const fromOwnedBody = body(fromOwnedFn);
  const viewFn = find("pub fn view(&self) -> &V::Reborrowed<'_> { self.inner.view() }", reborrowImpl);
  const toOwnedFn = find("pub fn to_owned_message(&self) -> Result<V::Owned, DecodeError> { self.inner.to_owned_message() }", reborrowImpl);
  const bytesFn = find("pub fn bytes(&self) -> &[u8] { self.inner.bytes() }", reborrowImpl);
  if (decodeFn) bindings.add(decodeFn.start);
  bindings.add(decodeWithOptionsHeader.start);
  if (fromOwnedFn && fromOwnedBody && find("BuffaOwnedView::from_owned(message, &admission_options())", fromOwnedBody, false)) {
    bindings.add(fromOwnedFn.start);
  }
  if (viewFn) bindings.add(viewFn.start);
  if (toOwnedFn) bindings.add(toOwnedFn.start);
  if (bytesFn) bindings.add(bytesFn.start);
}

// These are the storage owners configured for Buffa, not message types.
// Check each inherent method including its body. This must never grant
// permission to a public field, allocation-growing accessor or JSON method.
export function storageBindings(path, tokens, contract, lex, bindings) {
  if (path === "crates/proto/src/guarded_view.rs") {
    guardedViewBindings(tokens, lex, bindings);
    return;
  }
  const secretBox = secretBoxOwner(path, tokens, contract, lex);
  if (secretBox) {
    for (const item of secretBox.bindings) bindings.add(item.start);
    return;
  }
  cryptoStorageBindings(path, tokens, contract, lex, bindings);
  const kind = path === "crates/proto/src/guarded/bytes.rs" ? "Bytes" :
    path === "crates/proto/src/guarded/string.rs" ? "String" : undefined;
  if (!kind || !contract.codec?.policies.has(kind)) return;
  // This exception covers only the reviewed owner modules. A conditional
  // import, trait impl or method can leave a production build without wiping.
  // Permit only their inert attributes, including inside nested items.
  const attributes = ["#[derive(Default, Eq)]", "#[must_use]"].map(lex);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value === "#" && !attributes.some((pattern) =>
      pattern.every(({ value }, offset) => tokens[i + offset]?.value === value))) return;
  }
  const { find, body } = matcher(tokens, lex);
  const dependency = find("use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};");
  if (!dependency) return;
  // The prelude destructor and the wiping dependency must resolve to their
  // original names. A local trait or import alias can silently replace them.
  let importing = false;
  for (let i = 0; i < tokens.length; i++) {
    const name = tokens[i].value;
    const previous = tokens[i - 1]?.value;
    // Includes, macros and glob imports can introduce an unseen Drop.
    if (name === "use") importing = true;
    if (name === ";") importing = false;
    if (importing && name === "*") return;
    if (name === "!" && (previous === "macro_rules" ||
        (/^[\p{ID_Start}_]/u.test(previous ?? "") && !["if", "while", "return"].includes(previous) &&
          ["(", "[", "{"].includes(tokens[i + 1]?.value)))) return;
    if (name === "Drop" && previous !== "impl") return;
    if (name === "zeroize" && i !== dependency.start + 1 && previous !== "." && previous !== "fn") return;
  }
  // An inherent zeroize method would take precedence over the trait in Drop.
  const zeroizers = tokens.filter(({ value }, i) => value === "zeroize" && tokens[i - 1]?.value === "fn");
  if (zeroizers.length !== 1) return;
  const owner = "Secret" + kind;
  const storage = kind === "Bytes" ? "Vec<u8>" : "String";
  const structure = find("pub struct " + owner + "(" + storage + ");");
  const implementation = body(find("impl " + owner + " {"));
  if (!structure || !implementation ||
      !find("impl Zeroize for " + owner + " { fn zeroize(&mut self) { self.0.zeroize(); } }") ||
      !find("impl Drop for " + owner + " { fn drop(&mut self) { self.zeroize(); } }") ||
      !find("impl ZeroizeOnDrop for " + owner + " {}")) return;
  bindings.add(structure.start);
  const views = kind === "Bytes" ? [
    "pub fn as_slice(&self) -> &[u8] { &self.0 }",
    "pub fn as_mut_slice(&mut self) -> &mut [u8] { &mut self.0 }",
    "pub fn capacity(&self) -> usize { self.0.capacity() }",
  ] : ["pub fn as_str(&self) -> &str { &self.0 }"];
  for (const method of [...views, "pub fn clear(&mut self) { self.zeroize(); }",
    "pub fn into_zeroizing(mut self) -> Zeroizing<" + storage + "> { Zeroizing::new(core::mem::take(&mut self.0)) }"]) {
    const item = find(method, implementation);
    if (item) bindings.add(item.start);
  }
}
