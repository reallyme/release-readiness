// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { siblingFiles, workspaceLock } from "../scripts/rust-cargo-siblings.mjs";
import {
  authorizedTrust, reviewedTrust, reviewedTrustArchive, reviewedTrustOutput, trustBuilder, trustDirectory, trustEvidence, trustPlan,
} from "../scripts/rust-trust-build.mjs";

const owner = "conformance/native-trusted-list-host";
const manifest = owner + "/Cargo.toml";
const root = owner + "/src/lib.rs";
const lock = owner + "/Cargo.lock";
const name = "identity-trust-tsl-xmlsec-sys";
const path = "/staged/ssi/crates/trust/tsl-xmlsec-sys";
const trust = {
  release: "27.2",
  workspace: "/staged/identity/" + owner, path, id: "path+file://" + path + "#" + name + "@0.10.0",
};

test("the XML verifier stages only its wrapper and the exact three peer schemas from SSI", () => {
  const files = new Map([
    ["crates/trust/tsl-xmlsec-sys/src/wrapper.c.in", "129da16d8bb1e3f815c3fb68a37966902e7367b3"],
    ["crates/trust/tsl-xmlsec/schemas/19612_xsd.xsd", "0f020a370ec523da9a8716a327828ef9755ddfbd"],
    ["crates/trust/tsl-xmlsec/schemas/xml.xsd", "aea7d0db0a423b962247aa2b4d3d48fc73cda659"],
    ["crates/trust/tsl-xmlsec/schemas/xmldsig-core-schema.xsd", "df126b30e684091b32a748cd2e408f5fb9d651a9"],
  ]);
  const rows = [...files].map(([file, id]) => "100644 blob " + id + "\t" + file + "\0");
  const listing = rows.join("");
  const adjacent = listing.replaceAll("crates/trust/", "crates/adjacent/");
  assert.deepEqual(siblingFiles(listing + adjacent, false, "ssi"), files);
  for (const row of rows) {
    for (const change of ["", row + row, row.replace("100644", "120000"), row.replace("crates/", "../"),
      row.replace(/[a-f0-9]{40}/u, "0".repeat(40))]) {
      assert.equal(siblingFiles(listing.replace(row, change), false, "ssi"), undefined);
    }
  }
  assert.equal(siblingFiles(listing, true, "ssi")?.size, 0);
  assert.equal(siblingFiles(listing, false, "other")?.size, 0);
  assert.equal(siblingFiles(listing, false)?.size, 0);
});

test("the trust harness requires its own nearest reviewed lock and exact package identity", () => {
  const trackedFiles = new Set(["Cargo.lock", lock, owner + "/host-only/Cargo.lock"]);
  assert.deepEqual(workspaceLock({ trackedFiles }, manifest), { owner, lock, locked: true });
  trackedFiles.delete(lock);
  assert.equal(workspaceLock({ trackedFiles }, manifest).lock, "Cargo.lock");
  trackedFiles.clear();
  assert.equal(workspaceLock({ trackedFiles }, manifest).locked, false);
  const graph = { workspace_root: trust.workspace };
  const id = "path+file://" + trust.workspace + "#identity-trust-list-composition@0.0.0";
  for (const args of [[graph, id, "Cargo.lock", root], [graph, id, owner + "/host-only/Cargo.lock", root],
    [graph, id, lock, owner + "/src/other.rs"], [graph, id + "0", lock, root], [{}, id, lock, root]]) {
    const [metadata, pkg, file, source] = args;
    assert.equal(reviewedTrust(metadata, "/staged", pkg, file, manifest, source, true), null);
  }
  assert.equal(reviewedTrust(graph, "/staged", id, lock, manifest, root, false), undefined);
  assert.equal(reviewedTrust(graph, "/staged", id, lock, "Cargo.toml", root, true), undefined);
});

test("runtime and Wasm entropy graphs cannot exchange harness locks or change the manifest", () => {
  const digest = "6d8793469e01f6238fd11fcf67dc8a9dbbc22a8291d2007a02c7dabb1c395d82";
  const plans = [
    ["5c7418e45d05615c9b7e0569e59769cc3c18c1698e5a62124229d19ae30b4bd4",
      "516a70253ba8357e8e93137e008064517fdad78368e05178a886cec37c928ead", digest,
      "7b5ed27bda2a53070aba08bec9f5dd86751408555199e37e578cfa62880c838e"],
    ["32f5d52c8526a06be57e0c1d5204ddbd9ade41b746ca01ac908a27587abd3ff5",
      "7577f03c8c822e7c9fef10e4bcdda4a61c871dc2a24ad271b2cdf106cb296a22", digest,
      "7a737915aefccf370df44d6637887066b3f60d820ff7e37f249d8d008c0c7d05"],
    ["13553ccbaa8a1941228072bcae5d246b8c7ca914914e359be3dd8ea80b59a65b",
      "d19ff2931b067b2b4d9c014a794e88640f3f37c55b965615673b231f23de20b7", digest,
      "f4f3ed736ef4a9223f376bf7935acef26a72ab85cc625d5ba01f924b1923bae5"],
  ];
  const optional = "018162b17b92ab61e9004fb09b61aae0d1d8d3b2ed1b699e5958b0d961b6ae7f";
  const client = "969ad80f037a94ce8e255eee829a36f6184dd7b414e110d8939a7ee87f4d83ac";
  for (const plan of plans) {
    assert.equal(trustPlan(...plan.with(0, optional)), plan === plans.at(-1));
    assert.equal(trustPlan(...plan.with(0, client)), plan === plans.at(-1));
    for (const field of [1, 2, 3]) {
      assert.equal(trustPlan(...plan.with(0, client).with(field, "0".repeat(64))), false);
    }
    assert.equal(trustPlan(...plan), true);
    for (const j of plan.keys()) {
      assert.equal(trustPlan(...plan.with(j, "0".repeat(64))), false);
      for (const alternative of plans) {
        if (plan !== alternative && j !== 2) assert.equal(trustPlan(...plan.with(j, alternative[j])), false);
      }
    }
  }
});

test("the active XML build target must be local, approved and incapable of running a second plugin", () => {
  const needed = new Set([trust.id]);
  assert.equal(authorizedTrust(trust, true, false, needed), true);
  assert.equal(authorizedTrust(trust, false, false, needed), false);
  assert.equal(authorizedTrust(trust, true, true, needed), false);
  assert.equal(authorizedTrust(trust, true, false, new Set()), false);
  const pkg = { id: trust.id, name, manifest_path: path + "/Cargo.toml", source: null, version: "0.10.0" };
  const target = { name: "build-script-build", src_path: path + "/build.rs", edition: "2021",
    kind: ["custom-build"], crate_types: ["bin"] };
  assert.equal(trustBuilder(trust, pkg, target), true);
  for (const change of [{ id: "other" }, { source: "git+file:///other" }, { name: "other" },
    { manifest_path: "/other/Cargo.toml" }, { version: "0.10.1" }]) {
    assert.equal(trustBuilder(trust, { ...pkg, ...change }, target), false);
  }
  for (const change of [{ name: "other" }, { src_path: path + "/other.rs" }, { edition: "2024" },
    { kind: ["proc-macro"] }, { kind: ["custom-build", "lib"] }, { crate_types: ["bin", "proc-macro"] }]) {
    assert.equal(trustBuilder(trust, pkg, { ...target, ...change }), false);
  }
});

function receipt(workspace) {
  const out = workspace + "/target/debug/build/" + name + "/dc8f94d4a3350500/out";
  return {
    reason: "build-script-executed", package_id: trust.id, env: [], cfgs: [], out_dir: out,
    linked_paths: ["native=" + out, "native=/opt/homebrew/opt/libxml2/lib",
      "native=/opt/homebrew/Cellar/libxmlsec1/1.3.13/lib", "native=/opt/homebrew/opt/openssl@4/lib"],
    linked_libs: ["static=meid_xmlsec_wrapper", "xmlsec1-openssl", "xmlsec1", "crypto", "xslt", "xml2"],
  };
}

test("a successful Cargo build must show exactly the reviewed XMLSec linkage and output location", () => {
  const event = receipt(trust.workspace);
  assert.equal(trustDirectory(trust, event), event.out_dir);
  const evidence = trustEvidence(trust);
  assert.equal(evidence.complete(), false);
  for (const change of [{ reason: "compiler-artifact" }, { package_id: "other" }, { cfgs: ["extra"] },
    { env: [["KEY", "VALUE"]] }, { linked_paths: event.linked_paths.toReversed() },
    { linked_libs: event.linked_libs.slice(1) }, { linked_libs: [...event.linked_libs, "extra"] },
    { linked_paths: [...event.linked_paths, "native=/tmp"] }, { out_dir: 42 }]) {
    assert.equal(trustDirectory(trust, { ...event, ...change }), false);
    evidence.observe({ ...event, ...change });
    assert.equal(evidence.complete(), false);
  }
  for (const out of [event.out_dir + "/..", event.out_dir + "\n", event.out_dir.replace("dc8f", "DC8F"),
    event.out_dir.replace("debug", "release"), event.out_dir.replace("target", "../target")]) {
    assert.equal(trustDirectory(trust, { ...event, out_dir: out,
      linked_paths: event.linked_paths.with(0, "native=" + out) }), false);
  }
  assert.equal(trustEvidence(undefined).complete(), true);
});

test("the XMLSec archive must match a complete reviewed build under a normal or private umask", () => {
  const normal = "938a4a14e103b0c31e21ad652714668a1d6c9bb700b610bc0c256a6a2681a1f2";
  const privateMode = "23520ba27055462a1fbfbf31c1c8b050a5f03e3cb3ae4aac4e38ac00f81c17f8";
  for (const hash of [normal, privateMode]) {
    assert.equal(reviewedTrustArchive(hash, "27.2"), true);
    assert.equal(reviewedTrustArchive(hash.slice(0, -1) + "0", "27.2"), false);
    assert.equal(reviewedTrustArchive(hash + "\n", "27.2"), false);
  }
  // The same object with an unreviewed member mode (0666 or 0755) must fail.
  for (const hash of [undefined, "", "44ea047d79140a08d8312e7128dba5e4557740171586c9de54f01a29c5b3b328",
    "0e455a7ec32466ec4d7b165822314ccdcd4b0ba38a4a20708953b79414a958ae"]) {
    assert.equal(reviewedTrustArchive(hash, "27.2"), false);
  }
});

test("matching link flags cannot authorize a substituted object or a redirected output directory", t => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "trust-output-")));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const event = receipt(workspace);
  const scope = { ...trust, workspace };
  mkdirSync(event.out_dir, { recursive: true });
  writeFileSync(join(event.out_dir, "meid_xmlsec_wrapper.c"), "changed");
  const evidence = trustEvidence(scope);
  evidence.observe(event);
  assert.equal(evidence.complete(), false);
  rmSync(event.out_dir, { recursive: true });
  symlinkSync(workspace, event.out_dir, "dir");
  const redirected = trustEvidence(scope);
  redirected.observe(event);
  assert.equal(redirected.complete(), false);
});

test("Trust binds wrapper source, object, archive and link directory to one host build", () => {
  const source = "b0b0248284a99f52e6cc0e0103fa94a83fd34248ea0a6d74d43291bfcb9d6811";
  const builds = [
    ["27.2", "1.3.13", "78d6961d9b99dbd61adaae020f71a0ad1f2a9d133e3075d4586963001a444583",
      "938a4a14e103b0c31e21ad652714668a1d6c9bb700b610bc0c256a6a2681a1f2",
      "23520ba27055462a1fbfbf31c1c8b050a5f03e3cb3ae4aac4e38ac00f81c17f8"],
    ["27.3", "1.3.14", "8de4ce346960a49e2649a4439d79c3340ce238cd8498456d22a07685be35cf64",
      "3182b7ead779b980f4c4a8d38ff830876c432931d48bcccb191c8cb8b5859c6d",
      "17463622f8019f5fbe8faedb25262e19e2caf23b7c3b9deedae262ba929d10e8"],
  ];
  for (const [release, version, object, ...archives] of builds) {
    const event = receipt(trust.workspace);
    event.linked_paths[2] = "native=/opt/homebrew/Cellar/libxmlsec1/" + version + "/lib";
    for (const [other, , differentObject, ...others] of builds) {
      const same = other === release;
      assert.equal(trustDirectory({ ...trust, release: other }, event), same ? event.out_dir : false);
      for (const archive of archives) {
        assert.equal(reviewedTrustOutput(release, source, differentObject, archive), same);
        assert.equal(reviewedTrustOutput(other, source, object, archive), same);
        for (const corrupt of ["", undefined, "0".repeat(64), archive + "\n"]) {
          assert.equal(reviewedTrustOutput(release, corrupt, object, archive), false);
          assert.equal(reviewedTrustOutput(release, source, corrupt, archive), false);
          assert.equal(reviewedTrustOutput(release, source, object, corrupt), false);
        }
      }
      for (const archive of others) assert.equal(reviewedTrustOutput(release, source, object, archive), same);
    }
    for (const unknown of [undefined, "27.4", "toString", "__proto__"]) {
      assert.equal(trustDirectory({ ...trust, release: unknown }, event), false);
      assert.equal(reviewedTrustOutput(unknown, source, object, archives[0]), false);
    }
  }
});
