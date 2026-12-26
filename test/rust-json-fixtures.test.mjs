// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { generatedJsonSymbols } from "../scripts/rust-generated-json.mjs";
import { rustTokens } from "../scripts/rust-native-declarations.mjs";
import { rustSourceGraph } from "../scripts/rust-targets.mjs";

function sites(path, files, manifests, registry = true) {
  const sources = {
    trackedFiles: new Set(files.keys()), readText: f => files.get(f), cargo: () => manifests,
    generated: new Set(),
  };
  const graph = rustSourceGraph(sources, () => {});
  const scan = generatedJsonSymbols(sources, graph, () => false);
  const tokens = rustTokens(files.get(path));
  const references = {
    hasSerde: () => false, hasJsonRuntime: () => registry && !path.startsWith("fuzz/"),
    hasZeroize: () => false, hasJsonRuntimeInCrate: dir => registry && dir === "fuzz",
  };
  return scan(path, tokens, { references }).map(({ start, end }) => {
    assert.equal(end, start + 1);
    return tokens[start].value;
  });
}

const target = "fuzz/fuzz_targets/sample.rs";
const runtime = "#![no_main] use libfuzzer_sys::fuzz_target;";
const fuzzTarget = `${runtime}
  use local_types::Receipt;
  fuzz_target!(|data: &[u8]| {
    let Ok(model) = serde_json::from_slice::<Receipt>(data) else { return; };
    let _ = model.validate();
  });`;

function fuzz(source, change = () => {}, registry = true) {
  const manifest = {
    package: { publish: false, metadata: { "cargo-fuzz": true } }, workspace: {},
    bin: [{ name: "sample", path: "fuzz_targets/sample.rs", test: false, doc: false, bench: false }],
    dependencies: { "libfuzzer-sys": "0.4", serde_json: "1", "local-types": { path: "../crates/types" } },
  };
  const files = new Map([[target, source], ["fuzz/Cargo.toml", ""]]);
  change(manifest, files);
  return sites(target, files, new Map([["fuzz", manifest]]), registry);
}

test("a direct decoder probe must have a unique, private libFuzzer target", () => {
  assert.deepEqual(fuzz(fuzzTarget), ["serde_json"]);
  for (const alter of [
    m => { m.package.publish = true; },
    m => { m.package.metadata["cargo-fuzz"] = false; },
    m => { m.bin[0].name = "different"; },
    m => { m.bin[0].path = "src/main.rs"; },
    m => { m.bin[0].doc = true; },
    m => { m.bin.push({ ...m.bin[0], name: "also" }); },
    m => { m.patch = {}; },
    m => { m.dependencies["libfuzzer-sys"] = { version: "1", path: "local" }; },
    m => { delete m.dependencies["local-types"]; },
    (_, files) => files.set("fuzz/src/lib.rs", '#[path = "../fuzz_targets/sample.rs"] mod production;'),
  ]) assert.deepEqual(fuzz(fuzzTarget, alter), [], String(alter));
  assert.deepEqual(fuzz(fuzzTarget, undefined, false), []);
});

test("a decoder must consume the original bytes or their direct UTF-8 view", () => {
  const utf = fuzzTarget.replace("let Ok(model)", "if let Ok(body) = core::str::from_utf8(data) { if let Ok(model)")
    .replace("from_slice::<Receipt>(data) else { return; };", "from_str::<Receipt>(body) {")
    .replace("validate();", "validate(); }}");
  assert.deepEqual(fuzz(utf), ["serde_json"]);
  for (const altered of [
    utf.replace("from_utf8(data)", "from_utf8(other)"),
    utf.replace("if let Ok(model)", "let body = other; if let Ok(model)"),
    fuzzTarget.replace(">(data)", ">(packet)"),
    fuzzTarget.replace("let Ok", "let data = packet; let Ok"),
    fuzzTarget.replace("let Ok", "let Ok(data) = packet else { return; }; let Ok"),
    fuzzTarget.replace("::Receipt;", "::*;"),
    fuzzTarget.replace("use local_types::Receipt;", "struct Receipt;"),
    fuzzTarget.replace("from_slice", "from_reader"),
    fuzzTarget.replace("model.validate()", "serde_json::to_vec(&model)"),
    fuzzTarget.replace("use local_types", "mod serde_json {} use local_types"),
    fuzzTarget + "fn parse(input: &[u8]) { let _ = serde_json::from_slice::<Receipt>(input); }",
    fuzzTarget + "pub fn exported() {}",
    fuzzTarget + "macro_rules! fuzz_target { () => {} }",
  ]) assert.deepEqual(fuzz(altered), [], altered);
});

test("only literal data in private reachable fixture builders qualifies", () => {
  const source = `${runtime}
    use serde_json::{json, Map as JsonMap};
    fuzz_target!(|data: &[u8]| { let _ = evaluate(data, session()); });
    fn session() -> Session { Session { query: query() } }
    fn query() -> Option<CredentialCandidate> {
      let claims = json!({"verified":true,"entries":[{"value":"fixed"}]});
      Some(CredentialCandidate { meta: JsonMap::new(), claims })
    }`;
  assert.deepEqual(fuzz(source), ["json", "JsonMap", "serde_json", "json", "JsonMap"]);
  for (const altered of [
    source.replace("evaluate(data, session())", "evaluate(data, other())"),
    source.replace("query: query()", "query: other()"),
    source.replace("Option<CredentialCandidate>", "Option<String>"),
    source.replace("true", "resolve()"),
    source.replace("true", "incoming"),
    source.replace("true", "format!(\"value\")"),
    source.replace("JsonMap::new()", "JsonMap::from_iter(entries)"),
    source.replace("fn query", "#[cfg(test)] fn query"),
    source + "fn encode() { emit(json!({})); }",
  ]) assert.deepEqual(fuzz(altered), [], altered);
});

test("proof-only truth tables require symbolic indexing, bounds and an assertion", () => {
  const source = `use serde_json::Value as JsonValue;
    #[kani::proof] #[kani::unwind(4)]
    fn finite() {
      static JSON_VALUES: [JsonValue;3] = [
        JsonValue::Bool(false), JsonValue::Bool(true), JsonValue::Null,
      ];
      let resolved: [usize;2] = kani::any();
      kani::assume(resolved[0] < JSON_VALUES.len() && resolved[1] < JSON_VALUES.len());
      let resolved_values = [&JSON_VALUES[resolved[0]], &JSON_VALUES[resolved[1]]];
      let actual = compare(resolved_values, |expected, actual| Ok(expected.matches_json(actual)));
      assert_eq!(actual, Ok(true));
    }`;
  const path = "src/finite.rs";
  const check = (body, edge = "#[cfg(kani)] mod finite;") =>
    sites(path, new Map([["src/lib.rs", edge], [path, body]]), new Map());
  assert.deepEqual(check(source), ["serde_json", ...Array(5).fill("JsonValue")]);
  assert.deepEqual(check(source, "mod finite;"), []);
  assert.deepEqual(check(source, "#[cfg(kani)] mod finite; include!(\"finite.rs\");"), []);
  for (const altered of [
    source.replace("#[kani::proof]", ""),
    source.replace("static JSON_VALUES", "static mut JSON_VALUES"),
    source.replace("Bool(true)", "String(input)"),
    source.replace("kani::any()", "[0, 1]"),
    source.replace("resolved[0] <", "resolved[0] >"),
    source.replace("assert_eq!", "observe!"),
    source + "fn extra() { let _ = JsonValue::Null; }",
    source + "fn extra() { let _ = serde_json::to_vec(&value); }",
  ]) assert.deepEqual(check(altered), [], altered);
});

test("the test public point must come from the fixed scalar with both original slices", () => {
  const source = `${runtime}
    use serde_json::json;
    use local_types::PublicJwk;
    use reallyme_codec::base64url::bytes_to_base64url;
    fuzz_target!(|data: &[u8]| {
      let Ok((public_key, _)) = reallyme_crypto::p256::generate_p256_keypair_from_secret_key(&[17; 32])
      else { return; };
      let Ok(uncompressed) = reallyme_crypto::p256::decompress_public_key(&public_key) else { return; };
      let Some(x) = uncompressed.get(1..33) else { return; };
      let Some(y) = uncompressed.get(33..65) else { return; };
      let Ok(jwk) = PublicJwk::new(json!({
        "kty": "EC", "crv": "P-256", "alg": "ECDH-ES", "use": "enc",
        "kid": "wallet-key-1", "x": bytes_to_base64url(x), "y": bytes_to_base64url(y)
      })) else { return; };
      let _ = check(data, jwk);
    });`;
  assert.deepEqual(fuzz(source), ["json", "serde_json", "json"]);
  for (const altered of [
    source.replace("&[17; 32]", "data"),
    source.replace("let Ok(jwk)", "let y = data; let Ok(jwk)"),
    source.replace("bytes_to_base64url(y)", "bytes_to_base64url(x)"),
    source.replace('"y":', '"d":'),
    source.replace("33..65", "0..65"),
  ]) assert.deepEqual(fuzz(altered), [], altered);
});

test("both payloads of the fixed verifier are unused shared references", () => {
  const source = `${runtime}
    use serde_json::{json, Map as JsonMap, Value as JsonValue};
    struct FixedTrustProvider;
    impl SdJwtTrustProvider for FixedTrustProvider {
      fn verify_credential_status(
        &self, _issuer_payload: &JsonValue, _resolved_payload: &JsonValue,
      ) -> Result<(), SdJwtFormatError> { Ok(()) }
    }
    fn query() -> Option<CredentialQuery> {
      let mut meta = JsonMap::new();
      meta.insert("vct_values".to_owned(), json!(["https://credentials.example/pid"]));
      Some(CredentialQuery { meta })
    }
    fuzz_target!(|data: &[u8]| { let _ = check(data, &FixedTrustProvider, query()); });`;
  assert.equal(fuzz(source).filter(v => v === "JsonValue").length, 3);
  for (const altered of [
    source.replace("&JsonValue", "&mut JsonValue"),
    source.replace("Ok(())", "consume(_issuer_payload); Ok(())"),
    source.replace("impl SdJwtTrustProvider", "impl CustomProvider"),
    source.replace("json!([", "json!([incoming,"),
  ]) assert.deepEqual(fuzz(altered), [], altered);
});
