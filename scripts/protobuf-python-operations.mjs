// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { verifiedWheelGraph } from "./sdk-test-programs.mjs";
import { compilerDescriptors } from "./compiler-descriptors.mjs";
import { distinctRequestInputs } from "./protobuf-ownership.mjs";

/** @typedef {import("./protobuf-package-surface.mjs").PythonAnalysis} PythonAnalysis */

/** @param {{trackedFiles:ReadonlySet<string>, readText:(path:string)=>string,
 *   readBytes?:import("./provenance.mjs").ReadBytes, inputs:ReadonlySet<string>, generated:ReadonlySet<string>, installed:boolean}} sources
 * @param {PythonAnalysis} parsed @returns {PythonAnalysis} */
export function pythonOperations({ trackedFiles, readText, readBytes, inputs, generated, installed }, parsed) {
  const analysis = compilerDescriptors({ trackedFiles, readText, readBytes, generatorInputs: inputs, generated }, parsed);
  const suite = installed && !analysis.failure ? verifiedWheelGraph(trackedFiles, readText, generated) : undefined;
  if (!suite) return { ...analysis, verifierRoutes: undefined };
  const proof = "identity/python-verifier/v1\0" + suite + "\0" + observedWheel;
  const result = { ...analysis, verifierRoutes: verifierRoutes(analysis, trackedFiles, inputs, generated, readText, proof, readBytes) };
  const scope = result.scopes.get(clientPath);
  // Source strings, copied analyses and public digest values cannot act as
  // receipts. Bind only the parsed instance that matched the installed run.
  if (scope && hostedReceipt(result, trackedFiles, inputs, generated, readText, proof)) dispatches.set(result, scope);
  if (inputs.has("scripts/generation/generate-identity-platform-protos.sh")) {
    registerOneofs(result, trackedFiles, generated, readText, suite);
  }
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
    ["str"], 1, "19da4a776941d7e6b38c2a353c7ed3e1e6dce6ff092cb2395379057365f5885a"],
  ["verify_bound_presentation", "/reallyme.api.identity.v1.PresentationService/VerifyBoundPresentation",
    "reallyme.api.identity.v1.VerifyBoundPresentationRequest", "reallyme.identity.v1.SdJwtPresentationReport",
    ["bytes", "SdJwtPresentationRequest"], 1, "b1166fe248cb7b3edb0954d9f533d86d7c4c4cb91cba211d93d80b01b1981482"],
  ["verify_presentation", "/reallyme.api.identity.v1.PresentationService/VerifyPresentation",
    "reallyme.identity.v1.VerifyPresentationEvidenceRequest", "reallyme.identity.v1.VerifiedPresentationFact",
    ["str", "bytes", "bool"], 2, "b6554d65de171c9ff904d3cfc6eef6a311f260df60315291a88b66c3ab374604"],
  ["check_credential_status", "/reallyme.api.identity.v1.CredentialService/CheckCredentialStatus",
    "reallyme.api.identity.v1.CheckCredentialStatusRequest", "reallyme.identity.v1.CredentialCheckStatusResult",
    ["CredentialEnvelope", "CredentialIssueResult"], 2, "71135469e9ba2c21eeb7aa5a8473ad60a36f0aaacef868656fbb981cb5cae29f"],
  ["verify_credential", "/reallyme.api.identity.v1.CredentialService/VerifyCredential",
    "identity.credential.v1.CredentialEnvelope", "reallyme.identity.v1.CredentialValidateResult",
    ["CredentialEnvelope", "CredentialIssueResult"], 2, "a4effe3362f88158f03c22d4d95b6560385c3c200d36ec2ed4c7b9424a8fc58a"],
]);
/** @type {WeakMap<PythonAnalysis,object>} */
const dispatches = new WeakMap();
const observedWheel = "243c3e59b112b901d12f097bd539f128b52668b51b1eac6b55779a3ab209bc5e";
const receipt = "3bda781112618a888b97b36720796e91af392705f6326b73299632b3c7767a4f";
const packageRoot = "packages/python/src/reallyme_identity/";
const clientPath = packageRoot + "hosted_verifier.py";

const generators = ["scripts/generation/generate-sdk-views.mjs", "scripts/generation/generate-verification-views.mjs"];

// The installed suite covers source ownership. Bind dispatch observations to
// the complete dependency selection as well, including standalone host locks.
/** @param {ReadonlySet<string>} files @param {(file:string)=>string} readText @param {string} proof */
export function hostedFingerprint(files, readText, proof) {
  const selected = new Set([...generators, "contracts/public-api/operations.yaml", ".github/workflows/python-package.yml"]);
  const digest = createHash("sha256").update(JSON.stringify(observed));
  for (const path of [...files].sort()) {
    if (!path.endsWith("Cargo.lock") && !selected.has(path) && !path.startsWith("packages/python/") &&
        !path.startsWith("crates/proto/cloud-api/proto/") && !path.startsWith("crates/proto/proto/")) continue;
    const source = readText(path);
    digest.update(path).update("\0").update(createHash("sha256").update(source).digest());
  }
  return createHash("sha256").update(proof).update(digest.digest("hex")).digest("hex");
}

/** @param {PythonAnalysis} analysis @param {ReadonlySet<string>} files
 * @param {ReadonlySet<string>} inputs @param {ReadonlySet<string>} generated
 * @param {(file:string)=>string} readText @param {string} proof */
function hostedReceipt(analysis, files, inputs, generated, readText, proof) {
  const owners = ["reallyme/api/identity/v1/presentation", "reallyme/api/identity/v1/credential",
    "reallyme/identity/v1/identity", "identity/credential/v1/credential"];
  const projection = packageRoot + "_hosted_verification.py";
  if (!generators.every(path => files.has(path) && inputs.has(path)) ||
      !generated.has(projection) || !files.has(projection) ||
      !owners.every(owner => [".py", ".pyi"].every(ext => {
        const path = packageRoot + "_generated/" + owner + "_pb2" + ext;
        return files.has(path) && generated.has(path);
      }))) return;
  if (analysis.scopes.get(clientPath)?.source !== readText(clientPath) ||
      hostedFingerprint(files, readText, proof) !== receipt) return;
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

// The installed local verifier replayed the signed credential-status fixture.
// Each row binds the request and result payload digests on the correlated
// native operation. Both methods rejected six malformed or failed replies.
const observedLibrary = "12bf3b91a4e5c4dcae28c6089cf265867048da54ee605570fd08cbb26f63c98b";
const localCalls = /** @type {const} */ ([
  ["verify_credential", 2000, "credential_validate",
    "88a45861b971dc955f08738d6c5c5a49902e7876a4b990ba105172c7670df037",
    "1e050af94512a9b84624bcd0e00784356bc0d7fbf19d6d67feaa634867cfb65c"],
  ["check_credential_status", 2001, "credential_check_status",
    "af43c440d97002b3a1651cc58c73db2b954b1cbb163a1542241dce2a567e5f10",
    "568e433bba02244541cb8d3903ef312bdfde0b14131becc6f666ebb1362e8339"],
]);

// These two SDK methods share a Python spelling and result with Cloud.
// The local verifier instead takes caller-supplied trust material and uses
// IdentityOperationRequest/Result oneofs 2000 and 2001. Bind the reviewed
// client construction, delegation, request conversion and dispatch separately
// from the installed graph so a routine suite refresh cannot change the proof.
// This cannot authorize any API, method body, serializer or other caller.
/** @param {PythonAnalysis} analysis @param {ReadonlySet<string>} trackedFiles @param {ReadonlySet<string>} inputs
 * @param {ReadonlySet<string>} generated @param {(file:string)=>string} readText @param {string} proof
 * @param {import("./provenance.mjs").ReadBytes | undefined} readBytes */
function verifierRoutes(analysis, trackedFiles, inputs, generated, readText, proof, readBytes) {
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
  const fixture = "crates/proto/tests/fixtures/credential-status-v1.binpb";
  if (!readBytes || !trackedFiles.has(fixture)) return;
  const replay = createHash("sha256").update(proof).update(observedLibrary).update(JSON.stringify(localCalls));
  for (const file of [...trackedFiles].sort()) {
    if (file.endsWith("Cargo.lock") || file === fixture) {
      replay.update(file).update("\0").update(createHash("sha256").update(file === fixture ? readBytes(file) : readText(file)).digest());
    }
  }
  if (replay.update(digest.digest("hex")).digest("hex") !==
      "7639210fb7df2a6f5481aba945b6a335efcd26a3c547106ed88d463840554beb") return;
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

// Installed CPython 3.11, mypy 2.4.1 --strict. Each row is the exact
// request and returned message of the same numbered generated oneof.
// The count includes only native calls with matching correlated responses
// and the same concrete value returned by the SDK method. Requests with
// their own SDK model and methods returning a projection are ineligible.
// All nine callers rejected malformed, unset, mismatched outcome, version
// and correlation responses and translated an explicit application error.
// The alternate pinned SD-JWT validation branch uses the same field 2000.
// This receipt cannot authorize codecs, provider access, FFI or field reads.
// A projected argument is eligible only where it exhausts the generated
// request, with no renaming, option, default or value transformation. Five
// native returns, two native errors and a substituted URL were checked.
const oneofRows = /** @type {const} */ ([
  ["dids", "Dids", 472, "parse", 1000, "did_parse", "DidParseRequest", "DidParseResult", 5, "did_url"],
  ["dids", "Dids", 122, "discover_messaging_pre_keys", 1140, "did_discover_messaging_pre_keys", "DidDiscoverMessagingPreKeysRequest", "DidDiscoverMessagingPreKeysResult", 1],
  ["dids", "Dids", 155, "designate_messaging_pre_keys", 1141, "did_designate_messaging_pre_keys", "DidDesignateMessagingPreKeysRequest", "DidDesignateMessagingPreKeysResult", 1],
  ["dids", "Dids", 189, "rotate_messaging_pre_keys", 1142, "did_rotate_messaging_pre_keys", "DidRotateMessagingPreKeysRequest", "DidRotateMessagingPreKeysResult", 1],
  ["credentials", "Credentials", 307, "validate", 2000, "credential_validate", "CredentialValidateRequest", "CredentialValidateResult", 7],
  ["verifier", "Verifier", 122, "check_credential_status", 2001, "credential_check_status", "CredentialCheckStatusRequest", "CredentialCheckStatusResult", 2],
  ["verifier", "Verifier", 137, "request_presentation", 3000, "presentation_create_request", "PresentationCreateRequest", "PresentationCreateResult", 2],
  ["verifier", "Verifier", 184, "evaluate_presentation_policy", 3002, "presentation_verify", "PresentationVerifyRequest", "PresentationVerifyResult", 6],
  ["trust", "Trust", 134, "evaluate", 5000, "trust_evaluate", "TrustEvaluateRequest", "TrustEvaluationResult", 11],
]);
const failedReplies = ["malformed", "unset", "different-case", "wrong-version", "unrelated-id", "typed-error"];
const observedGraph = "4fc52169b5ae59f479cf8f56f4e010fa21ec53cbb5ee8fe4923d4e73b8deafc2";
/** @type {WeakMap<PythonAnalysis, Map<string, import("./protobuf-package-surface.mjs").PythonScope>>} */
const verifiedOneofs = new WeakMap();

/** @param {PythonAnalysis} analysis @param {ReadonlySet<string>} files
 * @param {ReadonlySet<string>} generated @param {(path:string)=>string} readText @param {string} suite */
function registerOneofs(analysis, files, generated, readText, suite) {
  const schema = "crates/proto/proto/reallyme/identity/v1/identity.proto";
  const binding = packageRoot + "_generated/reallyme/identity/v1/";
  const outputs = ["identity_pb2", "issuer_trust_pb2"].flatMap(
    file => [binding + file + ".py", binding + file + ".pyi"]);
  if (!outputs.every(path => generated.has(path) && files.has(path)) || !files.has(schema)) return;
  // A refreshed installed test graph alone cannot substitute for the
  // signature, oneof and dispatch observations recorded for this wheel.
  const digest = createHash("sha256").update(observedWheel).update(observedLibrary).update(JSON.stringify(oneofRows))
    .update(JSON.stringify(failedReplies));
  for (const path of [...files].sort()) {
    if (path.startsWith("packages/python/") || path.startsWith("crates/proto/proto/") ||
        path.endsWith("Cargo.lock") || path === "contracts/public-api/operations.yaml") {
      digest.update(path).update("\0").update(createHash("sha256").update(readText(path)).digest());
    }
  }
  // The narrower observation covers locks and Python artifacts. Seal it to
  // the verified native sources as well, so a suite refresh after an FFI
  // change cannot carry forward a dispatch witnessed on another wheel.
  const bound = createHash("sha256").update("identity/python-dispatch/v1\0")
    .update(suite).update("\0").update(digest.digest("hex")).digest("hex");
  if (bound !== observedGraph) return;
  const proto = readText(schema);
  const stub = readText(binding + "identity_pb2.pyi");
  const scopes = new Map();
  for (const row of oneofRows) {
    const [module, owner, line, method, number, route, input, output, , field] = row;
    const path = packageRoot + module + ".py";
    const scope = analysis.scopes.get(path);
    if (!scope || scope.source !== readText(path) || !scope.source.includes("class " + owner + ":")) return;
    if (field) {
      if (!didParseBinding(row, scope.parseDispatch, proto, stub)) return;
    } else if (scope.source.split("\n")[line - 1] !== "    def " + method + "(") return;
    for (const [suffix, kind, type] of [["Request", "operation", input], ["Result", "result", output]]) {
      const envelope = "IdentityOperation" + suffix;
      const fields = proto.split("message " + envelope + " {")[1]?.split("\n}")[0]
        ?.split("oneof " + kind + " {")[1]?.split("\n  }")[0]?.split("\n");
      const members = stub.split("class " + envelope + "(_message.Message):")[1]?.split("\nclass ")[0];
      const field = "    " + type + " " + route + " = " + number;
      const target = module === "trust" ? "_issuer_trust_pb2." + type : type;
      if (!fields?.some(value => value === field + ";" || value === field + " [debug_redact = true];") ||
          !members?.includes("\n    " + route + ": " + target + "\n")) return;
    }
    scopes.set(path, scope);
  }
  verifiedOneofs.set(analysis, scopes);
}

/** @param {PythonAnalysis} analysis @param {string} path @param {number} line @param {string} name */
export function installedOneofApi(analysis, path, line, name) {
  const scope = analysis.scopes.get(path);
  if (!scope || analysis.failure || verifiedOneofs.get(analysis)?.get(path) !== scope ||
      scope.localInputs.has(line)) return false;
  const types = scope.parameters.get(line);
  return types?.size === 2 && types.has("RequestContext") &&
    oneofRows.some(([module, , at, method, , , request, , , field]) =>
      path === packageRoot + module + ".py" && line === at && name === method &&
      (field ? scope.parseDispatch === at && types.has("str") : types.has(request)));
}

// A separately checked AST supplies the sole straight-line dispatch. Require
// the matching wire tags and generated attribute in both envelopes as well as
// the precise request shape. Keep all other unpacked fields out of scope.
/** @param {typeof oneofRows[number]} row @param {number|null|undefined} dispatch
 * @param {string} proto @param {string} stub */
function didParseBinding(row, dispatch, proto, stub) {
  const [module, owner, line, method, number, route, input, output, , field] = row;
  return line === dispatch && module === "dids" && owner === "Dids" && method === "parse" && number === 1000 &&
    route === "did_parse" && input === "DidParseRequest" && output === "DidParseResult" &&
    field === "did_url" && didParseSchema(proto, stub);
}

/** @param {string} proto @param {string} stub */
export function didParseSchema(proto, stub) {
  if (proto.includes("/*") || !proto.split("\n").includes("  IDENTITY_OPERATION_KIND_DID_PARSE = 1000;")) return false;
  for (const [suffix, kind] of [["Request", "operation"], ["Result", "result"]]) {
    const block = proto.split("\nmessage IdentityOperation" + suffix + " {\n");
    const fields = block[1]?.split("\n}")[0]?.split("  oneof " + kind + " {\n");
    const oneof = fields?.[1]?.split("\n  }");
    if (block.length !== 2 || fields?.length !== 2 || oneof?.length !== 2 || oneof[1] !== "") return false;
    const matches = oneof[0]?.split("\n").filter(line => /\b(?:did_parse|1000)\b/u.test(line) && !line.trim().startsWith("//"));
    const variant = "    DidParse" + suffix + " did_parse = 1000 [debug_redact = true];";
    if (matches?.length !== 1 || matches[0] !== variant) return false;
  }
  const request = proto.split("\nmessage DidParseRequest {\n");
  const declaration = stub.split("\nclass DidParseRequest(_message.Message):\n");
  if (request.length !== 2 || declaration.length !== 2) return false;
  const fields = request[1]?.split("\n}")[0]?.split("\n").filter(row => !row.startsWith("  //"));
  const member = "  string did_url = 1 [debug_redact = true, (google.api.field_behavior) = REQUIRED];";
  if (fields?.length !== 1 || fields[0] !== member) return false;
  return declaration[1]?.split("\n\n")[0] === [
    '    __slots__ = ("did_url",)',
    "    DID_URL_FIELD_NUMBER: _ClassVar[int]",
    "    did_url: str",
    "    def __init__(self, did_url: _Optional[str] = ...) -> None: ...",
  ].join("\n");
}
