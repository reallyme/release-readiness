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

// Compare the complete opaque owner, field expression and declaration
// with the published 0.5.1 Rust sources (VP 917bd07 and VCI 2d22b8b).
// The caller files are separate reviewed inputs to the compiler check.
/** @type {readonly Review[]} */
const vpReaders = [
  {
    base: "crates/runtime/src/",
    callers: ["operation_api_tests"],
    tests: "bfabc980e77a8732a031438db9845c2615eb6a9225ff16eab63e727b06c7db62",
    signatures: "fe2d39cbc1e81458653fc9f806f0cc2a18c717ced797a9abf3627b611fac0570",
    methods: {
      store_verified_authorization_response: ["ResponseCode::as_str"],
    },
  },
  {
    base: "crates/verifier/src/",
    callers: ["operation_api_tests"],
    tests: "f9799e4adee10d9335a8e2fc24a96d134305b538137417774efdb4870d4cd913",
    signatures: "e373381a17559b3aef11722bbfc348031d17bf909593640aa85db1e64d734b28",
    methods: {
      response: ["VerifiedPresentation::presentation_sha256"],
      session: [
        "PostResponseRedirectUri::as_str",
        "RetainedMdocSessionTranscript::as_bytes",
      ],
      verify_holder_binding: [
        "VerifiedZkClaim::credential_binding",
        "VerifiedZkClaim::session_link_commitment",
        "VerifiedZkClaim::claim_name_hash",
        "VerifiedZkClaim::claim_value",
        "VerifiedZkPersonaCredentialEvidenceClaim::claim_name_hash",
        "VerifiedZkPersonaCredentialEvidenceClaim::claim_value",
        "VerifiedZkCommonCredentialRootClaim::claim_name_hash",
        "VerifiedZkCommonCredentialRootClaim::claim_value",
        "VerifiedZkCommonCredentialRootPresentation::verified_proof_count",
      ],
    },
  },
  {
    base: "crates/wallet/src/",
    callers: ["operation_api_tests"],
    tests: "626a7cf248c7414f31f50eba7936d40c292b87deb5d7d07ae1f418d5c83e23ee",
    signatures: "b23d92940d768b8b28208eab793f10e520852ed6065446184e56d0b45e1d5228",
    methods: {
      platform_origin: ["VerifiedPlatformOrigin::as_str"],
      validate_endpoint_binding: [
        "X509TrustDecisionContext::policy_version",
        "X509TrustDecisionContext::source_snapshot_sha256",
        "X509TrustDecisionContext::trust_anchor_sha256",
        "X509TrustDecisionContext::evaluated_at_unix",
        "X509TrustDecisionContext::valid_until_unix",
        "VerifiedX509CertificateBinding::leaf_certificate_sha256",
      ],
    },
  },
];

/** @type {readonly Review[]} */
const vciReaders = [
  {
    base: "crates/wallet/src/",
    callers: ["operation_api_tests"],
    tests: "3d0b472626ed696b4db783c58655b83985f705b682e1df56ebdff33a75d15acc",
    signatures: "ee76d8b78633d5d4b9f0c6d29b42efaab0c28055840af8c0d2724a3ec74c6baf",
    methods: {
      metadata: [
        "SignedIssuerMetadataJwt::as_str",
        "VerifiedSignedIssuerMetadata::issued_at",
      ],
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

// Check the module routes, imports, schemas and foreign bindings
// independently of the signature comparison. Native SDKs without an FFI
// surface must not acquire new exported symbols under a previous review.
/** @param {Sources} sources */
function reviewedBoundary(sources) {
  const generated = sources.generated;
  if (generated?.has("crates/mdoc-ffi/src/define_transport_abi.rs") &&
      generated.has("crates/proto/src/generated/reallyme.mdoc.v1.native_transport.rs")) {
    return boundary(sources, reviews, 103, "c8bdde0c0b6b8bab286a948bb134094d19f2363de4f1f9a9f4ee749fbe83cd33");
  }
  if (generated?.has("crates/proto/src/generated/buffa/reallyme.openid4vp.v1.openid4vp.rs")) {
    return boundary(sources, vpReaders, 46, "dbadc30faf0308ebeff1d944f6ed08616afb85e59a3008776be97f3b85ae99d6");
  }
  if (generated?.has("crates/proto/src/generated/buffa/reallyme.openid4vci.v1.openid4vci.rs")) {
    return boundary(sources, vciReaders, 42, "d301054f776ad5331ffe95d4b6b31fd1562d47b809ec657abd4980f826bdceb9");
  }
}

/** @param {Sources} sources @param {readonly Review[]} selected @param {number} count @param {string} expected */
function boundary(sources, selected, count, expected) {
  /** @type {string[][]} */
  const inputs = [];
  const modules = new Set(selected.flatMap(review =>
    Object.keys(review.methods).map(name => review.base + name + ".rs")));
  for (const path of [...sources.trackedFiles].sort()) {
    if (selected !== reviews && /(?:^|[^a-z0-9])ffi(?:$|[^a-z0-9])|wasm_bindgen|\.(?:h|hpp|hxx)$/iu.test(path)) return;
    const pin = path === "Cargo.toml" || path.endsWith(".proto") || modules.has(path) ||
      /^crates\/[^/]+\/(?:Cargo\.toml|src\/lib\.rs)$/u.test(path) ||
      /^crates\/mdoc-ffi\/.+\.(?:rs|swift|kt|h)$/u.test(path);
    const checkExports = selected !== reviews && /(?:\.rs|Cargo\.toml)$/u.test(path);
    if (!pin && !checkExports) continue;
    const text = read(sources, path);
    if (text === undefined || checkExports &&
        /no_mangle|export_name|link_section|\bextern\b|wasm_bindgen|uniffi|\bcxx\b|staticlib|cdylib|proc-macro\s*=\s*true/u.test(text)) return;
    if (pin) inputs.push([path, digest(text)]);
    if (inputs.length > count) return;
  }
  if (inputs.length === count && digest(JSON.stringify(inputs)) === expected) return selected;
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
      const body = words(tokens.slice(item.body + 1, item.end - 1));
      const member = /^(?:(&) )?self \. (\w+)$/u.exec(body);
      const field = member ? (member[1] ?? "") + member[2] : undefined;
      const result = /^# \[ must_use \] pub (?:const )?fn \w+ \( & self \) - > (.+)$/u.exec(signature)?.[1] ?? "";
      const direct = /^(?:bool|usize|u8|u32|u64|i64|& (?:' a )?(?:str|\[ u8 (?:; 3 2 )?\]))$/u.test(result);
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
  const selected = reviewedBoundary(sources);
  if (!selected) return [];
  return selected.flatMap(review => roots.has(review.base + "lib.rs") ? checkedReaderConsumers(sources, authored, review) ?? [] : []);
}
