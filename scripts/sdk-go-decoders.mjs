// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { tokenize } from "./protobuf-lex.mjs";
import { goReplay } from "./sdk-go-operations.mjs";
import { verifiedInstalledGraph } from "./sdk-test-programs.mjs";

const root = "packages/go/";
/** @typedef {[string,string,number,number,string,string,string,string]} Receipt
 * @typedef {Parameters<typeof goReplay>[0]} Sources */

// Go compiler selections on the locked module, cross-checked against covered
// calls. Each row names the method's byte position, recursion budget, fresh
// destination, error branch, and declaring generated file. No result credit
// for a handwritten type, interface, callback, wire writer or JSON decoder.
/** @type {Receipt[]} */
const observations = [
  ["hosted_capabilities.go", "discoverCapabilities", 1829, 8, "result", "!=",
    "gen/reallyme/api/identity/v1/capabilities.pb.go", "GetCapabilitiesResponse"],
  ["hosted_credential_status.go", "decodeHostedStatus", 1647, 12, "report", "!=",
    "gen/reallyme/identity/v1/identity.pb.go", "CredentialCheckStatusResult"],
  ["hosted_credential_verification.go", "VerifyCredential", 1689, 12, "report", "!=",
    "gen/reallyme/identity/v1/identity.pb.go", "CredentialValidateResult"],
  ["hosted_dids.go", "Inspect", 2024, 4, "result", "!=",
    "gen/reallyme/api/identity/v1/did.pb.go", "InspectDidResponse"],
  ["hosted_dids.go", "Mutate", 7171, 24, "result", "!=",
    "gen/reallyme/identity/v1/identity.pb.go", "IdentityOperationResponse"],
  ["hosted_dids.go", "Resolve", 8148, 24, "result", "!=",
    "gen/reallyme/identity/v1/identity.pb.go", "DidResolveResult"],
  ["hosted_dids.go", "decodeHostedDidCreation", 8752, 24, "result", "!=",
    "gen/reallyme/identity/v1/identity.pb.go", "DidCreateResult"],
  ["hosted_issuance.go", "decodeHostedIssuance", 15612, 32, "result", "!=",
    "gen/reallyme/identity/v1/identity.pb.go", "CredentialIssueResult"],
  ["hosted_issuance.go", "decodeHostedIssuedEnvelope", 17318, 32, "result", "!=",
    "gen/identity/credential/v1/credential.pb.go", "CredentialEnvelope"],
  ["hosted_issuer.go", "decodeHostedRevision", 15251, 4, "&result", "!=",
    "gen/reallyme/api/identity/v1/issuer_credential_status.pb.go", "GetCredentialStatusEntryRevisionResponse"],
  ["hosted_issuer.go", "decodeHostedStatusChange", 15696, 4, "result", "!=",
    "gen/reallyme/identity/v1/identity.pb.go", "CredentialStatusChangeResult"],
  ["hosted_trust.go", "Evaluate", 3075, 16, "&result", "!=",
    "gen/reallyme/identity/v1/issuer_trust.pb.go", "TrustEvaluationResult"],
  ["hosted_verifier.go", "decodeHostedPresentationFact", 2837, 12, "fact", "==",
    "gen/reallyme/identity/v1/identity.pb.go", "VerifiedPresentationFact"],
  ["hosted_verifier.go", "decodeHostedLaunch", 12658, 32, "launch", "!=",
    "gen/reallyme/api/identity/v1/presentation.pb.go", "RequestVerificationResponse"],
  ["hosted_verifier.go", "decodeHostedVerificationResult", 14359, 32, "result", "==",
    "gen/reallyme/api/identity/v1/presentation.pb.go", "GetVerificationResultResponse"],
];

/** @param {string} method @param {string} text @param {Receipt} row */
function destination(method, text, row) {
  const owner = row[1];
  const target = row[4];
  const message = row[7];
  const binding = target.replace(/^&/u, "");
  if (!method.startsWith("\nfunc ") || !method.split("{", 1)[0]?.includes(" " + owner + "(")) return;
  const init = target.startsWith("&") ? "var " + binding + " " : binding + " := new(";
  const block = method.slice(method.lastIndexOf("\n", method.indexOf(init))).trimStart();
  const declaration = block.split("\n", 1)[0] ?? "";
  const end = "." + message + (target.startsWith("&") ? "" : ")");
  if (!declaration.startsWith(init) || !declaration.endsWith(end)) return;
  const alias = declaration.slice(init.length, -end.length);
  const imports = text.split("\nimport (\n")[1]?.split("\n)")[0]?.split("\n").map(line => line.trim());
  const path = row[6].slice(0, row[6].lastIndexOf("/"));
  if (!/^[a-z][a-z0-9]*$/u.test(alias) || !imports?.includes('"google.golang.org/protobuf/proto"') ||
      !imports.includes(alias + ' "github.com/reallyme/identity/packages/go/' + path + '"')) return;
  return block;
}

/** @param {number} offset @param {number} depth */
function validPosition(offset, depth) {
  return Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(depth) && depth >= 1 && depth <= 32;
}

/** @param {string} text @param {Receipt} row */
export function boundedDecodeIndex(text, row) {
  const [, , offset, depth, target, comparison] = row;
  let failed = false;
  const tokens = tokenize(text, "go", () => { failed = true; }, undefined, true);
  if (failed || !validPosition(offset, depth)) return;
  const prefix = Buffer.from(text).subarray(0, offset).toString();
  if (Buffer.byteLength(prefix) !== offset) return;
  const index = tokens.findIndex(token => token.offset === prefix.length);
  if (index < 0 || tokens[index]?.value !== "Unmarshal") return;
  const method = prefix.slice(prefix.lastIndexOf("\nfunc "));
  const block = destination(method, text, row);
  if (!block) return;
  const call = "(proto.UnmarshalOptions{RecursionLimit: " + depth + "}).";
  if (!prefix.endsWith(call)) return;
  const condition = block.slice(block.indexOf("\n")).trim();
  const assignment = condition === "if err := " + call;
  if (!assignment && condition !== "if len(wire) > hostedStatusReceiptBytes ||\n\t\t" + call) return;
  const check = assignment ? "; err " : " ";
  if (comparison !== "!=" && comparison !== "==") return;
  const guard = "Unmarshal(wire, " + target + ")" + check + comparison + " nil ";
  if (!text.startsWith(guard, prefix.length)) return;
  const suffix = text.slice(prefix.length + guard.length);
  if (!suffix.startsWith("{") && !suffix.startsWith(comparison === "!=" ? "||" : "&&")) return;
  return index;
}

/** @param {Sources} src */
function exactReplay(src) {
  if (!src.readBytes || !src.trackedFiles.has(root + "go.mod") || !goReplay(src)) return false;
  const suite = verifiedInstalledGraph(src.trackedFiles, src.readText);
  if (!suite) return false;
  // Pair observations independently with the full suite and lock bytes.
  // A later refresh of the generic package suite cannot renew these sites.
  const digest = createHash("sha256").update("identity/go-unmarshal/v1\0").update(suite).update("\0")
    .update(JSON.stringify(observations)).update("\0")
    .update("ef52c8e5a99fbd11308158f890ad45eedbd859d44213f1fb2d4e766eae491e2e")
    .update("ffabeed9cd5102a5483ee0081ca5bdda9713f05ad4a5d45e4ad3dea98aa8fbe2")
    .update("4b72bbfcec39487a908bb364625195502d7a9b1f05a11b49d97e08d159761c2a");
  for (const file of [...src.trackedFiles].sort()) {
    if (!file.endsWith("Cargo.lock") && !file.startsWith(root)) continue;
    const bytes = src.readBytes(file);
    if ((file.endsWith(".go") || file.endsWith(".lock") || file.endsWith("go.mod") || file.endsWith("go.sum")) &&
        !Buffer.from(src.readText(file)).equals(bytes)) return false;
    digest.update(file).update("\0").update(createHash("sha256").update(bytes).digest());
  }
  return digest.digest("hex") === "f95d0e3a0724c1d71c0ae32203c6ea663dd46f96704ac53aa69a75ee43a98223";
}

/** @param {Sources} src */
export function goDecoderSites(src) {
  if (!exactReplay(src)) return;
  const transport = src.readText(root + "hosted_issuance.go");
  if (!transport.includes("io.ReadAll(io.LimitReader(response.Body, int64(limit)+1))") ||
      !transport.includes("if len(wire) > limit {") || !transport.includes("defer clear(wire)")) return;
  /** @type {Map<string, Set<number>>} */
  const sites = new Map();
  for (const row of observations) {
    const file = root + row[0];
    const definition = root + row[6];
    if (!src.generated.has(definition) || !src.trackedFiles.has(definition) ||
        !src.readText(definition).includes("type " + row[7] + " struct {")) return;
    const index = boundedDecodeIndex(src.readText(file), row);
    if (index === undefined) return;
    const indices = sites.get(file) ?? new Set();
    if (indices.has(index)) return;
    indices.add(index);
    sites.set(file, indices);
  }
  return sites;
}
