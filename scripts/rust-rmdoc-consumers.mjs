// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { consumerProbe, rustDeclaration, rustItems, rustTokenGroups, rustTokens } from "./rust-native-declarations.mjs";

/** @typedef {Pick<import("./rust-targets.mjs").Sources,"readText"|"trackedFiles"|"generated">} Sources
 * @typedef {{base:string, callers:readonly string[], tests:string, signatures:string, methods:Readonly<Record<string,readonly string[]>>}} Review
 * @typedef {{path:string,probe:string}} Caller
 * @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 */

// The signatures, opaque owner fields and selected member come from the
// released declarations at rmdoc-v0.1.0 (3390447). The later Rust callers
// and boundary inventory at 2e8b0ad cannot authorize a new signature.
/** @type {readonly Review[]} */
const reviews = [
  {
    base: "crates/mdoc-core/src/",
    tests: "f75f19b7c9254ac26c4e5b77c3fb850fd5a867f30738b846a7d22fc22f37848e",
    callers: ["test_document_access_api", "test_request_access_api", "test_response_access_api"],
    signatures: "c367a09f04e764e04947147723ad64627657aa91a67ecb54cde668fd7203840f",
    methods: {
      bind_encrypted_documents: ["BoundEncryptedDocuments::position"],
      create_document_request_info: ["RequestedIssuerIdentifier::as_bytes"],
      create_request_plan: [
        "DeviceRequestPlan::element_count",
        "DeviceRequestPlan::reference_count",
      ],
      define_document_errors: ["DocumentErrors::entry_count"],
      define_element_error_namespace: ["ElementErrorNamespace::entry_count"],
      define_element_errors: ["ElementErrors::namespace_count", "ElementErrors::entry_count"],
      define_purpose_hints: ["PurposeHintView::controller", "PurposeHintView::is_negative"],
      define_request_extensions: ["RequestExtension::key"],
      parse_device_namespaces: [
        "DeviceNameSpacesBytes::namespace_count",
        "DeviceNameSpacesBytes::element_count",
      ],
      parse_element_alternatives: [
        "ElementAlternativeRule::reference_count",
        "DocumentElementAlternatives::reference_count",
      ],
      parse_encrypted_documents: [
        "UnverifiedEncryptedDocuments::encapsulated_key",
        "UnverifiedEncryptedDocuments::ciphertext",
      ],
      parse_encrypted_plaintext: ["UnverifiedEncryptedPlaintext::document_count"],
      parse_engagement_capabilities: [
        "DraftEngagementCapabilities::handover_session_establishment_support",
      ],
      parse_identifiers: [
        "BorrowedElementIdentifier::as_str",
        "BorrowedNamespace::as_str",
        "BorrowedDocumentType::as_str",
      ],
      parse_issuer_item: ["DigestId::value", "IssuerSignedItemBytes::random"],
      parse_issuer_namespaces: [
        "IssuerNameSpaces::namespace_count",
        "IssuerNameSpaces::item_count",
      ],
      parse_key_info: ["KeyInfo::entry_count"],
      parse_mso_digest_namespace: ["MsoDigestEntry::digest_bytes"],
      parse_mso_status_reference: ["UnverifiedIdentifierListReference::identifier"],
      parse_mso_validity: ["UnverifiedMsoTimestamp::unvalidated_text"],
      parse_retrieval_methods: [
        "DeviceRetrievalMethods::method_count",
        "DeviceRetrievalMethod::position",
        "DeviceRetrievalMethod::method_type_code",
        "DeviceRetrievalMethod::version_code",
      ],
      parse_session_establishment: ["UnverifiedSessionEstablishment::encrypted_request"],
      parse_value_digests: ["ValueDigests::namespace_count", "ValueDigests::digest_count"],
    },
  },
  {
    base: "crates/mdoc-verifier/src/",
    tests: "cf892c67d06b653b9a6a92d4647c099a351ae532892d5041472f9fd283d093fe",
    callers: ["test_access_api"],
    signatures: "148c1335abd3510e8441a971152a28c1f87e1175ff7e72801e43ea24f81e6520",
    methods: {
      create_use_case_selection: [
        "UseCaseSelection::use_case_index",
        "UseCaseSelection::document_set_index",
      ],
    },
  },
  {
    base: "crates/mdoc-mdl/src/",
    tests: "f4f8bf5728d4e60c6ad5fc4b351c8602b9be70dc82a23a2aef70685cdbae9cc4",
    callers: ["test_access_api"],
    signatures: "4fcd05632f9c323a21cb4005115b47a58fbba120797453aebba3c40668d23169",
    methods: {
      parse_aamva: ["ParsedAamvaAttribute::identifier"],
      parse_attribute: ["ParsedIsoAttribute::identifier"],
      parse_domestic: ["DomesticVehicleCodes::len"],
      parse_european: ["ParsedEuAttribute::identifier"],
      parse_privileges: ["PrivilegeCodes::len"],
    },
  },
];

/** @param {string} value */
function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** @param {Sources} sources @param {string} path */
function read(sources, path) {
  if (!sources.trackedFiles.has(path)) return;
  const text = sources.readText(path);
  return Buffer.byteLength(text) <= MAX_SOURCE_BYTES ? text : undefined;
}

// Bind the reviewed module routes, private field types and imports, schemas
// and foreign bindings independently of the public signature comparison.
/** @param {Sources} sources */
function reviewedBoundary(sources) {
  if (!sources.generated?.has("crates/mdoc-ffi/src/define_transport_abi.rs") ||
      !sources.generated.has("crates/proto/src/generated/reallyme.mdoc.v1.native_transport.rs")) return false;
  /** @type {string[][]} */
  const boundary = [];
  const modules = new Set(reviews.flatMap(review =>
    Object.keys(review.methods).map(name => review.base + name + ".rs")));
  for (const path of [...sources.trackedFiles].sort()) {
    if (path !== "Cargo.toml" && !path.endsWith(".proto") && !modules.has(path) &&
        !/^crates\/[^/]+\/(?:Cargo\.toml|src\/lib\.rs)$/u.test(path) &&
        !/^crates\/mdoc-ffi\/.+\.(?:rs|swift|kt|h)$/u.test(path)) continue;
    const text = read(sources, path);
    if (!text) return false;
    boundary.push([path, digest(text)]);
    if (boundary.length > 103) return false;
  }
  return digest(JSON.stringify(boundary)) === "c8bdde0c0b6b8bab286a948bb134094d19f2363de4f1f9a9f4ee749fbe83cd33";
}

// Preserve the argument types, result types and lifetime relationships
// verbatim. A verified caller must be unconditional and use a direct UFCS
// call at the library root, without a fallback or a second expression.
/** @param {Sources} sources @param {Review} review */
function callers(sources, review) {
  /** @type {Map<string,Caller | undefined>} */
  const found = new Map();
  const receipts = [];
  for (const module of review.callers) {
    const path = review.base + module + ".rs";
    const text = read(sources, path);
    if (!text || sources.generated?.has(path)) return;
    receipts.push([path, digest(text)]);
    const lines = text.split("\n");
    const tokens = rustTokens(text), pairs = rustTokenGroups(tokens);
    if (!pairs) return;
    for (const item of rustItems(tokens, pairs, 0, tokens.length)) {
      const first = tokens[item.start], last = tokens[item.end - 1];
      if (first?.value !== "fn" || last?.value !== "}") continue;
      const body = tokens.slice(item.body + 1, item.end - 1).map(token => token.value).join(" ");
      const call = /^crate : : (\w+) : : (\w+) \( request \)$/u.exec(body);
      if (!call) continue;
      const key = call[1] + "::" + call[2];
      const probe = lines.slice(first.line - 1, last.line).join("\n").replace(/^fn _\w+/u, "fn verify");
      found.set(key, found.has(key) ? undefined : { path, probe });
    }
  }
  if (digest(JSON.stringify(receipts)) === review.tests) return found;
}

/** @param {Tokens} tokens */
function words(tokens) {
  return tokens.map(token => token.value).join(" ");
}

// An identical signature on a different type cannot stand in for a
// released getter. Bind the complete owner and the private field, and
// accept no method calls, conversions, macros or alternate export ABI.
/** @param {string} text */
function accessors(text) {
  const tokens = rustTokens(text), pairs = rustTokenGroups(tokens);
  if (!pairs || tokens.some(t => /^(?:extern|ffi|unsafe|wasm_bindgen|no_mangle|export_name|repr|serde|Serialize|Deserialize|buffa|prost)$/u.test(t.value))) return;
  const items = [...rustItems(tokens, pairs, 0, tokens.length)];
  /** @type {Map<string,Tokens|undefined>} */
  const owners = new Map();
  for (const item of items) {
    const shape = tokens.slice(item.start, item.end);
    const owner = /^pub struct (\w+)(?: < ' a >)?$/u.exec(words(tokens.slice(item.item, item.body)))?.[1];
    if (!owner || tokens[item.body]?.value !== "{") continue;
    const fields = tokens.slice(item.body + 1, item.end - 1);
    const opaque = fields.every((t, i) => !["pub", "!"].includes(t.value) &&
      (t.value !== "#" || words(fields.slice(i, i + 7)) === "# [ zeroize ( skip ) ]"));
    owners.set(owner, !opaque || owners.has(owner) ? undefined : shape);
  }
  /** @type {Map<string,{shape:Tokens,identity:string,field:string,site:import("./rust-native-declarations.mjs").Site}|undefined>} */
  const found = new Map();
  for (const outer of items) {
    const header = words(tokens.slice(outer.start, outer.body));
    const owner = /^impl (?:< ' a > )?(\w+)(?: < ' a >)?$/u.exec(header)?.[1];
    const shape = owner && owners.get(owner);
    if (!shape) continue;
    for (const item of rustItems(tokens, pairs, outer.body + 1, outer.end - 1)) {
      const match = rustDeclaration(tokens, item, outer, false);
      if (!match || match.site.fn === undefined || match.site.unsafe) continue;
      const key = owner + "::" + match.site.name;
      const signature = words(tokens.slice(item.start, item.body));
      const field = /^self \. (\w+)$/u.exec(words(tokens.slice(item.body + 1, item.end - 1)))?.[1];
      const direct = /^# \[ must_use \] pub (?:const )?fn \w+ \( & self \) - > (?:bool|usize|u64|& ' a (?:str|\[ u8 \]))$/u.test(signature);
      found.set(key, found.has(key) || !field || !direct ? undefined : { ...match, field, shape });
    }
  }
  return found;
}

/** @param {Sources} sources @param {ReadonlySet<string>} authored @param {Review} review */
export function checkedReaderConsumers(sources, authored, review) {
  const root = review.base + "lib.rs";
  if (!authored.has(root) || !sources.trackedFiles.has(root) || sources.generated?.has(root)) return;
  const tests = callers(sources, review);
  if (!tests) return;
  const identities = [], checks = [];
  for (const module of Object.keys(review.methods).sort()) {
    const source = review.base + module + ".rs";
    const text = read(sources, source);
    if (!text || !authored.has(source) || sources.generated?.has(source)) return;
    const entries = accessors(text);
    for (const key of review.methods[module] ?? []) {
      const entry = entries?.get(key), caller = tests.get(key);
      if (!entry || !caller || !consumerProbe(caller.probe, entry.site)) return;
      tests.delete(key);
      const shape = entry.shape.map(t => t.literal === undefined ? t.value : [t.quote, t.literal]);
      identities.push([source, key, shape, entry.identity, entry.field]);
      checks.push({ root, scope: root, source, site: entry.site, declaration: entry.identity, ...caller,
        guard: "", retired: true, schema: "" });
    }
  }
  if (checks.length && digest(JSON.stringify(identities)) === review.signatures) return checks;
}

/** @param {Sources} sources @param {ReadonlySet<string>} authored @param {ReadonlyMap<string,unknown>} roots */
export function readerConsumers(sources, authored, roots) {
  if (!reviewedBoundary(sources)) return [];
  return reviews.flatMap(review => roots.has(review.base + "lib.rs") ? checkedReaderConsumers(sources, authored, review) ?? [] : []);
}
