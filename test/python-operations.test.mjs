// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { signedWalletReplay, verifiedWheelGraph } from "../scripts/sdk-test-programs.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { pythonScopes } from "../scripts/protobuf-package-surface.mjs";
import { didParseSchema, hostedFingerprint, installedOneofApi, pythonOperationFinding, pythonOperations } from "../scripts/protobuf-python-operations.mjs";

const file = "packages/python/src/reallyme_identity/verifier.py";
const name = "verify_credential";
const operation = "verifycredential";
const request = "CredentialEnvelope";
const route = { input: "CredentialVerifyRequest", rpc: request + ":CredentialValidateResult" };
const unresolved = "insufficient evidence to exclude a parallel protobuf operation";

function context() {
  const typed = new Set([route.input, "RequestContext"]);
  const scope = { parameters: new Map([[1, typed]]), localInputs: new Map() };
  return {
    requests: new Set([operation + ":" + request]),
    rpcPairs: new Set([operation + ":" + route.rpc]),
    python: { scopes: new Map([[file, scope]]), verifierRoutes: new Map([[file + ":1:" + name, route]]) },
  };
}

test("a local operation needs its own exact method, sole remote pair and independent request", () => {
  const finding = contract => pythonOperationFinding(contract, file, 1, operation, name);
  assert.equal(finding(context()), undefined);
  for (const mutate of [
    c => c.python.verifierRoutes.clear(),
    c => c.python.verifierRoutes.set(file + ":1:" + name, { ...route, rpc: request + ":Other" }),
    c => c.python.verifierRoutes.set(file + ":1:" + name, { ...route, input: "Other" }),
    c => c.python.scopes.get(file).parameters.get(1).delete(route.input),
    c => c.python.scopes.get(file).parameters.get(1).delete("RequestContext"),
    c => c.python.scopes.get(file).parameters.get(1).add("Other"),
    c => c.python.scopes.get(file).parameters.set(1, new Set(["Other", "RequestContext"])),
    c => c.python.scopes.clear(),
    c => c.python.scopes.get(file).parameters.clear(),
    c => c.requests.clear(),
    c => c.rpcPairs.clear(),
    c => c.requests.add(operation + ":Other"),
    c => c.rpcPairs.add(operation + ":" + request + ":Other"),
  ]) {
    const contract = context();
    mutate(contract);
    assert.equal(finding(contract), unresolved);
  }
  for (const args of [
    [file, 2, operation, name], [file, 1, operation, "verifyCredential"],
    [file.replace("verifier", "hosted_verifier"), 1, operation, name],
    [file, 1, "checkcredentialstatus", name],
  ]) assert.equal(pythonOperationFinding(context(), ...args), unresolved);
  const direct = context();
  direct.python.scopes.get(file).parameters.get(1).add(request);
  assert.equal(finding(direct), "parallel protobuf operation");
});

test("declarations alone cannot supply local delegation evidence", () => {
  const analysis = context().python;
  delete analysis.verifierRoutes;
  const source = {
    trackedFiles: new Set([file]), readText: assert.fail,
    inputs: new Set(), generated: new Set(), installed: true,
  };
  assert.equal(pythonOperations(source, analysis).verifierRoutes, undefined);
  assert.equal(pythonOperations({ ...source, installed: false }, analysis).verifierRoutes, undefined);
  assert.equal(pythonOperations(source, { ...analysis, failure: {} }).verifierRoutes, undefined);
});

test("a hosted Python adapter needs independent installed dispatch evidence even for the exact RPC type", () => {
  const path = file.replace("verifier.py", "hosted_verifier.py");
  for (const [method, types, input, output] of [
    ["request_bound_presentation", ["str"], "RequestBoundPresentationRequest", "RequestBoundPresentationResponse"],
    ["verify_bound_presentation", ["bytes", "SdJwtPresentationRequest"], "VerifyBoundPresentationRequest", "SdJwtPresentationReport"],
    ["verify_presentation", ["str", "bytes", "bool"], "VerifyPresentationEvidenceRequest", "VerifiedPresentationFact"],
    ["verify_credential", ["CredentialEnvelope", "CredentialIssueResult"], "CredentialEnvelope", "CredentialValidateResult"],
    ["check_credential_status", ["CredentialEnvelope", "CredentialIssueResult"], "CheckCredentialStatusRequest", "CredentialCheckStatusResult"],
  ]) {
    const operation = method.replaceAll("_", "");
    const declaration = "    def " + method + "(self, input):";
    const projection = "packages/python/src/reallyme_identity/_hosted_verification.py";
    const source = new Map([[path, declaration], [projection, "_" + method.toUpperCase() + "_PATH = ('/other')"]]);
    const scope = { source: declaration, parameters: new Map([[1, new Set(types)]]), localInputs: new Map() };
    const parsed = { scopes: new Map([[path, scope]]) };
    const sources = {
      trackedFiles: new Set(source.keys()), readText: p => source.get(p), installed: true,
      inputs: new Set(["scripts/generation/generate-verification-views.mjs"]), generated: new Set([projection]),
    };
    for (const installed of [false, true]) {
      const python = pythonOperations({ ...sources, installed }, parsed);
      const contract = {
        requests: new Set([operation + ":" + input]),
        rpcPairs: new Set([operation + ":" + input + ":" + output]), python,
      };
      for (const value of [python, { ...python, hostedReceipt: "9b488f25a23e9b3dc492bdb523f4fb39eb6323fbdde0d16e440775326109ebaf" }]) {
        contract.python = value;
        assert.equal(pythonOperationFinding(contract, path, 1, operation, method),
          input === request ? "parallel protobuf operation" : unresolved);
      }
    }
  }
});

test("the signed replay binds Cargo locks and provider feature selection independently of wheel collection", () => {
  const workflow = ".github/workflows/python-package.yml";
  const scripts = ["with_sdk_wallet_fixtures", "export_wallet_submission_fixtures", "export_wallet_presentation_records"]
    .map(name => "scripts/conformance/" + name + ".py");
  const tests = ["test_verifier", "test_presentation_record", "test_wallet_credential_request"]
    .map(name => "packages/python/tests/" + name + ".py");
  const command = [
    "        if: runner.os == 'Linux'", "        working-directory: identity", "        run: |",
    "          python " + scripts[0] + " python -m pytest " + tests.join(" "), "",
  ].join("\n");
  const inputs = new Set([workflow, ...scripts, ...tests, "Cargo.toml", "Cargo.lock", ".cargo/config.toml",
    "crates/provider/Cargo.toml", "conformance/native-zk-linked-tests/Cargo.lock",
    "conformance/oidf-wallet-harness/src/lib.rs"]);
  const reads = new Set();
  const read = path => {
    reads.add(path);
    return path === workflow ? command : "changed";
  };
  assert.equal(signedWalletReplay(inputs, read), false);
  assert.deepEqual(reads, inputs);
  for (const missing of ["Cargo.lock", "Cargo.toml", ".cargo/config.toml", ...scripts, ...tests]) {
    const incomplete = new Set(inputs);
    incomplete.delete(missing);
    assert.equal(signedWalletReplay(incomplete, () => assert.fail("must reject incomplete input before reading")), false);
  }
});

test("oneof parameter names and generated paths cannot substitute for an installed dispatch", () => {
  const path = "packages/python/src/reallyme_identity/dids.py";
  const line = 122;
  const name = "discover_messaging_pre_keys";
  const parameters = new Map([[line, new Set(["DidDiscoverMessagingPreKeysRequest", "RequestContext"])]]);
  const scope = { source: "\n".repeat(line - 1) + "    def " + name + "(\n", parameters, localInputs: new Map() };
  const parsed = { scopes: new Map([[path, scope]]) };
  const root = "packages/python/src/reallyme_identity/_generated/reallyme/identity/v1/";
  const generated = new Set(["identity_pb2", "issuer_trust_pb2"].flatMap(n => [root + n + ".py", root + n + ".pyi"]));
  const inputs = new Set(["scripts/generation/generate-identity-platform-protos.sh"]);
  const trackedFiles = new Set([path, ...inputs, ...generated, "crates/proto/proto/reallyme/identity/v1/identity.proto"]);
  const readText = file => file === path ? scope.source : "";
  assert.equal(verifiedWheelGraph(trackedFiles, readText, generated), undefined);
  for (const installed of [false, true]) {
    const result = pythonOperations({ trackedFiles, inputs, generated, installed, readText }, parsed);
    assert.equal(installedOneofApi(result, path, line, name), false);
    assert.equal(installedOneofApi({ ...result }, path, line, name), false);
  }
});

test("hosted observations bind the installed suite and all root and nested locks", () => {
  const entries = [
    ["Cargo.lock", "root"],
    ["conformance/passport-issuance-test/Cargo.lock", "host"],
    ["packages/python/pyproject.toml", "package"],
  ];
  const fingerprint = (rows, proof = "suite") => {
    const files = new Map(rows);
    return hostedFingerprint(new Set(files.keys()), path => files.get(path), proof);
  };
  const expected = fingerprint(entries);
  assert.equal(fingerprint([...entries].reverse()), expected);
  assert.notEqual(fingerprint(entries, "other suite"), expected);
  assert.notEqual(fingerprint([...entries, ["new/Cargo.lock", "host"]]), expected);
  for (const [index, [path, bytes]] of entries.entries()) {
    assert.notEqual(fingerprint(entries.toSpliced(index, 1)), expected);
    assert.notEqual(fingerprint(entries.with(index, [path, bytes + "\n"])), expected);
    assert.notEqual(fingerprint(entries.with(index, ["other/" + path, bytes])), expected);
  }
});

test("DID parse requires a reachable direct dispatch with the original inputs and untouched result", () => {
  const path = "packages/python/src/reallyme_identity/dids.py";
  const source = `from reallyme_identity._generated.reallyme.identity.v1 import identity_pb2
from reallyme_identity.operations import RequestContext, Operations
from reallyme_identity.errors import ErrorCode, ReallyMeError
MAX_IDENTIFIER_BYTES: Final = 4096
DidParseResult = identity_pb2.DidParseResult

def _parse_result_matches_did_url(parsed, did_url):
    return did_url == parsed.did

class Dids:
    def __init__(self, operations: Operations, executor: NativeExecutor | None = None) -> None:
        self._operations = operations
        self._executor = executor

    def parse(self, did_url: str, context: RequestContext | None = None) -> DidParseResult:
        if not isinstance(did_url, str) or not 0 < len(did_url) <= MAX_IDENTIFIER_BYTES or not did_url.isascii():
            raise ReallyMeError(ErrorCode.INVALID_INPUT)
        parsed = self._operations.execute(
            "did_parse",
            identity_pb2.DidParseRequest(did_url=did_url),
            identity_pb2.DidParseResult,
            context,
        )
        if not _parse_result_matches_did_url(parsed, did_url):
            raise ReallyMeError(ErrorCode.PROVIDER_FAILURE)
        return parsed`;
  function dispatch(text) {
    const result = pythonScopes({ trackedFiles: new Set([path]), readText: () => text }, new Set(), new Set());
    assert.equal(result.failure, undefined);
    return result.scopes.get(path)?.parseDispatch;
  }
  assert.equal(dispatch(source), 15);
  const start = "parsed = self._operations.execute(";
  const end = "if not _parse_result_matches_did_url";
  const call = source.slice(source.indexOf(start), source.indexOf(end)).trimEnd();
  const comment = call.split("\n").map(line => "# " + line).join("\n        ");
  for (const [target, replacement] of [
    [call, comment], [call, '"""' + call + '"""'], [start, "return None\n        " + start],
    [call, "if False:\n            " + call], [start, "run = self._operations.execute\n        parsed = run("],
    [start, "alias = did_url\n        " + start], [start, "self._operations = other\n        " + start],
    ["def parse(", "@other\n    def parse("], ["class Dids:", "class Other:"],
    ["did_url=did_url", "did_url=other"], ["did_parse", "did_resolve"], ["context,", "None,"],
    ["context: RequestContext", "context: Other"], ["did_url: str", "did_url: bytes"],
    ["did_url.isascii()", "True"], ["raise ReallyMeError(ErrorCode.INVALID_INPUT)", "pass"],
    ["return parsed", "return parsed.did"], ["DidParseResult =", "Other ="],
    ["import identity_pb2", "import identity_pb2 as alternate"], ["self._operations = operations", "self._operations = other"],
    [end, "if False and not _parse_result_matches_did_url"],
    [end, "parsed.did = other\n        " + end], [end, "alias = parsed\n        " + end],
    ...["did_url", "context", "parsed"].flatMap(name =>
      [start, end, "return parsed"].map(at => [at, name + " = other\n        " + at])),
  ]) {
    const changed = source.replace(target, replacement);
    assert.notEqual(changed, source);
    assert.equal(dispatch(changed), null, replacement);
  }
});

test("DID parse is exactly one required generated string with the matching operation pair", () => {
  const proto = `
enum IdentityOperationKind {
  IDENTITY_OPERATION_KIND_DID_PARSE = 1000;
}
message IdentityOperationRequest {
  oneof operation {
    DidParseRequest did_parse = 1000 [debug_redact = true];
  }
}
message IdentityOperationResult {
  oneof result {
    DidParseResult did_parse = 1000 [debug_redact = true];
  }
}
message DidParseRequest {
  string did_url = 1 [debug_redact = true, (google.api.field_behavior) = REQUIRED];
}`;
  const stub = `
class DidParseRequest(_message.Message):
    __slots__ = ("did_url",)
    DID_URL_FIELD_NUMBER: _ClassVar[int]
    did_url: str
    def __init__(self, did_url: _Optional[str] = ...) -> None: ...`;
  assert.ok(didParseSchema(proto, stub));
  for (const text of ["DID_PARSE = 1000", "oneof operation", "oneof result", "DidParseRequest did_parse = 1000",
    "DidParseResult did_parse = 1000", "string did_url", "did_url = 1", "debug_redact = true", "REQUIRED"]) {
    assert.equal(didParseSchema(proto.replace(text, text + "_other"), stub), false);
  }
  assert.equal(didParseSchema(proto.replace("string did_url", "int32 other = 2;\n  string did_url"), stub), false);
  assert.equal(didParseSchema(proto.replace("oneof result", "/* oneof result") + "*/", stub), false);
  for (const text of ["DidParseRequest", "did_url", "did_url: str", "_Optional[str]", "DID_URL_FIELD_NUMBER"]) {
    assert.equal(didParseSchema(proto, stub.replace(text, text + "_other")), false);
  }
});
