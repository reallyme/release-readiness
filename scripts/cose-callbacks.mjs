// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { crateRoot, reviewedTokens, reviewDigest } from "./cose-native.mjs";
import { envelope } from "./cose-projections.mjs";
import { topLevel } from "./rust-signatures.mjs";

// A provider review covers the complete trait, including all default bodies,
// its unconditional Rust assertions and the corresponding protobuf fields.
// Keep the approvals outside the repository that supplies those assertions.
const reviewedCallbacks = new Map([
  ["mac0/key.rs#CoseMacVerifier", "aa9fff140102483799452e581fdf80899b8d9cc8e746955815205d5ff0534e82"],
  ["containers/peer_key.rs#PeerKeyValidator", "7afdf1730be013e4e7f09594d9153d85b4042bb41f5274736923ff8ba50a61ed"],
  ["containers/agreement_key.rs#AgreementKeyProvider", "0704063532c75eef0d9a8c125790a3e9348baa91abbf97185b66a2d731af1752"],
  ["containers/provider.rs#VerificationKey", "16a0472dcc8e7f018811aa2734f2ee817df6b0d586096e5a2372fc59824c7194"],
  ["containers/provider.rs#CertificateValidator", "5ab5c4bf69063b8c66aeaada697542b321cec44c3da9a20a91efa45da985d67e"],
  ["containers/signer.rs#ContainerSigner", "91eed2259bec275f0d3ffcb280c9ec22ccdf6deb37bbc46cb9288d01d9cccdce"],
  ["iso18013/provider.rs#Iso18013Verifier", "f9d0ee64f957923e82eb6fa62005bad6a02b13c1f040aed9e875f70b8e79912f"],
  ["sign1/provider.rs#CoseSigner", "87621b36b38bdbf7a439bff08de41e101075f608b9675546257bc6b828a010a1"],
  ["operation_contract/provider_transport/transport.rs#ProviderTransport", "4aaa28960fe6b4a63cb4eeefed24f5133329944f24ec0d74a3f2ce5b7c6ff53f"],
  ["operation_contract/providers.rs#OperationProviders", "6fd42553f1870785b898a78fb904db4d9e5af37d7bf7b315bbee866b4adb1700"],
]);

function callbackCheck(tokens, index, prefix) {
  if (tokens[index].value === "type") return tokens[index + 1]?.value.startsWith(prefix);
  return tokens[index].value === "const" && tokens[index + 1]?.value === "_" &&
    tokens[index + 2]?.value === ":" && tokens[index + 3]?.value.startsWith(prefix);
}

function callbackEvidence(id, tokens, methods) {
  const owner = id.split("#")[1];
  const prefix = "Check" + owner;
  const starts = [];
  if (!topLevel(tokens, i => starts.push(i))) return undefined;
  const evidence = [];
  let declaration;
  for (const [position, i] of starts.entries()) {
    const kind = tokens[i].value;
    if (kind === "pub" && tokens[i + 1]?.value === "trait" && tokens[i + 2]?.value === owner) {
      if (declaration !== undefined) return undefined;
      declaration = i;
    } else if (!callbackCheck(tokens, i, prefix)) continue;
    evidence.push(reviewedTokens(tokens.slice(i, starts[position + 1])));
  }
  if (declaration === undefined || !methods.length) return undefined;
  return { declaration, digest: reviewDigest(id, [methods, evidence]) };
}

// Resolve selectors within their enclosing oneof. A field with the same
// spelling elsewhere in the message cannot authorize a provider callback.
function providerContracts(source) {
  const messages = new Map();
  const branches = new Map([
    ["CoseProviderCallRequest", "call"], ["CoseProviderCallResult", "result"],
    ["CoseProviderDescription", "description"],
  ]);
  const declarations = /^message (CoseProvider\w+) \{([\s\S]*?)^\}/gmu;
  for (const [, message, body] of source.matchAll(declarations)) {
    if (messages.has(message)) return undefined;
    const rows = branches.has(message) ? envelope(source, message, branches.get(message)) : body;
    const fields = new Map();
    const numbers = new Set();
    for (const [, type, name, number] of rows.matchAll(/^ +(\w+) (\w+) = (\d+);$/gmu)) {
      if (fields.has(name) || numbers.has(number)) return undefined;
      fields.set(name, { type, number });
      numbers.add(number);
    }
    messages.set(message, fields);
  }
  return messages;
}

function providerField(messages, message, field) {
  if (!messages.has(message)) return undefined;
  if (!field) return [message];
  const row = messages.get(message).get(field);
  if (!row) return undefined;
  const origin = [message, field, row.type, row.number];
  if (message !== "CoseProviderCallRequest") return origin;
  const reply = messages.get("CoseProviderCallResult")?.get(field);
  return reply?.number === row.number ? [...origin, reply.type] : undefined;
}

function providerPorts(source) {
  const ports = new Map();
  const messages = providerContracts(source);
  if (!messages) return undefined;
  const methods = new Set();
  for (const line of source.split("\n")) {
    if (line.startsWith("// Rust port: ")) {
      const id = line.slice("// Rust port: ".length);
      if (!reviewedCallbacks.has(id) || ports.has(id)) return undefined;
      ports.set(id, []);
    }
    if (!line.startsWith("// Rust port method:")) continue;
    const method = /^\/\/ Rust port method: ([\w/]+\.rs#\w+)\.(\w+) => (CoseProvider\w+)(?:\.(\w+))?$/u.exec(line);
    if (!method || line.length > 1024 || methods.size >= 128) return undefined;
    const [, id, name, message, field] = method;
    const origin = providerField(messages, message, field);
    if (!origin || !ports.has(id) || methods.has(id + "." + name)) return undefined;
    methods.add(id + "." + name);
    ports.get(id).push([name, origin]);
  }
  return ports;
}

function bindCallbacks(source, unique, bindings, lex, readText) {
  const ports = providerPorts(source);
  if (!ports) return false;
  for (const [id, methods] of ports) {
    const [file, owner] = id.split("#");
    const path = crateRoot + file;
    const index = unique(path, "pub trait " + owner + " {");
    if (index === undefined) return false;
    const result = callbackEvidence(id, lex(readText(path)), methods);
    if (!result || result.declaration !== index || result.digest !== reviewedCallbacks.get(id)) return false;
    if (!bindings.has(path)) bindings.set(path, new Set());
    bindings.get(path).add(index);
  }
  // An explicit key and a certificate validator carry different authority.
  // Neither branch can be constructed by decoding untrusted wire bytes.
  const module = "containers/provider.rs";
  if (ports.has(module + "#VerificationKey") && ports.has(module + "#CertificateValidator")) {
    const path = crateRoot + module;
    const index = unique(path, "pub enum VerificationSource<'a> { Key(&'a dyn VerificationKey), Certificates(&'a dyn CertificateValidator), }");
    if (index === undefined) return false;
    bindings.get(path).add(index);
    bindings.get(path).add(index + 1);
    // The validated key and the certificate bytes must borrow the same
    // validator. Its reviewed resolution probe checks that relationship.
    const declaration = "pub struct CertificateSelection<'a> { " +
      "pub key: &'a dyn VerificationKey, pub end_entity_der: &'a [u8], }";
    const reply = providerContracts(source)?.get("CoseProviderCertificateResult");
    if (reply?.size !== 2 || reply.get("key")?.type !== "CoseWorkingKey" ||
        reply.get("key")?.number !== "1" || reply.get("end_entity_der")?.type !== "bytes" ||
        reply.get("end_entity_der")?.number !== "2") return false;
    const selection = unique(path, declaration);
    if (selection === undefined) return false;
    // Bind the two public fields only inside the complete, matched record.
    for (const [offset, token] of lex(declaration).entries()) {
      if (token.value === "pub" || token.value === "struct") bindings.get(path).add(selection + offset);
    }
  }
  return true;
}

// Exact registration and kid are one authorization decision. The certificate
// callback has a different trust boundary and must receive the full path.
function sign1Verification(source) {
  if (source.includes("/*")) return undefined;
  const requests = envelope(source, "CoseOperationRequest", "operation");
  const results = new Set(envelope(source, "CoseOperationResult", "result").split("\n"));
  let code = "";
  for (const [branch, output] of [["profile", "CoseSign1VerifyResult"], ["x5chain", "CoseSign1X5ChainResult"]]) {
    const field = "sign1_verify_" + branch;
    const row = new RegExp("^((?:    // [^\\n]*\\n)+)    CoseSign1VerifyProfileRequest " + field + " = (\\d+);$", "mu").exec(requests);
    if (!row || !results.has("    " + output + " " + field + " = " + row[2] + ";")) return undefined;
    const names = new Set([...row[1].matchAll(/^    \/\/ Rust adapter: generated_contract\/sign1_verify\.rs#(\w+)$/gmu)].map(m => m[1]));
    const chain = branch === "x5chain";
    const resolver = "public_key_resolver: impl FnOnce(CoseSignatureAlgorithm, " + (chain ? "&[Vec<u8>]" : "&[u8]") + ") -> Option<Vec<u8>>";
    function add(name, args, result, expression) {
      if (!names.delete(name)) return;
      code += "pub fn " + name + "(cose_bytes: &[u8], " + args + resolver + ") -> Result<" + result + ", CoseError> { " + expression + " }\n";
    }
    if (names.size !== (chain ? 2 : 10)) return undefined;
    if (chain) {
      for (const exact of [false, true]) {
        add("cose_verify1_with_x5chain" + (exact ? "_and_exact_algorithm" : ""), "policy: &CosePolicy, ", "VerifiedCoseSign1WithX5Chain",
          (exact ? "verify_cose_sign1_x5chain" : "cose_verify1_with_x5chain_and_exact_algorithm") + "(cose_bytes, policy, public_key_resolver)");
      }
    } else for (const detached of [false, true]) {
      const base = detached ? "cose_verify1_detached" : "cose_verify1";
      const metadata = detached ? "VerifiedDetachedCoseSign1" : "VerifiedCoseSign1";
      const params = detached ? "payload: &[u8], " : "";
      const args = detached ? "cose_bytes, payload, " : "cose_bytes, ";
      const exact = base + "_with_exact_algorithm";
      const delegate = (aad, policy) => exact + "(" + args + aad + ", " + policy + ", public_key_resolver)";
      const defaults = delegate("&[]", "&CosePolicy::default()");
      add(base, params, detached ? "()" : "Zeroizing<Vec<u8>>", defaults + (detached ? ".map(|_| ())" : ".map(|verified| verified.payload)"));
      add(base + "_with_metadata", params, metadata, defaults);
      add(base + "_with_policy", params + "policy: &CosePolicy, ", metadata, delegate("&[]", "policy"));
      const explicit = params + "external_aad: &[u8], policy: &CosePolicy, ";
      add(base + "_with_policy_and_external_aad", explicit, metadata, delegate("external_aad", "policy"));
      add(exact, explicit, metadata, (detached ? "verify_detached_cose_sign1(CoseSign1DetachedVerifyInput" : "verify_cose_sign1(CoseSign1VerifyInput") +
        "::new(" + args + "external_aad, policy), |algorithm, kid| resolved_key(public_key_resolver(algorithm, kid))).map_err(CoseFailure::into_native_error)");
    }
    if (names.size) return undefined;
  }
  return source.split("// Rust adapter: generated_contract/sign1_verify.rs#").length === 13 ? code : undefined;
}

export { sign1Verification, bindCallbacks };
