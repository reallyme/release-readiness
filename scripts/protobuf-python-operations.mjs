// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { compilerDescriptors } from "./compiler-descriptors.mjs";
import { distinctRequestInputs } from "./protobuf-ownership.mjs";

/** @typedef {import("./protobuf-package-surface.mjs").PythonAnalysis} PythonAnalysis */

/** @param {{trackedFiles:ReadonlySet<string>, readText:(path:string)=>string,
 *   inputs:ReadonlySet<string>, generated:ReadonlySet<string>, installed:boolean}} sources
 * @param {PythonAnalysis} parsed @returns {PythonAnalysis} */
export function pythonOperations({ trackedFiles, readText, inputs, generated, installed }, parsed) {
  const analysis = compilerDescriptors({ trackedFiles, readText, generatorInputs: inputs, generated }, parsed);
  if (!installed || analysis.failure) return analysis;
  return { ...analysis, verifierRoutes: verifierRoutes(analysis, trackedFiles, inputs, generated, readText) };
}

// These two SDK methods share a Python spelling and result with Cloud.
// The local verifier instead takes caller-supplied trust material and uses
// IdentityOperationRequest/Result oneofs 2000 and 2001. Bind the reviewed
// client construction, delegation, request conversion and dispatch separately
// from the installed graph so a routine suite refresh cannot change the proof.
// This cannot authorize any API, method body, serializer or other caller.
/** @param {PythonAnalysis} analysis @param {ReadonlySet<string>} trackedFiles @param {ReadonlySet<string>} inputs
 * @param {ReadonlySet<string>} generated @param {(file:string)=>string} readText */
function verifierRoutes(analysis, trackedFiles, inputs, generated, readText) {
  const sdk = "packages/python/src/reallyme_identity/";
  const schemas = [
    "crates/proto/proto/reallyme/identity/v1/identity.proto",
    "crates/proto/cloud-api/proto/reallyme/api/identity/v1/credential.proto",
    "scripts/generation/generate-credential-requests.mjs",
  ];
  const outputs = [
    "_credential_requests.py", "_generated/reallyme/identity/v1/identity_pb2.py",
    "_generated/reallyme/api/identity/v1/credential_pb2.py", "_generated/identity/credential/v1/credential_pb2.py",
  ].map(file => sdk + file);
  // The regeneration proof validates all tracked schema bytes. Its extra
  // inputs set contains generators and excludes the .proto files.
  if (!schemas.every(file => file.endsWith(".proto") ? trackedFiles.has(file) : inputs.has(file)) ||
      !outputs.every(file => generated.has(file))) return;
  const modules = ["client", "credentials", "operations", "verifier", "hosted", "hosted_verifier",
    "hosted_credential_verification"].map(name => sdk + name + ".py");
  const digest = createHash("sha256");
  for (const file of [...schemas, ...outputs, ...modules]) {
    if (!trackedFiles.has(file)) return;
    digest.update(file).update("\0").update(createHash("sha256").update(readText(file)).digest());
  }
  if (digest.digest("hex") !== "7fa099c40394f2751dab3c6c997f25dc7f6d52e26102b177e7a5a6264d32b8d1") return;
  const path = sdk + "verifier.py";
  const scope = analysis.scopes.get(path);
  if (!scope || scope.source !== readText(path)) return;
  const routes = new Map();
  const lines = scope.source.split("\n");
  const routesToCheck = /** @type {const} */ ([
    ["verify_credential", "CredentialVerifyRequest", "CredentialEnvelope:CredentialValidateResult"],
    ["check_credential_status", "CredentialCheckStatusRequest", "CheckCredentialStatusRequest:CredentialCheckStatusResult"],
  ]);
  for (const [name, input, rpc] of routesToCheck) {
    const signature = "    def " + name + "(";
    const line = lines.indexOf(signature) + 1;
    if (!line || line !== lines.lastIndexOf(signature) + 1 || !scope.parameters.get(line)?.has(input)) return;
    routes.set(path + ":" + line + ":" + name, { input, rpc });
  }
  return routes;
}

/** @param {import("./protobuf-ownership.mjs").Ownership & {python:PythonAnalysis, requests:ReadonlySet<string>, rpcPairs:ReadonlySet<string>}} contract
 * @param {string} path @param {number} line @param {string} operation @param {string} name */
export function pythonOperationFinding(contract, path, line, operation, name) {
  const scope = contract.python.scopes.get(path);
  const parameters = scope?.parameters.get(line);
  const inputs = scope?.localInputs.get(line);
  if (!parameters && inputs && distinctRequestInputs(contract, operation, inputs)) return;
  if (parameters && [...parameters].some(type => contract.requests.has(operation + ":" + type))) {
    return "parallel protobuf operation";
  }
  const route = contract.python.verifierRoutes?.get(path + ":" + line + ":" + name);
  // A matched method name cannot establish a local operation if the
  // parameter analysis is incomplete or admits another request type.
  if (route && parameters?.size === 2 && parameters.has(route.input) && parameters.has("RequestContext") &&
      contract.rpcPairs.has(operation + ":" + route.rpc)) {
    const prefix = operation + ":";
    const request = prefix + route.rpc.split(":")[0];
    const pair = prefix + route.rpc;
    if (contract.requests.has(request) &&
        ![...contract.requests].some(key => key.startsWith(prefix) && key !== request) &&
        ![...contract.rpcPairs].some(key => key.startsWith(prefix) && key !== pair)) return;
  }
  return "insufficient evidence to exclude a parallel protobuf operation";
}
