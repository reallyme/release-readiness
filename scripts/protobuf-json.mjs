// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

export { generatedJsonSymbols } from "./rust-generated-json.mjs";
import { parseFeatureGuard, topLevel } from "./rust-signatures.mjs";
import { MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";
import { posix } from "node:path";
import {
  validationSites, guardedViewRefusal, checkWireGuard, secretBoxOwner, secretVisitor,
  coseAdmission, cryptoBytesJsonPolicy, cryptoTextJsonPolicy, cryptoDeserializeSensitive, cryptoJwkDeserialize,
} from "./guarded-json.mjs";
import { owners, matcher, storage, decodePath, messages, framing } from "./codec-framing.mjs";
import {
  redactionMacro, eraseMap, borrowedAccess, inspectedJson,
  jsonValueCleanup, signatureImports, recordValueFields, joseBoundedSerialize, joseDuplicateMemberGuard, verifiedProjectionJsonValue,
} from "./jose-json.mjs";
export { codecEvidence } from "./codec-framing.mjs";

// A bare derive in the included module needs the host import. Qualified
// derives, conditional attributes and nested declarations cannot prove that.
function modelDerives(tokens, start, found) {
  const at = offset => tokens[offset]?.value;
  if (at(start) !== "#" || at(start + 1) !== "[" || at(start + 2) !== "derive" || at(start + 3) !== "(") return;
  const indices = [];
  let i = start + 4;
  while (at(i) !== ")") {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(at(i) ?? "")) return;
    if (["Deserialize", "Serialize"].includes(at(i))) indices.push(i);
    i++;
    if (at(i) === ",") i++;
    else if (at(i) !== ")") return;
  }
  if (at(i + 1) !== "]") return;
  const parsed = parseFeatureGuard(tokens, i + 2, { allowOtherAttributes: true });
  if (!parsed.supported || parsed.guard) return;
  i = parsed.item;
  if (at(i) === "pub") {
    i++;
    if (at(i) === "(" && ["crate", "super", "self"].includes(at(i + 1)) && at(i + 2) === ")") i += 3;
  }
  if (!["struct", "enum"].includes(at(i))) return;
  for (const index of indices) found(index, i);
}

function includedTraits(path, { generated, pending, readText, cache }) {
  if (!generated.has(path) && !pending.has(path)) return;
  if (cache.has(path)) return cache.get(path);
  const source = readText(path);
  cache.set(path, undefined);
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return;
  let invalid = false;
  const tokens = tokenize(source, "rs", () => { invalid = true; });
  if (invalid || !resolvedIncludes(tokens, [])) return;
  const traits = new Set(), models = new Set(), readers = new Set();
  const readerSites = new Set();
  if (!topLevel(tokens, start => {
    modelDerives(tokens, start, (index, item) => {
      traits.add(tokens[index].value);
      if (tokens[index].value === "Serialize") models.add(tokens[item + 1]?.value);
    });
    // Streaming readers implement the trait instead of deriving it. Bind
    // only an unconditional impl on the same generated serializable model.
    if (tokens[start].value !== "impl") return;
    const head = tokens.slice(start, start + 26).map(t => t.value).join(" ");
    const reader = /^impl < ' (\w+) > Deserialize < ' \1 > for (\w+) \{ fn deserialize < (\w+) : serde : : Deserializer < ' \1 >$/u.exec(head);
    if (reader) {
      readers.add(reader[2]);
      readerSites.add(start + 5);
    }
  })) return;
  if ([...readers].some(name => models.has(name)) &&
      tokens.every((token, i) => token.value !== "Deserialize" || readerSites.has(i))) traits.add("Deserialize");
  cache.set(path, traits);
  return traits;
}

function serdeScope(tokens, lex, derives) {
  const starts = new Set();
  const included = [];
  if (!topLevel(tokens, i => {
    if (tokens[i].value === "use") starts.add(i);
    if (derives && tokens[i].value === "#") modelDerives(tokens, i, (index, item) => derives.set(index, item));
    if (tokens[i].value !== "include" || tokens[i + 1]?.value !== "!" ||
        tokens[i + 2]?.value !== "(" || tokens[i + 3]?.quote !== '"' ||
        tokens[i + 4]?.value !== ")" || tokens[i + 5]?.value !== ";") return;
    const relative = tokens[i + 3].literal;
    if (!posix.isAbsolute(relative) && !relative.includes("\\")) included.push(relative);
  })) return;
  const { find } = matcher(tokens, lex);
  const ranges = [
    find("use serde::Deserialize;"),
    find("use serde::Serialize;"),
    find("use serde::{Deserialize, Serialize};"),
    find("use serde::{Serialize, Deserialize};"),
  ].filter(range => range && starts.has(range.start));
  const value = find("use serde_json::Value;");
  return { ranges, included, value: value && starts.has(value.start) ? value : undefined };
}

function serdeImports(path, tokens, { projections, serde, visibility, references }, lex, rejectAt) {
  if (!tokens.some(t => t.value === "serde" || t.value === "serde_json")) return [];
  const scope = serdeScope(tokens, lex);
  if (!scope) return [];
  const { ranges } = scope;
  const included = scope.included.map(file => posix.join(posix.dirname(path), file));
  if (included.some(file => file.endsWith(".reader.rs") && projections.has(file))) return ranges;
  const bindings = visibility?.native?.bindings?.get(path);
  if ((scope.value || tokens.some(t => t.value === "JsonMap")) && references.hasSerde(path) && resolvedIncludes(tokens, included)) {
    const inspected = inspectedJson(tokens, scope, included, serde, lex);
    if (inspected.length) return inspected;
    const reads = borrowedAccess(tokens, scope, bindings, included, serde);
    if (reads.length) return reads;
  }
  if (!included.length) return [];
  if (bindings?.size && included.every(file => serde.generated.has(file)) && references.hasSerde(path) &&
      resolvedIncludes(tokens, included)) {
    const bound = signatureImports(tokens, scope, bindings, included, serde);
    if (bound.length) return bound;
  }
  return modelImports(tokens, ranges, included, serde, rejectAt, lex);
}

// Coalesce a private import only with a blocking violation on the actual
// derive in this module. A generated or included model, unrelated codec,
// qualified derive or conditional item cannot supply that evidence.
export function serdeReport(tokens, report) {
  if (!tokens.some(t => t.value === "serde") ||
      !tokens.some(t => t.value === "derive") ||
      tokens.some(t => ["macro_rules", "macro_use", "serialize", "deserialize"].includes(t.value))) return;
  const derives = new Map();
  const scope = serdeScope(tokens, code => tokenize(code, "rs", () => {}), derives);
  if (!scope?.ranges.length || !derives.size) return;
  const imports = new Map();
  for (const { start, end } of scope.ranges) {
    for (let i = start; i < end; i++) {
      if (["Serialize", "Deserialize"].includes(tokens[i].value)) imports.set(i, tokens[i].value);
    }
  }
  if (scope.value !== undefined) imports.set(scope.value.start + 1, "Value");
  const confirmed = new Set();
  const fields = new Set();
  const pending = [];
  return {
    record(line, reason, conflict, index) {
      if (conflict === "codec-import" && imports.has(index)) {
        pending.push({ line, reason, name: imports.get(index) });
        return;
      }
      if (!conflict && derives.has(index)) {
        confirmed.add(tokens[index].value);
        if (scope.value !== undefined) recordValueFields(tokens, derives.get(index), fields);
      }
      report(line, reason, conflict);
    },
    flush() {
      if (fields.size && tokens.every((t, i) => t.value !== "Value" || fields.has(i) || i === scope.value.end - 2)) {
        confirmed.add("Value");
      }
      for (const { line, reason, name } of pending) {
        if (!confirmed.has(name)) report(line, reason, "codec-import");
      }
    },
  };
}

// Every macro call must correspond to a literal top-level inclusion.
// A method named include occupies the separate value namespace.
function resolvedIncludes(tokens, included, redaction) {
  if (new Set(included).size !== included.length) return false;
  let calls = 0;
  let importing = false;
  for (const [i, token] of tokens.entries()) {
    if ((token.value === "macro_rules" && i !== redaction) || token.value === "macro_use") return false;
    if (token.value === "use") importing = tokens[i + 1]?.value !== "<";
    if (token.value === ";") importing = false;
    if (importing && token.value === "*") return false;
    if (token.value !== "include") continue;
    const next = tokens[i + 1]?.value;
    if (next === "!") calls++;
    else if (next !== "(") return false;
  }
  return calls === included.length;
}

// Exclude only the import tokens, never the rest of the host module.
function modelImports(tokens, ranges, included, serde, rejectAt, lex) {
  if (ranges.length !== 1 || !resolvedIncludes(tokens, included, redactionMacro(tokens, lex))) return [];
  const traits = new Set();
  for (const target of included) {
    // A pending single model can supply a diagnostic location. Never
    // combine unverified declarations with evidence from another file.
    if (included.length > 1 && !serde.generated.has(target)) return [];
    const supplied = includedTraits(target, serde);
    if (!supplied) return [];
    for (const name of supplied) traits.add(name);
  }
  if (!traits.size) return [];
  const { start, end } = ranges[0];
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i].value;
    if (["serialize", "deserialize"].includes(value)) return [];
    if (value !== "Serialize" && value !== "Deserialize") continue;
    if (i < start || i >= end || !traits.has(value)) return [];
  }
  if (!serde.generated.has(included[0])) {
    rejectAt(tokens[start].line, "handwritten JSON construction or codec", { derive: included[0] });
  }
  return ranges;
}

function cryptoRanges(path, tokens, { codec, names }, lex) {
  const policies = codec?.customPolicies;
  switch (path) {
    case "crates/proto/src/guarded/json.rs":
    case "crates/proto/src/deserialize_sensitive.rs":
      if (!policies?.has("PrivateBytes") || !policies.has("SecretBytes")) return null;
      return path.endsWith("/json.rs") ? cryptoBytesJsonPolicy(tokens, lex) : cryptoDeserializeSensitive(tokens, lex);
    case "crates/proto/src/guarded/text.rs":
      return policies?.has("SecretString") ? cryptoTextJsonPolicy(tokens, lex) : null;
    case "crates/jwk/src/jwk/deserialize.rs":
      if (!policies?.has("SecretString") || !names.has("publicjwkjsonfields") || !names.has("publicjwksjsonfields")) {
        return null;
      }
      return cryptoJwkDeserialize(tokens, lex);
  }
}

// null means this owner requires a missing binding. Only unrelated paths
// (undefined) can fall through to projection or import checks.
function guardedRanges(path, tokens, contract, lex) {
  const secretBox = secretBoxOwner(path, tokens, contract, lex);
  if (secretBox) return secretBox.primitives;
  if (path === "crates/proto/src/secret_json_bytes.rs" || path === "crates/proto/src/secret_json_string.rs") {
    return secretVisitor(path, tokens, contract, lex);
  }
  const { codec, names } = contract;
  if (path === "crates/cose/src/wire.rs" && codec?.coseRequest && names.has("coseoperationrequest") &&
      codec.customPolicies.has("SecretBytes") && codec.customPolicies.has("SecretString")) {
    return coseAdmission(matcher(tokens, lex));
  }
  const kind = owners.get(path);
  if (kind) return codec?.policies.has(kind) ? storage(matcher(tokens, lex), kind) : null;
  if (path === decodePath && codec?.framing && messages.every(name => names.has(name.toLowerCase()))) {
    return framing(matcher(tokens, lex));
  }
  return cryptoRanges(path, tokens, contract, lex);
}

export function codecPrimitives(path, tokens, contract, lex, rejectAt) {
  const verified = verifiedSites(path, tokens, contract, lex, rejectAt);
  if (verified?.size || !contract.codec?.candidate) return { verified };
  // Only an exact match against the existing guarded implementation can
  // change the diagnostic. Additional calls in the same file stay violations.
  const ranges = guardedRanges(path, tokens, { ...contract, codec: contract.codec.candidate }, lex);
  return { verified, pending: ranges && rangeIndices(ranges), directory: contract.codec.outputDir };
}

function rangeIndices(ranges) {
  const allowed = new Set();
  for (const range of ranges) {
    if (!range) return undefined;
    for (let i = range.start; i < range.end; i++) {
      allowed.add(i);
    }
  }
  return allowed;
}

function verifiedSites(path, tokens, contract, lex, rejectAt) {
  if (path === "crates/proto/src/guarded_view.rs") return guardedViewRefusal(tokens, lex);
  if (path === "crates/proto/src/wire.rs") checkWireGuard(tokens, contract.fieldsByName, rejectAt);
  let ranges = guardedRanges(path, tokens, contract, lex);
  if (ranges === null) return;
  if (ranges === undefined) {
    if (path === "crates/jose/src/zeroize_json.rs") ranges = jsonValueCleanup(tokens, lex);
    else if (path === "crates/jose/src/serialize_bounded.rs") ranges = joseBoundedSerialize(tokens, lex);
    else if (path === "crates/jose/src/reject_duplicate_json_members.rs") ranges = joseDuplicateMemberGuard(tokens, lex);
    else {
      const imports = serdeImports(path, tokens, contract, lex, rejectAt);
      const validation = tokens.some(t => t.value === "serde_json") && contract.references.hasSerde(path)
        ? validationSites(tokens, lex, path, contract.serde) : [];
      ranges = [...imports, ...validation, ...eraseMap(tokens, lex), ...contract.serde.symbols(path, tokens),
        ...verifiedProjectionJsonValue(tokens, contract.projections)];
      if (ranges.length === 0) return;
    }
  }
  const allowed = rangeIndices(ranges);
  if (!allowed) return;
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
