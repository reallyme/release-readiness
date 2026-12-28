// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { tokenize } from "./protobuf-lex.mjs";
import { dispatchFingerprint, verifiedInstalledGraph } from "./sdk-test-programs.mjs";

/** @typedef {{trackedFiles:ReadonlySet<string>, readText:(path:string)=>string, generated:ReadonlySet<string>,
 * readBytes?:(path:string)=>Uint8Array, generatorInputs?:ReadonlySet<string>}} Sources
 * @typedef {Map<string,Set<number>>} Sites */

const client = "packages/swift/Sources/ReallyMe/";
const tests = "packages/swift/Tests/ReallyMeTests/";
const schema = "crates/proto/proto/reallyme/identity/v1/identity.proto";
const types = "gen/swift/ssi/reallyme_identity_v1_identity.pb.swift";

// The selector check can only remove a candidate. An occurrence in a
// comment, an adjacent overload or a protocol is not an exercised call.
/** @param {string} source @param {number} line @param {string} name @param {string} slot @param {string} [decoder] */
export function swiftOperationSite(source, line, name, slot, decoder = "") {
  const method = publicMethod(source, line, name);
  if (!method) return;
  const { site, words, body } = method;
  if (dispatch(body, slot) || documentDispatch(body, slot, decoder) ||
      pidDispatch(body.join(" "), words, slot) || statusDispatch(body.join(" "), words, slot, name)) return site;
}

/** @param {string} source @param {number} line @param {string} name */
function publicMethod(source, line, name) {
  let invalid = false;
  const tokens = tokenize(source, "swift", () => { invalid = true; });
  if (invalid) return;
  const site = tokens.findIndex(token => token.line === line && token.value === "public");
  if (site < 0 || tokens[site + 2]?.line !== line) return;
  const words = tokens.map(token => token.value);
  if (words.slice(site, site + 4).join(" ") !== "public func " + name + " (") return;
  const start = words.indexOf("{", site);
  const signature = words.slice(site, start);
  if (start < 0 || signature.includes(";") || signature.lastIndexOf("func") !== 1 ||
      !signature.join(" ").includes(") throws ( ReallyMeError )")) return;
  let depth = 1;
  for (let i = start + 1; i < words.length; i++) {
    if (words[i] === "{") depth++;
    if (words[i] === "}" && --depth === 0) {
      const body = words.slice(start + 1, i);
      return { site, words, body };
    }
  }
}

/** @param {string[]} body @param {string} slot */
function dispatch(body, slot) {
  const input = body.findIndex((word, i) => word === slot && body[i - 1] === ".");
  if (input < 2) return false;
  const owner = body[input - 2];
  const text = body.slice(input + 1).join(" ");
  const direct = body.slice(input - 7, input).join(" ") === "let response = try execute ( ." &&
    body[input + 1] === "(";
  const sent = "let response = try operations . executeV1 ( " + owner + " )";
  const routed = "let result = try execute ( " + owner + " )";
  const nested = text.indexOf(routed);
  if (nested >= 0 && body[input + 1] === "=")
    return resultCase(text.slice(nested + routed.length), slot, "result");
  const called = text.indexOf(sent);
  if (!direct && (body[input + 1] !== "=" || called < 0)) return false;
  const tail = direct ? text : text.slice(called + sent.length);
  return ["result", "envelope"].some(name => {
    const guard = "guard case . result ( let " + name + " ) = response . outcome ,";
    const pattern = "switch response . outcome { case . result ( let " + name + " ) :";
    const failure = "case . error ( let failure ) : throw mapOperationError ( failure . reason ) ";
    const afterFailure = pattern.replace("{ case", "{ " + failure + "case");
    const end = Math.max(tail.indexOf(guard), tail.indexOf(pattern), tail.indexOf(afterFailure));
    return end >= 0 && resultCase(tail.slice(end), slot, name);
  });
}

/** @param {string} tail @param {string} slot @param {string} name */
function resultCase(tail, slot, name) {
  const header = "case . " + slot + " ( let ";
  const at = tail.indexOf(header);
  if (at < 0) return false;
  const selection = tail.slice(at + header.length).split(" ");
  return /^[a-zA-Z][a-zA-Z0-9]*$/u.test(selection[0] ?? "") &&
    selection.slice(1, 6).join(" ") === ") ? = " + name + " ." && selection[6] === "result";
}

// Document transitions decode a shared response oneof. Both the expected
// tag at the call and the paired selector in the decoder must agree.
/** @param {string[]} body @param {string} slot @param {string} decoder */
function documentDispatch(body, slot, decoder) {
  const call = body.join(" ");
  const end = " , expected : . " + slot + " )";
  const inline = call.includes("try document ( from : execute ( . " + slot + " ( value ) , context : context )" + end);
  const variable = slot === "didUpdate" ? "updateRequest" : "rotateRequest";
  const decoded = slot === "didUpdate" ? "updated" : "rotated";
  const split = call.includes("let response = try execute ( . " + slot + " ( " + variable +
    " ) , context : context ) let " + decoded + " = try document ( from : response" + end);
  if (!inline && !split) return false;
  let invalid = false;
  const words = tokenize(decoder, "swift", () => { invalid = true; }).map(token => token.value).join(" ");
  const method = words.split("func document ( from response : ReallyMeIdentityProtoIdentityOperationResponse , " +
    "expected : DocumentResult ) throws ( ReallyMeError )");
  if (invalid || method.length !== 2 || !method[1]) return false;
  const pair = "case ( . " + slot + " , . " + slot + " ( let value ) ? ) :";
  const branch = method[1].split("switch ( expected , result . result ) {")[1]?.split(pair)[1]?.split("case ")[0];
  return Boolean(branch?.includes("guard value . hasDocument") && branch.includes("return value . document"));
}

// A shared native routine can project several transitions. Require the
// caller's tag on both the selected input and the returned oneof. The
// compiled calls and all helper bytes are independently bound by replay.
/** @param {string[]} words @param {string} signature */
function privateBody(words, signature) {
  const parts = words.join(" ").split("private func " + signature + " { ");
  if (parts.length !== 2 || !parts[1]) return "";
  let depth = 1;
  const tokens = parts[1].split(" ");
  for (const [index, word] of tokens.entries()) {
    if (word === "{") depth++;
    if (word === "}" && --depth === 0) return tokens.slice(0, index).join(" ");
  }
  return "";
}

/** @param {string} call @param {string[]} words @param {string} slot */
function pidDispatch(call, words, slot) {
  const request = "operation . facts = facts var request = pidRequest ( context : context ) " +
    "request . " + slot + " = operation try validatePidResponse ( operations . executeV1 ( request ) , expected : . ";
  const kind = call.split(request)[1]?.split(" )")[0];
  if (!kind || !/^[a-z]+$/u.test(kind) || !call.endsWith(request + kind + " )")) return false;
  const decoder = privateBody(words, "validatePidResponse ( _ response : " +
    "ReallyMeIdentityProtoIdentityOperationResponse , expected : PidResultKind ) throws ( ReallyMeError )");
  const cases = decoder.split("switch response . outcome { case . result ( let result ) : let valid : Bool " +
    "switch ( expected , result . result ) { ")[1]?.split("default : valid = false } " +
    "guard valid else { throw ReallyMeError . providerFailure } case . error ( let error ) :");
  const branch = "case ( . " + kind + " , . " + slot + " ( let value ) ? ) : valid = value . validation . valid";
  return cases?.length === 2 && !!cases[0]?.includes(branch) &&
    !!cases[1]?.includes("throw ReallyMeError . eudiPidInvalid");
}

/** @param {string} call @param {string[]} words @param {string} slot @param {string} name */
function statusDispatch(call, words, slot, name) {
  if (call !== "try changeStatus ( request , operation : . " + name + " , context : context )") return false;
  const helper = privateBody(words, "changeStatus ( _ request : ReallyMeCredentialStatusChangeRequest , " +
    "operation : StatusOperation , context : ReallyMeRequestContext ) throws ( ReallyMeError ) " +
    "- > ReallyMeIdentityProtoCredentialStatusChangeResult");
  const send = helper.split("let response = try operations . executeV1 ( operationRequest ) " +
    "switch response . outcome { case . result ( let result ) :");
  if (send.length !== 2 || !send[0] || !send[1]) return false;
  const inputs = send[0].split("switch operation { ")[1]?.split(" }")[0];
  const outputs = send[1].split("switch ( operation , result . result ) { ")[1]?.split("default :")[0];
  return !!inputs?.includes("case . " + name + " : operationRequest . " + slot + " = statusRequest") &&
    !!outputs?.includes("case ( . " + name + " , . " + slot + " ( let receipt ) ? ) : matched = ( receipt , .") &&
    send[1].includes("return value case . error ( let error ) : throw mapOperationError ( error . reason )");
}

// Each observation joins a public Swift declaration and its operation
// slot to concrete compiled callers. The selected function USRs and
// generated case references come from the same clean swiftc index.
/** @type {readonly [string, number, string, string, number, string, string, string, string, string][]} */
const rows = [
  ["Credentials", 25, "issue", "credentialIssue", 2002, "credential_issue",
    "CredentialIssueRequest", "CredentialIssueResult",
    "CredentialIssuanceTests:issuerIssueBuildsTheDeveloperFacingRequest", "CredentialIssuanceTests:issuerIssueRejectsAnIncompleteIssuanceResponse"],
  ["Credentials", 159, "validate", "credentialValidate", 2000, "credential_validate",
    "CredentialValidateRequest", "CredentialValidateResult",
    "CredentialsTests:credentialsValidateBuildsTypedOperationAndReturnsTypedResult", "CredentialsTests:credentialsValidateMapsStableCredentialError"],
  ["Dids", 23, "parse", "didParse", 1000, "did_parse",
    "DidParseRequest", "DidParseResult",
    "DidParseTests:testNativeDidParsePreservesEmptyComponentsAndUnrecognizedMethods", "DidParseTests:testDidParseRejectsSubstitutedCorrelatedResults"],
  ["Dids", 55, "dereference", "didDereference", 1001, "did_dereference",
    "DidDereferenceRequest", "DidDereferenceResult",
    "DidDereferenceTests:testDidCoreDocumentRoundTripsThroughNativeRuntime", "DidDereferenceTests:testCorrelatedDidCoreReplyCannotSubstituteTheDocument"],
  ["Dids", 93, "validate", "didValidate", 1002, "did_validate",
    "DidValidateRequest", "DidValidateResult",
    "DidValidateTests:testNativeDidValidationAcceptsAPortableDocumentDirectly", "DidValidateResultTests:swiftDidValidationRejectsMalformedProviderReports"],
  ["Dids", 120, "validate", "didValidate", 1002, "did_validate",
    "DidValidateRequest", "DidValidateResult",
    "DidValidateTests:testNativeDidValidationSeparatesValidAndInvalidDocuments", "DidValidateTests:testNativeDidValidationRejectsAnIncompleteRequest"],
  ["Dids", 158, "create", "didCreate", 1100, "did_create",
    "DidCreateRequest", "DidCreateResult",
    "DidsTests:didsCreateRoundTripPreservesTheDefaultProfileAndGenesisDocument", "DidsTests:didsCreateRejectsInvalidProviderDocument"],
  ["Dids", 207, "create", "didCreate", 1100, "did_create",
    "DidCreateRequest", "DidCreateResult",
    "DidWebTests:swiftDidWebLifecycleUsesCanonicalWireFields", "DidWebTests:swiftDidWebMapsTLSFailureToStableTypedError"],
  ["Dids", 266, "update", "didUpdate", 1101, "did_update",
    "DidUpdateRequest", "DidUpdateResult",
    "DidWebUpdateTests:testNativeDidWebUpdateInvokesTheConfiguredPublisher", "DidWebUpdateTests:testNativeDidWebUpdateRejectsMalformedIdentifierBeforeProvider"],
  ["Dids", 294, "deactivate", "didDeactivate", 1102, "did_deactivate",
    "DidDeactivateRequest", "DidDeactivateResult",
    "DidWebDeactivationTests:testNativeDidWebDeactivationRequiresProviderAcknowledgement", "DidWebDeactivationTests:testNativeDidWebDeactivationRejectsInvalidIdentifierBeforeProvider"],
  ["DidsEbsi", 18, "create", "didCreate", 1100, "did_create",
    "DidCreateRequest", "DidCreateResult",
    "DidEbsiTests:swiftDidEbsiLifecycleUsesCanonicalWireFields", "DidEbsiTests:swiftDidEbsiMapsUnauthorizedToStableTypedError"],
  ["DidsEbsi", 51, "validate", "didValidate", 1002, "did_validate",
    "DidValidateRequest", "DidValidateResult",
    "DidEbsiTests:swiftDidEbsiLifecycleUsesCanonicalWireFields", "DidEbsiTests:swiftDidEbsiRejectsOversizedDocumentBeforeExecution"],
  ["DidsEbsi", 85, "update", "didUpdate", 1101, "did_update",
    "DidUpdateRequest", "DidUpdateResult",
    "DidEbsiTests:swiftDidEbsiLifecycleUsesCanonicalWireFields", "DidEbsiTests:swiftDidEbsiRejectsMismatchedRegistryReceipt"],
  ["DidsResolve", 26, "resolve", "didResolve", 1003, "did_resolve",
    "DidResolveRequest", "DidResolveResult",
    "DidResolveTests:swiftDidResolveBehaviorAndRoundTripUseCanonicalTypes", "DidResolveTests:swiftDidResolveRejectsMalformedAndOversizedRequests"],
  ["Eudi", 20, "validateCatalogue", "eudiValidateCatalogue", 4000, "eudi_validate_catalogue",
    "EudiValidateCatalogueRequest", "EudiValidateCatalogueResult",
    "EudiTests:eudiCatalogueBuildsCanonicalOperationAndReturnsValidatedSummary", "EudiTests:eudiCatalogueMapsTypedErrorsAndRejectsContradictoryResults"],
  ["Eudi", 69, "validateRequirementRegistry", "eudiValidateRequirementRegistry", 4001, "eudi_validate_requirement_registry",
    "EudiValidateRequirementRegistryRequest", "EudiValidateRequirementRegistryResult",
    "EudiTests:eudiRegistryAndRequirementResolutionAreTypedAndCorrelated", "EudiTests:eudiRegistryAcceptsCorrectedDispositionCountsAndRejectsDrift"],
  ["Eudi", 98, "resolveRequirement", "eudiResolveRequirement", 4002, "eudi_resolve_requirement",
    "EudiResolveRequirementRequest", "EudiResolveRequirementResult",
    "EudiTests:eudiRegistryAndRequirementResolutionAreTypedAndCorrelated", "EudiTests:eudiRequirementResolutionRejectsNoncanonicalInputBeforeExecution"],
  ["MessagingPreKeys", 9, "discoverMessagingPreKeys", "didDiscoverMessagingPreKeys", 1140, "did_discover_messaging_pre_keys",
    "DidDiscoverMessagingPreKeysRequest", "DidDiscoverMessagingPreKeysResult",
    "MessagingPreKeyTests:testSignedHistoryAndMissingAuthorities", "MessagingPreKeyTests:testSignedHistoryAndMissingAuthorities"],
  ["MessagingPreKeys", 33, "designateMessagingPreKeys", "didDesignateMessagingPreKeys", 1141, "did_designate_messaging_pre_keys",
    "DidDesignateMessagingPreKeysRequest", "DidDesignateMessagingPreKeysResult",
    "MessagingPreKeyTests:testSignedHistoryAndMissingAuthorities", "MessagingPreKeyTests:testSignedHistoryAndMissingAuthorities"],
  ["MessagingPreKeys", 51, "rotateMessagingPreKeys", "didRotateMessagingPreKeys", 1142, "did_rotate_messaging_pre_keys",
    "DidRotateMessagingPreKeysRequest", "DidRotateMessagingPreKeysResult",
    "MessagingPreKeyTests:testSignedHistoryAndMissingAuthorities", "MessagingPreKeyTests:testSignedHistoryAndMissingAuthorities"],
  ["Presentations", 28, "record", "presentationPresent", 3001, "presentation_present",
    "PresentationPresentRequest", "PresentationPresentResult",
    "PresentationRecordTests:testNativeRecordPreservesThePreparedPresentationAndRoundTrips", "PresentationRecordTests:testNativeRecordRejectsExpiredAndMismatchedBindings"],
  ["Trust", 83, "evaluate", "trustEvaluate", 5000, "trust_evaluate",
    "TrustEvaluateRequest", "TrustEvaluationResult",
    "IssuerTrustTests:testLocalIssuerAuthority", "IssuerTrustTests:testIssuerTrustRejectsMalformedOrMisboundDecision"],
  ["Trust", 110, "ingest", "trustListIngest", 5001, "trust_list_ingest",
    "TrustListIngestRequest", "TrustListIngestResult",
    "TrustListIngestTests:trustListIngestRoundTripsGeneratedRequestAndReceipt", "TrustListIngestTests:trustListIngestRejectsMalformedAndMisboundResults"],
  ["Verifier", 48, "checkCredentialStatus", "credentialCheckStatus", 2001, "credential_check_status",
    "CredentialCheckStatusRequest", "CredentialCheckStatusResult",
    "CredentialsTests:verifierChecksSignedCredentialStatusThroughNativeRuntime", "CredentialsTests:verifierRejectsConclusiveStatusWithoutRequiredChecks"],
  ["Verifier", 70, "requestPresentation", "presentationCreateRequest", 3000, "presentation_create_request",
    "PresentationCreateRequest", "PresentationCreateResult",
    "CredentialsTests:verifierPreparesPresentationRequestThroughNativeRuntime", "CredentialsTests:verifierRejectsACorrelatedRecordWithChangedUnicodeState"],
  ["Verifier", 100, "evaluatePresentationPolicy", "presentationVerify", 3002, "presentation_verify",
    "PresentationVerifyRequest", "PresentationVerifyResult",
    "PresentationPolicyTests:testNativePolicyEvaluationAndRoundTrip", "PresentationPolicyTests:testPolicyEvaluatorRejectsContradictoryOrIncompleteReports"],
  ["DidKeyMutations", 9, "rotateKeys", "didRotateAllKeys", 1123, "did_rotate_all_keys",
    "DidRotateAllKeysRequest", "DidRotateAllKeysResult",
    "DidSelectedRotationTests:testNativeFullRotationReturnsTheSignedResult", "DidSelectedRotationTests:testNativeFullRotationRejectsMissingProofTimeBeforeProvider"],
  ["DidKeyMutations", 27, "rotateSelectedKeys", "didRotateSelectedKeys", 1120, "did_rotate_selected_keys",
    "DidRotateSelectedKeysRequest", "DidRotateSelectedKeysResult",
    "DidSelectedRotationTests:testNativeSelectedRotationReturnsTheSignedResult", "DidSelectedRotationTests:testNativeSelectedRotationRejectsAnUnknownMethodBeforeProvider"],
  ["DidKeyMutations", 132, "rotateRelationshipKeys", "didRotateRelationshipKeys", 1121, "did_rotate_relationship_keys",
    "DidRotateRelationshipKeysRequest", "DidRotateRelationshipKeysResult",
    "DidSelectedRotationTests:testNativeRoleRotationReturnsTheSignedResult", "DidSelectedRotationTests:testNativeRoleRotationRejectsMissingProofTimeBeforeProvider"],
  ["DidKeyMutations", 161, "replaceCompromisedKeys", "didReplaceCompromisedKeys", 1122, "did_replace_compromised_keys",
    "DidReplaceCompromisedKeysRequest", "DidReplaceCompromisedKeysResult",
    "DidSelectedRotationTests:testNativeRecoveryReturnsTheSignedResult", "DidSelectedRotationTests:testNativeRecoveryRejectsInsufficientAuthorityBeforeProvider"],
  ["DidKeyMutations", 230, "setKeyRelationships", "didSetKeyRelationships", 1124, "did_set_key_relationships",
    "DidSetKeyRelationshipsRequest", "DidSetKeyRelationshipsResult",
    "DidSelectedRotationTests:testNativeAssignmentReturnsTheSignedResult", "DidSelectedRotationTests:testNativeAssignmentRejectsAgreementKeyBeforeProvider"],
  ["Dids", 231, "update", "didUpdate", 1101, "did_update",
    "DidUpdateRequest", "DidUpdateResult",
    "DidsTests:didsLifecycleMapsEveryPublicOperation", "DidsTests:didsUpdateRejectsACorrelatedDocumentWithSubstitutedAuthority"],
  ["Verifier", 115, "verifyPresentationEvidence", "verifyPresentationEvidence", 3003, "verify_presentation_evidence",
    "VerifyPresentationEvidenceRequest", "VerifiedPresentationFact",
    "SignedPresentationVerificationTests:testVerifiesSignedPresentationAndPreservesProvenance", "SignedPresentationVerificationTests:testVerifiesSignedPresentationAndPreservesProvenance"],
  ["Eudi", 146, "validateNaturalPersonPid", "eudiValidateNaturalPersonPid", 4003, "eudi_validate_natural_person_pid",
    "EudiValidateNaturalPersonPidRequest", "EudiValidateNaturalPersonPidResult",
    "EudiPidNativeTests:naturalPersonPidFactsReachTheNativeValidator", "EudiPidNativeTests:naturalPersonPidFactsReachTheNativeValidator"],
  ["Eudi", 157, "validateLegalPersonPid", "eudiValidateLegalPersonPid", 4004, "eudi_validate_legal_person_pid",
    "EudiValidateLegalPersonPidRequest", "EudiValidateLegalPersonPidResult",
    "EudiPidNativeTests:legalPersonPidFactsReachTheNativeValidator", "EudiPidNativeTests:legalPersonPidFactsReachTheNativeValidator"],
  ["Eudi", 168, "validatePidIssuance", "eudiValidatePidIssuance", 4005, "eudi_validate_pid_issuance",
    "EudiValidatePidIssuanceRequest", "EudiValidatePidIssuanceResult",
    "EudiPidNativeTests:pidIssuanceFactsReachTheNativeValidator", "EudiPidNativeTests:pidIssuanceFactsReachTheNativeValidator"],
  ["Eudi", 179, "validatePidAllocation", "eudiValidatePidAllocation", 4006, "eudi_validate_pid_allocation",
    "EudiValidatePidAllocationRequest", "EudiValidatePidAllocationResult",
    "EudiPidNativeTests:pidAllocationFactsReachTheNativeValidator", "EudiPidNativeTests:pidAllocationFactsReachTheNativeValidator"],
  ["Eudi", 190, "validatePidRevocation", "eudiValidatePidRevocation", 4007, "eudi_validate_pid_revocation",
    "EudiValidatePidRevocationRequest", "EudiValidatePidRevocationResult",
    "EudiPidNativeTests:pidRevocationFactsReachTheNativeValidator", "EudiPidNativeTests:pidRevocationFactsReachTheNativeValidator"],
  ["Credentials", 300, "suspend", "credentialSuspend", 2003, "credential_suspend",
    "CredentialStatusChangeRequest", "CredentialStatusChangeResult",
    "IssuerStatusTests:swiftIssuerSuspendsAndReactivatesDurableStatusThroughFfi", "IssuerStatusTests:swiftIssuerSuspendsAndReactivatesDurableStatusThroughFfi"],
  ["Credentials", 308, "reactivate", "credentialReactivate", 2004, "credential_reactivate",
    "CredentialStatusChangeRequest", "CredentialStatusChangeResult",
    "IssuerStatusTests:swiftIssuerSuspendsAndReactivatesDurableStatusThroughFfi", "IssuerStatusTests:swiftIssuerSuspendsAndReactivatesDurableStatusThroughFfi"],
  ["Credentials", 316, "revoke", "credentialRevoke", 2005, "credential_revoke",
    "CredentialStatusChangeRequest", "CredentialStatusChangeResult",
    "IssuerStatusTests:swiftIssuerRevokesAndVerifiesDurableStatusThroughFfi", "IssuerStatusTests:swiftIssuerRevokesAndVerifiesDurableStatusThroughFfi"],
];

/** @param {Sources} src */
function approvedSwiftProjections(src) {
  if (!src.trackedFiles.has(schema) ||
      !src.generatorInputs?.has("scripts/generation/generate-abi-status.mjs") ||
      !src.generatorInputs.has("scripts/generation/generate-sdk-diagnostics.mjs")) return false;
  const projections = [...src.generated].filter(file => file.endsWith(".swift")).sort();
  if (projections.some(file => !src.trackedFiles.has(file)) || !src.generated.has(types) ||
      !src.generated.has(client + "RustCAbiStatus.swift") || !src.generated.has("bindings/ffi/src/status.rs") ||
      createHash("sha256").update(projections.join("\0")).digest("hex") !==
        "b5992e5c4c837fc0e2c188679c182c5a1da90e55d66d66aa92c295510eef66c8") return false;
  return true;
}

/** @param {Sources} src */
function replay(src) {
  if (!src.readBytes || !approvedSwiftProjections(src)) return false;
  const suite = verifiedInstalledGraph(src.trackedFiles, src.readText);
  if (!suite) return false;
  // Bind raw fixture bytes and every lock alongside the observed executable,
  // loaded library, indexed selectors and their execution results. The suite
  // digest alone cannot transfer these observations to a later native build.
  const library = "5d8fdd36243fc51e5f08b95f5d6c3b483034331b279a8d3d00ec6c4664d5cf52";
  const binary = "01c300e009a4a0e702ed60f0b048c176ca247d5fb8bc3d7d3ac4d52d87421491";
  const evidence = "bc0082a6f8142e28ab0f36b076f2a23286e2a4200019d3a6ee1ec0aa4928bf29";
  const digest = createHash("sha256").update(library).update(binary).update(evidence).update(JSON.stringify(rows));
  for (const file of [...src.trackedFiles].sort()) {
    if (!file.endsWith("Cargo.lock") && !file.startsWith("bindings/ffi/") &&
        !file.startsWith("crates/proto/") && !file.startsWith("packages/swift/") && !file.startsWith("gen/swift/") &&
        !file.startsWith("examples/quickstart/fixtures/") && !file.startsWith("conformance/fixtures/upstream/") &&
        file !== "Package.resolved" && file !== ".github/workflows/swift-package-preflight.yml") continue;
    digest.update(file).update("\0").update(createHash("sha256").update(src.readBytes(file)).digest());
  }
  const original = dispatchFingerprint("swift", suite, digest.digest("hex"));
  if (original !== "ec39f1d3bbac5c7bbce01a6fcc36431fe7102c1666e7a0d94086792ca5d4808e") return false;
  const calls = "9d26e4881c51109a455f505b3abc533382132ddbc88be6b24a0b73cd6d4eeef0";
  return createHash("sha256").update(["identity/swift-delegation/v1", suite, original, calls,
    JSON.stringify(delegated)].join("\0")).digest("hex") ===
    "741ed9141f4a01fbf2d6fafc79095d7276c4eb3aa1ea9c192618d8270543b5ca";
}

/** @param {Sources} src @param {string} file @param {string[]} terms */
function contains(src, file, ...terms) {
  if (!src.trackedFiles.has(file)) return false;
  const text = src.readText(file);
  return terms.every(term => text.includes(term));
}

/** @param {Sources} src */
function runtime(src) {
  return contains(src, ".github/workflows/swift-package-preflight.yml",
    "run: swift test", 'REALLYME_IDENTITY_SWIFTPM_RUNTIME_FFI: "1"', "REALLYME_IDENTITY_FFI_LIBRARY_PATH:") &&
    contains(src, "Package.swift", "packages/swift/Tests/ReallyMeTests", "packages/swift/Sources/ReallyMe") &&
    contains(src, client + "IdentityOperations.swift", "response = try selected.executeV1(request)",
      "try validateIdentityResponse(request: request, response: response)",
      "requestBytes = try request.serializedBytes()", '"reallyme_identity_execute_operation_v1"',
      "return executeFunction(input.baseAddress, input.count, output, capacity, length)",
      "return try readNativeMessage { output, capacity, written in") &&
    contains(src, client + "Dids.swift", "request.operation = operation", "return try operations.executeV1(request)") &&
    contains(src, client + "Verifier.swift", "let response = try operations.executeV1(operation)");
}

/** @param {string} proto @param {string} swift @param {string} side @param {string} slot
 * @param {number} number @param {string} wire @param {string} message */
function projectedCase(proto, swift, side, slot, number, wire, message) {
  const owner = "IdentityOperation" + side;
  const block = proto.split("message " + owner + " {")[1]?.split("\n}")[0];
  const field = "    " + message + " " + wire + " = " + number;
  if (!block?.split("\n").some(line => line === field + ";" || line === field + " [debug_redact = true];"))
    return false;
  const symbol = "ReallyMeIdentityProto" + owner;
  const declaration = swift.split("struct " + symbol + ":")[1]?.split("\n}")[0];
  const decoder = swift.split("extension " + symbol + ": SwiftProtobuf.Message")[1]?.split("\n}")[0];
  const branch = decoder?.split("case " + number + ": try {")[1]?.split("}()")[0];
  const assignment = side === "Request" ? "_storage._operation" : "self.result";
  return declaration?.includes("case " + slot + "(ReallyMeIdentityProto" + message + ")") &&
    branch?.includes("var v: ReallyMeIdentityProto" + message + "?") && branch.includes(assignment + " = ." + slot + "(v)");
}

/** @param {Sources} src @param {string} callable */
function consumer(src, callable) {
  const [file, method] = callable.split(":");
  return file && method && contains(src, tests + file + ".swift", "func " + method + "(");
}

/** @param {Sources} src @param {Sites} sites */
export function swiftReceipts(src, sites) {
  if (!replay(src) || !runtime(src)) return false;
  const proto = src.readText(schema);
  const swift = src.readText(types);
  /** @type {Sites} */
  const confirmed = new Map();
  for (const [file, line, method, slot, number, wire, input, output, success, failure] of rows) {
    const path = client + file + ".swift";
    if (!src.trackedFiles.has(path) || src.generated.has(path) ||
        !projectedCase(proto, swift, "Request", slot, number, wire, input) ||
        !projectedCase(proto, swift, "Result", slot, number, wire, output) ||
        !consumer(src, success) || !consumer(src, failure)) return false;
    const site = swiftOperationSite(src.readText(path), line, method, slot, src.readText(client + "Dids.swift"));
    if (site === undefined) return false;
    const indices = confirmed.get(path) ?? new Set();
    if (indices.has(site)) return false;
    indices.add(site);
    confirmed.set(path, indices);
  }
  if (!delegatedSites(src, confirmed)) return false;
  for (const [path, indices] of confirmed) sites.set(path, indices);
  return true;
}

// These overloads have compiled call edges into an operation above. Wallet
// dispatch instead uses its own generated oneofs and scoped provider. The
// observation binds the external schema, both generated selectors, the
// intervening calls and the actual success and failure assertions.
/** @type {[string, number, string, string, number, string, string, string][]} */
const delegated = [
  ["Dids", 15, "parse", "didParse", 0, "try parse ( ReallyMeDidParseRequest ( didURL : didURL ) , context : context )",
    "DidParseTests:testNativeDidUrlRoundTripPreservesComponents", "DidParseTests:testNativeDidParseMapsMalformedInputToInvalidInput"],
  ["Dids", 45, "dereference", "didDereference", 0, "try dereference ( ReallyMeDidDereferenceRequest ( document : document , didURL : didURL ) , context : context )",
    "DidDereferenceTests:testNativeDidDereferenceSelectsOnlyTheNamedResource", "DidDereferenceTests:testNativeDidDereferenceRejectsAmbiguousAndMalformedInput"],
  ["Dids", 112, "validate", "didValidate", 0, "try validate ( ReallyMeDidValidateRequest ( document : document ) , context : context )",
    "DidValidateTests:testNativeDidValidationAcceptsAPortableDocumentDirectly", "DidValidateResultTests:swiftDidValidationRejectsMalformedProviderReports"],
  ["Credentials", 17, "issue", "credentialIssue", 0, "try issue ( CredentialRequestEncoding . makeCredentialIssueRequest ( request ) , context : context )",
    "CredentialIssuanceTests:issuerIssueBuildsTheDeveloperFacingRequest", "CredentialIssuanceTests:issuerIssueRejectsAnIncompleteIssuanceResponse"],
  ["Credentials", 292, "verify", "credentialValidate", 0, "try validate ( CredentialRequestEncoding . makeCredentialVerifyRequest ( request ) , context : context )",
    "CredentialsTests:credentialValidationReplaysSignedDecisions", "CredentialsTests:credentialValidationReplaysSignedDecisions"],
  ["Verifier", 40, "verifyCredential", "credentialValidate", 0, "try ReallyMeCredentials ( operations : operations ) . verify ( request , context : context )",
    "CredentialsTests:verifierBuildsTheDeveloperFacingRequest", "CredentialsTests:verifierRejectsAContradictoryDecision"],
  ["Issuer", 44, "issue", "credentialIssue", 0, "try credentials . issue ( request , context : context )",
    "CredentialIssuanceTests:issuerIssueBuildsTheDeveloperFacingRequest", "CredentialIssuanceTests:issuerIssueRejectsAnIncompleteIssuanceResponse"],
  ["Issuer", 52, "issueMdoc", "credentialIssue", 0, "guard request . format = = . mdoc else { throw . invalidInput } return try credentials . issue ( request , context : context )",
    "MdocIssuanceTests:issueMdocPreservesDeviceBoundDelivery", "MdocIssuanceTests:issueMdocPreservesDeviceBoundDelivery"],
  ["Issuer", 61, "suspend", "credentialSuspend", 0, "try credentials . suspend ( request , context : context )",
    "IssuerStatusTests:swiftIssuerSuspendsAndReactivatesDurableStatusThroughFfi", "IssuerStatusTests:swiftIssuerSuspendsAndReactivatesDurableStatusThroughFfi"],
  ["Issuer", 92, "reactivate", "credentialReactivate", 0, "try credentials . reactivate ( request , context : context )",
    "IssuerStatusTests:swiftIssuerSuspendsAndReactivatesDurableStatusThroughFfi", "IssuerStatusTests:swiftIssuerSuspendsAndReactivatesDurableStatusThroughFfi"],
  ["Issuer", 118, "revoke", "credentialRevoke", 0, "try credentials . revoke ( request , context : context )",
    "IssuerStatusTests:swiftIssuerRevokesAndVerifiesDurableStatusThroughFfi", "IssuerStatusTests:swiftIssuerRevokesAndVerifiesDurableStatusThroughFfi"],
  ["WalletOperations", 75, "updateLifecycle", "applyWalletLifecycleEvent", 1003, "try transition ( evidence , idempotencyKey : idempotencyKey , deletion : false )",
    "WalletOpenTests:walletTransitionRequiresSeparateDeletionIntent", "WalletOpenTests:walletTransitionRequiresSeparateDeletionIntent"],
  ["WalletOperations", 82, "delete", "applyWalletLifecycleEvent", 1003, "try transition ( evidence , idempotencyKey : idempotencyKey , deletion : true )",
    "WalletOpenTests:walletTransitionRequiresSeparateDeletionIntent", "WalletOpenTests:walletTransitionRequiresSeparateDeletionIntent"],
  ["WalletOperations", 121, "getLifecycle", "getWalletLifecycleRecord", 1002, "",
    "WalletOpenTests:walletReadLifecycleIsUnitScoped", "WalletOpenTests:walletReadLifecycleIsUnitScoped"],
  ["WalletOperations", 141, "create", "putWalletLifecycleRecord", 1001, "",
    "WalletOpenTests:walletCreateNativeUsesScopedRuntimeAndReplaysGeneratedResult", "WalletOpenTests:walletCreateRejectsInvalidInputBeforeSelectingProvider"],
  ["WalletCredentialImport", 36, "deleteCredential", "deleteCredentialRecord", 2004, "",
    "WalletOperationsTests:walletDeletesOneCredential", "WalletOperationsTests:walletDeletesOneCredential"],
  ["WalletCredentialImport", 50, "getCredential", "getCredentialRecord", 2002, "",
    "WalletOperationsTests:walletReadPreservesTheGeneratedCredentialRecord", "WalletOperationsTests:walletReadAndImportRejectNonidenticalCredentialIDs"],
];

const walletTypes = "gen/swift/wallet/reallyme_wallet_v1_wallet_operation.pb.swift";

/** @param {string} swift @param {string} slot @param {number} number */
function walletCase(swift, slot, number) {
  const key = "ReallyMeWalletProto" + slot[0]?.toUpperCase() + slot.slice(1);
  return ["Request", "Result"].every(side => {
    const owner = "ReallyMeWalletProtoWalletOperation" + side;
    const value = key + (side === "Request" ? "Request" : "Response");
    const property = side === "Request" ? "operation" : "result";
    const type = swift.split("struct " + owner + ":")[1]?.split("\n}")[0];
    const decoder = swift.split("extension " + owner + ": SwiftProtobuf.Message")[1]?.split("\n}")[0];
    const arm = decoder?.split("case " + number + ": try {")[1]?.split("}()")[0];
    return type?.includes("case " + slot + "(" + value + ")") &&
      arm?.includes("var v: " + value + "?") && arm.includes("self." + property + " = ." + slot + "(v)");
  });
}

/** @param {string} call @param {string[]} words @param {string} slot @param {string} expected */
function walletDispatch(call, words, slot, expected) {
  if (slot === "applyWalletLifecycleEvent") {
    if (call !== expected) return false;
    call = privateBody(words, "transition ( _ evidence : ReallyMeWalletProtoWalletLifecycleEvidenceRecord , " +
      "idempotencyKey : [ UInt8 ] , deletion : Bool ) throws ( ReallyMeError ) - > ReallyMeWalletProtoWalletOperationResponse");
  }
  if (call.includes("idempotencyKey") && !call.includes("try validateWalletIdempotencyKey ( idempotencyKey )")) return false;
  const direct = call.includes("request . operation = . " + slot + " (");
  if (!direct && !call.includes("$0 . " + slot + " = . with {")) return false;
  if (slot === "deleteCredentialRecord") return call.endsWith("return try executeV1 ( request )");
  return call.includes("try executeV1 ( ") && call.includes("if case . result ( let result ) ? = response . outcome") &&
    (call.includes("result . " + slot + " .") || call.includes("case . " + slot + " ( let value ) ? = result . result"));
}

/** @param {string} source @param {number} line @param {string} name @param {string} slot
 * @param {number} number @param {string} expected @param {string} wallet */
export function swiftDelegatedSite(source, line, name, slot, number, expected, wallet) {
  const item = publicMethod(source, line, name);
  if (!item) return;
  const call = item.body.join(" ");
  if (number) {
    if (!walletCase(wallet, slot, number) || !walletDispatch(call, item.words, slot, expected)) return;
  } else if (call !== expected || !rows.some(row => row[3] === slot)) return;
  return item.site;
}

/** @param {Sources} src @param {Sites} confirmed */
function delegatedSites(src, confirmed) {
  if (!src.trackedFiles.has(walletTypes) || !src.generated.has(walletTypes)) return false;
  const wallet = src.readText(walletTypes);
  for (const [file, line, name, slot, number, expected, success, failure] of delegated) {
    const path = client + file + ".swift";
    if (!src.trackedFiles.has(path) || src.generated.has(path) ||
        !consumer(src, success) || !consumer(src, failure)) return false;
    const site = swiftDelegatedSite(src.readText(path), line, name, slot, number, expected, wallet);
    if (site === undefined) return false;
    const indices = confirmed.get(path) ?? new Set();
    if (indices.has(site)) return false;
    indices.add(site);
    confirmed.set(path, indices);
  }
  return true;
}
