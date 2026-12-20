// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { native } from "./cose-projections.mjs";
import { bindFunctions, indexFunctionChecks } from "./protobuf-rust.mjs";

const proto = "reallyme_cose_proto::generated::proto::reallyme::cose::v1::";
const crateRoot = "crates/cose/src/";

// Aliases introduce public spellings. Require a schema declaration, a simple
// re-export or type alias, and a compiler identity check at the exported path.
function bindAliases(source, unique, matches, bindings, lex) {
  if (source.includes("/*") || unique(crateRoot + "lib.rs", "mod generated_contract;") === undefined ||
      unique(native + "mod.rs", "mod alias_checks;") === undefined) return false;
  const allow = (path, index) => {
    if (!bindings.has(path)) bindings.set(path, new Set());
    bindings.get(path).add(index);
  };
  const targets = new Map();
  for (const [, name] of source.matchAll(/^\/\/ Rust (?:closed enum|closed value|byte limits): (\w+)$/gmu)) {
    targets.set("native." + name, "super::" + name);
  }
  for (const [, name] of source.matchAll(/^(?:message|enum) (\w+) \{/gmu)) targets.set("proto." + name, proto + name);
  if (/^message CoseType \{\n  oneof value \{/mu.test(source)) targets.set("proto.CoseType.value", proto + "cose_type::Value");
  if (bindReasonOwner(source, unique, allow, lex)) targets.set("native.CoseError", "crate::error::CoseError");
  const seen = new Set();
  let code = "";
  for (const line of source.split("\n")) {
    if (!line.startsWith("// Rust alias:")) continue;
    const binding = /^\/\/ Rust alias: ((?:containers|iso18013|key|mac0|policy|sign1)\/[a-z_0-9]+|wire)\.rs#([A-Z]\w*) => ([\w.]+)$/u.exec(line);
    if (!binding || seen.size >= 128) return false;
    const [, file, alias, kind] = binding;
    const target = targets.get(kind);
    const module = file === "policy/typ" ? "policy::typ" : file.split("/")[0];
    const publicName = "crate::" + module + "::" + alias;
    if (!target || seen.has(publicName)) return false;
    seen.add(publicName);
    const path = crateRoot + file + ".rs";
    const type = target.split("::").at(-1);
    const origins = target.startsWith("super::") ? ["crate::generated_contract::" + type, "crate::containers::" + type,
      "crate::algorithm::" + type, type] : [target];
    if (kind === "native.CoseError") origins.push("crate::CoseError", "CoseError");
    if (kind === "proto.CoseErrorReason") origins.push("crate::error::CoseErrorReason");
    const hits = origins.flatMap(origin => [
      unique(path, "pub use " + origin + " as " + alias + ";"),
      unique(path, "pub type " + alias + " = " + origin + ";"),
    ]).filter(index => index !== undefined);
    if (hits.length !== 1) return false;
    allow(path, hits[0]);
    const feature = module === "wire" ? "wire" : ["policy::typ", "key"].includes(module) ? undefined : "cose-crypto";
    if (feature) code += '#[cfg(feature = "' + feature + '")] ';
    code += "const _: fn(" + publicName + ") -> " + target + " = core::convert::identity;\n";
  }
  if (!code || !matches(native + "alias_checks.rs", code)) return false;
  if (seen.has("crate::wire::CoseErrorProto") && /^message CoseError \{\n  oneof error \{/mu.test(source)) {
    const path = crateRoot + "wire.rs";
    const index = unique(path, "pub use " + proto + "__buffa::oneof::cose_error as cose_error_proto;");
    if (index !== undefined) allow(path, index);
  }
  return true;
}

// The native failure is a private-field view of one generated reason, not
// the wire error envelope. No second reason enum or diagnostic payload fits.
function bindReasonOwner(source, unique, allow, lex) {
  const path = crateRoot + "error.rs";
  if (!source.includes("\n// Rust view: error.rs#CoseError\nenum CoseErrorReason {") ||
      !source.includes("\n// Rust value methods: error.rs#CoseError => CoseErrorReason: reason\n") ||
      unique(path, "pub use " + proto + "CoseErrorReason;") === undefined ||
      unique(path, "use thiserror::Error;") === undefined) return false;
  const owner = '#[non_exhaustive] #[derive(Clone, Copy, Debug, Error, PartialEq, Eq)] ' +
    '#[error("COSE failure: {reason:?}")] pub struct CoseError { reason: CoseErrorReason, }';
  const view = "impl CoseError { #[must_use] pub const fn reason(self) -> CoseErrorReason { self.reason } " +
    "pub(crate) const fn from_reason(reason: CoseErrorReason) -> Self { Self { reason: match reason { " +
    "CoseErrorReason::Unspecified => CoseErrorReason::BackendInternal, other => other, }, } } }";
  for (const pattern of [owner, view]) {
    const start = unique(path, pattern);
    if (start === undefined) return false;
    for (const [offset, token] of lex(pattern).entries()) {
      if (["pub", "struct"].includes(token.value)) allow(path, start + offset);
    }
  }
  return true;
}

// COSE companion files have an authenticated inventory separate from Buf's
// output roots. Only the exact set of schema assignments may enter the shared
// Rust signature checker. In particular an include cannot authorize siblings.
function bindSignatures(source, files, readText, unique, matches, bindings, lex) {
  if (!source.includes("// Rust signatures:")) return true;
  if (source.includes("/*")) return false;
  const values = new Set();
  for (const [, path, owner, message, names] of source.matchAll(/^\/\/ Rust value methods: ([\w/]+\.rs)#(\w+) => (\w+): ([\w, ]+)$/gmu)) {
    if (!new RegExp("^(?:message|enum) " + message + " \\{", "mu").test(source)) return false;
    for (const name of names.split(", ")) values.add(path + "#" + owner + "::" + name);
  }
  const requests = /^message CoseOperationRequest \{([\s\S]*?)^\}/mu.exec(source)?.[1] ?? "";
  const results = /^message CoseOperationResult \{([\s\S]*?)^\}/mu.exec(source)?.[1] ?? "";
  const paired = new Set([...results.matchAll(/^    \w+ (\w+ = \d+;)$/gmu)].map(match => match[1]));
  const operations = new Set();
  for (const [, comments, field] of requests.matchAll(/^((?:    \/\/[^\n]*\n)+)    \w+ (\w+ = \d+;)$/gmu)) {
    if (!paired.has(field)) continue;
    for (const [, entry] of comments.matchAll(/^    \/\/ Rust adapter: ([\w/]+\.rs#\w+)$/gmu)) operations.add(entry);
  }
  let count = 0;
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("// Rust signatures:")) continue;
    const file = /^\/\/ Rust signatures: ([a-z0-9_]+\/[a-z0-9_]+\.rs)$/u.exec(lines[i])?.[1];
    if (!file) return false;
    const path = crateRoot + file;
    const proof = "check_" + file.replace("/", "_");
    if (!files.has(path) || unique(path, 'include!("../generated_contract/' + proof + '");') === undefined) return false;
    const signatures = new Map();
    const aliases = new Map();
    let code = "";
    while (lines[i + 1]?.startsWith("//   ")) {
      const row = /^\/\/   (?:\[(wire|cose-crypto)\] )?(?:([A-Z]\w*)::)?([a-z]\w*)\(([^()]*)\) -> (.+)$/u.exec(lines[++i]);
      if (!row || ++count > 512 || row[0].length > 1024) return false;
      const [, feature, owner, name, inputs, result] = row;
      const target = (owner ?? "self") + "::" + name;
      if (signatures.has(target) || (!operations.has(file + "#" + name) && !values.has(file + "#" + target))) return false;
      const parameters = inputs ? inputs.split(", ") : [];
      const types = [];
      for (const parameter of parameters) {
        if (owner && !types.length && /^(?:mut |&)?self$/u.test(parameter)) {
          types.push((parameter.startsWith("&") ? "&" : "") + owner);
        } else {
          const type = /^(?:mut )?[a-z]\w*: (.+)$/u.exec(parameter)?.[1];
          if (!type) return false;
          types.push(type);
        }
      }
      if ([...types, result].some(type => !/^[\w&' :,<>[\]()]+$/u.test(type.replaceAll("[u8; 32]", "[u8]")))) return false;
      if (feature) code += '#[cfg(feature = "' + feature + '")] ';
      const signature = "fn(" + types.join(", ") + ") -> " + (owner ? result.replace(/\bSelf\b/gu, owner) : result);
      if (!feature && types.length >= 2 && result.startsWith("Result<") && !aliases.has(signature)) {
        const alias = "Check" + (owner ?? "") + name.split("_").map(part => part.charAt(0).toUpperCase() + part.slice(1)).join("");
        aliases.set(signature, alias);
        code += "type " + alias + " = " + signature + ";\n";
      }
      code += "const _: " + (aliases.get(signature) ?? signature) + " = " + target + ";\n";
      signatures.set(target, lex(name + "(" + inputs + ") -> " + result + " {"));
    }
    if (!code || !matches(native + proof, code)) return false;
    const types = new Map();
    const methods = new Map();
    const entries = indexFunctionChecks(lex(readText(native + proof)));
    if (entries.length !== signatures.size) return false;
    for (const entry of entries) {
      if (entry.owner) methods.set(entry.owner + "::" + entry.name, entry);
      else types.set(entry.name, entry);
    }
    const tokens = lex(readText(path));
    const verified = new Set();
    bindFunctions(tokens, types, verified, methods);
    const indices = bindings.get(path) ?? new Set();
    for (const index of verified) {
      if (tokens[index].value !== "fn") continue;
      const name = tokens[index + 1].value;
      // Type equality alone cannot detect permutations of same-typed arguments.
      const candidates = [...signatures].filter(([key]) => key.endsWith("::" + name));
      if (candidates.length !== 1) return false;
      const [key, expected] = candidates[0];
      let cursor = index + 1;
      for (const part of expected) {
        if (part.value === ")" && tokens[cursor]?.value === ",") cursor++;
        if (part.value !== tokens[cursor++]?.value) return false;
      }
      signatures.delete(key);
      indices.add(tokens[index - 1].value === "const" ? index - 2 : index - 1);
    }
    if (signatures.size) return false;
    bindings.set(path, indices);
  }
  return true;
}

// Capability owners have no public storage. Check the specific backing value
// and its cleanup contract, rather than exempting declarations by name.
function bindOwners(source, unique, bindings, lex, readText) {
  if (source.includes("/*")) return;
  const metadata = new Set(source.split("\n"));
  const declared = (kind, file, name) => metadata.has("// Rust " + kind + ": " + file + ".rs#" + name);
  function bind(file, name, declaration, evidence) {
    const path = crateRoot + file + ".rs";
    if (!declared("view", file, name) || evidence.some(item => unique(path, item) === undefined)) return;
    const start = unique(path, declaration);
    if (start === undefined) return;
    const indices = bindings.get(path) ?? new Set();
    for (const [offset, token] of lex(declaration).entries()) {
      if (token.value === "pub" || token.value === "struct") indices.add(start + offset);
    }
    bindings.set(path, indices);
  }
  for (const [file, name, fields, extra] of [
    ["containers/agreement_key", "AgreementKey", "pub(super) received: InspectedPeerKey, pub(super) normalized: Zeroizing<Vec<u8>>,", "use zeroize::{ZeroizeOnDrop, Zeroizing};"],
    ["containers/peer_key", "ValidatedPeerKey", "key: InspectedPeerKey,", "use zeroize::ZeroizeOnDrop;"],
    ["containers/provider", "CryptoVerificationKey", "suite: SignatureSuite, context: Zeroizing<[u8; 32]>, verifier: Iso18013CryptoVerifier,", "use zeroize::{ZeroizeOnDrop, Zeroizing};"],
    ["iso18013/provider", "Iso18013CryptoVerifier", "suite: Iso18013SignatureSuite, public_key: Zeroizing<Vec<u8>>,", "use zeroize::{ZeroizeOnDrop, Zeroizing};"],
    ["key/owned", "CoseKey", "inner: coset::CoseKey,", "use zeroize::{Zeroize, ZeroizeOnDrop};"],
    ["mac0/key", "CoseMacKey", "algorithm: CoseMacAlgorithm, secret: SecretBox<HmacKey>,", "use secrecy::{ExposeSecret, SecretBox};"],
  ]) {
    if (!declared("capability owner", file, name)) continue;
    const evidence = [extra, "impl ZeroizeOnDrop for " + name + " {}"];
    if (name === "CoseKey") evidence.push("impl Drop for CoseKey { fn drop(&mut self) { zeroize_cose_key(&mut self.inner); } }");
    if (name === "CoseMacKey") evidence.push("use reallyme_crypto::hmac::{self, HmacKey};", "use zeroize::{ZeroizeOnDrop, Zeroizing};");
    bind(file, name, (name === "CoseKey" ? "#[must_use] " : "") + "pub struct " + name + " { " + fields + " }", evidence);
  }
  for (const [file, name, port, owner] of [
    ["containers/normalize_agreement_key", "CryptoAgreementKeyProvider", "AgreementKeyProvider", "containers/agreement_key"],
    ["containers/peer_key", "CryptoPeerKeyValidator", "PeerKeyValidator", "containers/peer_key"],
    ["operation_contract/providers", "BuiltinProviders", "OperationProviders", "operation_contract/providers"],
  ]) {
    if (declared("capability owner", file, name) && declared("port", owner, port)) {
      bind(file, name, "pub struct " + name + ";", ["impl " + port + " for " + name + " {"]);
    }
  }
  const policy = "policy/validate";
  const options = "sign1/encode_options";
  if (declared("message owner", policy, "CosePolicy => CoseVerificationPolicy") && /^message CoseVerificationPolicy \{/mu.test(source)) {
    bind(policy, "CosePolicy", "#[must_use] #[derive(Debug, Clone)] pub struct CosePolicy { contract: ContractPolicy, }",
      ["use " + proto + "{ CoseByteLimits as ContractLimits, CoseSignatureAlgorithm as ContractAlgorithm, CoseVerificationPolicy as ContractPolicy, };"]);
    bindPolicyIterators(source, unique, bindings, lex, readText);
  }
  if (declared("message owner", options, "CoseSign1EncodeOptions => CoseSign1Options") && /^message CoseSign1Options \{/mu.test(source) &&
      unique(crateRoot + "api.rs", "pub use " + proto.slice(0, -2) + " as contract;") !== undefined) {
    bind(options, "CoseSign1EncodeOptions",
      "#[must_use] #[derive(Clone, Debug, Eq, PartialEq)] pub struct CoseSign1EncodeOptions { contract: crate::api::contract::CoseSign1Options, }", []);
  }
  const cert = "containers/read_headers";
  if (declared("borrowed view", cert, "CertificateHeaders") && declared("value methods", cert,
    "CertificateHeaders => CoseProviderCertificateRequest: certificates, placement, sha256_thumbprint") &&
    /^message CoseProviderCertificateRequest \{/mu.test(source)) {
    bind(cert, "CertificateHeaders", "pub struct CertificateHeaders<'a> { certificates: [&'a [u8]; MAX_COSE_X5CHAIN_CERTIFICATES], " +
      "count: usize, placement: Option<X5ChainHeaderPlacement>, thumbprint: Option<&'a [u8; 32]>, } " +
      "impl CertificateHeaders<'_> { pub fn certificates(&self) -> impl ExactSizeIterator<Item = &[u8]> { self.certificates.iter().take(self.count).copied() } " +
      "#[must_use] pub const fn placement(&self) -> Option<X5ChainHeaderPlacement> { self.placement } " +
      "#[must_use] pub const fn sha256_thumbprint(&self) -> Option<&[u8; 32]> { self.thumbprint } }", []);
  }
}

// Opaque iterators cannot be represented by a function pointer. Require the
// exact projection or fallible fold through the checked single-item builder.
function bindPolicyIterators(source, unique, bindings, lex, readText) {
  const path = crateRoot + "policy/validate.rs";
  const indices = bindings.get(path);
  if (!indices) return;
  const start = unique(path, "impl CosePolicy {");
  if (start === undefined) return;
  const declared = new Set(/^\/\/ Rust value methods: policy\/validate\.rs#CosePolicy => CoseVerificationPolicy: (.+)$/mu.exec(source)?.[1].split(", "));
  const patterns = new Map();
  patterns.set("allowed_cose_algorithms", "pub fn allowed_cose_algorithms(&self) -> impl Iterator<Item = CoseSignatureAlgorithm> + '_ " +
    "{ exact_signature_registrations(&self.contract.allowed_algorithms) }");
  for (const [suffix, item] of [["algorithms", "Algorithm"], ["cose_algorithms", "CoseSignatureAlgorithm"]]) {
    patterns.set("with_allowed_" + suffix, "pub fn with_allowed_" + suffix + "(mut self, values: impl IntoIterator<Item = " + item + ">,) " +
      "-> Result<Self, CoseError> { self.contract.allowed_algorithms.clear(); self.contract.allow_any_algorithm = false; " +
      "values.into_iter().try_fold(self, Self::allow_" + suffix.slice(0, -1) + ") }");
  }
  const tokens = lex(readText(path));
  let depth = 1;
  for (let i = start + 3; i < tokens.length && depth; i++) {
    if (depth === 1 && tokens[i].value === "pub" && ["{", "}"].includes(tokens[i - 1].value)) {
      const name = tokens[i + 2]?.value;
      if (declared.has(name) && patterns.has(name) && lex(patterns.get(name)).every((part, j) =>
        part.value === tokens[i + j]?.value && tokens[i + j].literal === undefined)) indices.add(i);
    }
    if (["{", "(", "["].includes(tokens[i].value)) depth++;
    if (["}", ")", "]"].includes(tokens[i].value)) depth--;
  }
}

export { bindAliases, bindSignatures, bindOwners, crateRoot };
