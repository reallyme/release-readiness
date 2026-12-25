// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { connectExports, connectSurface } from "../scripts/javascript-connect.mjs";
import { independentSites, loopbackRunner } from "../scripts/javascript-test-programs.mjs";

const root = "integrations/passkey/";
const descriptors = "./generated/reallyme/auth/v1/";
const asset = "crates/authn-oidc/oauth/src/sso/assets/signin.js";
const application = `export default {fetch(request,env,ctx) { return passkeyHandler(invoke)(request); }};`;

function setup() {
  const manifest = JSON.stringify({ private: true, exports: {}, type: "module" });
  const sources = new Map([
    ["package.json", manifest], ["build.mjs", ""], ["signin.mjs", ""], ["generate.sh", ""], ["buf.gen.yaml", ""],
    ["client.mjs", `import {createClient} from "@connectrpc/connect";
      import {createConnectTransport} from "@connectrpc/connect-web";
      import {PasskeyService} from "${descriptors}passkey_pb.js";
      export function passkeyClient() { return createClient(PasskeyService, createConnectTransport({})); }`],
    ["service.mjs", `import {createConnectRouter} from "@connectrpc/connect";
      import {PasskeyService} from "${descriptors}passkey_pb.js";
      export function passkeyHandler(invoke){ return unaryHandler(invoke, PasskeyService); }
      export function unaryHandler(invoke, service) {
        const router = createConnectRouter({});
        for (const method of service.methods) { router.rpc(method, invoke); }
      }`],
    ["device.mjs", `import {unaryHandler} from "./service.mjs";
      import {DeviceService,DeviceErrorSchema} from "${descriptors}device_pb.js";
      export default {fetch(request,env,ctx) { return unaryHandler(invoke, DeviceService, "host", DeviceErrorSchema)(request); }};`],
    ["worker.mjs", `import {passkeyHandler,unaryHandler} from "./service.mjs";
      import {CredentialAuthorityService,CredentialAuthorityFailureSchema} from "${descriptors}credential_authority_pb.js";
      import {VaultSessionService,VaultSessionFailureSchema} from "${descriptors}vault_session_pb.js";
      unaryHandler(invoke, CredentialAuthorityService, "host", CredentialAuthorityFailureSchema);
      unaryHandler(invoke, VaultSessionService, "host", VaultSessionFailureSchema);
      ${application}`],
  ]);
  const files = new Map([...sources].map(([name, source]) => [root + name, source]));
  const generatorInputs = new Set(files.keys());
  const generated = new Set([root + "dist/device.mjs", root + "dist/worker.mjs", asset]);
  for (const [name, service, message] of [
    ["passkey", "PasskeyService"], ["device", "DeviceService", "DeviceError"],
    ["credential_authority", "CredentialAuthorityService", "CredentialAuthorityFailure"],
    ["vault_session", "VaultSessionService", "VaultSessionFailure"],
  ]) {
    const path = root + "generated/reallyme/auth/v1/" + name + "_pb.js";
    const file = "file_reallyme_auth_v1_" + name;
    const decl = " = /*@__PURE__*/ ";
    files.set(path, "export const " + service + decl + "serviceDesc(" + file + ", 0);" +
      (message ? "\nexport const " + message + "Schema" + decl + "messageDesc(" + file + ", 1);" : ""));
    generated.add(path);
    files.set("contract/proto/reallyme/auth/v1/" + name + ".proto",
      "service " + service + " {}" + (message ? "\nmessage " + message + " {}" : ""));
  }
  return { files, trackedFiles: new Set(files.keys()), readText: path => files.get(path), generated, generatorInputs };
}

test("Connect evidence pairs the descriptor with its service, detail and runtime binding", () => {
  const sources = setup();
  assert.equal(connectSurface(sources), true);
  // Passing the structural check cannot authorize an unreviewed program.
  assert.equal(connectExports(sources)(root + "worker.mjs", [{ value: "export", offset: 1 }]), undefined);
  for (const [file, before, after] of [
    ["package.json", '"private":true', '"private":false'],
    ["client.mjs", "passkeyClient()", "passkeyClient(PasskeyService)"],
    ["service.mjs", "service.methods", "other.methods"],
    ["service.mjs", "router.rpc(method", "router.rpc(other"],
    ["worker.mjs", "fetch(request,env,ctx)", "fetch(request,env,ctx), extra()"],
    ["worker.mjs", '"host", VaultSessionFailureSchema', '"host", CredentialAuthorityFailureSchema'],
    ["device.mjs", "device_pb.js", "other_pb.js"],
    ["generated/reallyme/auth/v1/device_pb.js", "serviceDesc", "messageDesc"],
  ]) {
    const changed = setup();
    const path = root + file;
    changed.files.set(path, changed.readText(path).replace(before, after));
    assert.equal(connectSurface(changed), false, file);
  }
  for (const file of sources.generated) {
    const changed = setup();
    changed.generated.delete(file);
    assert.equal(connectSurface(changed), false, file);
  }
  for (const file of sources.generatorInputs) {
    if (file.endsWith("package.json")) continue;
    const changed = setup();
    changed.generatorInputs.delete(file);
    assert.equal(connectSurface(changed), false, file);
  }
});

test("unreviewed test preimages, storage endpoints and listeners stay in scope", () => {
  const base = "integrations/workers/auth-oauth/tests/";
  const file = base + "verify_dpop.mjs", parent = base + "verify_runtime.mjs";
  const sources = { readText: () => "JSON.stringify(input)" };
  const graph = { roles: new Map([[file, "test"], [parent, "test"]]), edges: new Map([[parent, new Set([file])]]) };
  const tokens = [{ value: "JSON", offset: 0 }];
  assert.equal(independentSites(sources, graph, file, tokens), undefined);
  graph.roles.set(parent, "tool");
  assert.equal(independentSites(sources, graph, file, tokens), undefined);
  assert.equal(independentSites(sources, graph, base + "inspect_storage.mjs", tokens), undefined);
  assert.equal(loopbackRunner("integrations/workers/auth-webauthn/tests/vault_session_host.mjs",
    'server.listen(port,"0.0.0.0")'), false);
});
