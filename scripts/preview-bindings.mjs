// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

// These names identify existing reviewed adapters. A binder does not
// establish ownership of other exports or of the handler implementation.
/** @typedef {Readonly<{mode:"record"|"positional", fields:readonly (readonly [string,string])[]}>} Binding
 * @type {readonly [string, string, string, Binding][]} */
export const operations = [
  ["credential-status-result.ts", "credential-reports.ts", "bindCredentialStatusResult", { mode: "positional", fields: [
    ["credentialStatusResult", "acceptStatus"],
  ] }],
  ["credential-verification-result.ts", "credential-reports.ts", "bindCredentialVerificationResult", { mode: "positional", fields: [
    ["credentialVerificationResult", "acceptVerification"],
  ] }],
  ["did-tool-client.ts", "client-operations.ts", "bindDidAccess", handled("callTool", "discoverTools")],
  ["did-workflow.ts", "client-operations.ts", "bindDidWorkflow", handled(
    "createAndResolve", "discoverDidInspection", "inspectDid", "resolveDid",
  )],
  ["issuance-workflow.ts", "client-operations.ts", "bindIssuanceClient", { mode: "record", fields: [
    ["boundedJson", "validateBudget"],
    ["discoverIssuance", "discoverCommitted"],
    ["discoverSuspensionIssuance", "discoverSuspension"],
    ["issueCommittedCredential", "issueApproved"],
    ["parseIssuance", "parseApproved"],
  ] }],
  ["issuer-status.ts", "client-operations.ts", "bindStatusDiscovery", { mode: "record", fields: [
    ["discoverIssuerStatusTools", "resolveStatusTools"],
  ] }],
  ["local-transport.ts", "client-operations.ts", "bindLocalDidTransport", handled(
    "boundedLocalFetch", "runLocalDid", "runLocalDidDiscovery", "runLocalInspection",
    "runLocalResolution",
  )],
  ["local-transport.ts", "client-operations.ts", "bindLocalExecutionClient", { mode: "record", fields: [
    ["runLocalMcp", "executeLocal"],
    ["withLocalVerificationSessions", "executeVerification"],
  ] }],
  ["messaging-collaboration.ts", "workflow-ports.ts", "bindCollaborationOperations", handled(
    "collaboration", "complete", "decorate", "handoffRequest",
    "matchesStep", "recordProgress", "resolve", "validateCollaboration",
  )],
  ["messaging-discussion.ts", "workflow-ports.ts", "bindDiscussionOperations", handled("analyzeDiscussion")],
  ["messaging-group.ts", "workflow-ports.ts", "bindGroupOperations", handled(
    "audience", "checkGroup", "checkTime", "inviteAgent",
  )],
  ["messaging-journal.ts", "workflow-ports.ts", "bindJournalOperations", handled(
    "approvedGrant", "conversationRevision", "persist", "restore",
    "stopped",
  )],
  ["messaging-ledger.ts", "workflow-ports.ts", "bindLedgerOperations", handled(
    "actionRevision", "append", "auditEvents", "checkedPolicy",
    "conversation", "expires", "findAction", "readLedger",
    "validateProposal", "withinLimits", "writeLedger",
  )],
  ["messaging-lifetime.ts", "workflow-ports.ts", "bindLifetimeOperations", { mode: "record", fields: [
    ["whileTrusted", "superviseTrust"],
  ] }],
  ["messaging-policy.ts", "workflow-ports.ts", "bindPolicyOperations", handled(
    "discoverAgents", "validatePlan", "verifyPrincipal", "verifyRoster",
  )],
  ["messaging-state.ts", "workflow-ports.ts", "bindStateOperations", handled(
    "clearDeferred", "consume", "load", "parseUpdate",
    "pending", "queue", "save", "sent",
    "update", "workflowRevision",
  )],
  ["messaging-supervisor.ts", "workflow-ports.ts", "bindConnectionOperations", { mode: "record", fields: [
    ["messagingConnection", "createConnection"],
  ] }],
  ["messaging-tools.ts", "workflow-ports.ts", "bindToolsOperations", handled(
    "approvedSources", "checkMessagingTools", "poll", "send",
    "sourceAt",
  )],
  ["messaging-trust.ts", "workflow-ports.ts", "bindTrustOperations", handled("evidenceRevision", "verifyActor")],
  ["own-wallet-workflow.ts", "client-operations.ts", "bindWalletAccess", handled(
    "discoverOwnWallet", "parseWalletRequest", "runOwnWalletAction",
  )],
  ["presentation-workflow.ts", "presentation-client.ts", "bindPresentationClient", { mode: "record", fields: [
    ["discoverPresentation", "discoverClient"],
    ["verifyPresentation", "verifyFixture"],
    ["verifyPresentationEvidence", "verifyWalletEvidence"],
  ] }],
  ["read-local-json.ts", "fallback.ts", "bindLocalReaders", { mode: "record", fields: [
    ["readLocalJson", "readCommandInput"],
    ["readPresentationEvidence", "readEvidenceInput"],
  ] }],
  ["request-deadline.ts", "client-operations.ts", "bindDeadlineClient", { mode: "record", fields: [
    ["withinDeadline", "runWithDeadline"],
  ] }],
  ["setup.ts", "registration.ts", "bindSetupClient", { mode: "record", fields: [
    ["configure", "registerSetup"],
    ["parseSetup", "parseSetupOptions"],
  ] }],
  ["verification-sessions.ts", "client-operations.ts", "bindVerificationClient", { mode: "record", fields: [
    ["checkCredentialStatus", "readCredentialStatus"],
    ["createVerificationSessions", "openVerificationSessions"],
    ["verifyCredential", "verifyCommitted"],
  ] }],
  ["advertised-schema.ts", "advertised.ts", "bindSchema", { mode: "positional", fields: [
    ["boundAdvertisedSchema", "expandAdvertised"], ["closeMessageObjects", "closeObjects"],
  ] }],
  ["issuer-trust-workflow.ts", "issuer-trust.ts", "bindIssuerTrust", { mode: "record", fields: [
    ["discoverIssuerTrust", "discoverWorkflow"], ["evaluateIssuerTrust", "evaluateWorkflow"],
  ] }],
  ["run-local-capabilities.ts", "capabilities.ts", "bindCapabilities", { mode: "record", fields: [
    ["discoverCapabilities", "discover"], ["runLocalCapabilitiesCommand", "commandHandler"],
  ] }],
  ["run-local-did.ts", "commands.ts", "bindDidCommand", command("runLocalDidCommand")],
  ["run-local-issuance.ts", "commands.ts", "bindIssuanceCommand", command("runLocalIssuanceCommand")],
  ["run-local-issuer-trust.ts", "commands.ts", "bindTrustCommand", command("runLocalIssuerTrustCommand")],
  ["run-local-presentation.ts", "commands.ts", "bindPresentationCommand", command("runLocalPresentation")],
  ["run-local-wallet.ts", "commands.ts", "bindWalletCommand", command("runLocalWalletCommand")],
];

/** @param {string} member @returns {Binding} */
function command(member) {
  return { mode: "record", fields: [[member, "commandHandler"]] };
}

// The naming convention applies only to the checked adapter pairs above.
// Each argument still needs the exact private function binding at its use.
/** @param {string[]} members @returns {Binding} */
function handled(...members) {
  return { mode: "record", fields: members.map(name => [name, "handle" + name.slice(0, 1).toUpperCase() + name.slice(1)]) };
}
