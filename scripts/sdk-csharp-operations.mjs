// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { dispatchFingerprint, verifiedInstalledGraph } from "./sdk-test-programs.mjs";
import { tokenize } from "./protobuf-lex.mjs";

/** @typedef {{trackedFiles:ReadonlySet<string>, readText:(path:string)=>string, generated:ReadonlySet<string>,
 * readBytes?:(path:string)=>Uint8Array, generatorInputs?:ReadonlySet<string>}} Sources
 * @typedef {Map<string,Set<number>>} Sites */

const sdk = "packages/csharp/";
const code = sdk + "src/ReallyMe.Identity/";
const types = code + "Generated/reallyme/identity/v1/Identity.cs";
const workflow = ".github/workflows/dotnet-package.yml";

// Compile the producer and its xUnit project together before accepting a
// new receipt. Roslyn's resolved symbol (including overload) must bind
// to the same generated request, result case and response property.
// Only exercised overloads with a separate typed rejection are listed.
/** @type {readonly [string, number, string, string, number, string, string, string, string][]} */
const methods = [
  ["MessagingPreKeys", 12, "DiscoverMessagingPreKeys", "DidDiscoverMessagingPreKeys", 1140, "DidDiscoverMessagingPreKeysRequest", "DidDiscoverMessagingPreKeysResult",
    "MessagingPreKeyTests:SignedHistoryAndMissingAuthorities", "MessagingPreKeyTests:SignedHistoryAndMissingAuthorities"],
  ["MessagingPreKeys", 35, "DesignateMessagingPreKeys", "DidDesignateMessagingPreKeys", 1141, "DidDesignateMessagingPreKeysRequest", "DidDesignateMessagingPreKeysResult",
    "MessagingPreKeyTests:SignedDesignationAndRotation", "MessagingPreKeyTests:SignedDesignationAndRotation"],
  ["MessagingPreKeys", 56, "RotateMessagingPreKeys", "DidRotateMessagingPreKeys", 1142, "DidRotateMessagingPreKeysRequest", "DidRotateMessagingPreKeysResult",
    "MessagingPreKeyTests:SignedDesignationAndRotation", "MessagingPreKeyTests:SignedDesignationAndRotation"],
  ["DidsEbsi", 54, "Validate", "DidValidate", 1002, "DidValidateRequest", "DidValidateResult",
    "DidEbsiTests:DidEbsiLifecycleUsesAuthenticatedCanonicalWireFields", "DidEbsiTests:DidEbsiRejectsOversizedDocumentsAndMismatchedReceipts"],
  ["DidsEbsi", 104, "Update", "DidUpdate", 1101, "DidUpdateRequest", "DidUpdateResult",
    "DidEbsiTests:DidEbsiLifecycleUsesAuthenticatedCanonicalWireFields", "DidEbsiTests:DidEbsiRejectsOversizedDocumentsAndMismatchedReceipts"],
  ["Dids", 60, "Create", "DidCreate", 1100, "DidCreateRequest", "DidCreateResult",
    "DidWebTests:DidWebCreationRoundTripPreservesThePublicationRequest", "DidWebTests:DidWebCreationRejectsAnInvalidIdentifierBeforeProvider"],
  ["Dids", 96, "Resolve", "DidResolve", 1003, "DidResolveRequest", "DidResolveResult",
    "DidResolveTests:ResolveReturnsTheValidatedProviderResult", "DidResolveTests:ResolveRejectsMalformedAndOversizedIdentifiers"],
  ["Dids", 155, "Parse", "DidParse", 1000, "DidParseRequest", "DidParseResult",
    "DidParseTests:NativeDidParseRoundTripPreservesExactComponents", "DidParseTests:NativeDidParseReturnsInvalidInputForMalformedIdentifiers"],
  ["Dids", 171, "Dereference", "DidDereference", 1001, "DidDereferenceRequest", "DidDereferenceResult",
    "DidDereferenceTests:DidCoreDocumentRoundTripsThroughNativeRuntime", "DidDereferenceTests:DistinguishMissingResourceFromUnsupportedPath"],
  ["Dids", 238, "Validate", "DidValidate", 1002, "DidValidateRequest", "DidValidateResult",
    "DidValidateTests:NativeDidValidationSeparatesValidAndInvalidDocuments", "DidValidateTests:NativeDidValidationRejectsAnIncompleteRequest"],
  ["Dids", 275, "Update", "DidUpdate", 1101, "DidUpdateRequest", "DidUpdateResult",
    "DidServiceUpdateTests:SignedReplacementAndClear", "DidServiceUpdateTests:SignedReplacementAndClear"],
  ["Dids", 303, "Update", "DidUpdate", 1101, "DidUpdateRequest", "DidUpdateResult",
    "DidWebTests:DidWebLifecycleUsesCanonicalWireFields", "DidWebTests:DidWebUpdateRejectsMalformedIdentifierBeforeProvider"],
  ["Dids", 325, "RotateKeys", "DidRotateAllKeys", 1123, "DidRotateAllKeysRequest", "DidRotateAllKeysResult",
    "DidSelectedRotationTests:FullRotationReturnsTheSignedNativeResult", "DidSelectedRotationTests:FullRotationRejectsMissingProofTimeBeforeProvider"],
  ["Dids", 338, "RotateSelectedKeys", "DidRotateSelectedKeys", 1120, "DidRotateSelectedKeysRequest", "DidRotateSelectedKeysResult",
    "DidSelectedRotationTests:SelectedRotationReturnsTheSignedNativeResult", "DidSelectedRotationTests:SelectedRotationRejectsAnUnknownMethodBeforeProvider"],
  ["Dids", 355, "RotateRelationshipKeys", "DidRotateRelationshipKeys", 1121, "DidRotateRelationshipKeysRequest", "DidRotateRelationshipKeysResult",
    "DidSelectedRotationTests:RoleRotationReturnsTheSignedNativeResult", "DidSelectedRotationTests:RoleRotationRejectsMissingProofTimeBeforeProvider"],
  ["Dids", 382, "ReplaceCompromisedKeys", "DidReplaceCompromisedKeys", 1122, "DidReplaceCompromisedKeysRequest", "DidReplaceCompromisedKeysResult",
    "DidSelectedRotationTests:RecoveryReturnsTheSignedNativeResult", "DidSelectedRotationTests:RecoveryRejectsInsufficientAuthorityBeforeProvider"],
  ["Dids", 399, "SetKeyRelationships", "DidSetKeyRelationships", 1124, "DidSetKeyRelationshipsRequest", "DidSetKeyRelationshipsResult",
    "DidSelectedRotationTests:AssignmentReturnsTheSignedNativeResult", "DidSelectedRotationTests:AssignmentRejectsAgreementKeyBeforeProvider"],
  ["Dids", 439, "Deactivate", "DidDeactivate", 1102, "DidDeactivateRequest", "DidDeactivateResult",
    "DidWebTests:DidWebLifecycleUsesCanonicalWireFields", "DidWebTests:DidWebDeactivationRejectsAnInvalidIdentifierBeforeProvider"],
  ["Eudi", 24, "ValidateCatalogue", "EudiValidateCatalogue", 4000, "EudiValidateCatalogueRequest", "EudiValidateCatalogueResult",
    "EudiTests:CatalogueValidationRunsThroughTheLocalRuntime", "EudiTests:CatalogueValidationRejectsInvalidInput"],
  ["Eudi", 84, "ResolveRequirement", "EudiResolveRequirement", 4002, "EudiResolveRequirementRequest", "EudiResolveRequirementResult",
    "EudiTests:RequirementRegistryAndResolutionRunThroughTheLocalRuntime", "EudiTests:RequirementResolutionRejectsUnknownIdentifier"],
  ["Eudi", 158, "ValidatePidIssuance", "EudiValidatePidIssuance", 4005, "EudiValidatePidIssuanceRequest", "EudiValidatePidIssuanceResult",
    "EudiTests:PidIssuanceValidationRunsThroughTheLocalRuntime", "EudiTests:PidIssuanceValidationRunsThroughTheLocalRuntime"],
  ["Verifier", 202, "EvaluatePresentationPolicy", "PresentationVerify", 3002, "PresentationVerifyRequest", "PresentationVerifyResult",
    "SdkTests:PresentationPolicyEnforcesIssuerTrustThroughNativeRuntime", "SdkTests:PresentationPolicyEnforcesIssuerTrustThroughNativeRuntime"],
  ["Verifier", 246, "RequestPresentation", "PresentationCreateRequest", 3000, "PresentationCreateRequest", "PresentationCreateResult",
    "SdkTests:VerifierPreparesMdocDeviceRequest", "SdkTests:VerifierPreparesPresentationRequestThroughNativeRuntime"],
  ["Trust", 126, "Evaluate", "TrustEvaluate", 5000, "TrustEvaluateRequest", "TrustEvaluationResult",
    "IssuerTrustTests:EvaluatesConfiguredIssuerAuthority", "IssuerTrustTests:EvaluatesConfiguredIssuerAuthority"],
];

/** @param {Sources} src */
function replay(src) {
  const schema = "crates/proto/proto/reallyme/identity/v1/identity.proto";
  if (!src.readBytes || !src.trackedFiles.has(schema) || !src.generated.has(types) ||
      !src.generatorInputs?.has("scripts/generation/generate-did-requests.mjs")) return false;
  if (createHash("sha256").update(src.readBytes(schema)).digest("hex") !==
      "6dde6904ac599ef5b9e24d6ce6e36c1dae03467d96cb376283a6ed48b4a1ba03") return false;
  const suite = verifiedInstalledGraph(src.trackedFiles, src.readText);
  if (!suite) return false;
  // These client tests ran against the installed native library. A new
  // native binary, call table or client requires a new paired replay.
  const testedLibrary = "c50c4008d646e423637c270d995e1e01481207441dca17f311610cf4597dc6ff";
  const testedProgram = "514ba8fc00ab9e98195773178ce7929c83e6d6b2a1fdbc11417685f44c1ea8cd";
  const graph = createHash("sha256").update(testedLibrary).update(testedProgram).update(JSON.stringify(methods));
  for (const file of [...src.trackedFiles].sort()) {
    if (!file.endsWith("Cargo.lock") && !file.startsWith("bindings/ffi/") &&
        !file.startsWith("crates/proto/proto/") && file !== "contracts/public-api/operations.yaml" &&
        file !== workflow && !file.startsWith(sdk) &&
        !file.startsWith("crates/proto/tests/fixtures/") && !file.startsWith("examples/quickstart/")) continue;
    graph.update(file).update("\0").update(createHash("sha256").update(src.readBytes(file)).digest());
  }
  return dispatchFingerprint("csharp", suite, graph.digest("hex")) ===
    "18bb2634ebeb0e03d6088321d31ebb0e6dd10c13428fbb0da82e0c0420f7ad4f";
}

/** @param {Sources} src @param {string} file @param {string[]} terms */
function contains(src, file, ...terms) {
  if (!src.trackedFiles.has(file)) return false;
  const text = src.readText(file);
  return terms.every(term => text.includes(term));
}

/** @param {Sources} src */
function runtime(src) {
  return contains(src, workflow,
    "dotnet test --project tests/ReallyMe.Identity.Tests/ReallyMe.Identity.Tests.csproj --configuration Release --no-restore") &&
    contains(src, code + "Operations.cs", "setOperation(request);", "var encoded = Serialize(request);",
      "_executor.Execute(encoded,", "throw new ReallyMeException(MapOperationError(response.Error.Reason));",
      "response.Result.ResultCase != expectedResult", "return selectResult(response.Result).Clone();") &&
    contains(src, code + "Errors.cs", "public sealed class ReallyMeException : Exception",
      "public ReallyMeErrorCode Code { get; }");
}

/** @param {Sources} src @param {string} test */
function consumer(src, test) {
  const [file, method] = test.split(":");
  if (!file || !method) return false;
  return contains(src, sdk + "tests/ReallyMe.Identity.Tests/" + file + ".cs", "public void " + method + "(");
}

/** @param {string} text @param {string} role @param {string} slot @param {number} field @param {string} value */
function shape(text, role, slot, field, value) {
  const start = text.indexOf("public sealed partial class IdentityOperation" + role + " :");
  const end = text.indexOf("\n  }", start);
  if (start < 0 || end < 0) return false;
  const message = text.slice(start, end);
  return message.includes("public const int " + slot + "FieldNumber = " + field + ";") &&
    message.includes("public global::ReallyMe.Protocol.Identity.V1." + value + " " + slot + " {");
}

// A lexical cross-check only. Never infer a receipt from a method name,
// a source line, or a matched selector without the compiled graph.
/** @param {string} source @param {number} line @param {string} name @param {string} slot */
export function csharpOperationSite(source, line, name, slot) {
  let invalid = false;
  const tokens = tokenize(source, "cs", () => { invalid = true; });
  if (invalid) return;
  const site = tokens.findIndex(token => token.line === line && token.value === "public");
  if (site < 0) return;
  const words = tokens.map(token => token.value);
  const signature = words.indexOf("(", site);
  if (signature < 0 || words[signature - 1] !== name || tokens[signature - 1]?.line !== line) return;
  const start = words.indexOf("{", signature);
  if (start < 0 || words.slice(signature, start).includes(";")) return;
  let depth = 1;
  for (let i = start + 1; i < words.length; i++) {
    if (words[i] === "{") depth++;
    if (words[i] === "}" && --depth === 0) {
      if (dispatch(words.slice(start + 1, i), slot)) return site;
      return;
    }
  }
}

/** @param {string[]} words @param {string} slot */
function dispatch(words, slot) {
  const text = words.join(" ");
  const calls = text.split("_operations . Execute ( ");
  if (calls.length !== 2 || !calls[1]) return false;
  const select = " , IdentityProto . IdentityOperationResult . ResultOneofCase . " + slot + " , ";
  const [request, result] = calls[1].split(select);
  if (!request || !result) return false;
  const param = request.split(" ")[0];
  if (!param || !request.startsWith(param + " = > " + param + " . " + slot + " = ")) return false;
  const receiver = result.split(" ")[0];
  if (!receiver || !result.startsWith(receiver + " = > ")) return false;
  const getter = receiver + " . " + slot;
  return result.startsWith(receiver + " = > " + getter + " , ") ||
    result.startsWith(receiver + " = > RequireValidationResult ( " + getter + " ) , ");
}

/** @param {Sources} src @param {Sites} sites */
export function csharpReceipts(src, sites) {
  if (!replay(src) || !runtime(src)) return false;
  const generated = src.readText(types);
  /** @type {Sites} */
  const accepted = new Map();
  for (const [file, line, name, slot, field, request, result, success, failure] of methods) {
    if (!consumer(src, success) || !consumer(src, failure) ||
        !shape(generated, "Request", slot, field, request) || !shape(generated, "Result", slot, field, result)) return false;
    const path = code + file + ".cs";
    if (!src.trackedFiles.has(path)) return false;
    const index = csharpOperationSite(src.readText(path), line, name, slot);
    if (index === undefined) return false;
    const indices = accepted.get(path) ?? new Set();
    indices.add(index);
    accepted.set(path, indices);
  }
  for (const [file, indices] of accepted) sites.set(file, indices);
  return true;
}
