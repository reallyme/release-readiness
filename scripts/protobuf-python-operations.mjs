// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { wheelSuite } from "./sdk-test-programs.mjs";
import { compilerDescriptors } from "./compiler-descriptors.mjs";
import { distinctRequestInputs } from "./protobuf-ownership.mjs";

/** @typedef {import("./protobuf-package-surface.mjs").PythonAnalysis} PythonAnalysis */

/** @param {{trackedFiles:ReadonlySet<string>, readText:(path:string)=>string,
 *   inputs:ReadonlySet<string>, generated:ReadonlySet<string>, installed:boolean}} sources
 * @param {PythonAnalysis} parsed @returns {PythonAnalysis} */
export function pythonOperations({ trackedFiles, readText, inputs, generated, installed }, parsed) {
  const analysis = compilerDescriptors({ trackedFiles, readText, generatorInputs: inputs, generated }, parsed);
  if (!installed || analysis.failure) return analysis;
  const result = { ...analysis, verifierRoutes: verifierRoutes(analysis, trackedFiles, inputs, generated, readText) };
  const scope = result.scopes.get(clientPath);
  // Source strings, copied analyses and public digest values cannot act as
  // receipts. Bind only the parsed instance that matched the installed run.
  if (scope && hostedReceipt(result, trackedFiles, inputs, generated, readText) &&
      wheelSuite(trackedFiles, readText, generated)) dispatches.set(result, scope);
  return result;
}

// Installed Python 3.11 wheel, strict callers and actual Connect loopback.
// Each observation binds the POST path, fully qualified request and decoded
// result, parameter annotation set and number of successful dispatches.
// The final column hashes the ordered compact JSON array of SHA-256 pairs
// "request:reply" over deterministic synthetic protobuf bytes. Each caller
// also rejected a truncated reply. The full Python tree, schemas and route
// generators were recorded with the observations; a suite-only refresh is
// insufficient to assert a new dispatch. No implementation or codec role is
// inferred from this name-collision check.
const observed = /** @type {const} */ ([
  ["request_bound_presentation", "/reallyme.api.identity.v1.PresentationService/RequestBoundPresentation",
    "reallyme.api.identity.v1.RequestBoundPresentationRequest", "reallyme.api.identity.v1.RequestBoundPresentationResponse",
    ["str"], 1, "f35996398ae72304f5eff5a2f069d19d77c169a4ac5b1c53917994e34cf9aa3c"],
  ["verify_bound_presentation", "/reallyme.api.identity.v1.PresentationService/VerifyBoundPresentation",
    "reallyme.api.identity.v1.VerifyBoundPresentationRequest", "reallyme.identity.v1.SdJwtPresentationReport",
    ["bytes", "SdJwtPresentationRequest"], 1, "d8fb7a59b0aa90cdac2f90ae136b80098aababc7bb7a39d04b07c3d64d57b092"],
  ["verify_presentation", "/reallyme.api.identity.v1.PresentationService/VerifyPresentation",
    "reallyme.identity.v1.VerifyPresentationEvidenceRequest", "reallyme.identity.v1.VerifiedPresentationFact",
    ["str", "bytes", "bool"], 2, "10763a947771bda804fc6c4ca79da3d3f346b7b1a1775521c25a7e7366102bd7"],
  ["check_credential_status", "/reallyme.api.identity.v1.CredentialService/CheckCredentialStatus",
    "reallyme.api.identity.v1.CheckCredentialStatusRequest", "reallyme.identity.v1.CredentialCheckStatusResult",
    ["CredentialEnvelope", "CredentialIssueResult"], 2, "ccbacc38c351d9323e45dabae57e16ebe3c375a180d44eac50119ca8a1fb6369"],
  ["verify_credential", "/reallyme.api.identity.v1.CredentialService/VerifyCredential",
    "identity.credential.v1.CredentialEnvelope", "reallyme.identity.v1.CredentialValidateResult",
    ["CredentialEnvelope", "CredentialIssueResult"], 2, "ae515aa109dc8da1668f7ec06ee72668338524e475dfa51baa7de6b6ecf32153"],
]);
/** @type {WeakMap<PythonAnalysis,object>} */
const dispatches = new WeakMap();
const receipt = "f1118943dbcfb5aaea39918748ca8e540235dc0e1502e615cd41c37690f396fd";
const packageRoot = "packages/python/src/reallyme_identity/";
const clientPath = packageRoot + "hosted_verifier.py";

/** @param {PythonAnalysis} analysis @param {ReadonlySet<string>} files
 * @param {ReadonlySet<string>} inputs @param {ReadonlySet<string>} generated
 * @param {(file:string)=>string} readText */
function hostedReceipt(analysis, files, inputs, generated, readText) {
  const generators = ["scripts/generation/generate-sdk-views.mjs", "scripts/generation/generate-verification-views.mjs"];
  const owners = ["reallyme/api/identity/v1/presentation", "reallyme/api/identity/v1/credential",
    "reallyme/identity/v1/identity", "identity/credential/v1/credential"];
  const projection = packageRoot + "_hosted_verification.py";
  if (!generators.every(path => files.has(path) && inputs.has(path)) ||
      !generated.has(projection) || !files.has(projection) ||
      !owners.every(owner => [".py", ".pyi"].every(ext => {
        const path = packageRoot + "_generated/" + owner + "_pb2" + ext;
        return files.has(path) && generated.has(path);
      }))) return;
  const selected = new Set([...generators, "contracts/public-api/operations.yaml", ".github/workflows/python-package.yml"]);
  const digest = createHash("sha256").update(JSON.stringify(observed));
  for (const path of [...files].sort()) {
    if (!selected.has(path) && !path.startsWith("packages/python/") &&
        !path.startsWith("crates/proto/cloud-api/proto/") && !path.startsWith("crates/proto/proto/")) continue;
    const source = readText(path);
    digest.update(path).update("\0").update(createHash("sha256").update(source).digest());
  }
  if (digest.digest("hex") !== receipt || analysis.scopes.get(clientPath)?.source !== readText(clientPath)) return;
  const projectionLines = readText(projection).split("\n");
  for (const [name, path] of observed) {
    const assignment = "_" + name.toUpperCase() + "_PATH = (";
    const start = projectionLines.indexOf(assignment);
    if (start < 0 || start !== projectionLines.lastIndexOf(assignment) ||
        projectionLines[start + 1] !== '    "' + path + '"' || projectionLines[start + 2] !== ")") return;
  }
  return true;
}

/** @param {{python:PythonAnalysis, requests:ReadonlySet<string>, rpcPairs:ReadonlySet<string>}} contract
 * @param {string} path @param {number} line @param {string} operation @param {string} name */
function hostedDispatch(contract, path, line, operation, name) {
  const { python, requests, rpcPairs } = contract;
  if (python.failure || path !== clientPath) return false;
  const scope = python.scopes.get(path);
  const parameters = scope?.parameters.get(line);
  const row = observed.find(([method]) => method === name);
  if (!scope || dispatches.get(python) !== scope || !parameters || !row || scope.localInputs.has(line)) return false;
  const [, route, input, output, inputs] = row;
  if (!scope.source.split("\n")[line - 1]?.startsWith("    def " + name + "(") ||
      createHash("sha256").update(scope.source).digest("hex") !==
        "92ded9936c4d54ebdca0a4cfefb1c90bbc989e1f0bf1e5c62f71c1854d56cb29" ||
      operation !== route.split("/").at(-1)?.toLowerCase() ||
      parameters.size !== inputs.length || !inputs.every(type => parameters.has(type))) return false;
  const prefix = operation + ":";
  const request = prefix + input.split(".").at(-1);
  const pair = request + ":" + output.split(".").at(-1);
  return requests.has(request) && rpcPairs.has(pair) &&
    ![...requests].some(key => key.startsWith(prefix) && key !== request) &&
    ![...rpcPairs].some(key => key.startsWith(prefix) && key !== pair);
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
  if (digest.digest("hex") !== "9c7fc30351104050b37f6f6d46bf1a915da29727ad18371012f94abd907896ce") return;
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
  if (hostedDispatch(contract, path, line, operation, name)) return;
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
