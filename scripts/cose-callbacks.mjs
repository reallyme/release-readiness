// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { crateRoot } from "./cose-native.mjs";
import { callbackFile, native, envelope } from "./cose-projections.mjs";

// The default provider has no authority. Keep its negative outcomes and the
// existing MAC-key adapter explicit so a new fallback cannot be added silently.
function callbackDefault(owner, name) {
  if (owner === "CoseSigner" && name === "cose_algorithm") {
    return "{ CoseSignatureAlgorithm::from_crypto_algorithm(self.algorithm()).map_err(|_| CoseSignerError::UnsupportedAlgorithm) }";
  }
  if (owner !== "OperationProviders") return ";";
  if (name === "resolve_sign1_key") return "{ None }";
  if (name === "resolve_x5chain_key") return "{ Err(crate::CoseError::KeyNotResolved) }";
  if (name === "mac_verifier") return "{ Ok(self.mac_key(handle)?) }";
  return "{ Err(ContainerErrorReason::Provider.into()) }";
}

function bindCallbacks(source, unique, matches, bindings, lex, readText) {
  if (!source.includes("// Rust callbacks:")) return true;
  if (source.includes("/*")) return false;
  const lines = source.split("\n");
  const ports = new Set();
  const methods = new Set();
  const messages = new Map([...source.matchAll(/^message (\w+) \{([\s\S]*?)^\}/gmu)].map(([, name, body]) => [name, body]));
  for (const line of lines) {
    if (line.startsWith("// Rust port: ")) ports.add(line.slice("// Rust port: ".length));
    if (!line.startsWith("// Rust port method: ")) continue;
    const method = /^\/\/ Rust port method: ([\w/]+\.rs#\w+\.\w+) => (CoseProvider\w+)(?:\.(\w+))?$/u.exec(line);
    if (!method || methods.has(method[1]) || methods.size >= 128 || !messages.has(method[2])) return false;
    const [, id, message, field] = method;
    if (field) {
      const number = new RegExp("^ +\\w+ " + field + " = (\\d+);$", "mu").exec(messages.get(message))?.[1];
      if (!number || (message === "CoseProviderCallRequest" &&
          !new RegExp("^    \\w+ " + field + " = " + number + ";$", "mu").test(messages.get("CoseProviderCallResult") ?? ""))) return false;
    }
    methods.add(id);
  }
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("// Rust callbacks:")) continue;
    const header = /^\/\/ Rust callbacks: ([a-z_0-9/]+\.rs)#([A-Z]\w*)$/u.exec(lines[i]);
    if (!header || !ports.delete(header[1] + "#" + header[2])) return false;
    const [, file, owner] = header;
    const path = crateRoot + file;
    const proof = callbackFile(owner);
    const relative = "../".repeat(file.split("/").length - 1) + "generated_contract/" + proof;
    const declaration = "pub trait " + owner + " {";
    const index = unique(path, declaration);
    if (unique(path, 'include!("' + relative + '");') === undefined) return false;
    let trait = declaration;
    let code = "";
    while (lines[i + 1]?.startsWith("//   ")) {
      const entry = /^\/\/   ([a-z]\w*)\(([^()]*)\) -> ([\w&' :,<>[\]();]+)$/u.exec(lines[++i]);
      if (!entry || entry[0].length > 1024 || !methods.delete(file + "#" + owner + "." + entry[1])) return false;
      const [, name, args, result] = entry;
      if (result.replaceAll("[u8; 32]", "").includes(";")) return false;
      trait += "fn " + name + "(&self" + (args ? ", " + args : "") + ") -> " + result + callbackDefault(owner, name);
      const alias = "Check" + owner + name.split("_").map(part => part.charAt(0).toUpperCase() + part.slice(1)).join("");
      const types = ["&'a dyn " + owner];
      const names = [];
      for (const argument of args ? args.split(", ") : []) {
        const parameter = /^_?([a-z]\w*): ([\w&' :<>[\]]+)$/u.exec(argument);
        if (!parameter) return false;
        names.push(parameter[1]);
        types.push(parameter[2]);
      }
      code += "type " + alias + " = for<'a> fn(" + types.join(", ") + ") -> " +
        result.replaceAll("&", "&'a ").replaceAll("'_", "'a") + "; const _: " + alias + " = |" +
        ["provider", ...names].join(", ") + "| provider." + name + "(" + names.join(", ") + ");\n";
    }
    if (owner === "CoseSigner") {
      if (file !== "sign1/provider.rs" || index !== undefined || !code ||
          !matches(native + proof, trait + "}" + code)) return false;
      continue;
    }
    if (index === undefined || !code || !matches(native + proof, code)) return false;
    const tokens = lex(readText(path));
    let cursor = index;
    for (const token of lex(trait + "}")) {
      if (token.value === ")" && tokens[cursor]?.value === ",") cursor++;
      if (token.value !== tokens[cursor++]?.value) return false;
    }
    if (!bindings.has(path)) bindings.set(path, new Set());
    bindings.get(path).add(index);
  }
  return !ports.size && !methods.size;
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
