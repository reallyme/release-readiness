// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { signedWalletReplay } from "../scripts/sdk-test-programs.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { pythonOperationFinding, pythonOperations } from "../scripts/protobuf-python-operations.mjs";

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
