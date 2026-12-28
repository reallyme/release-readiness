// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { generatedJsonSymbols } from "../scripts/rust-generated-json.mjs";
import { rustTokens } from "../scripts/rust-native-declarations.mjs";
import { rustSourceGraph } from "../scripts/rust-targets.mjs";

const host = "src/view.rs";
const model = "src/model.rs";
const gateway = "src/validation.rs";
const readers = "src/validation_projection.rs";

function indices(files, path, { generated = [model], registry = true, zeroize = true,
  target = false, bindings = [], manifests = new Map() } = {}) {
  const sources = {
    trackedFiles: new Set(files.keys()), readText: f => files.get(f), cargo: () => manifests,
    generated: new Set(generated),
  };
  const graph = rustSourceGraph(sources, () => {});
  const scan = generatedJsonSymbols(sources, graph, () => false);
  const tokens = rustTokens(files.get(path));
  const references = {
    hasSerde: () => registry, hasJsonRuntime: () => registry && !target,
    hasZeroize: () => zeroize && !target, hasJsonRuntimeInCrate: () => registry,
  };
  const selected = new Set();
  for (const [i, t] of tokens.entries()) {
    if (t.value === "fn" && bindings.includes(tokens[i + 1]?.value)) selected.add(i);
  }
  const visibility = { native: { bindings: new Map([[path, selected]]) } };
  return scan(path, tokens, { references, visibility }).map(({ start, end }) => {
    assert.equal(end, start + 1);
    return tokens[start].value === "fn" ? tokens[start + 1].value : tokens[start].value;
  });
}

function inspect(source, options, projection = "pub struct Receipt { input: JsonValue }") {
  const files = new Map([["src/lib.rs", "mod view;"], [host, source], [model, projection]]);
  return indices(files, host, options);
}

test("only imported, shared JSON types and match patterns support read-only access", () => {
  const source = `use serde_json::Value as JsonValue;
    include!("model.rs");
    fn size(value: &JsonValue) -> usize {
      match value {
        JsonValue::String(text) => text.len(),
        JsonValue::Array(entries) => entries.len(),
        JsonValue::Object(items) => items.len(),
        JsonValue::Null | JsonValue::Bool(_) | JsonValue::Number(_) => 0,
      }
    }`;
  assert.deepEqual(inspect(source), ["serde_json", ...Array(8).fill("JsonValue")]);
  assert.deepEqual(inspect(source, { registry: false }), []);
  assert.deepEqual(inspect(source, { generated: [] }), []);
  for (const altered of [
    source.replace("use serde_json", "pub use serde_json"),
    source.replace("include!", "#[cfg(test)] include!"),
    source.replace("include!", "fn nested() { include!").replace('rs");', 'rs"); }'),
    source.replace("&JsonValue", "&mut JsonValue"),
    source.replace("text.len()", "JsonValue::String(text.clone())"),
    source.replace("text.len()", "if allowed { JsonValue::Null } else { other }"),
    source.replace("JsonValue::Null |", "JsonValue::Null if test(JsonValue::Null) |"),
    source + "type Copy = JsonValue;",
    source + "fn emit() { encode!(JsonValue::Null); }",
    source + "fn emit() { json!({}); }",
    source + "fn emit() { serde_json::to_writer(output, input); }",
    source + "fn emit() { value.serialize(output); }",
    source + "use crate::alias as serde_json;",
    source + "use helpers::*;",
    source + 'include!("model.rs");',
  ]) assert.deepEqual(inspect(altered), [], altered);
});

test("read-only operation pointers have no power to bind a decoder or constructor", () => {
  const source = "fn label(v: &Member) { v.get(key).and_then(serde_json::Value::as_str); }";
  assert.deepEqual(inspect(source), ["serde_json"]);
  for (const name of ["String", "deserialize", "take", "from_str", "as_object_mut"]) {
    assert.deepEqual(inspect(source.replace("as_str", name)), []);
  }
  assert.deepEqual(inspect(source, { registry: false }), []);
  assert.deepEqual(inspect("macro_rules! fake { () => { " + source + " } }"), []);
  assert.deepEqual(inspect(source + "use local as serde_json;"), []);
});

test("serde traits used in a projection do not authorize a host serializer", () => {
  const source = `use serde::{Deserialize, Deserializer, Serialize, Serializer};
    use serde_json::Value;
    include!("model.rs");
    impl Envelope { pub fn new(value: Value) -> Self { Self { value } } }`;
  const projection = `pub struct Envelope { value: Value }
    impl Serialize for Envelope { fn serialize<S: Serializer>(&self, writer: S) {} }
    impl<'de> Deserialize<'de> for Envelope { fn deserialize<D: Deserializer<'de>>(reader: D) {} }`;
  assert.deepEqual(inspect(source, {}, projection), ["Deserialize", "Deserializer", "Serialize", "Serializer", "serde_json", "Value"]);
  for (const altered of [
    source + "impl Serialize for Envelope {}",
    source + "fn input() { Value::deserialize(data); }",
    source + "fn output() { serde_json::to_value(envelope); }",
    source + "fn output() { Value::String(name); }",
    source + "impl Local { fn take(v: Value) {} }",
  ]) assert.deepEqual(inspect(altered, {}, projection), []);
  assert.deepEqual(inspect(source, {}, projection.replace("Serializer", "Hidden")), []);
  assert.deepEqual(inspect(source, {}, projection.replace("struct Envelope", "struct Other")), []);
});

test("destructive transfers are specific to private storage and a wiping destructor", () => {
  const source = `use serde_json::Value as JsonValue;
    include!("model.rs");
    struct Sensitive(JsonValue);
    impl Sensitive {
      fn take(mut self) -> JsonValue { core::mem::replace(&mut self.0, JsonValue::Null) }
    }
    impl Drop for Sensitive {
      fn drop(&mut self) { zeroize_json_value(&mut self.0); }
    }`;
  assert.deepEqual(inspect(source), ["serde_json", ...Array(4).fill("JsonValue")]);
  for (const altered of [
    source.replace("Sensitive(JsonValue)", "Sensitive(pub JsonValue)"),
    source.replace("Drop for Sensitive", "Drop for Unrelated"),
    source.replace("zeroize_json_value", "ignore"),
    source.replace("zeroize_json_value(&mut self.0)", "observe(&self.0); zeroize_json_value(&mut other)"),
    source.replace("impl Drop", "#[cfg(test)] impl Drop"),
    source.replace("JsonValue::Null", "JsonValue::String(text)"),
    source + "fn unrelated() { if allowed {} *value = JsonValue::Null; }",
  ]) assert.deepEqual(inspect(altered), [], altered);
  assert.deepEqual(inspect(source, { zeroize: false }), []);
});

test("a non-Wasm dependency must match the exact harness feature and unique include graph", () => {
  const path = "crates/http/src/strict_json_value.rs";
  const projection = "crates/http/src/model.rs";
  const harness = "crates/http/src/serve_oidf_wallet_harness.rs";
  const root = "crates/http/src/lib.rs";
  const files = new Map([
    [root, '#[cfg(all(not(target_arch = "wasm32"), feature = "oidf-conformance-harness"))] mod serve_oidf_wallet_harness;'],
    [harness, '#[path = "strict_json_value.rs"] mod strict_json_value;'],
    [path, 'include!("model.rs"); fn view(value: &JsonValue) -> bool { value.is_object() }'],
    [projection, "use serde_json::Value as JsonValue;"],
  ]);
  const dependencies = { serde_json: { workspace: true, optional: true }, zeroize: { workspace: true } };
  const target = { 'cfg(not(target_arch = "wasm32"))': { dependencies } };
  const manifests = new Map([
    [".", { workspace: { dependencies: { serde_json: "1", zeroize: { version: "1" } } } }],
    ["crates/http", { package: { name: "example" }, target, features: { "oidf-conformance-harness": ["dep:serde_json"] } }],
  ]);
  const check = () => indices(files, path, { manifests, target: true, generated: [projection] });
  assert.deepEqual(check(), ["JsonValue"]);
  const original = files.get(root);
  for (const altered of [
    original.replace("not(target_arch", "any(target_arch"),
    original.replace("oidf-conformance-harness", "other"),
    original + '#[path = "strict_json_value.rs"] mod other;',
  ]) {
    files.set(root, altered);
    assert.deepEqual(check(), []);
  }
  files.set(root, original);
  dependencies.serde_json.path = "../local";
  assert.deepEqual(check(), []);
  delete dependencies.serde_json.path;
  manifests.get(".").workspace.dependencies.zeroize.git = "unreviewed";
  assert.deepEqual(check(), []);
});

const validation = `use reallyme_codec::jcs::canonicalize_json_text;
  include!("validation_projection.rs");
  fn canonical_document(body: &str, policy: JsonBoundaryPolicy,) -> OpenId4VciResult<CanonicalDocument> {
    if body.len() > policy.max_input_bytes { return Err(OpenId4VciError::new(policy.oversized_reason)); }
    if policy.max_nesting_depth != MAX_JSON_NESTING_DEPTH || !policy.reject_duplicate_members {
      return Err(OpenId4VciError::new(policy.malformed_reason));
    }
    canonicalize_json_text(body).map(Zeroizing::new).map(CanonicalDocument)
      .map_err(|_| OpenId4VciError::new(policy.malformed_reason))
  }
  pub(crate) fn parse_json<T: ReadDocument>(
    body: &str, policy: JsonBoundaryPolicy,) -> OpenId4VciResult<T> {
    let canonical = canonical_document(body, policy)?;
    read_document(&canonical, policy)
  }
  fn read_document<T: ReadDocument>(
    canonical: &CanonicalDocument, policy: JsonBoundaryPolicy,) -> OpenId4VciResult<T> {
    T::read_canonical(canonical).map_err(|_| OpenId4VciError::new(policy.malformed_reason))
  }
  pub(crate) fn to_json<T: WriteDocument>(value: &T) -> OpenId4VciResult<String> {
    let mut bytes = value.write_guarded().map_err(|error| {
      OpenId4VciError::new(match error {
        buffa::json::JsonEncodeError::LimitExceeded => Reason::PayloadTooLarge,
        _ => Reason::InvalidJson,
      })
    })?;
    String::from_utf8(core::mem::take(&mut *bytes)).map_err(|error| {
      error.into_bytes().zeroize();
      OpenId4VciError::new(Reason::InvalidJson)
    })
  }`;
const sealed = `mod sealed { pub trait Read {} pub trait Write {} }
  pub(crate) trait ReadDocument: sealed::Read + Sized {
    fn read_canonical(document: &CanonicalDocument) -> Result<Self, serde_json::Error>;
  }
  pub(crate) trait WriteDocument: sealed::Write {
    fn write_guarded(&self) -> Result<Zeroizing<Vec<u8>>, buffa::json::JsonEncodeError>;
  }
  impl sealed::Read for crate::Receipt {}
  impl ReadDocument for crate::Receipt {
    fn read_canonical(document: &CanonicalDocument) -> Result<Self, serde_json::Error> {
      serde_json::from_str(document.0.as_str())
    }
  }
  impl sealed::Write for crate::Receipt {}
  impl WriteDocument for crate::Receipt {
    fn write_guarded(&self) -> Result<Zeroizing<Vec<u8>>, buffa::json::JsonEncodeError> {
      buffa::json::encode_guarded_json(self, MAX_JSON_OUTPUT_BYTES)
    }
  }`;
const wrapper = `use crate::validation::{parse_json, to_json, CLOSED_OPERATION_JSON};
  include!("model.rs");
  impl Receipt {
    pub fn parse_json(body: &str) -> OpenId4VciResult<Self> {
      let document: Self = parse_json(body, CLOSED_OPERATION_JSON)?;
      document.validate()?;
      Ok(document)
    }
    pub fn to_json(&self) -> OpenId4VciResult<String> {
      self.validate()?;
      to_json(self)
    }
  }`;

test("sealed document dispatch needs the reproduced model, reader and exact compiled method", () => {
  const files = new Map([
    ["src/lib.rs", "mod validation; mod view; pub use view::Receipt;"],
    [host, wrapper], [model, "pub struct Receipt {}"], [gateway, validation], [readers, sealed],
  ]);
  const bindings = ["parse_json", "to_json"];
  const options = { bindings, generated: [model, readers] };
  assert.deepEqual(indices(files, gateway, options), bindings);
  assert.deepEqual(indices(files, host, options), bindings);
  assert.deepEqual(indices(files, host, { ...options, bindings: ["to_json"] }), ["to_json"]);
  for (const change of [{ generated: [model] }, { generated: [readers] }, { bindings: [] }, { registry: false }]) {
    assert.deepEqual(indices(files, host, { ...options, ...change }), []);
  }
  for (const [file, from, to] of [
    [gateway, "value.write_guarded()", "value.to_vec()"],
    [gateway, "T::read_canonical", "local_read"],
    [gateway, "> policy.max_input_bytes", "< policy.max_input_bytes"],
    [gateway, "!policy.reject_duplicate_members", "policy.reject_duplicate_members"],
    [gateway, "error.into_bytes().zeroize()", "error.into_bytes().clear()"],
    [gateway, "include!", "#[cfg(test)] include!"],
    [gateway, "include!", "mod reallyme_codec {} include!"],
    [gateway, "include!", "impl sealed::Read for Local {} include!"],
    [readers, "sealed::Read +", "Other::Read +"],
    [readers, "ReadDocument: sealed::Read", "ReadDocument: Unsealed"],
    [readers, "MAX_JSON_OUTPUT_BYTES", "usize::MAX"],
    [readers, "serde_json::from_str", "unchecked_read"],
    [model, "Receipt", "Other"],
    [host, "crate::validation", "crate::other"],
    [host, "include!", "#[cfg(test)] include!"],
  ]) {
    const changed = new Map(files);
    const text = files.get(file).replace(from, to);
    assert.notEqual(text, files.get(file));
    changed.set(file, text);
    assert.deepEqual(indices(changed, host, options), [], from);
  }
  files.set(host, wrapper.replace("to_json(self)", "write_unchecked(self)"));
  assert.deepEqual(indices(files, host, options), ["parse_json"]);
  files.set(host, wrapper.replace("document.validate()?", "read_unchecked(body)?"));
  assert.deepEqual(indices(files, host, options), ["to_json"]);
});

test("read-only provider inputs need the generated claims owner and exact borrowed parameters", () => {
  const projection = "struct VerifiedClaims(JsonValue);";
  const source = `use serde_json::Value as JsonValue;
    include!("model.rs");
    pub trait SdJwtTrustProvider: Send + Sync {
      fn verify_credential_status(&self, issuer_payload: &JsonValue, resolved_payload: &JsonValue,) -> Result<(), SdJwtFormatError>;
    }`;
  assert.deepEqual(inspect(source, {}, projection), ["serde_json", "JsonValue", "JsonValue", "JsonValue"]);
  assert.deepEqual(inspect(source, { generated: [] }, projection), []);
  assert.deepEqual(inspect(source, { registry: false }, projection), []);
  assert.deepEqual(inspect(source, {}, "struct Other(JsonValue);"), []);
  for (const edit of [
    source.replace("issuer_payload", "request"),
    source.replace("&JsonValue", "&mut JsonValue"),
    source.replace("&JsonValue", "JsonValue"),
    source.replace("Result<(), SdJwtFormatError>;", "Result<(), SdJwtFormatError> { inspect(issuer_payload, resolved_payload) }"),
    source.replace("Result<(), SdJwtFormatError>;", "Result<(), SdJwtFormatError> { issuer_payload.get(\"status\").is_some() }"),
    source.replace("Result<(), SdJwtFormatError>;", "Result<(), SdJwtFormatError> { resolved_payload.to_string().is_empty() }"),
    source.replace("resolved_payload: &JsonValue,", "resolved_payload: &JsonValue, extra: &str,"),
    source.replace("Result<(), SdJwtFormatError>;", "Result<(), SdJwtFormatError> { JsonValue::Null.is_null() }"),
    source.replace("Result<(), SdJwtFormatError>;", "Result<(), SdJwtFormatError> { serde_json::from_str(input).is_ok() }"),
    source.replace("fn verify", "#[cfg(unix)] fn verify"),
    source.replace("Send + Sync", "Send"),
    source + "pub fn encode(value: JsonValue) {}",
  ]) assert.deepEqual(inspect(edit, {}, projection), [], edit);
});

test("borrowed claim defaults can only delegate to the reviewed predecessor with the same arguments", () => {
  const projection = "struct VerifiedClaims(JsonValue);";
  const source = `use serde_json::Value as JsonValue;
    include!("model.rs");
    pub trait SdJwtTrustProvider: Send + Sync {
      fn verify_credential_status_with_freshness(
        &self, issuer_payload: &JsonValue, resolved_payload: &JsonValue, _now_unix: u64,
      ) -> Result<Option<NonZeroU64>, SdJwtFormatError> {
        self.verify_credential_status(issuer_payload, resolved_payload)?;
        Ok(None)
      }
      fn verify_credential_status_with_evidence(
        &self, issuer_payload: &JsonValue, resolved_payload: &JsonValue, now_unix: u64,
      ) -> Result<SdJwtStatusVerification, SdJwtFormatError> {
        self.verify_credential_status_with_freshness(issuer_payload, resolved_payload, now_unix)
          .map(|deadline| {
            deadline.map_or(SdJwtStatusVerification::NoReceipt, SdJwtStatusVerification::FreshnessOnly,)
          })
      }
    }`;
  assert.deepEqual(inspect(source, {}, projection), ["serde_json", ...Array(5).fill("JsonValue")]);
  for (const edit of [
    source.replace("self.verify_credential_status(", "self.inspect("),
    source.replace("Ok(None)", "inspect(resolved_payload)"),
    source.replace("issuer_payload, resolved_payload", "resolved_payload, issuer_payload"),
    source.replace("now_unix)", "0)"),
    source.replace("deadline.map_or", "inspect(issuer_payload); deadline.map_or"),
  ]) {
    assert.notEqual(edit, source);
    assert.deepEqual(inspect(edit, {}, projection), []);
  }
});

test("status checks must forward both borrowed trees to the generated reader in the same module graph", () => {
  const adapter = "src/sd_jwt_status_list.rs";
  const sibling = "src/sd_jwt_status_evidence.rs";
  const reader = "src/status_claims_projection.rs";
  const files = new Map([
    ["src/lib.rs", '#[path = "sd_jwt_status_list.rs"] mod status_list; #[path = "sd_jwt_status_evidence.rs"] mod status_evidence;'],
    [sibling, 'include!("status_claims_projection.rs");'],
    [reader, `pub(super) struct StatusListReference<'a> {
      pub(super) issuer: &'a str, pub(super) uri: &'a str, pub(super) index: u64,
    }
    impl<'a> StatusListReference<'a> {
      pub(super) fn signed_issuer(payload: &'a Value) -> Option<&'a str> { payload.as_str() }
      pub(super) fn from_payloads(issuer_payload: &'a Value, resolved_payload: &Value,) -> Result<Self, SdJwtFormatError> {
        read(issuer_payload, resolved_payload)
      }
    }`],
    [adapter, `use serde_json::Value;
      use super::status_evidence::{invalid_status, status_unavailable, StatusListReference};
      impl SdJwtStatusListVerification<'_> {
        pub fn verify(&self, issuer_payload: &Value, resolved_payload: &Value, now_unix: u64) {
          self.verify_list_entry(issuer_payload, resolved_payload, now_unix)
        }
        pub fn verify_with_publication_evidence(&self, issuer_payload: &Value, resolved_payload: &Value, now_unix: u64) {
          self.verify_list_entry(issuer_payload, resolved_payload, now_unix)
        }
        fn verify_list_entry<'a>(&self, issuer_payload: &'a Value, resolved_payload: &Value, now_unix: u64) {
          let issuer = StatusListReference::signed_issuer(issuer_payload);
          let reference = StatusListReference::from_payloads(issuer_payload, resolved_payload);
        }
      }`],
  ]);
  const generated = [reader];
  assert.deepEqual(indices(files, adapter, { generated }), ["serde_json", ...Array(6).fill("Value")]);
  assert.deepEqual(indices(files, adapter, { generated: [] }), []);
  assert.deepEqual(indices(files, adapter, { generated, registry: false }), []);
  for (const [path, original, altered] of [
    [adapter, "issuer_payload: &Value", "issuer_payload: &mut Value"],
    [adapter, "self.verify_list_entry", "other.verify_list_entry"],
    [adapter, "from_payloads(issuer_payload", "from_payloads(resolved_payload"],
    [adapter, "let issuer =", "publish(issuer_payload); let issuer ="],
    [adapter, "let issuer =", "let other = Value::Null; let issuer ="],
    [adapter, "let issuer =", "let other = serde_json::to_vec(input); let issuer ="],
    [adapter, "super::status_evidence", "other::status_evidence"],
    [reader, "fn signed_issuer", "fn other"],
    [reader, "index: u64", "index: u32"],
    [reader, "resolved_payload: &Value", "resolved_payload: &mut Value"],
    [sibling, "include!", "#[cfg(unix)] include!"],
    ["src/lib.rs", "mod status_evidence", "mod other"],
  ]) {
    const changed = new Map(files);
    assert.ok(files.get(path).includes(original));
    changed.set(path, files.get(path).replace(original, altered));
    assert.deepEqual(indices(changed, adapter, { generated }), [], altered);
  }
});
