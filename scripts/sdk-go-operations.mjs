// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { dispatchFingerprint, verifiedInstalledGraph } from "./sdk-test-programs.mjs";
import { tokenize } from "./protobuf-lex.mjs";

/** @typedef {{trackedFiles:ReadonlySet<string>, readText:(path:string)=>string, generated:ReadonlySet<string>,
 * readBytes?:(path:string)=>Uint8Array, generatorInputs?:ReadonlySet<string>}} Sources
 * @typedef {Map<string,Set<number>>} Sites */

const ci = ".github/workflows/";

/** @param {Sources} src @param {string} file @param {string[]} terms */
function has(src, file, ...terms) {
  if (!src.trackedFiles.has(file)) return false;
  const text = src.readText(file);
  return terms.every((term) => text.includes(term));
}

// Each row binds a compiled selector chain to its oneof, activation and
// rejection tests. Some tests exercise both outcomes. These are source
// identities reviewed against go/types and per-test execution counts.
// The dispatch, not just the public wrapper, must reach the runtime.
/** @type {readonly [string, string, string, string[]][]} */
const goOperations = [
  ["DidResolve", "TestGoDIDResolveBehavior", "TestGoDIDResolveInvalidInputAndStableErrors",
    ["dids:DIDs.Resolve"]],
  ["DidParse", "TestDIDParsePreservesAbsentAndExplicitlyEmptyComponents", "TestDIDParseRejectsMalformedAndInvalidIdentifiers",
    ["dids:DIDs.Parse"]],
  ["DidDereference", "TestDIDCoreDocumentRoundTripsThroughNativeRuntime", "TestDIDDereferenceRejectsAmbiguousAndMissingDocuments",
    ["dids:DIDs.Dereference"]],
  ["DidValidate", "TestDIDValidationSeparatesValidAndInvalidDocuments", "TestDIDValidationRejectsIncompleteRequests",
    ["dids:DIDs.Validate"]],
  ["DidUpdate", "TestGoDIDWebLifecycleUsesCanonicalWireFields", "TestDIDWebUpdateRejectsAMalformedIdentifier",
    ["dids:DIDs.Update"]],
  ["DidDeactivate", "TestGoDIDWebLifecycleUsesCanonicalWireFields", "TestDIDWebDeactivationRejectsAnInvalidIdentifier",
    ["dids:DIDs.Deactivate"]],
  ["DidCreate", "TestGoDIDWebLifecycleUsesCanonicalWireFields", "TestDIDWebCreationRejectsAnInvalidIdentifier",
    ["dids_create:DIDs.CreateWeb"]],
  ["DidRotateAllKeys", "TestAllKeyRotationReturnsTheSignedNativeResult", "TestAllKeyRotationRejectsMissingProofTimeBeforeProvider",
    ["dids:DIDs.RotateKeys"]],
  ["DidRotateSelectedKeys", "TestSelectedRotationReturnsTheSignedNativeResult", "TestSelectedRotationRejectsAnUnknownMethodBeforeProvider",
    ["dids:DIDs.RotateSelectedKeys"]],
  ["DidRotateRelationshipKeys", "TestRoleRotationReturnsTheSignedNativeResult", "TestRoleRotationRejectsMissingProofTimeBeforeProvider",
    ["dids:DIDs.RotateRelationshipKeys"]],
  ["DidReplaceCompromisedKeys", "TestRecoveryReturnsTheSignedNativeResult", "TestRecoveryRejectsInsufficientAuthorityBeforeProvider",
    ["dids:DIDs.ReplaceCompromisedKeys"]],
  ["DidSetKeyRelationships", "TestAssignmentReturnsTheSignedNativeResult", "TestAssignmentRejectsAgreementKeyBeforeProvider",
    ["dids:DIDs.SetKeyRelationships"]],
  ["EudiValidateNaturalPersonPid", "TestEUDINaturalPersonPIDFacts", "TestEUDINaturalPersonPIDFacts",
    ["eudi:EUDI.ValidateNaturalPersonPID"]],
  ["EudiValidateLegalPersonPid", "TestEUDILegalPersonPIDFacts", "TestEUDILegalPersonPIDFacts",
    ["eudi:EUDI.ValidateLegalPersonPID"]],
  ["EudiValidatePidIssuance", "TestEUDIPIDIssuanceFacts", "TestEUDIPIDIssuanceFacts",
    ["eudi:EUDI.ValidatePIDIssuance"]],
  ["EudiValidatePidAllocation", "TestEUDIPIDAllocationFacts", "TestEUDIPIDAllocationFacts",
    ["eudi:EUDI.ValidatePIDAllocation"]],
  ["EudiValidatePidRevocation", "TestEUDIPIDRevocationFacts", "TestEUDIPIDRevocationFacts",
    ["eudi:EUDI.ValidatePIDRevocation"]],
  ["PresentationPresent", "TestRecordWalletPresentation", "TestRecordWalletPresentation",
    ["presentations:Presentations.Record", "presentations:Presentations.RecordWithContext"]],
  ["VerifyPresentationEvidence", "TestVerifierReplaysSignedPresentation", "TestVerifierReplaysSignedPresentation",
    ["verifier:Verifier.VerifyPresentationEvidence", "verifier:Verifier.VerifyPresentationEvidenceWithContext"]],
  ["CredentialCheckStatus", "TestVerifierCheckCredentialStatus", "TestVerifierCheckCredentialStatus",
    ["verifier:Verifier.CheckCredentialStatus", "verifier:Verifier.CheckCredentialStatusWithContext"]],
  ["EudiValidateCatalogue", "TestEUDICatalogueValidatesThroughLocalRuntime", "TestEUDICatalogueRejectsInvalidInputAndProfile",
    ["eudi:EUDI.ValidateCatalogue"]],
  ["EudiResolveRequirement", "TestEUDIRequirementRegistryAndResolutionRunThroughLocalRuntime", "TestEUDIRequirementResolutionRejectsUnknownIdentifier",
    ["eudi:EUDI.ResolveRequirement"]],
  ["DidDiscoverMessagingPreKeys", "TestMessagingPreKeysAndAuthority", "TestMessagingPreKeysAndAuthority",
    ["messaging_pre_keys:DIDs.DiscoverMessagingPreKeys"]],
  ["DidDesignateMessagingPreKeys", "TestSignedMessagingTransitions", "TestMessagingPreKeysAndAuthority",
    ["messaging_pre_keys:DIDs.DesignateMessagingPreKeys"]],
  ["DidRotateMessagingPreKeys", "TestSignedMessagingTransitions", "TestMessagingPreKeysAndAuthority",
    ["messaging_pre_keys:DIDs.RotateMessagingPreKeys"]],
  ["CredentialValidate", "TestCredentialValidationReplaysSignedDecisions", "TestCredentialValidationRejectsInvalidRequestsBeforeExecution",
    ["validate_credential:Credentials.Validate"]],
  ["DidValidate", "TestGoDIDCreateReturnsDocumentWithoutContextOrEnvelope", "TestDIDValidationRejectsIncompleteRequests",
    ["dids:DIDs.ValidateDocument", "dids:DIDs.Validate"]],
  ["DidDereference", "TestDIDDereferenceSelectsOnlyTheNamedResource", "TestDIDDereferenceDistinguishesMissingAndUnsupported",
    ["dids:DIDs.DereferenceDocument", "dids:DIDs.Dereference"]],
  ["DidValidate", "TestDIDValidationDomainEvidence", "TestDIDValidationDomainEvidence",
    ["did_domain:DIDs.VerifyDNSBinding", "dids:DIDs.Validate"]],
  ["DidResolve", "TestGoDIDCreateReturnsDocumentWithoutContextOrEnvelope", "TestGoDIDCreateReturnsDocumentWithoutContextOrEnvelope",
    ["dids:DIDs.ResolveDocument", "dids:DIDs.ResolveCurrent", "dids:DIDs.Resolve"]],
  ["DidCreate", "TestGoDIDCreateReturnsDocumentWithoutContextOrEnvelope", "TestGoDIDCreateRejectsADifferentDIDMethod",
    ["dids_create:DIDs.Create", "dids_create:DIDs.CreateWithContext"]],
  ["CredentialValidate", "TestCredentialValidationReplaysSignedDecisions", "TestCredentialValidationReplaysSignedDecisions",
    ["credentials:Credentials.Verify", "validate_credential:Credentials.Validate"]],
  ["CredentialUpdate", "TestCredentialUpdateWithNativeProvider", "TestCredentialUpdateWithNativeProvider",
    ["configured_issuer:ConfiguredIssuer.UpdateFromEnvelope",
      "configured_issuer:ConfiguredIssuer.UpdateFromEnvelopeWithContext", "update_credential:Credentials.submitUpdate"]],
  ["CredentialUpdate", "TestCredentialUpdateWithNativeProvider", "TestCredentialUpdateWithNativeProvider",
    ["update_credential:Credentials.Update", "update_credential:Credentials.submitUpdate"]],
  ["CredentialUpdate", "TestCredentialUpdateWithNativeProvider", "TestCredentialUpdateWithNativeProvider",
    ["configured_issuer:PreparedCredentialUpdate.Submit", "configured_issuer:PreparedCredentialUpdate.SubmitWithContext", "update_credential:Credentials.submitUpdate"]],
  ["CredentialIssue", "TestIssuerSignsMdocThroughNativeExecutor", "TestIssuerSignsMdocThroughNativeExecutor",
    ["issuer:Issuer.IssueMdoc", "issuer:Issuer.IssueMdocWithContext", "credentials:Credentials.IssueMdoc", "credentials:Credentials.submitIssue"]],
  ["CredentialRevoke", "TestIssuerRevokesAndVerifiesDurableStatusThroughFfi", "TestIssuerRevokesAndVerifiesDurableStatusThroughFfi",
    ["issuer:Issuer.Revoke", "issuer:Issuer.RevokeWithContext", "credentials:Credentials.Revoke"]],
  ["CredentialSuspend", "TestIssuerSuspendsAndReactivatesDurableStatusThroughFfi", "TestIssuerSuspendsAndReactivatesDurableStatusThroughFfi",
    ["issuer:Issuer.Suspend", "issuer:Issuer.SuspendWithContext", "credentials:Credentials.Suspend"]],
  ["CredentialReactivate", "TestIssuerSuspendsAndReactivatesDurableStatusThroughFfi", "TestIssuerSuspendsAndReactivatesDurableStatusThroughFfi",
    ["issuer:Issuer.Reactivate", "issuer:Issuer.ReactivateWithContext", "credentials:Credentials.Reactivate"]],
  ["PresentationCreateRequest", "TestVerifierRequestPresentation", "TestVerifierRequestPresentation",
    ["verifier:Verifier.RequestPresentation", "verifier:Verifier.RequestPresentationWithContext"]],
  ["PresentationVerify", "TestPresentationPolicyIssuerTrust", "TestPresentationPolicyIssuerTrust",
    ["verifier:Verifier.EvaluatePresentationPolicy", "verifier:Verifier.EvaluatePresentationPolicyWithContext"]],
  ["TrustEvaluate", "TestLocalIssuerAuthority", "TestLocalIssuerAuthority",
    ["trust:Trust.Evaluate", "trust:Trust.EvaluateWithContext"]],
];
const goRoot = "packages/go/";
const operationTypes = goRoot + "gen/reallyme/identity/v1/identity.pb.go";

// The ordinary suite enumerates Go tests. The durable status tests
// additionally need the fixture executable and a separate invocation.
/** @param {Sources} src */
function goConsumers(src) {
  return has(src, ci + "go-package.yml",
    "run: packages/go/scripts/test.sh",
    'cargo run --locked -p reallyme-identity-dispatch --example eudi-validation-fixtures -- "$fixtures"',
    'echo "REALLYME_IDENTITY_EUDI_VALIDATION_FIXTURES=$fixtures" >> "$GITHUB_ENV"',
    "python3 ../../scripts/conformance/with_sdk_wallet_fixtures.py",
    "go test -race -count=1 -run '^Test(VerifierReplaysSignedPresentation|",
    "cargo build --locked -p reallyme-identity-runtime --features sqlite-issuer-issuance",
    'export REALLYME_IDENTITY_TEST_ISSUER_STATUS_FIXTURE="$PWD/target/debug/examples/issuer-status-fixture"',
    "go test -race -run '^TestIssuer((RevokesAndVerifies|SuspendsAndReactivates)DurableStatusThroughFfi|ReplacementRecovery)$' -count=1 .") &&
    has(src, goRoot + "scripts/test.sh", "go test -race ./...") &&
    has(src, goRoot + "errors.go", "func sdkError(code ErrorCode) error { return &Error{Code: code} }") &&
    has(src, goRoot + "sdk_test.go", "func requireCode(t *testing.T, err error, code ErrorCode) {",
      "if !errors.As(err, &sdk) {", "if sdk.Code != code {") &&
    has(src, goRoot + "operations.go", "encoded, err := marshalMessage(request)",
      "responseBytes, err := o.executor.execute(ctx, encoded, lane)",
      "if err := proto.Unmarshal(responseBytes, response); err != nil {",
      "return nil, mapOperationError(operationError.Reason)", "result := response.GetResult()");
}

// installedGraph checks the SDK and its native code. Also bind the raw
// fixtures (including binary data), the Cargo resolution, workflow, C
// bridge, Go module and all production and test files. A changed graph must
// repeat the compiler and runtime review, not merely refresh a file list.
/** @param {Sources} src */
export function goReplay(src) {
  const schema = "crates/proto/proto/reallyme/identity/v1/identity.proto";
  if (!src.generated.has(goRoot + "gen/identity/eudi/v1/pid.pb.go")) return false;
  if (!src.readBytes || !src.trackedFiles.has(schema) || !src.generated.has(operationTypes)) return false;
  // Proto inputs are checked by provenance separately from the extra generator scripts.
  if (!src.generatorInputs?.has("scripts/generation/generate-did-requests.mjs") ||
      createHash("sha256").update(src.readBytes(schema)).digest("hex") !==
        "6dde6904ac599ef5b9e24d6ce6e36c1dae03467d96cb376283a6ed48b4a1ba03") return false;
  const suite = verifiedInstalledGraph(src.trackedFiles, src.readText);
  if (!suite) return false;
  // The observation binds both test executables, type-checker selections,
  // fixture producers and bytes, and each selected test's coverage separately.
  // A new library, SDK or fixture graph requires a fresh paired replay.
  const testedLibrary = "12bf3b91a4e5c4dcae28c6089cf265867048da54ee605570fd08cbb26f63c98b";
  const observed = "177674ce137557738b1f878b04a18070641cd498ed2ffed43f9050b34faf25fc";
  const digest = createHash("sha256").update(testedLibrary).update(observed).update(JSON.stringify(goOperations));
  for (const file of [...src.trackedFiles].sort()) {
    if (!file.endsWith("Cargo.lock") && !file.startsWith("bindings/ffi/") &&
        file !== "scripts/conformance/with_sdk_wallet_fixtures.py" &&
        file !== "crates/dispatch/examples/eudi-validation-fixtures.rs" &&
        file !== "crates/runtime/examples/issuer-status-fixture.rs" &&
        !file.startsWith("crates/proto/proto/") && file !== "contracts/public-api/operations.yaml" &&
        file !== ci + "go-package.yml" && !file.startsWith(goRoot) &&
        !file.startsWith("crates/proto/tests/fixtures/") && !file.startsWith("examples/quickstart/fixtures/")) continue;
    digest.update(file).update("\0").update(createHash("sha256").update(src.readBytes(file)).digest());
  }
  return dispatchFingerprint("go", suite, digest.digest("hex")) ===
    "b33c56016b060cd0a690051a0d21a1df3125b10c75923ccc2c035d9d43a20346";
}

// Structural cross-check for a compiled receipt, never a reachability proof
// by itself. Require the selected receiver, dispatch and matching getter
// within one body. A second dispatch or declaration invalidates the site.
/** @param {string} source @param {string} owner @param {string} name */
function method(source, owner, name) {
  let invalid = false;
  const tokens = tokenize(source, "go", () => { invalid = true; });
  if (invalid) return;
  const words = tokens.map(token => token.value);
  const matches = words.flatMap((word, i) => word === "func" && words[i + 1] === "(" &&
    words.slice(i + 3, i + 8).join(" ") === "* " + owner + " ) " + name + " (" ? [i] : []);
  const [start] = matches;
  if (start === undefined || matches.length !== 1) return;
  const body = words.indexOf("{", start);
  const receiver = words[start + 2];
  if (body < 0 || !receiver) return;
  return { start, words, body, receiver };
}

/** @param {string} source @param {string} owner @param {string} name @param {string} slot */
export function goOperationCall(source, owner, name, slot) {
  const call = method(source, owner, name);
  if (call && slot.startsWith("EudiValidate") && slot.includes("Pid") &&
      !validatesFacts(call.words, call.start, call.body, slot)) return;
  if (call && dispatchPair(call.words, call.body, call.receiver, slot)) return call.start;
}

// The PID APIs expose the generated facts themselves and return only an error.
// An invocation of the right getter is insufficient if a different value is
// dispatched or a negative validation would be treated as a success.
/** @param {string[]} words @param {number} start @param {number} body @param {string} slot */
function validatesFacts(words, start, body, slot) {
  const kind = slot.slice("EudiValidate".length);
  const facts = "Eudi" + kind + (kind === "PidIssuance" ? "AuthorizationFacts" : "Facts");
  if (words.slice(start + 7, body).join(" ") !==
      "( facts * eudiv1 . " + facts + " , context * RequestContext ) error") return false;
  const end = words.indexOf("func", body);
  const statements = words.slice(body + 1, end === -1 ? undefined : end);
  const dispatch = statements.indexOf("result");
  if (dispatch < 0) return false;
  return statements.slice(0, dispatch).join(" ") ===
      "if e = = nil | | e . operations = = nil | | facts = = nil { return sdkError ( ErrorInvalidInput ) }" &&
    statements.slice(dispatch).join(" ") ===
      "result , err : = e . operations . execute ( & identityv1 . " + slot + "Request { Facts : facts } , context ) " +
      "if err ! = nil { return err } selected : = result . Get" + slot + " ( ) " +
      "if selected = = nil | | selected . Validation = = nil | | ! selected . Validation . Valid " +
      "{ return sdkError ( ErrorProviderFailure ) } return nil }";
}

/** @param {string} source @param {string} owner @param {string} name @param {string} target */
export function goDelegateCall(source, owner, name, target) {
  const call = method(source, owner, name);
  if (!call) return;
  const { start, words, body, receiver } = call;
  const prefix = receiver + " . " + target.split(".").join(" . ");
  const size = prefix.split(" ").length;
  let depth = 1;
  let found = false;
  for (let i = body + 1; i < words.length; i++) {
    if (words[i] === "{") depth++;
    if (words[i] === "}" && --depth === 0) return found ? start : undefined;
    if (words[i + size] !== "(" || words.slice(i, i + size).join(" ") !== prefix) continue;
    if (found || depth !== 1 || (words[i - 1] !== "return" &&
        words.slice(i - 5, i).join(" ") !== "result , err : =")) return;
    found = true;
  }
}

/** @param {string[]} words @param {number} body @param {string|undefined} receiver @param {string} slot */
function dispatchPair(words, body, receiver, slot) {
  let depth = 1;
  let result;
  let selected = false;
  for (let i = body + 1; i < words.length; i++) {
    if (words[i] === "{") depth++;
    if (words[i] === "}" && --depth === 0) return selected;
    if (depth !== 1 || words[i + 1] !== "(") continue;
    if (words[i] === "execute") {
      if (result || words.slice(i - 8, i).join(" ") !== ", err : = " + receiver + " . operations .") return false;
      result = words[i - 9];
    }
    if (result && words[i] === "Get" + slot && words[i - 1] === "." &&
        words[i - 2] === result && words[i + 2] === ")") selected = true;
  }
  return false;
}

/** @param {string} slot */
function resultType(slot) {
  if (slot === "VerifyPresentationEvidence") return "VerifiedPresentationFact";
  if (slot === "TrustEvaluate") return "TrustEvaluationResult";
  if (slot === "PresentationCreateRequest") return "PresentationCreateResult";
  return slot + "Result";
}

// The status operations deliberately share the same payload type. Their
// private carrier (and not the payload name) determines the wire choice.
/** @param {Sources} src @param {string} slot */
function operationShape(src, slot) {
  const operations = goRoot + "operations.go";
  const status = ["CredentialRevoke", "CredentialReactivate", "CredentialSuspend"].includes(slot);
  const request = status ? "CredentialStatusChangeRequest" :
    slot === "PresentationCreateRequest" ? slot : slot + "Request";
  const result = status ? "CredentialStatusChangeResult" : resultType(slot);
  if (status && !has(src, operations, "type c" + slot.slice(1) + " struct {\n\trequest *identityv1." + request + "\n}")) return false;
  const branch = status ? "c" + slot.slice(1) : "*identityv1." + request;
  const value = status ? "value.request" : "value";
  return has(src, operationTypes,
    "type IdentityOperationRequest_" + slot + " struct {", "\n\t" + slot + " *" + request + " ",
    "type IdentityOperationResult_" + slot + " struct {", "\n\t" + slot + " *" + result + " ",
    "func (x *IdentityOperationResult) Get" + slot + "() *" + result + " {") &&
    has(src, operations, "case " + branch + ":\n\t\trequest.Operation = &identityv1.IdentityOperationRequest_" +
      slot + "{" + slot + ": " + value + "}");
}

/** @param {Sources} src @param {Sites} files @param {string[]} chain @param {string} slot */
function reviewedChain(src, files, chain, slot) {
  let nextOwner;
  let nextName;
  for (const step of [...chain].reverse()) {
    const [file, owner, name] = step.split(/[:.]/u);
    const path = goRoot + file + ".go";
    if (!owner || !name || !src.trackedFiles.has(path)) return false;
    const text = src.readText(path);
    const field = nextOwner && owner !== nextOwner ? "credentials." : "";
    if (field && nextOwner !== "Credentials") return false;
    const index = nextName ? goDelegateCall(text, owner, name, field + nextName) :
      goOperationCall(text, owner, name, slot);
    if (index === undefined) return false;
    nextName = name;
    nextOwner = owner;
    // ResolveDocument fails before calling ResolveCurrent for invalid input.
    // Only the former has a reviewed rejection path in this suite.
    if (!/^[A-Z]/u.test(name) || step === "dids:DIDs.ResolveCurrent") continue;
    const group = files.get(path) ?? new Set();
    group.add(index);
    files.set(path, group);
  }
  return true;
}

/** @param {Sources} src @param {Sites} sites */
export function reviewedGoOperations(src, sites) {
  if (!goReplay(src) || !goConsumers(src)) return false;
  const tests = [...src.trackedFiles].filter(path => path.startsWith(goRoot) && path.endsWith("_test.go"));
  const consumers = tests.map(path => src.readText(path)).join("\n");
  /** @type {Sites} */
  const files = new Map();
  for (const [slot, success, failure, chain] of goOperations) {
    if (![success, failure].every(test => consumers.includes("func " + test + "(t *testing.T) {"))) return false;
    if (!operationShape(src, slot) || !reviewedChain(src, files, chain, slot)) return false;
  }
  for (const [file, indices] of files) sites.set(file, indices);
  return true;
}
