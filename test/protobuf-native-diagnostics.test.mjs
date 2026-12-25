// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { analyzeProtobufBindings, assertProtobufSources } from "../scripts/protobuf-source.mjs";
import { createDiagnosticCollector, PolicyError } from "../scripts/diagnostics.mjs";

test("invalid source readers stop verification before an inventory can be accepted", () => {
  for (const value of [undefined, null, new Uint8Array(), { toString: () => assert.fail("unexpected conversion") }]) {
    const collector = createDiagnosticCollector();
    assert.throws(() => assertProtobufSources({
      trackedFiles: new Set(["contract.proto"]), readText: () => value, collector,
      fail: () => assert.fail("a reader failure is not a policy violation"),
    }), PolicyError);
    const [issue] = collector.all();
    assert.equal(issue?.rule, "EVIDENCE-004");
    assert.equal(issue?.file, "contract.proto");
    assert.equal(collector.hasErrors(), true);
  }
});

test("collecting native declaration failures also checks adjacent items", () => {
  const files = new Map([
    ["schema/ledger.proto", 'syntax = "proto3"; message Transfer {}'],
    ["src/bridge.rs", "#[wasm_bindgen]\npub struct Draft {}\npub fn adjacent() {}"],
  ]);
  const findings = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: (path) => files.get(path),
    fail: (reason) => findings.push(reason),
  });
  assert.ok(findings.some((reason) => reason.includes(":1 ") && /without matching generated native declaration/u.test(reason)));
  assert.ok(findings.some((reason) => reason.includes(":3 ") && /handwritten public API/u.test(reason)));
});

test("pending generation cannot authorize an ABI export or establish handwritten authorship", () => {
  const signature = '#[unsafe(no_mangle)] pub extern "C" fn version() -> u32 { 1 }';
  const files = new Map([
    ["schema.proto", "message Transfer {}"],
    ["buf.gen.yaml", "plugins:\n  - local: tool\n    out: target-api\n"],
    ["target-api/native.rs", "// @generated\n" + signature],
    ["target-api/manual.rs", signature],
    ["src/bridge.rs", "// @generated\n" + signature],
  ]);
  const collector = createDiagnosticCollector();
  const errors = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: p => files.get(p), collector, fail: m => errors.push(m),
    provenanceManifestPath: "proof/manifest.json",
  });
  const report = collector.all();
  assert.equal(errors.length, report.length);
  assert.ok(report.every(d => d.severity === "error"));
  assert.equal(report.filter(d => d.rule === "PROVENANCE-005").length, 1);
  const abi = report.filter(d => d.rule === "CONTRACT-002" && d.message.includes("matching generated native"));
  assert.equal(abi.length, 3);
  const candidate = abi.find(d => d.file === "target-api/native.rs");
  assert.equal(candidate.classification, "insufficient-verification-evidence");
  assert.equal(candidate.authoritativeSource, "proof/manifest.json");
  assert.equal(candidate.rootCause, "unverified-native-export");
  assert.equal(candidate.line, 2);
  assert.ok(abi.every(d => d === candidate || d.classification === "policy-violation"));
});

function validationFindings(source, deps = 'serde="1"\nserde_json="1"') {
  const files = new Map([
    ["schema/ledger.proto", 'syntax = "proto3"; message Transfer {}'],
    ["Cargo.toml", '[package]\nname="validator"\nversion="1.0.0"\n[dependencies]\n' + deps],
    ["src/validate.rs", source],
  ]);
  const findings = [];
  assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: file => files.get(file),
    fail: reason => findings.push(reason) });
  return findings;
}

test("discard-only JSON validation requires the registry type and a direct status check", () => {
  const validate = "use serde::de::IgnoredAny; fn valid(bytes: &[u8]) -> bool {" +
    "serde_json::from_slice::<IgnoredAny>(bytes).is_ok() }";
  assert.deepEqual(validationFindings(validate), []);
  for (const source of [validate.replace("IgnoredAny>(bytes)", "Transfer>(bytes)"),
    validate.replace(".is_ok()", ""), validate + " struct IgnoredAny;",
    validate + " fn read() { serde_json::from_slice::<Transfer>(bytes); }"]) {
    assert(validationFindings(source).length > 0);
  }
  assert(validationFindings(validate, 'serde="1"\nserde_json={path="local"}').length > 0);
});

test("a recursive unit visitor cannot authorize a second decode or retain scalar values", () => {
  const validator = `
    use serde::Deserializer;
    use serde::de::{Visitor, DeserializeSeed, MapAccess, SeqAccess};
    struct Check;
    fn validate(value: &str) -> Result<(), serde_json::Error> {
      let mut decoder = serde_json::Deserializer::from_str(value);
      decoder.deserialize_map(Check).and_then(|()| decoder.end())
    }
    impl<'de> DeserializeSeed<'de> for Check {
      type Value = ();
      fn deserialize<D: Deserializer<'de>>(self, decoder: D) -> Result<(), D::Error> {
        decoder.deserialize_any(self)
      }
    }
    impl<'de> Visitor<'de> for Check {
      type Value = ();
      fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("object") }
      fn visit_str<E>(self, _: &str) -> Result<(), E> { Ok(()) }
      fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        let mut keys = std::collections::HashSet::new();
        while let Some(key) = map.next_key::<String>()? {
          if !keys.insert(key) { return Err(serde::de::Error::custom("duplicate")); }
          map.next_value_seed(Check)?;
        }
        Ok(())
      }
      fn visit_seq<A: SeqAccess<'de>>(self, mut sequence: A) -> Result<(), A::Error> {
        while sequence.next_element_seed(Check)?.is_some() {}
        Ok(())
      }
    }`;
  assert.deepEqual(validationFindings(validator), []);
  for (const source of [validator.replace("decoder.end()", "Ok(())"),
    validator.replace("next_value_seed(Check)", "next_value::<Transfer>()"),
    validator.replace("next_value_seed(Check)", "next_value_seed(Check)?; map.next_value::<Transfer>()"),
    validator.replace("Result<(), E> { Ok(())", "Result<(), E> { store(); Ok(())"),
    validator.replace("type Value = ();", "type Value = Transfer;"),
    validator + " fn extra() { serde_json::to_string(&data); }"]) {
    assert(validationFindings(source).length > 0);
  }
});

test("a bounded object visitor can reject duplicate names while discarding every value", () => {
  const source = `use serde::de::{Deserializer, IgnoredAny, MapAccess, Visitor};
    use zeroize::Zeroizing;
    fn validate(bytes: &[u8]) -> Result<(), InputError> {
      if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err(ErrorReason::Invalid(Field::Envelope).into());
      }
      let mut decoder = serde_json::Deserializer::from_slice(bytes);
      decoder.deserialize_map(Check).and_then(|()| decoder.end())
        .map_err(|_| ErrorReason::Invalid(Field::Envelope).into())
    }
    struct Check;
    impl<'de> Visitor<'de> for Check {
      type Value = ();
      fn expecting(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result { f.write_str("object") }
      fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        let mut names: Vec<Zeroizing<String>> = Vec::new();
        while let Some(key) = map.next_key::<String>()? {
          let key = Zeroizing::new(key);
          if names.iter().any(|name| name.as_str() == key.as_str()) {
            return Err(serde::de::Error::custom(InputError::from(ErrorReason::Invalid(Field::Envelope),)));
          }
          names.push(key);
          map.next_value::<IgnoredAny>()?;
        }
        Ok(())
      }
    }`;
  assert.deepEqual(validationFindings(source), []);
  checkValidationReader(source);
  const shared = source.replace("bytes: &[u8]", "bytes: &[u8], reason: ErrorReason,")
    .replaceAll("ErrorReason::Invalid(Field::Envelope).into()", "reason.into()")
    .replace("struct Check;", "struct Check(ErrorReason);")
    .replace("deserialize_map(Check)", "deserialize_map(Check(reason))")
    .replace("InputError::from(ErrorReason::Invalid(Field::Envelope),)", "InputError::from(self.0)");
  assert.deepEqual(validationFindings(shared), []);
  checkValidationReader(shared);
  for (const altered of [
    shared.replace("Check(reason)", "Check(other)"),
    shared.replace("from(self.0)", "from(key)"),
    shared.replace("reason: ErrorReason", "reason: Transfer"),
    shared.replace("struct Check(ErrorReason)", "struct Check(String)"),
    shared.replace("decoder.end()", "Ok(())"),
    shared.replace("return Err(reason.into());", "log(bytes);"),
    shared.replace("map.next_value::<IgnoredAny>", "map.next_value::<Transfer>"),
    shared.replace("bytes.len() > MAX_BYTES", "false"),
    shared.replace("names.push(key)", "save(&key); names.push(key)"),
  ]) assert.ok(validationFindings(altered).length, altered);
  for (const altered of [
    source.replace("type Value = ();", "type Value = Transfer;"),
    source.replace("next_value::<IgnoredAny>", "next_value::<Transfer>"),
    source.replace("names.push(key)", "save(&key); names.push(key)"),
    source.replace("Zeroizing::new(key)", "key"),
    source.replace("name.as_str() == key.as_str()", "false"),
    source.replace("InputError::from(ErrorReason::Invalid(Field::Envelope),)", "key"),
    source.replace("decoder.end()", "Ok(())"),
    source.replace("bytes.len() > MAX_BYTES", "false"),
    source.replace("deserialize_map(Check)", "deserialize_map(Other)"),
    source.replace("use serde", "pub use serde"),
    source.replace("impl<'de>", "#[cfg(test)] impl<'de>"),
    source.replace("fn visit_map", "#[cfg_attr(test, override_map)] fn visit_map"),
    source + " use other::*;", source + " use other::IgnoredAny;",
    source + " type MapAccess = Adapter;", source + " struct Zeroizing;",
    source + " fn extra() { serde_json::from_slice::<Transfer>(bytes); }",
  ]) assert.ok(validationFindings(altered).length, altered);
  assert.ok(validationFindings(source, 'serde="1"\nserde_json={path="local"}').length);
});

function checkValidationReader(validator) {
  const include = 'include!("../generated/reader.rs");';
  const generated = "generated/reader.rs";
  const reader = `#[derive(zeroize::ZeroizeOnDrop)]
    struct Envelope { subject: Option<String> }
    fn read(bytes: &[u8]) -> Result<serde_json::Value, InputError> {
      validate(bytes)?;
      serde_json::from_slice(bytes).map_err(InputError::from)
    }`;
  function inspect(body, output, verified = true) {
    const files = new Map([
      ["schema.proto", 'syntax = "proto3"; message Transfer {}'],
      ["Cargo.toml", '[package]\nname="validation"\nversion="1.0.0"\n[dependencies]\nserde="1"\nserde_json="1"'],
      ["src/validate.rs", body], [generated, output],
    ]);
    const findings = [];
    analyzeProtobufBindings({
      trackedFiles: new Set(files.keys()), readText: name => files.get(name), fail: reason => findings.push(reason),
    }, new Set(verified ? [generated] : []));
    return findings.filter(item => item.includes("src/validate.rs"));
  }
  const source = validator + "\n" + include;
  assert.deepEqual(inspect(source, reader), []);
  assert.ok(inspect(source, reader, false).length);
  for (const extra of [
    " use other::IgnoredAny;", " use other::*;", " struct Zeroizing;", " enum Result {}",
    " type MapAccess = Other;", " mod serde_json {}", " include!(\"second.rs\");",
    " #[cfg(feature = \"alternate\")] fn read_other() {}", " macro_rules! nested { () => {} }",
    " struct Broken {",
  ]) assert.ok(inspect(source, reader + extra).length, extra);
  for (const changed of [
    source + include, source + " other!();", validator + " fn nested() { " + include + " }",
    validator + " #[cfg(test)] " + include, source.replace("reader.rs", "unknown.rs"),
    source.replace("next_value::<IgnoredAny>", "next_value::<Transfer>"),
    source + " fn extra(bytes: &[u8]) { serde_json::from_slice::<Transfer>(bytes); }",
  ]) assert.ok(inspect(changed, reader).length, changed);
}
