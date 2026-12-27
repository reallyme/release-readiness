// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { envelope, native } from "./cose-projections.mjs";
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

// These approvals belong to release-readiness. Updating a consumer's Rust
// assertion and its function together must still require an independent review.
// Each digest covers one file's typed assignments, named signatures and wire
// bindings. Function bodies and formatting are intentionally outside the review.
const reviewedSignatures = new Map([
  ["algorithm/signature.rs", "fd5981427173fc6afaf5c8cdd5030aab499546b2da14d9d858e6c95f84d24621"],
  ["containers/agreement_key.rs", "2d1096b6d5748a8a363ee320069dc3a30344311f13cb42fc63dc8f9cc263915f"],
  ["containers/construct_agreement_key.rs", "cc4fe45e6e4e799a02507bac62de357e8e227ce7061fd927d392e03659864654"],
  ["containers/inspect_key.rs", "b2e441988ac801b99d74d88ee836bf3f909936d6e5e6d38d2df42c25c95e9aef"],
  ["containers/peer_curve.rs", "ad63f147172e8b59d7a6c186c4ff1ca15c24bf0c7243688eefc137a539d29f7e"],
  ["containers/peer_key.rs", "eeae82726a265cc6e2d6edca444b2aa19aaae4c1dfe6c1d1f58865d39014f694"],
  ["containers/preflight.rs", "e1d93b52d9b315003525e7fdbfd2a163087af1baf6b818db18a7b86b3bd5ffd5"],
  ["containers/provider.rs", "a2c4256b5f40ccbe3f14e45a9cfc106abf50e1862ef9710be3605e620cf3361d"],
  ["containers/sign.rs", "319e305baa666dd65714032f7717578b10c251f71f7eb8aa93b813f892b262d8"],
  ["containers/signature.rs", "37b13f0845551b2b2346bd0a4324ac070b26cfdf9b0f31f8b00e71221da36698"],
  ["containers/suite.rs", "6f2674839f2cbb17ff801d9e33ad7261bc21945447bb180367425d9a189fbc6b"],
  ["containers/verify.rs", "faf15562399383a1091c45d1a8c954e836befc5db1423e1f0dd8ac91f0de8de1"],
  ["encrypt/create.rs", "7ae1453983621cdb33ea42463e09339927a4195c60dea038343e663aac985851"],
  ["encrypt/decrypt.rs", "c6beccf2840077261b067a875c52f02ebf6783b7fed8cb883038b4c96895278a"],
  ["iso18013/curve.rs", "3ae852306a23017b8e0fa4f4f0a56f77ec33d7c787b71a1b644b3267a13edac5"],
  ["iso18013/provider.rs", "3b1551cad23e1aad6220fe96d4f7b1e7573ab24313b5c1178ba158b407af73f1"],
  ["iso18013/verify.rs", "71951b4c93bbf4a3c08a0443a460d16c4fe37323fc4486945b6f55e4f22a8975"],
  ["key/derive_kid.rs", "64d41df7dbcf0439bc32d39d3f01979484a47660f060c4c4d92e9aff51845f7e"],
  ["key/facade.rs", "54cfc1ef0fc055f5ebfab5719f94c6e20129d3deff83b5ef57275b083e3269d6"],
  ["key/parse.rs", "2c02499ab149bcaa5cd012f320887cf736fef5b3ef8f0ab590c8f4587fddb86f"],
  ["key/profile.rs", "ac0521d942084e7186d041cf7c4e42bd917c47581d04e2c375711881cd1a90a0"],
  ["mac0/algorithm.rs", "50d63a01543877bbf902b69f0f5b8d4f7b7322db53408a4485a6f0b414d9a6e5"],
  ["mac0/key.rs", "97bb5978f1db107238b27ed67b3ac12670da0344faa8e03665530c3e4c989104"],
  ["mac0/verify.rs", "9870005f7113f5d7e6cc6672e2ecfd7fd99e64669857f7057d096bb381e82c3c"],
  ["multikey/convert.rs", "b17d61c4d8f610991fa343693d66a07d0d5e053c4a86d0d0bbc11911b65d61bf"],
  ["policy/validate.rs", "ecd46eb26f21235a97b8a0aee8a0ad5d141a3eac78ea0980f4962586ff98643d"],
  ["sign1/build_sign1_signature_structure.rs", "066c712d1acb96d6bbd4d92bd58d537e2fef86a518d145fe25aaef505605eac7"],
  ["sign1/encode_options.rs", "8b2ecf6cba8f60a11f038a9ef4da3b9f3901da0d6af1e5f4f86212dc15dab1d8"],
]);

function reviewDigest(key, evidence) {
  return createHash("sha256").update(JSON.stringify([key, evidence])).digest("hex");
}

function reviewedTokens(tokens) {
  return tokens.map(token => token.literal === undefined ? token.value : [token.value, token.literal]);
}

// Follow each adapter only to the immediately associated operation. Index the
// reply envelope once so a large schema cannot trigger a scan per annotation.
function operationOrigins(source, origins) {
  const requests = envelope(source, "CoseOperationRequest", "operation");
  const results = envelope(source, "CoseOperationResult", "result");
  const replies = new Map();
  for (const [, type, field] of results.matchAll(/^    (\w+) (\w+ = \d+;)$/gmu)) {
    replies.set(field, replies.has(field) ? undefined : type);
  }
  const pending = [];
  for (const line of requests.split("\n")) {
    if (line.startsWith("    //")) {
      const adapter = /^    \/\/ Rust adapter: ([\w/]+\.rs)#(\w+)$/u.exec(line);
      if (adapter && reviewedSignatures.has(adapter[1])) pending.push(adapter[1] + "#" + adapter[2]);
      if (pending.length > 128) return false;
      continue;
    }
    if (!pending.length) continue;
    const row = /^    (\w+) (\w+ = \d+;)$/u.exec(line);
    if (!row || !replies.get(row[2])) return false;
    for (const id of pending) {
      if (origins.has(id) || origins.size >= 512) return false;
      origins.set(id, [row[1], row[2], replies.get(row[2])]);
    }
    pending.length = 0;
  }
  return pending.length === 0;
}

function functionOrigins(source) {
  const origins = new Map();
  const declared = new Set([...source.matchAll(/^(?:message|enum) (\w+) \{/gmu)].map(match => match[1]));
  for (const [, file, owner, message, names] of source.matchAll(/^\/\/ Rust value methods: ([\w/]+\.rs)#(\w+) => (\w+): ([\w, ]+)$/gmu)) {
    if (!declared.has(message) || names.length > 2048) return undefined;
    for (const name of names.split(", ")) {
      const id = file + "#" + owner + "::" + name;
      if (origins.has(id) || origins.size >= 512) return undefined;
      origins.set(id, message);
    }
  }
  return operationOrigins(source, origins) ? origins : undefined;
}

// The iterator builders use generic callbacks. Their complete bodies have a
// separate check below and cannot be authorized by a concrete function pointer.
const iteratorBuilders = new Set([
  "policy/validate.rs#CosePolicy::with_allowed_algorithms",
  "policy/validate.rs#CosePolicy::with_allowed_cose_algorithms",
]);

function signatureEvidence(file, tokens, origins) {
  const entries = indexFunctionChecks(tokens).filter(({ owner, name }) =>
    !iteratorBuilders.has(file + "#" + owner + "::" + name));
  if (entries.length > 128) return undefined;
  const methods = new Map();
  const functions = new Map();
  const byName = new Map();
  for (const entry of entries) {
    const { name, owner } = entry;
    if (byName.has(name) || (!owner && entry.module !== "self")) return undefined;
    const target = owner ? owner + "::" + name : name;
    const origin = origins.get(file + "#" + target) ?? origins.get(file + "#" + name);
    if (!origin) return undefined;
    byName.set(name, [target, entry.type, entry.guard, origin]);
    (owner ? methods : functions).set(target, entry);
  }
  const verified = new Set();
  bindFunctions(tokens, functions, verified, methods);
  if (verified.size !== entries.length * 2) return undefined;
  const indices = new Set();
  const evidence = [];
  for (const index of verified) {
    if (tokens[index].value !== "pub") continue;
    const name = tokens[index + 1].value === "const" ? index + 3 : index + 2;
    let end = name;
    while (end < tokens.length && tokens[end].value !== "{") end++;
    // A function pointer alone cannot detect reordered same-typed parameters.
    evidence.push([byName.get(tokens[name].value), reviewedTokens(tokens.slice(index, end))]);
    indices.add(index);
  }
  return { indices, digest: reviewDigest(file, evidence) };
}

function bindSignatures(source, files, readText, bindings, lex) {
  if (source.includes("/*")) return false;
  const origins = functionOrigins(source);
  if (!origins) return false;
  const required = new Set();
  for (const id of origins.keys()) {
    if (!iteratorBuilders.has(id)) required.add(id.split("#")[0]);
  }
  for (const [file, approved] of reviewedSignatures) {
    const path = crateRoot + file;
    if (!required.has(file)) continue;
    if (!files.has(path)) return false;
    const text = readText(path);
    if (Buffer.byteLength(text) > 8 * 1024 * 1024) return false;
    const result = signatureEvidence(file, lex(text), origins);
    if (!result || result.digest !== approved) return false;
    const indices = bindings.get(path) ?? new Set();
    for (const index of result.indices) indices.add(index);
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

export { bindAliases, bindSignatures, bindOwners, crateRoot, reviewedTokens, reviewDigest };
