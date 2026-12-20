// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { bindJsonReferences, preparedKeyOwner } from "./protobuf-jose-rust.mjs";
import { indexFunctionChecks, bindFunctions } from "./rust-signatures.mjs";
import { posix } from "node:path";

// A caller-selected JSON payload is application data. Accept only a thin
// adapter that uses the admitted byte route, including its policy and provider.
function bindJwePayload(path, encrypt, unique, allow, lex) {
  if (!encrypt) {
    const module = "crates/jose/src/reject_duplicate_json_members.rs";
    const decode = `
      pub(crate) fn decode_unique_json<T: serde::de::DeserializeOwned>(bytes: &[u8],)
        -> Result<T, DuplicateJsonMemberError> {
        reject_duplicate_json_members(bytes)?;
        serde_json::from_slice(bytes).map_err(|_| DuplicateJsonMemberError)
      }`;
    const decoder = unique(module, decode);
    const reader = unique(path, "use crate::reject_duplicate_json_members::decode_unique_json;");
    const adapter = unique(path, `pub fn decrypt_compact_jwe_json<T: DeserializeOwned>(
      compact_jwe: &str, policy: &CompactJwePolicy<'_>, key_resolver: &dyn JweContentEncryptionKeyResolver,
    ) -> Result<T, JweError> {
      let plaintext = crate::operation_contract::jwe::decrypt_jwe(compact_jwe, policy, key_resolver)?;
      decode_unique_json(&plaintext).map_err(|_| JweError::InvalidPayloadJson)
    }`);
    if (decoder !== undefined && reader !== undefined && adapter !== undefined) {
      allow(path, adapter);
      allow(module, decoder + lex(decode).findIndex(token => token.value === "serde_json"));
    }
    return;
  }
  const serializer = "use serde::Serialize;";
  const adapter = `pub fn encrypt_compact_jwe_json<T: Serialize, R: SecureRandom + ?Sized>(
    payload: &T, enc: JweContentEncryptionAlgorithm, key_encryptor: &mut dyn JweContentEncryptionKeyEncryptor,
    rng: &mut R,
  ) -> Result<String, JweError> {
    let plaintext = crate::serialize_bounded::encode(
      payload, MAX_DECOMPRESSED_JWE_BYTES, JweError::InputTooLarge, JweError::InvalidPayloadJson,
    )?;
    crate::reject_duplicate_json_members::reject_duplicate_json_members(&plaintext)
      .map_err(|_| JweError::InvalidPayloadJson)?;
    crate::operation_contract::jwe::encrypt_jwe(
      &CompactJweEncryptRequest::new(&plaintext, enc), key_encryptor, rng,
    )
  }`;
  if (unique(path, serializer) === undefined || unique(path, adapter) === undefined) return;
  for (const pattern of [serializer, adapter]) {
    const start = unique(path, pattern);
    for (const [offset, { value }] of lex(pattern).entries()) {
      if (value === "pub" || value === "Serialize") allow(path, start + offset);
    }
  }
}

function bindJweCapabilities(source, unique, allow, lex) {
  // Capabilities remain process-local. Match annotations only on the
  // corresponding provider request, with its typed handle and operation.
  // Block comments can contain decoy annotation lines. This schema
  // uses line comments exclusively for all binding declarations.
  if (source.includes("/*")) return;
  const lines = source.split("\n");
  function annotationsBefore(item, prefix) {
    const found = new Set();
    const index = lines.indexOf(item);
    if (index < 0 || index !== lines.lastIndexOf(item)) return found;
    for (let i = index - 1; i >= 0 && lines[i].startsWith(prefix); i--) {
      found.add(lines[i].slice(prefix.length));
    }
    return found;
  }
  const keyFile = "jwe/encrypt/key_management.rs";
  const methods = {
    Encryptor: "fn prepare_content_encryption_key(&mut self, request: &CompactJweEncryptRequest<'_>,) " +
      "-> Result<PreparedJweEncryptionKey, JweError>",
    Resolver: "fn resolve_content_encryption_key(&self, header: &CompactJweProtectedHeader, encrypted_key: &[u8],) " +
      "-> Result<Zeroizing<Vec<u8>>, JweError>",
  };
  for (const role of ["Encryptor", "Resolver"]) {
    const encrypt = role === "Encryptor";
    const verb = encrypt ? "encrypt" : "decrypt";
    const request = "JoseJwe" + (encrypt ? "Encrypt" : "Decrypt") + "WithProviderRequest";
    const start = source.indexOf("\nmessage " + request + " {\n");
    const end = source.indexOf("\n}", start);
    if (start < 0 || end < 0) continue;
    const fields = source.slice(start, end).split("\n").slice(2)
      .filter(line => line.trim() && !line.trim().startsWith("//")).map(line => line.trim());
    const expected = encrypt
      ? ["JoseJweEncryptRequest parameters = 1;", "optional uint64 provider_handle = 2;"]
      : ["string compact = 1;", "JoseJwePolicy policy = 2;", "optional uint64 provider_handle = 3;"];
    if (fields.length !== expected.length || fields.some((field, i) => field !== expected[i])) continue;
    const capabilities = annotationsBefore("message " + request + " {", "// Rust capability: ");
    const adapterFile = "jwe/" + verb + ".rs";
    const file = encrypt ? keyFile : adapterFile;
    const trait = "JweContentEncryptionKey" + role;
    const traitPath = "crates/jose/src/" + file;
    const signature = methods[role];
    const definition = unique(traitPath, "pub trait " + trait + " { " + signature + "; }");
    if (definition === undefined || !capabilities.has(file + "#" + trait)) continue;
    allow(traitPath, definition);
    allow(traitPath, definition + 1);

    // The public byte adapter must forward every argument, in order,
    // to the same execution signature as the protobuf implementation.
    const name = verb + "_compact_jwe_bytes";
    const operation = verb + "_jwe";
    const params = encrypt
      ? "<R: SecureRandom + ?Sized>(request: &CompactJweEncryptRequest<'_>, key_encryptor: &mut dyn " +
        trait + ", rng: &mut R,) -> Result<String, JweError>"
      : "(compact_jwe: &str, policy: &CompactJwePolicy<'_>, key_resolver: &dyn " + trait +
        ",) -> Result<Zeroizing<Vec<u8>>, JweError>";
    const args = encrypt ? "(request, key_encryptor, rng)" : "(compact_jwe, policy, key_resolver)";
    const entry = "pub(crate) fn " + operation + params + " { " + name + "_core" + args + " }";
    const adapter = "pub fn " + name + params + " { crate::operation_contract::jwe::" + operation + args + " }";
    const path = "crates/jose/src/" + adapterFile;
    const index = unique(path, adapter);
    const route = "    " + request + " jwe_" + verb + "_with_provider = " + (encrypt ? "3011" : "3012") + ";";
    const adapters = annotationsBefore(route, "    // Rust adapter: ");
    if (index !== undefined && adapters.has(adapterFile + "#" + name) &&
        unique("crates/jose/src/operation_contract/jwe/execute.rs", entry) !== undefined) {
      allow(path, index);
      if (adapters.has(adapterFile + "#" + verb + "_compact_jwe_json")) {
        bindJwePayload(path, encrypt, unique, allow, lex);
      }
    }

    const prepared = encrypt && capabilities.has(keyFile + "#PreparedJweEncryptionKey") &&
      preparedKeyOwner(traitPath, unique, lex, allow);
    for (const curve of ["Direct", "P256", "P384", "P521"]) {
      const direct = curve === "Direct";
      const module = direct ? file : keyFile;
      const keyPath = "crates/jose/src/" + module;
      const provider = curve + (direct ? "" : "EcdhEs") + "JweKey" + role;
      if (!capabilities.has(module + "#" + provider)) continue;
      const guard = direct || curve === "P256" ? "" : '#[cfg(feature = "native")] ';
      const field = direct ? "key" : encrypt ? "recipient_public_key_sec1" : "recipient_private_key";
      const wrapper = guard + "pub struct " + provider + "<'a> { " + field + ": &'a [u8], }";
      const constructor = guard + "impl<'a> " + provider + "<'a> { #[must_use] pub const fn new(" +
        field + ": &'a [u8]) -> Self { Self { " + field + (direct ? "" : ",") + " } } }";
      const prefix = curve.toLowerCase();
      const backend = "reallyme_crypto::" + prefix + "::";
      const agree = backend + "derive_" + prefix + "_shared_secret";
      let body;
      if (direct) {
        if (encrypt && !prepared) continue;
        body = encrypt
          ? "validate_content_encryption_key_length(request.enc(), self.key.len())?; " +
            "PreparedJweEncryptionKey::new(JweKeyManagementAlgorithm::Direct, Zeroizing::new(self.key.to_vec()), Vec::new(), None,)"
          : "validate_resolver_key_management(JweKeyManagementAlgorithm::Direct, header.alg, encrypted_key.len(),)?; " +
            "validate_content_encryption_key_length(header.enc, self.key.len())?; Ok(Zeroizing::new(self.key.to_vec()))";
      } else {
        body = encrypt
          ? "prepare_ecdh_es_cek(request, self." + field + ", " + backend + "generate_" + prefix + "_keypair(), " +
            agree + ", " + prefix + "_epk_from_sec1_public_key,)"
          : "resolve_ecdh_es_cek(header, encrypted_key, self." + field + ", " + prefix + "_public_key_from_jwk, " + agree + ",)";
      }
      const implementation = guard + "impl " + trait + " for " + provider + "<'_> { " + signature + " { " + body + " } }";
      const declarations = [wrapper, constructor, implementation];
      const indices = declarations.map(declaration => unique(keyPath, declaration));
      if (indices.some(index => index === undefined)) continue;
      for (const i of [0, 1]) {
        for (const [offset, token] of lex(declarations[i]).entries()) {
          if (["pub", "struct"].includes(token.value)) allow(keyPath, indices[i] + offset);
        }
      }
    }
  }
}

// The schema declares each adapter beside its operation. A regenerated
// signature proof is valid only in that module, for that one free function.
function bindAdapterProofs(source, generated, readText, unique, allow, lex, reject) {
  const adapters = new Set();
  for (const [, file, name] of source.matchAll(/^ *\/\/ Rust adapter: ((?:jw[ekst]|wire)(?:\/[a-z][a-z_0-9]*)*)\.rs#([a-z]\w*)$/gmu)) {
    const key = "crates/jose/src/" + file + ".rs#" + name;
    if (adapters.has(key)) return reject("duplicate JOSE adapter binding");
    adapters.add(key);
  }
  for (const output of generated) {
    if (!output.endsWith(".adapters.rs")) continue;
    const path = output.slice(0, -".adapters.rs".length) + ".rs";
    const text = readText(output);
    const tokens = lex(text);
    const checks = indexFunctionChecks(tokens);
    const types = new Map();
    const malformed = () => reject("invalid JOSE adapter signature proof");
    if (source.includes("/*") || checks.length === 0 || checks.length > 64 ||
        unique(path, 'include!("' + posix.basename(output) + '");') === undefined) return malformed();
    // Permit only private function pointer declarations and assignments.
    // Reusing a projection as an implementation file must fail closed.
    let cursor = 0;
    for (const { module, name, type, guard } of checks) {
      if (module !== "self" || guard !== null || types.has(name) || !adapters.has(path + "#" + name)) return malformed();
      const alias = tokens[cursor + 1]?.value;
      if (tokens[cursor]?.value !== "type" || !/^[A-Z]\w*$/u.test(alias ?? "")) return malformed();
      const proof = lex("const _: " + alias + " = self::" + name + ";");
      let arrays = 0;
      while (cursor < tokens.length) {
        const token = tokens[cursor++].value;
        if (token === "[") arrays++;
        if (token === "]") arrays--;
        if (token === ";" && arrays === 0) break;
      }
      if (!proof.every(({ value }, offset) => tokens[cursor + offset]?.value === value)) return malformed();
      cursor += proof.length;
      types.set(name, { type, guard });
    }
    if (cursor !== tokens.length) return malformed();
    const matches = new Set();
    bindFunctions(lex(readText(path)), types, matches);
    if (matches.size !== types.size * 2) return malformed();
    for (const index of matches) allow(path, index);
  }
}

// Public parameter order need not follow storage order. Require an exact
// name and type match, then consume each field once by shorthand. Only
// an omitted optional request field can be initialized to None.
function viewConstructor(tokens, start, fields, optionalRequest, lex) {
  let cursor = start;
  const consume = pattern => {
    const parts = lex(pattern);
    if (!parts.every((part, j) => tokens[cursor + j]?.value === part.value &&
        tokens[cursor + j]?.literal === undefined)) return false;
    cursor += parts.length;
    return true;
  };
  if (!consume("#[must_use] pub const fn new(")) return false;
  const supplied = new Set();
  while (tokens[cursor]?.value !== ")") {
    const key = tokens[cursor]?.value;
    if (!fields.has(key) || supplied.has(key) || !consume(key + ": " + fields.get(key))) return false;
    supplied.add(key);
    if (!consume(",")) break;
  }
  if (!consume(") -> Self { Self {")) return false;
  const remaining = new Map(fields);
  while (remaining.size) {
    const key = tokens[cursor]?.value;
    if (!remaining.has(key)) return false;
    if (supplied.has(key)) {
      if (!consume(key)) return false;
    } else if (!optionalRequest || !/^Option<.+>$/u.test(remaining.get(key)) || !consume(key + ": None")) {
      return false;
    }
    remaining.delete(key);
    if (!consume(",") && remaining.size) return false;
  }
  return consume("} }");
}

// A verified native view owns its field types. Recognize mechanical accessors
// only in the module that includes that exact generated struct. Any conversion,
// default policy, mutation of a second field, or new public name stays visible.
function bindViewAccessors(source, generated, readText, unique, allow, lex) {
  if (source.includes("/*")) return;
  const protectedHeader = /^\/\/ Rust view: jwe\/validate_header\.rs#CompactJweProtectedHeader\nmessage JoseJweProtectedHeader \{([^{}]*)\}/mu.exec(source)?.[1] ?? "";
  const views = source.matchAll(/^\/\/ Rust view: (jw[ekst](?:\/\w+)+)\.rs#(\w+)$/gmu);
  let count = 0;
  const sources = new Map();
  for (const [, file, name] of views) {
    if (++count > 128) return;
    const base = "crates/jose/src/" + file;
    const output = base + "." + name + ".rs";
    const path = base + ".rs";
    if (!generated.has(output) || unique(path, 'include!("' + posix.basename(output) + '");') === undefined) continue;
    const text = readText(output);
    bindViewImports(path, text, unique, allow, lex);
    // Restrict the grammar to a single named-field struct. Do not infer
    // layout from conditional fields, macro expansion or type aliases.
    const layout = text.split("\n").filter(line => line && !line.startsWith("//") && !line.startsWith("    /// ") &&
      !/^#\[derive\([A-Za-z, ]+\)\]$/u.test(line)).join("\n");
    const declaration = /^pub struct (\w+)(<'a>)? \{\n([^{}]+)\}((?:\n(?:type [A-Z]\w* =\s+fn\(|const _: (?:fn\(|[A-Z]\w* = ))[^;{}]*;)*)$/u.exec(layout);
    if (declaration?.[1] !== name) continue;
    const fields = new Map();
    for (const line of declaration[3].trimEnd().split("\n")) {
      const field = /^    (?:pub(?:\(super\))? )?([a-z_]\w*): ([\w&' <>[\]]+),$/u.exec(line);
      if (!field || fields.has(field[1]) || fields.size >= 64) {
        fields.clear();
        break;
      }
      fields.set(field[1], field[2]);
    }
    if (fields.size === 0) continue;
    if (file === "jwe/validate_header" && name === "CompactJweProtectedHeader" &&
        fields.get("epk") === "Option<JsonValue>" &&
        protectedHeader.includes("\n  // Rust field: jwe/validate_header.rs#CompactJweProtectedHeader.epk = epk_json\n") &&
        /^  optional bytes epk_json = 7;$/mu.test(protectedHeader)) {
      bindEphemeralKeyTypes(readText, unique, allow, lex);
    }
    const lifetime = declaration[2] ?? "";
    if (!sources.has(path)) sources.set(path, lex(readText(path)));
    const tokens = sources.get(path);
    bindClaimBorrows(path, tokens, unique, allow, lex);
    const header = "impl" + lifetime + " " + name + lifetime + " {";
    const start = unique(path, header);
    if (start === undefined) continue;
    const expected = new Map();
    const add = (key, method) => expected.set(key, lex("#[must_use] pub const fn " + method));
    const optionalRequest = file === "jwe/encrypt" && name === "CompactJweEncryptRequest";
    if (name === "CompactJwePolicy" && file === "jwe/validate_header" && fields.size === 9 &&
        fields.get("allowed_compression_algorithms") === "&'a [JweCompressionAlgorithm]") {
      add("new", `new(allowed_key_management_algorithms: &'a [JweKeyManagementAlgorithm],
        allowed_content_encryption_algorithms: &'a [JweContentEncryptionAlgorithm],) -> Self {
        Self { allowed_key_management_algorithms, allowed_content_encryption_algorithms,
          allowed_compression_algorithms: &[], require_kid: false, expected_kid: None, expected_typ: None,
          expected_cty: None, expected_apu: None, expected_apv: None, }
      }`);
      add("with_allowed_compression_algorithms", `with_allowed_compression_algorithms(mut self,
        algorithms: &'a [JweCompressionAlgorithm],) -> Self { self.allowed_compression_algorithms = algorithms; self }`);
    }
    if (name === "JwtClaimsValidationPolicy" && file === "jwt/validate_registered_claims" &&
        fields.get("expected_audience") === "&'a str" && fields.get("temporal_policy") === "JwtTemporalValidationPolicy") {
      add("strict", `strict(expected_audience: &'a str) -> Self {
        Self::new(JwtTemporalValidationPolicy::strict(), expected_audience, None, None,)
      }`);
    }
    for (const [key, type] of fields) {
      if (type === "Option<String>") {
        expected.set(key, lex("#[must_use] pub fn " + key + "(&self) -> Option<&str> { self." + key + ".as_deref() }"));
      } else if (type === "Zeroizing<Vec<u8>>") {
        expected.set(key, lex("#[must_use] pub fn " + key + "(&self) -> &[u8] { self." + key + ".as_slice() }"));
      } else {
        add(key, key + "(&self) -> " + type + " { self." + key + " }");
      }
      const optional = /^Option<(.+)>$/u.exec(type);
      if (optional) add("with_" + key, "with_" + key + "(mut self, " + key + ": " + optional[1] +
        ") -> Self { self." + key + " = Some(" + key + "); self }");
      if (type === "bool" && key.startsWith("require_")) {
        add(key + "!", key + "(mut self) -> Self { self." + key + " = true; self }");
      }
    }
    // A projection is included beside its implementation. Only proofs for
    // that exact owner apply here. Field accessors still require the exact
    // assignment or borrow above, even when their signatures coincide.
    if (declaration[4] && !lifetime) {
      const methods = new Map();
      for (const { owner, name: method, type, guard } of indexFunctionChecks(lex(text))) {
        if (owner !== name || method === "new" || expected.has(method) || guard !== null) continue;
        const key = owner + "::" + method;
        methods.set(key, methods.has(key) ? undefined : { type, guard });
      }
      const matches = new Set();
      bindFunctions(tokens, undefined, matches, methods);
      for (const index of matches) allow(path, index);
    }
    const first = start + lex(header).length;
    let depth = 1;
    for (let i = first; i < tokens.length && depth > 0; i++) {
      const value = tokens[i].value;
      if (depth === 1 && value === "#" && (i === first || tokens[i - 1].value === "}")) {
        const key = tokens[i + (tokens[i + 5]?.value === "const" ? 7 : 6)]?.value;
        if (key === "new" && viewConstructor(tokens, i, fields, optionalRequest, lex)) allow(path, i + 4);
        for (const pattern of [expected.get(key), expected.get(key + "!")]) {
          if (pattern?.every((part, j) => part.value === tokens[i + j]?.value && tokens[i + j].literal === undefined)) {
            allow(path, i + 4);
          }
        }
      }
      if (["(", "[", "{"].includes(value)) depth++;
      if ([")", "]", "}"].includes(value)) depth--;
    }
  }
}

// Generated native views may need Serde derives in the including module.
// Approve only the import tokens. Handwritten derives, codecs and aliases
// remain subject to the normal source checks.
function bindViewImports(path, output, unique, allow, lex) {
  if (!/^#\[derive\([^\n)]*\bSerialize, Deserialize\)\]$/mu.test(output)) return;
  const declaration = "use serde::{Deserialize, Serialize};";
  const index = unique(path, declaration);
  if (index === undefined) return;
  for (const [offset, token] of lex(declaration).entries()) {
    if (["Deserialize", "Serialize"].includes(token.value)) allow(path, index + offset);
  }
}

// Claim validation borrows parsed values. A type reference or an array
// match arm constructs no JSON. Owned returns, mutable references and
// constructors still require independent evidence.
function bindClaimBorrows(path, tokens, unique, allow, lex) {
  const registered = path === "crates/jose/src/jwt/validate_registered_claims.rs";
  if (!registered && path !== "crates/jose/src/jwt/validate_temporal_claims.rs") return;
  const imports = registered ? "use serde_json::{Map as JsonMap, Value as JsonValue};" : "use serde_json::Value as JsonValue;";
  const index = unique(path, imports);
  if (index === undefined) return;
  for (const [offset, token] of lex(imports).entries()) {
    if (["serde_json", "JsonValue"].includes(token.value)) allow(path, index + offset);
  }
  const patterns = [": &JsonValue,", ": &JsonValue)"];
  if (registered) patterns.push(": &JsonMap<String, JsonValue>,", "Result<&JsonMap<String, JsonValue>, JwtError>",
    "match value { JsonValue::Array(entries) => entries.as_slice(), _ => core::slice::from_ref(value), }");
  bindJsonReferences(path, tokens, patterns, allow, lex);
}

// The protected header carries an optional JSON key. Passing that value
// between key providers and the header does not authorize a JSON codec.
function bindEphemeralKeyTypes(readText, unique, allow, lex) {
  for (const [file, imports, patterns] of [
    ["validate_header", "use crate::JsonValue;", []],
    ["encrypt", "use crate::{JsonValue, SecureRandom, Zeroizing};", []],
    ["encrypt/ec_keys", "use crate::JsonValue;", [": &JsonValue,", ": &JsonValue)", "-> Result<JsonValue, JweError>"]],
    ["encrypt/key_management", "use crate::{JsonValue, Zeroizing};", [
      "FnOnce(&[u8]) -> Result<JsonValue, JweError>", "FnOnce(&JsonValue) -> Result<Vec<u8>, JweError>",
      "epk: Option<JsonValue>,", ".and_then(JsonValue::as_str)",
    ]],
    ["validate_ephemeral_key", "use crate::JsonValue;", [
      "TryFrom<&'a JsonValue> for PublicEphemeralJwk<'a>", "jwk: &'a JsonValue)", ".and_then(JsonValue::as_str)",
    ]],
  ]) {
    const path = "crates/jose/src/jwe/" + file + ".rs";
    const index = unique(path, imports);
    if (index === undefined) continue;
    allow(path, index + lex(imports).findIndex(token => token.value === "JsonValue"));
    if (patterns.length) bindJsonReferences(path, lex(readText(path)), patterns, allow, lex);
  }
}

export { bindAdapterProofs, bindViewAccessors, bindJweCapabilities };
