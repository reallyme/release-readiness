// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { rustItems, rustTokens, rustTokenGroups } from "./rust-native-declarations.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} Graph
 * @typedef {{path:string, graph:Graph, read:(path:string)=>Tokens, generated:ReadonlySet<string>}} Context
 * @typedef {{start:number, end:number}} Range
 * @typedef {{reads:Set<string>, writes:Set<string>, response:boolean, methods:Range[]}} Documents
 */

const gateways = new Map(Object.entries({
  canonical_document: `fn canonical_document(body: &str, policy: JsonBoundaryPolicy,)
    -> OpenId4VciResult<CanonicalDocument> {
      if body.len() > policy.max_input_bytes { return Err(OpenId4VciError::new(policy.oversized_reason)); }
      if policy.max_nesting_depth != MAX_JSON_NESTING_DEPTH || !policy.reject_duplicate_members {
        return Err(OpenId4VciError::new(policy.malformed_reason));
      }
      canonicalize_json_text(body).map(Zeroizing::new).map(CanonicalDocument)
        .map_err(|_| OpenId4VciError::new(policy.malformed_reason))
    }`,
  parse_json: `pub(crate) fn parse_json<T: ReadDocument>(body: &str, policy: JsonBoundaryPolicy,)
    -> OpenId4VciResult<T> {
      let canonical = canonical_document(body, policy)?;
      read_document(&canonical, policy)
    }`,
  read_document: `fn read_document<T: ReadDocument>(canonical: &CanonicalDocument, policy: JsonBoundaryPolicy,)
    -> OpenId4VciResult<T> {
      T::read_canonical(canonical).map_err(|_| OpenId4VciError::new(policy.malformed_reason))
    }`,
  to_json: `pub(crate) fn to_json<T: WriteDocument>(value: &T) -> OpenId4VciResult<String> {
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
  }`,
}).map(([name, code]) => [name, rustTokens(code)]));

/** @param {Tokens} tokens @param {number} start @param {Tokens} expected */
function matches(tokens, start, expected) {
  return expected.length > 0 && expected.every((token, offset) =>
    token.value === tokens[start + offset]?.value && token.literal === tokens[start + offset]?.literal);
}

// Sealing is necessary but does not identify a particular document. Collect
// only concrete implementations from this crate's reproduced projection.
/** @param {Tokens} tokens @param {Documents} documents */
function roots(tokens, documents) {
  const pairs = rustTokenGroups(tokens);
  const sealed = rustTokens(`mod sealed { pub trait Read {} pub trait Write {} }
    pub(crate) trait ReadDocument: sealed::Read + Sized {
      fn read_canonical(document: &CanonicalDocument) -> Result<Self, serde_json::Error>;
    }
    pub(crate) trait WriteDocument: sealed::Write {
      fn write_guarded(&self) -> Result<Zeroizing<Vec<u8>>, buffa::json::JsonEncodeError>;
    }`);
  if (!pairs) return false;
  let found = false;
  for (const { start, body, end } of rustItems(tokens, pairs, 0, tokens.length)) {
    if (matches(tokens, start, sealed)) found = true;
    if (matches(tokens, start, rustTokens("mod inspection {"))) {
      for (const item of rustItems(tokens, pairs, body + 1, end - 1)) {
        if (matches(tokens, item.start, rustTokens(`pub(crate) fn read_credential_response(
          body: &str, policy: JsonBoundaryPolicy,) -> OpenId4VciResult<crate::CredentialResponse> {`))) {
          documents.response = true;
        }
      }
    }
    const header = tokens.slice(start, body).map(t => t.value).join(" ");
    const impl = /^impl sealed : : (Read|Write) for crate : : (\w+)$/u.exec(header);
    if (!impl || !impl[2] || end !== body + 2) continue;
    const kind = impl[1];
    const owners = kind === "Read" ? documents.reads : documents.writes;
    if (owners.has(impl[2]) || !matches(tokens, end, implementation(kind, impl[2]))) return false;
    owners.add(impl[2]);
  }
  return found && documents.reads.size > 0 && documents.writes.size > 0;
}

/** @param {string | undefined} kind @param {string} owner */
function implementation(kind, owner) {
  return kind === "Read"
    ? rustTokens(`impl ReadDocument for crate::${owner} {
        fn read_canonical(document: &CanonicalDocument) -> Result<Self, serde_json::Error> {
          serde_json::from_str(document.0.as_str())
        }
      }`)
    : rustTokens(`impl WriteDocument for crate::${owner} {
        fn write_guarded(&self) -> Result<Zeroizing<Vec<u8>>, buffa::json::JsonEncodeError> {
          buffa::json::encode_guarded_json(self, MAX_JSON_OUTPUT_BYTES)
        }
      }`);
}

/** @param {Tokens} tokens */
function ambiguous(tokens) {
  return tokens.some(({ value }, i) =>
    ["cfg_attr", "macro_rules", "macro_use", "extern", "sealed"].includes(value) ||
    value === "mod" && ["reallyme_codec", "inspection", "serde_json", "buffa"].includes(tokens[i + 1]?.value ?? "") ||
    value === "*" && ([":", "{", ","].includes(tokens[i - 1]?.value ?? "") &&
      [",", "}", ";"].includes(tokens[i + 1]?.value ?? "")) ||
    value === "as" && ["parse_json", "to_json", "read_credential_response", "canonicalize_json_text",
      "WriteDocument", "ReadDocument", "reallyme_codec", "inspection"].includes(tokens[i + 1]?.value ?? ""));
}

// The private gateway is handwritten policy. Require its entire delegation
// path, including the canonicalizer, error mapping and bounded output sink.
/** @param {Context} context @param {string} source */
function gateway({ graph, generated, read }, source) {
  const tokens = read(source);
  const pairs = rustTokenGroups(tokens);
  if (!pairs || ambiguous(tokens) || tokens.some(t => t.value === "impl")) return;
  /** @type {Documents} */
  const documents = { reads: new Set(), writes: new Set(), response: false, methods: [] };
  const missing = new Set(gateways.keys());
  let projection = false;
  let canonical = false;
  let response = false;
  for (const item of rustItems(tokens, pairs, 0, tokens.length)) {
    const { start, end } = item;
    if (matches(tokens, start, rustTokens("use reallyme_codec::jcs::canonicalize_json_text;"))) canonical = true;
    if (matches(tokens, start, rustTokens(`pub(crate) use inspection::{
      inspect_authorization_details, read_credential_response, AuthorizationDetail, };`))) response = true;
    if (matches(tokens, start, rustTokens('include!("validation_projection.rs");'))) {
      const file = posix.join(posix.dirname(source), "validation_projection.rs");
      const parents = graph.inclusions.get(file);
      if (parents?.length !== 1 || parents[0]?.parent !== source || !parents[0].included ||
          !generated.has(file) || !roots(read(file), documents)) return;
      projection = true;
      continue;
    }
    if (!policyItem(tokens, start, end, missing, documents)) return;
  }
  const macros = tokens.filter((token, i) => token.value === "include" && tokens[i + 1]?.value === "!");
  if (!canonical || !projection || missing.size || macros.length !== 1) return;
  documents.response &&= response;
  return documents;
}

/** @param {Tokens} tokens @param {number} index @param {string} owner
 * @param {Documents} documents @param {ReadonlySet<string>} imports */
function forwarded(tokens, index, owner, documents, imports) {
  const name = tokens[index + 1]?.value;
  const reading = name === "parse_json";
  const special = reading && owner === "CredentialResponse" && documents.response;
  if (!special && !(reading ? documents.reads : documents.writes).has(owner)) return false;
  const prefix = reading
    ? "fn parse_json(body: &str) -> OpenId4VciResult<Self> {"
    : "fn to_json(&self) -> OpenId4VciResult<String> {";
  const header = rustTokens(prefix);
  if (!matches(tokens, index, header)) return false;
  const body = index + header.length;
  if (special) {
    return imports.has("read_credential_response") && imports.has("CREDENTIAL_RESPONSE_JSON") &&
      matches(tokens, body, rustTokens(`let response = read_credential_response(body, CREDENTIAL_RESPONSE_JSON)?;
        response.validate()?; Ok(response) }`));
  }
  return ordinaryForwarding(tokens, body, reading, imports);
}

/** @param {Tokens} tokens @param {number} body @param {boolean} reading @param {ReadonlySet<string>} imports */
function ordinaryForwarding(tokens, body, reading, imports) {
  const method = reading ? "parse_json" : "to_json";
  const calls = ["crate::validation::" + method];
  if (imports.has(method)) calls.push(method);
  if (!reading) {
    return calls.some(call => matches(tokens, body, rustTokens(`${call}(self) }`)) ||
      matches(tokens, body, rustTokens(`self.validate()?; ${call}(self) }`)));
  }
  return calls.some(call => readCall(tokens, body, call, imports));
}

/** @param {Tokens} tokens @param {number} body @param {string} call @param {ReadonlySet<string>} imports */
function readCall(tokens, body, call, imports) {
  for (const policy of ["CLOSED_OPERATION_JSON", "EXTENSIBLE_DOCUMENT_JSON"]) {
    if (!imports.has(policy)) continue;
    if (matches(tokens, body, rustTokens(`${call}(body, ${policy}) }`))) return true;
    const local = tokens[body + 1]?.value;
    if (local && /^[a-z_]\w*$/u.test(local) &&
        matches(tokens, body, rustTokens(`let ${local}: Self = ${call}(body, ${policy})?;
          ${local}.validate()?; Ok(${local}) }`))) return true;
  }
  return false;
}

/** @param {Tokens} tokens @param {Map<number, number>} pairs */
function importsFromValidation(tokens, pairs) {
  const imports = new Set();
  const prefix = rustTokens("use crate::validation::{");
  for (const { start, end } of rustItems(tokens, pairs, 0, tokens.length)) {
    if (matches(tokens, start, prefix)) {
      const names = tokens.slice(start + prefix.length, end - 2);
      if (!names.every((t, i) => i % 2 ? t.value === "," : /^\w+$/u.test(t.value))) continue;
      for (const token of names) if (token.value !== ",") imports.add(token.value);
    }
    if (matches(tokens, start, rustTokens(`const CREDENTIAL_RESPONSE_JSON: JsonBoundaryPolicy = JsonBoundaryPolicy {
        max_input_bytes: MAX_CREDENTIAL_RESPONSE_JSON_BYTES, ..EXTENSIBLE_DOCUMENT_JSON };`))) {
      imports.add("CREDENTIAL_RESPONSE_JSON");
    }
  }
  return imports;
}

// A compiled method still needs a concrete model provided by a reproduced
// file in its own module. No other include may contribute local bindings.
/** @param {Context} context @param {Tokens} tokens @param {Map<number,number>} pairs */
function projectedTypes({ path, graph, read, generated }, tokens, pairs) {
  const owners = new Set();
  let includes = 0;
  for (const { start, item, end } of rustItems(tokens, pairs, 0, tokens.length)) {
    if (tokens[item]?.value !== "include") continue;
    const name = tokens[item + 3]?.literal;
    if (item !== start || end !== item + 6 || !name || !/^[\w.-]+\.rs$/u.test(name)) return;
    const target = posix.join(posix.dirname(path), name);
    const edges = graph.inclusions.get(target);
    if (!generated.has(target) || edges?.length !== 1 || !edges[0]?.included || edges[0].parent !== path) return;
    const source = read(target);
    const groups = rustTokenGroups(source);
    if (!source.length || !groups || source.some(t => ["include", "macro_rules", "macro_use"].includes(t.value))) return;
    for (const entry of rustItems(source, groups, 0, source.length)) {
      const index = entry.item;
      if (source[index]?.value === "pub" && source[index + 1]?.value === "struct") {
        owners.add(source[index + 2]?.value);
      }
      if (matches(source, index, rustTokens("pub(crate) fn parse_credential_response_object("))) {
        owners.add("parse_credential_response_object");
      }
    }
    includes++;
  }
  if (includes === tokens.filter(t => t.value === "include").length) return owners;
}

/** @param {Context} context @param {Tokens} tokens @param {ReadonlySet<number> | undefined} bindings
 * @returns {Range[]} */
export function documentDelegation(context, tokens, bindings) {
  const validation = validationModule(context);
  if (!validation) return [];
  const { path } = context;
  const documents = gateway(context, validation);
  if (!documents) return [];
  if (path === validation) return documents.methods;
  const pairs = rustTokenGroups(tokens);
  if (!bindings?.size || !pairs || ambiguous(tokens)) return [];
  const owners = projectedTypes(context, tokens, pairs);
  if (!owners) return [];
  documents.response &&= owners.has("parse_credential_response_object");
  const imports = importsFromValidation(tokens, pairs);
  const sites = [];
  for (const impl of rustItems(tokens, pairs, 0, tokens.length)) {
    if (impl.start !== impl.item || tokens[impl.item]?.value !== "impl" || impl.body !== impl.item + 2) continue;
    const owner = tokens[impl.item + 1]?.value;
    if (!owner || !owners.has(owner)) continue;
    for (const item of rustItems(tokens, pairs, impl.body + 1, impl.end - 1)) {
      const index = item.start + 1;
      if (tokens[item.start]?.value !== "pub" || tokens[index]?.value !== "fn" || !bindings.has(index) ||
          !["parse_json", "to_json"].includes(tokens[index + 1]?.value ?? "")) continue;
      if (forwarded(tokens, index, owner, documents, imports)) sites.push({ start: index, end: index + 1 });
    }
  }
  return sites;
}

/** @param {Tokens} tokens @param {number} start @param {number} end
 * @param {Set<string>} missing @param {Documents} documents */
function policyItem(tokens, start, end, missing, documents) {
  const index = tokens[start]?.value === "pub" ? start + 4 : start;
  const name = tokens[index + 1]?.value;
  if (tokens[index]?.value !== "fn" || !name) return true;
  const expected = gateways.get(name);
  if (!expected) return true;
  if (!missing.delete(name) || expected.length !== end - start || !matches(tokens, start, expected)) return false;
  if (name === "parse_json" || name === "to_json") documents.methods.push({ start: index, end: index + 1 });
  return true;
}

/** @param {Context} context */
function validationModule(context) {
  const { path, graph, read } = context;
  const src = path.lastIndexOf("src/");
  if (src < 0 || (src && path[src - 1] !== "/")) return;
  const directory = path.slice(0, src + 4);
  const root = directory + "lib.rs";
  const validation = directory + "validation.rs";
  const parents = graph.inclusions.get(validation);
  if (parents?.length !== 1 || parents[0]?.parent !== root || parents[0].module !== "validation") return;
  const entry = read(root);
  if (entry.filter((t, i) => t.value === "mod" && entry[i + 1]?.value === "validation").length !== 1) return;
  return validation;
}
