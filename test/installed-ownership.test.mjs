// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { reviewedIdentitySiblings, siblingFiles } from "../scripts/rust-cargo-siblings.mjs";
import { identityPatches } from "../scripts/rust-cargo-visibility.mjs";
import { exampleFunction } from "../scripts/rust-targets.mjs";
import { unsupportedSource } from "../scripts/rust-configuration.mjs";
import { sdkCompilerCalls } from "../scripts/sdk-compiler-calls.mjs";
import { csharpOperationSite } from "../scripts/sdk-csharp-operations.mjs";
import { goDelegateCall, goOperationCall } from "../scripts/sdk-go-operations.mjs";
import { dispatchFingerprint, verifiedInstalledGraph } from "../scripts/sdk-test-programs.mjs";
import { swiftOperationSite, swiftDelegatedSite } from "../scripts/sdk-swift-operations.mjs";
import { nativeExercises } from "../scripts/sdk-native-exercises.mjs";

test("documentation callers cannot authorize additional public Rust declarations", () => {
  const inspect = text => exampleFunction(text, "fixture::verify");
  const fn = "pub fn verify() {}";
  assert.equal(inspect(fn), 0);
  for (const source of [
    "// " + fn, 'const S: &str = "pub fn verify() {}";', fn + fn,
    fn + "pub fn other() {}", "pub(crate) fn verify() {}", "pub struct Verify;",
    "pub fn verify_more() {}", fn + 'const S: &str = "',
  ]) assert.equal(inspect(source), undefined, source);
});

test("sibling staging requires the entire reviewed path and commit set", () => {
  const entry = { root: "/source", commit: "2".repeat(40), paths: ["Cargo.toml"] };
  for (const plan of [
    null, {}, { consumer: "identity", repositories: {} },
    { consumer: "identity", repositories: { platform: entry } },
    { consumer: "identity", repositories: { platform: { ...entry, paths: ["../Cargo.toml"] } } },
    { consumer: "identity", repositories: { platform: { ...entry, root: "./relative" } } },
  ]) assert.equal(reviewedIdentitySiblings(plan), false);
  const trackedFiles = new Set(["Cargo.lock", ".cargo/config.toml"]);
  const readText = file => file === "Cargo.lock" ? "version = 4" : "[build]";
  assert.equal(identityPatches({ trackedFiles, readText }), undefined);
});

test("unverified installed exercises and generator imports confer no source roles", () => {
  const trackedFiles = new Set(["scripts/generation/generate-sdk-views.mjs",
    "packages/kotlin/src/installedExamplesTest/kotlin/me/really/identity/ConsumerOpenedWalletTest.kt"]);
  const sources = { trackedFiles, generated: new Set(), readText: () => "public fun run() {}" };
  assert.equal(nativeExercises(sources).size, 0);
  assert.equal(sdkCompilerCalls({ ...sources, generatorInputs: trackedFiles }).size, 0);
});

test("a reviewed harness condition always requires both targets and the native feature", () => {
  const condition = 'all(feature = "native", not(target_arch = "wasm32"))';
  for (const clause of ["#![cfg(" + condition + ")]", "#[cfg(not(" + condition + "))]"]) {
    const targets = { wasm: false };
    const features = new Set();
    const inspect = code => unsupportedSource(code + " pub fn run() {}", false,
      features, "src/lib.rs", new Set(), () => new Set(), targets);
    assert.equal(inspect(clause), undefined);
    assert.equal(targets.wasm, true);
    assert.deepEqual([...features], ["native"]);
    for (const change of [clause.replace("native", "other"), clause.replace("wasm32", "wasm64"),
      clause.replace("all(", "any("), clause.replace("target_arch", "target_os")]) {
      assert.match(inspect(change), /unverified conditional/u, change);
    }
  }
});

test("platform metadata predicates cannot admit public, decorated or nested items", () => {
  const signature = "fn owner_only(metadata: &std::fs::Metadata) -> bool";
  const inspect = code => unsupportedSource("#[cfg(unix)] " + code, false, new Set(),
    "src/lib.rs", new Set(), () => new Set(), { wasm: false });
  assert.equal(inspect(signature + " { true }"), undefined);
  for (const prefix of ["pub ", "pub(crate) ", "#[inline] ", "unsafe "]) {
    assert.match(inspect(prefix + signature + " { true }"), /unverified conditional/u);
  }
  for (const body of ["mod hidden;", "fn hidden() {}", "other!();", "pub type A = u8;", "impl X {}"]) {
    assert.match(inspect(signature + " { " + body + " true }"), /unverified conditional/u);
  }
});

test("compiler documentation is bound to the reviewed Identity sibling, path and Git blob", () => {
  const path = "crates/codec/README.md";
  const id = "d67ecf39ca48fe8542dbc132b9a207c6c379c70e";
  const row = "100644 blob " + id + "\t" + path + "\0";
  const listing = row + row.replace("README.md", "NOTES.md");
  assert.deepEqual(siblingFiles(listing, false, "codec"), new Map([[path, id]]));
  for (const altered of ["", row + row, row.replace("codec", "other"), row.replace(id, "0".repeat(40)),
    row.replace("100644", "120000"), row.replace("README", "../README")]) {
    assert.equal(siblingFiles(altered, false, "codec"), undefined);
  }
  assert.equal(siblingFiles(row, false, "crypto"), undefined);
  assert.equal(siblingFiles(row, false, "buffa")?.size, 0);
  assert.equal(siblingFiles(row, false)?.size, 0);
  assert.equal(siblingFiles(row, true)?.size, 0);
});

test("Identity staging requires the exact ZK shim pair and cannot import adjacent native files", () => {
  const dir = "crates/backend-bb/native/";
  const shim = dir + "reallyme_bbapi_shim";
  const source = "83edff9c42100044bdee226c49389612ab1b57a5";
  const header = "dd09de7e03552e5da1c07075d0ac3b99d127f1b5";
  const row = (hash, path) => "100644 blob " + hash + "\t" + path + "\0";
  const cc = row(source, shim + ".cc");
  const h = row(header, shim + ".h");
  const pair = cc + h;
  const adjacent = row(source, dir + "other.cc") + row(header, dir + "other.h") +
    row(source, dir + "libbb-external.a");
  assert.deepEqual(siblingFiles(pair + adjacent, false, "zk"),
    new Map([[shim + ".cc", source], [shim + ".h", header]]));
  for (const changed of [cc, h, pair + h, pair.replace(header, source), pair.replace(source, header),
    pair.replace(".cc", ".cpp"), pair.replace("100644", "120000"), pair.replace(dir, "../" + dir)]) {
    assert.equal(siblingFiles(changed, false, "zk"), undefined);
  }
  assert.equal(siblingFiles(pair, false)?.size, 0);
  assert.equal(siblingFiles(pair, true)?.size, 0);
  assert.equal(siblingFiles(pair, false, "buffa")?.size, 0);
});

// Git revisions for path dependencies do not appear in Cargo's lockfile.
// Exercise the actual reviewed revisions with synthetic installation paths.
test("Directory host compilation pairs the operator plan with the SDK launchers and local locks", () => {
  const repositories = Object.fromEntries([
    ["apps", "cb57562ce9a64b5d2481ff21e0b9cdf9a7e62972",
      ["Cargo.toml", "apps/verification-codes"]],
    ["buffa", "14b3e62037f976e55733fbf5ce5e17e96dd423b3",
      [
        "Cargo.lock", "Cargo.toml", "benchmarks", "buffa-build/Cargo.toml", "buffa-build/src",
        "buffa-build/tests", "buffa-codegen/Cargo.toml", "buffa-codegen/src", "buffa-codegen/tests",
        "buffa-descriptor/Cargo.toml", "buffa-descriptor/src", "buffa-descriptor/tests",
        "buffa-proto-options/Cargo.toml", "buffa-proto-options/src", "buffa-remote-derive/Cargo.toml",
        "buffa-remote-derive/src", "buffa-remote-derive/tests", "buffa-test",
        "buffa-types/Cargo.toml", "buffa-types/benches", "buffa-types/src", "buffa-types/tests",
        "buffa-yaml", "buffa/Cargo.toml", "buffa/examples", "buffa/src", "buffa/tests", "conformance",
        "docs", "examples", "fuzz", "protoc-gen-buffa-packaging/Cargo.toml",
        "protoc-gen-buffa-packaging/src", "protoc-gen-buffa-packaging/tests",
        "protoc-gen-buffa/Cargo.toml", "protoc-gen-buffa/src", "protoc-gen-buffa/tests", "tests",
      ]],
    ["codec", "b7f905aad3e2cab7d45fb6dd821f344c6fb2f391",
      ["Cargo.toml", "crates"]],
    ["cose", "7e9353e622b555cbf7331198ef638fb9c6139bf1",
      ["Cargo.toml", "crates"]],
    ["crypto", "50bada90f44da6dad7779a38281eaf15a90e8bba",
      ["Cargo.toml", "crates", "provider_manifest.json"]],
    ["directory", "42b075bf10c22ae7f86db311ec0db1cfb49d7232",
      ["Cargo.toml", "crates/directory", "crates/proto"]],
    ["issuer", "e498bd46407f0f4450f788a4919b5971571e16fd",
      ["Cargo.toml", "crates/application", "crates/proto"]],
    ["jose", "0efbdd619804d6938964386b4f98d9da63ee542a",
      ["Cargo.toml", "crates"]],
    ["openid4vci", "4c220f618485d2c91c28872a96e9d11857f62cb2",
      ["Cargo.toml", "crates"]],
    ["openid4vp", "7c2c37b8b35f4ac9a092ff040a22c2f1f8e67af9",
      ["Cargo.toml", "crates"]],
    ["platform", "d7106ab98a4425490763a7f38ae62b367776c448",
      ["conformance/contracts/vendor/connectrpc", "Cargo.toml", "kits/app"]],
    ["rmdoc", "2e8b0add87d60a6a399f5a4ac672c207946cbdb0",
      ["Cargo.toml", "crates"]],
    ["rmrtd", "db5d0becb4e5627974562c78ec316282c4ffe439",
      ["Cargo.toml", "crates"]],
    ["ssi", "75be0cd361fe6764dcd07d1b344680d01b890dea",
      ["Cargo.toml", "crates"]],
    ["wallet", "bfb519a6f8b89221d2a21fe25ca9eb0818d43948",
      ["Cargo.toml", "crates"]],
    ["zk", "ea54bd9d7b972e0b384090269e86856bcd18df57",
      ["Cargo.toml", "crates", "provider_manifest.json"]],
  ].map(([name, commit, paths]) => [name, { root: "/checkout/" + name, commit, paths }]));
  const locks = {
    "Cargo.lock": "13553ccbaa8a1941228072bcae5d246b8c7ca914914e359be3dd8ea80b59a65b",
    "conformance/native-directory-host/Cargo.lock": "c0625bbe81c376a960661bd39b54bc955e6cf1100dd0cc336439052db57a06a0",
    "conformance/native-directory-host/core/Cargo.lock": "be23cc317316da6686a6d88713478a5aed523dd77a9455b6171869c205054729",
    "conformance/native-directory-host/transparency/Cargo.lock": "7d816567753ee613e2fb6bb8282f14baf30a5baeb98902bb2165e56ced125bf9",
    "conformance/native-issuer-offer-management/Cargo.lock": "5654816ef983bc93146207928e8bd8fda7db6209cc85b8e20d78c2a8ef85ea88",
    "conformance/native-trusted-list-host/Cargo.lock": "d19ff2931b067b2b4d9c014a794e88640f3f37c55b965615673b231f23de20b7",
    "conformance/native-trusted-list-host/host-only/Cargo.lock": "627c00cb783fa9ee35f1ceaff5d53ed33ea8f6fa827bf04cc8afe1b4deb8e591",
    "conformance/native-zk-linked-tests/Cargo.lock": "b66fbdfa47310c2e86cd6b4a803f82b68cecbf820a0acc913a6f12c6be730089",
    "conformance/passport-issuance-test/Cargo.lock": "acd81549f143f294e780f2763c3743ee759b428019166c0067aafbc26dedb823",
    "examples/quickstart/rust/Cargo.lock": "0cd5d9bb3a728d7c998a72748f29f01f5f1fa6c7f08dd0f830eead9d0c45ae70",
    "fuzz/Cargo.lock": "261cfe1ace2e5a6ed29ee2c22c5eff74a8c07dea189a66db4b9af03774a857fa"
  };
  const hashes = {
    ...locks,
    "crates/client/Cargo.toml": "1f06839793d4aa03c6ee1761c7dbffa29cfdaf84b667a12304c6a8b376c2d1b3",
    "conformance/native-directory-host/Cargo.toml": "6aa58f37ff23ef6c46491b5c327da45c860798fbf41c602c2b0ff1c03221c7c2",
    "conformance/native-directory-host/core/Cargo.toml": "54a3ab97ea0124c076fdb44fbde047d3d6b0786eb7e6263c1a4be8e16dac2cc9",
    "conformance/native-directory-host/transparency/Cargo.toml": "69907676ac585c8ccf369eade19af333ce3de0e9a3c8c5579574b5ee7e518196",
    "conformance/native-zk-linked-tests/Cargo.toml": "b2b42f0d5279235dc715cd8e3eb9fb337858541bd0044322d81baf79bca37cac",
    "conformance/oidf-wallet-harness/Cargo.toml": "a5192df2499e6bdc37e3571a343a8cc3599b8ec929d24d28ae8e9ae6d7f6b662",
    "crates/openid4vp-product/Cargo.toml": "bf45fea089af5cbf79929db6985ccfabeb4516bca2981a15c5785427904b2412",
    "crates/mdoc/Cargo.toml": "c8933b0b3def4dcc40829000f215cfa5f41270059d7644c43a57937a8b776e0e",
    "scripts/conformance/native_composition.sh": "0018dd645476a28b88cb49263cff813cb85c23126cb899abc9768f943f5437a4",
    "scripts/conformance/run_directory_core.sh": "273b9138bcd6e451c145418c5e83c8e4b73c0b1b07b4245f0132fd6f477a1bec",
    "scripts/conformance/run_directory_resolution.sh": "1d5be096c474541a59fb7870ba01341cbf40c481731603cba2071a8c3cf29841",
    "scripts/conformance/run_directory_transparency.sh": "f6625e56969fe92d09039416d78d75b5254fac13957d7229b1ecdd44e370fe2d",
  };
  const plan = { consumer: "identity", repositories };
  const env = { RELEASE_READINESS_CI_CARGO_LOCKS: JSON.stringify(locks) };
  const read = path => hashes[path];
  const passport = "conformance/passport-issuance-test/Cargo.lock";
  const stale = { ...locks, [passport]: "265b5e174a14c239c588ee30ef3d7fdd9c8b846fefbb63bd2b0dbbe52373fc63" };
  assert.equal(reviewedIdentitySiblings(plan, path => path === passport ? stale[passport] : read(path), {
    RELEASE_READINESS_CI_CARGO_LOCKS: JSON.stringify(stale),
  }), false);
  assert.equal(reviewedIdentitySiblings(plan, read, env), true);
  // The main lock is unchanged when optional mdoc support moves to the
  // product. The linked tests resolve four additional dependency edges.
  const forwarded = {
    ...hashes,
    "conformance/oidf-wallet-harness/Cargo.toml": "02e6e5e5a84ec71694c466bb28f2368caa4123cf3213fb6cb28ee3e88edda010",
    "crates/openid4vp-product/Cargo.toml": "501512245cd0901ff70eb7127b6060d2fa532389d35cb7a3bdead2a146376a40",
  };
  assert.equal(reviewedIdentitySiblings(plan, path => forwarded[path], env), false);
  const guarded = {
    ...hashes,
    "conformance/oidf-wallet-harness/Cargo.toml": forwarded["conformance/oidf-wallet-harness/Cargo.toml"],
    "crates/dispatch/src/lib.rs": "28d07da5a6f598b09ffe49be1238bdf4e60a4c4a1dfe0f138c175799df51d56b",
    "crates/dispatch/src/dispatch_exports.rs": "67b58a7c056ced4959101ca812e404744f591b9dd9919352c648edfd0fc9c257",
  };
  assert.equal(reviewedIdentitySiblings(plan, path => guarded[path], env), true);
  const latest = { ...locks, "Cargo.lock": "969ad80f037a94ce8e255eee829a36f6184dd7b414e110d8939a7ee87f4d83ac" };
  const current = { RELEASE_READINESS_CI_CARGO_LOCKS: JSON.stringify(latest) };
  const client = { ...guarded, ...latest,
    "crates/client/Cargo.toml": "cb6cabac23ee9cc8040883a6457f599bce9494a3492b1ebf7e66b9b44a21879c" };
  assert.ok(reviewedIdentitySiblings(plan, file => client[file], current));
  assert.ok(!reviewedIdentitySiblings(plan, file => client[file], env));
  assert.ok(!reviewedIdentitySiblings(plan, file => guarded[file], current));
  for (const prior of [hashes, forwarded, guarded]) {
    const mixed = { ...prior, ...latest };
    assert.ok(!reviewedIdentitySiblings(plan, file => mixed[file], current));
  }
  for (const path of Object.keys(guarded)) {
    assert.ok(!reviewedIdentitySiblings(plan, file => file === path ? undefined : client[file], current));
    if (client[path] !== guarded[path]) {
      assert.ok(!reviewedIdentitySiblings(plan, file => file === path ? client[file] : guarded[file], env));
    }
    for (const changed of [undefined, "0".repeat(64)]) {
      assert.equal(reviewedIdentitySiblings(plan, file => file === path ? changed : guarded[file], env), false);
    }
  }
  const vector = "conformance/package/Cargo.toml";
  const next = { ...latest, "Cargo.lock": "018162b17b92ab61e9004fb09b61aae0d1d8d3b2ed1b699e5958b0d961b6ae7f" };
  const nested = { ...client, ...next, [vector]: "d1b6e09f00e9c655fc51d92dd81c66803db51aa83e8a4c60e9e93c529b3a89e1" };
  const settings = { RELEASE_READINESS_CI_CARGO_LOCKS: JSON.stringify(next) };
  assert.ok(reviewedIdentitySiblings(plan, file => nested[file], settings));
  const issuer = {
    ...nested,
    "scripts/conformance/native_composition.sh": "da9e75b1d5455b7d18d21ce39c50aab82a0d01b9c72330bbea1486a794fb4507",
    "conformance/native-issuer-offer-management/Cargo.toml": "e76ecb3e7d93d347cb1a55450ee2c3bf80e40b6a52f6e643d61b77de95a9c71a",
    "scripts/conformance/run_issuer_offer_management.sh": "d299bae5cd38a5dd3898910225d5dcd55899f00dd9f07b3f98fc4513a3444ade",
  };
  assert.ok(reviewedIdentitySiblings(plan, file => issuer[file], settings));
  const previous = { ...issuer, ...latest };
  assert.ok(!reviewedIdentitySiblings(plan, file => previous[file], current));
  for (const path of Object.keys(issuer)) {
    for (const changed of [undefined, "0".repeat(64)]) {
      const candidate = file => file === path ? changed : issuer[file];
      assert.equal(reviewedIdentitySiblings(plan, candidate, settings), false, path);
    }
  }
  for (const path of Object.keys(nested))
    assert.ok(!reviewedIdentitySiblings(plan, file => file === path ? undefined : nested[file], settings));
  const linked = "conformance/native-zk-linked-tests/Cargo.lock";
  const updated = { ...locks, [linked]: "852646c4efe53da874a1cf77de2969793b53df8337bca839fd69a21c3bcdad84" };
  assert.equal(reviewedIdentitySiblings(plan, path => path === linked ? updated[linked] : read(path), {
    RELEASE_READINESS_CI_CARGO_LOCKS: JSON.stringify(updated),
  }), false);
  assert.equal(reviewedIdentitySiblings(plan, undefined, env), false);
  const directory = repositories.directory;
  for (const commit of ["83d42f764be282d0b8e5aed24966675e5caf59c0", "c60e4d927c1f5d5c19f8fb37ea44f3944ca524c7"]) {
    const mixed = { ...repositories, directory: { ...directory, commit } };
    const crossed = { ...plan, repositories: mixed };
    assert.equal(reviewedIdentitySiblings(crossed, read, env), false);
    assert.equal(reviewedIdentitySiblings(crossed, path => path.endsWith("Cargo.lock") ? undefined : read(path), env), false);
  }
  for (const path of Object.keys(hashes)) {
    for (const changed of [undefined, "0".repeat(64)]) {
      assert.equal(reviewedIdentitySiblings(plan, file => file === path ? changed : read(file), env), false);
    }
  }
  for (const name of Object.keys(repositories)) {
    const entry = repositories[name];
    for (const update of [{ commit: "0".repeat(40) }, { paths: entry.paths.slice(1) }]) {
      const altered = { ...repositories, [name]: { ...entry, ...update } };
      assert.equal(reviewedIdentitySiblings({ ...plan, repositories: altered }, read, env), false);
    }
  }
  for (const raw of [undefined, "{", "null", "[]", "{}", JSON.stringify({ ...locks, extra: "" }),
    JSON.stringify({ ...locks, "Cargo.lock": "0".repeat(64) })]) {
    assert.equal(reviewedIdentitySiblings(plan, read, { RELEASE_READINESS_CI_CARGO_LOCKS: raw }), false);
  }
  assert.equal(reviewedIdentitySiblings(plan, read, {
    ...env, RELEASE_READINESS_CI_CARGO_LOCK_SHA256: locks["Cargo.lock"],
  }), false);
});

test("Go operation receipts require the same receiver, call and generated response selector", () => {
  const method = "func (d *DIDs) Parse() { result, err := d.operations.execute(x, context); " +
    "if err != nil { return nil, err }; return result.GetDidParse(), nil }";
  const site = source => goOperationCall(source, "DIDs", "Parse", "DidParse");
  assert.equal(site(method), 0);
  for (const changed of [
    method + method, method.replace("Parse()", "Resolve()"), method.replace("*DIDs", "*Other"),
    method.replace("d.operations", "x.operations"), method.replace("result.Get", "unrelated.Get"),
    method.replace("GetDidParse", "GetDidResolve"), method.replace("execute", "bypass"),
    method.replace("return result", "return nil }; func other() { return result"),
    method.replace("return result.GetDidParse()", "return nil /* result.GetDidParse() */"),
    method.replace("return result", "other, err := d.operations.execute(y, context); return result"),
  ]) assert.equal(site(changed), undefined);
});

test("Go delegation requires the reviewed receiver and one local call", () => {
  const proof = (body = "", extra = "") => goDelegateCall(
    "func (i *Issuer) Suspend(r Request) Result { " + body + " }" + extra,
    "Issuer", "Suspend", "credentials.Suspend",
  );
  const call = "i.credentials.Suspend(r)";
  assert.equal(proof("return " + call), 0);
  for (const body of [
    "return i.other.Suspend(r)", "return other.credentials.Suspend(r)",
    "return i.credentials.Revoke(r)", "return i.credentials.Suspend",
    "return func() Result { return " + call + " }()", "if false { return " + call + " }",
    call + "; return " + call, "/* return " + call + " */ return nil",
  ]) assert.equal(proof(body), undefined);
  assert.equal(proof("return " + call, "func (x *Issuer) Suspend(r Request) Result {}"), undefined);
});

test("C# operation selectors must agree inside the exercised overload", () => {
  const method = "public Reply Resolve(Request request) {\n" +
    "  return _operations.Execute(x => x.DidResolve = request, " +
    "IdentityProto.IdentityOperationResult.ResultOneofCase.DidResolve, x => x.DidResolve, ctx);\n}";
  const site = source => csharpOperationSite(source, 1, "Resolve", "DidResolve");
  assert.equal(site(method), 0);
  for (const edited of [
    method.replace("public", "private"), method.replace("Resolve(", "Parse("),
    method.replace("_operations", "other"), method.replace("x.DidResolve =", "x.DidParse ="),
    method.replace("Case.DidResolve", "Case.DidParse"), method.replace("x.DidResolve,", "x.DidParse,"),
    method.replace("x.DidResolve,", "other.DidResolve,"), method.replace("x => x.DidResolve =", "x => other.DidResolve ="),
    method.replace("return _operations", "return null; } public Reply Other() { return _operations"),
    method.replace("return _operations", "_operations.Execute(other); return _operations"),
    method.replace("return _operations", "return null; /* _operations").replace("ctx);", "ctx); */"),
    "\n" + method,
  ]) assert.equal(site(edited), undefined);
});

test("a dispatch replay cannot follow a suite refresh, client change or language swap", () => {
  const suite = "1".repeat(64);
  const observation = "2".repeat(64);
  const changed = "3".repeat(64);
  const receipts = {
    go: "5d58e16900ef3c2abe6316f34062dc2af019ec650364ddde2081ba27f400ff9d",
    csharp: "d17af6febe292bb7dc30ac8f390806b732cd99b770db581ff392683a0f2e25e4",
  };
  for (const language of /** @type {const} */ (["go", "csharp"])) {
    assert.equal(dispatchFingerprint(language, suite, observation), receipts[language]);
    assert.notEqual(dispatchFingerprint(language, changed, observation), receipts[language]);
    assert.notEqual(dispatchFingerprint(language, suite, changed), receipts[language]);
  }
  assert.notEqual(receipts.go, receipts.csharp);
  const files = new Set(["bindings/ffi/src/lib.rs"]);
  assert.equal(verifiedInstalledGraph(files, () => "mod identity_operation;"), undefined);
});

test("Swift dispatch evidence requires the concrete typed error and both generated selectors", () => {
  const parse = "public func parse(_ value: Request) throws(ReallyMeError) -> Parsed {\n" +
    "  let response = try execute(.didParse(value), context: context)\n" +
    "  guard case .result(let result) = response.outcome, case .didParse(let parsed)? = result.result\n" +
    "  else { throw .providerFailure }\n  return parsed\n}";
  const site = source => swiftOperationSite(source, 1, "parse", "didParse");
  assert.equal(site(parse), 0);
  for (const source of [
    parse.replace("public", "private"),
    parse.replace("throws(ReallyMeError)", "throws"),
    parse.replace("execute(.didParse", "execute(.didValidate"),
    parse.replace("case .didParse", "case .didValidate"),
    parse.replace("execute(", "ignore("),
    parse.replace("response.outcome", "other.outcome"),
    parse.replace("result.result", "other.result"),
    "public func parse() throws(ReallyMeError) {}\n" + parse,
    "/* " + parse + " */",
  ]) assert.equal(site(source), undefined);
});

test("Swift direct dispatch must send the same envelope whose slot was assigned", () => {
  const source = "public func issue() throws(ReallyMeError) -> Result {\n" +
    "  envelope.credentialIssue = request\n" +
    "  let response = try operations.executeV1(envelope)\n" +
    "  switch response.outcome { case .result(let result):\n" +
    "    guard case .credentialIssue(let value)? = result.result else { throw .providerFailure }\n" +
    "    return value\n  default: throw .providerFailure }\n}";
  const site = text => swiftOperationSite(text, 1, "issue", "credentialIssue");
  assert.equal(site(source), 0);
  assert.equal(site(source.replace("executeV1(envelope)", "executeV1(unrelated)")), undefined);
  assert.equal(site(source.replace("operations.", "other.")), undefined);
  assert.notEqual(dispatchFingerprint("swift", "suite", "bytes"), dispatchFingerprint("go", "suite", "bytes"));
});

test("Swift document replies require an exercised helper with paired request and result tags", () => {
  const source = "public func rotate() throws(ReallyMeError) -> Document {\n" +
    "  try document(from: execute(.rotate(value), context: context), expected: .rotate)\n}";
  const decoder = "func document(from response: ReallyMeIdentityProtoIdentityOperationResponse, " +
    "expected: DocumentResult) throws(ReallyMeError) -> Document {\n" +
    "  switch (expected, result.result) {\n" +
    "  case (.rotate, .rotate(let value)?): guard value.hasDocument else { throw .providerFailure }\n" +
    "    return value.document\n  default: throw .providerFailure }\n}";
  const site = (method, helper) => swiftOperationSite(method, 1, "rotate", "rotate", helper);
  assert.equal(site(source, decoder), 0);
  assert.equal(site(source, ""), undefined);
  assert.equal(site(source, decoder.replace(".rotate(let", ".other(let")), undefined);
  assert.equal(site(source.replace("expected: .rotate", "expected: .other"), decoder), undefined);
  assert.equal(site(source, decoder.replace("return value.document", "return fallback")), undefined);
});

test("Swift PID validation pairs the selected facts with the expected validation result", () => {
  const method = "public func check(_ facts: Facts) throws(ReallyMeError) { var operation = Request() " +
    "operation.facts = facts var request = pidRequest(context: context) request.validate = operation " +
    "try validatePidResponse(operations.executeV1(request), expected: .natural) }";
  const helper = "private func validatePidResponse(_ response: ReallyMeIdentityProtoIdentityOperationResponse, " +
    "expected: PidResultKind) throws(ReallyMeError) { switch response.outcome { case .result(let result): " +
    "let valid: Bool switch (expected, result.result) { case (.natural, .validate(let value)?): " +
    "valid = value.validation.valid default: valid = false } guard valid else { throw ReallyMeError.providerFailure } " +
    "case .error(let error): throw ReallyMeError.eudiPidInvalid } }";
  const source = method + "\n" + helper;
  const site = text => swiftOperationSite(text, 1, "check", "validate");
  assert.equal(site(source), 0);
  for (const needle of ["request.validate", "executeV1", "expected: .natural", ".natural,", ".validate(let",
    "value.validation.valid", "default: valid = false", "guard valid", "throw ReallyMeError.eudiPidInvalid"]) {
    assert.equal(site(source.replace(needle, "_")), undefined);
  }
  assert.equal(site(method), undefined);
  assert.equal(site(source + "\n" + helper), undefined);
  assert.equal(site(source.replace("switch response", "} func adjacent() { switch response")), undefined);
});

test("Swift credential transitions must share a tag on both sides of native dispatch", () => {
  const method = "public func suspend() throws(ReallyMeError) { " +
    "try changeStatus(request, operation: .suspend, context: context) }";
  const helper = "private func changeStatus(_ request: ReallyMeCredentialStatusChangeRequest, " +
    "operation: StatusOperation, context: ReallyMeRequestContext) throws(ReallyMeError) -> " +
    "ReallyMeIdentityProtoCredentialStatusChangeResult { switch operation { case .suspend: " +
    "operationRequest.credentialSuspend = statusRequest } let response = try operations.executeV1(operationRequest) " +
    "switch response.outcome { case .result(let result): switch (operation, result.result) { " +
    "case (.suspend, .credentialSuspend(let receipt)?): matched = (receipt, .suspended) " +
    "default: throw ReallyMeError.providerFailure } return value " +
    "case .error(let error): throw mapOperationError(error.reason) } }";
  const source = method + "\n" + helper;
  const site = text => swiftOperationSite(text, 1, "suspend", "credentialSuspend");
  assert.equal(site(source), 0);
  for (const needle of ["operation: .suspend", "executeV1", "case .suspend:", ".credentialSuspend =",
    "case (.suspend,", ".credentialSuspend(let", "mapOperationError"]) {
    assert.equal(site(source.replace(needle, "_")), undefined);
  }
  assert.equal(site(method), undefined);
  assert.equal(site(source + "\n" + helper), undefined);
  assert.equal(site(source.replace("let response", "} func adjacent() { let response")), undefined);
});

test("Go PID receipts require original facts, caller context and checked validation", () => {
  const source = `func (e *EUDI) ValidatePIDAllocation(facts *eudiv1.EudiPidAllocationFacts, context *RequestContext) error {
    if e == nil || e.operations == nil || facts == nil { return sdkError(ErrorInvalidInput) }
    result, err := e.operations.execute(&identityv1.EudiValidatePidAllocationRequest{Facts: facts}, context)
    if err != nil { return err }
    selected := result.GetEudiValidatePidAllocation()
    if selected == nil || selected.Validation == nil || !selected.Validation.Valid {
      return sdkError(ErrorProviderFailure)
    }
    return nil
  }`;
  /** @param {string} body */
  const site = body => goOperationCall(body, "EUDI", "ValidatePIDAllocation", "EudiValidatePidAllocation");
  assert.equal(site(source), 0);
  for (const [before, after] of [
    ["AllocationFacts", "RevocationFacts"], ["{Facts: facts}", "{}"],
    ["result, err", "facts = nil; result, err"], ["}, context)", "}, nil)"],
    ["AllocationRequest", "IssuanceRequest"], ["result.Get", "replacement.Get"],
    ["return err", "return nil"], ["!selected", "selected"],
    ["selected.Validation == nil ||", ""], ["return sdkError(ErrorProviderFailure)", "return nil"],
  ]) assert.equal(site(source.replace(before, after)), undefined);
});

test("Swift delegates require the reviewed overload, typed error and operation owner", () => {
  const input = "public func parse(_ text: String) throws(ReallyMeError) { try parse(request) }";
  const site = (source, key) => swiftDelegatedSite(source, 1, "parse", key, 0, "try parse ( request )", "");
  assert.equal(site(input, "didParse"), 0);
  assert.equal(site(input, "unknown"), undefined);
  for (const needle of ["public", "func", "throws", "ReallyMeError", "try", "request"]) {
    assert.equal(site(input.replace(needle, "_"), "didParse"), undefined);
  }
});

test("Wallet operation replay requires both generated branches, matching tags and the provider call", () => {
  const method = "public func deleteCredential() throws(ReallyMeError) { " +
    "try validateWalletIdempotencyKey(idempotencyKey) " +
    "request.operation = .deleteCredentialRecord(deletion) return try executeV1(request) }";
  const projection = (side, suffix, member) => {
    const type = "ReallyMeWalletProtoWalletOperation" + side;
    const payload = "ReallyMeWalletProtoDeleteCredentialRecord" + suffix;
    return "struct " + type + ": Sendable { case deleteCredentialRecord(" + payload + ")\n}\n" +
      "extension " + type + ": SwiftProtobuf.Message { case 2004: try { var v: " + payload +
      "? self." + member + " = .deleteCredentialRecord(v) }()\n}\n";
  };
  const request = projection("Request", "Request", "operation");
  const result = projection("Result", "Response", "result");
  const pair = request + result;
  const site = (body, generated) =>
    swiftDelegatedSite(body, 1, "deleteCredential", "deleteCredentialRecord", 2004, "", generated);
  assert.equal(site(method, pair), 0);
  assert.equal(site(method, request), undefined);
  assert.equal(site(method, result), undefined);
  for (const arm of [request, result]) {
    for (const needle of ["2004", "deleteCredentialRecord", "DeleteCredentialRecord", "self."]) {
      assert.equal(site(method, pair.replace(arm, arm.replace(needle, "_"))), undefined);
    }
  }
  assert.equal(site(method.replace("executeV1", "other"), pair), undefined);
  assert.equal(site(method.replace("validateWalletIdempotencyKey", "other"), pair), undefined);
  assert.equal(site(method.replace("deleteCredentialRecord", "other"), pair), undefined);
});
