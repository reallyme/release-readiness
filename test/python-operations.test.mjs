// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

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
