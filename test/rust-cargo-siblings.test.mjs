// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { reviewedAliasSupplier, reviewedCloudCatalog, reviewedSdkConfig, stagedAliasSupplier, trackedLockDigest } from "../scripts/rust-cargo-siblings.mjs";
import { check } from "./source-fixtures.mjs";

test("Cargo evidence refuses inherited configuration above the temporary workspace", () => {
  const previous = process.env.TMPDIR;
  const root = mkdtempSync(join(tmpdir(), "cargo-parent-"));
  const workspace = join(root, "scratch", "builds");
  const inspect = () => check([
    ["Cargo.toml", '[package]\nname="host"\nversion="0.1.0"\nedition="2021"\n[dependencies]\nhelper={path="dep"}'],
    ["dep/Cargo.toml", '[package]\nname="helper"\nversion="0.1.0"\nedition="2021"'],
    ["dep/src/lib.rs", "pub use std::u8::MAX;"],
    ["src/lib.rs", "mod internal { pub fn value() -> u8 { helper::MAX } }"],
  ]);
  try {
    mkdirSync(workspace, { recursive: true });
    mkdirSync(join(root, ".cargo"));
    process.env.TMPDIR = workspace;
    inspect();
    for (const name of ["config", "config.toml"]) {
      const file = join(root, ".cargo", name);
      writeFileSync(file, '[alias]\nlocal = "check"\n');
      assert.throws(inspect, /inherited Cargo configuration/u);
      rmSync(file);
    }
    symlinkSync(join(root, "absent"), join(root, ".cargo", "config.toml"));
    assert.throws(inspect, /inherited Cargo configuration/u);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("SDK patches bind the exact sibling revision and package paths independently of installation", () => {
  const plan = {
    consumer: "rmdoc",
    repositories: {
      ssi: {
        root: "/checkout/ssi",
        commit: "75be0cd361fe6764dcd07d1b344680d01b890dea",
        paths: ["Cargo.toml", "crates"],
      },
    },
    patches: {
      "reallyme-credential-status": "ssi/crates/status",
      "reallyme-mdoc": "ssi/crates/envelopes/mdoc",
      "reallyme-revocation": "ssi/crates/revocation",
      "reallyme-ssi-core": "ssi/crates/did/core/common",
      "reallyme-ssi-proto": "ssi/crates/proto",
      "reallyme-trust-core": "ssi/crates/trust/core",
      "reallyme-trust-x509": "ssi/crates/trust/x509",
    },
  };
  const config = reviewedSdkConfig(plan);
  assert.match(config, /^\[patch\.crates-io\]\n/u);
  assert.equal(config.trimEnd().split("\n").length, 8);
  assert(config.includes('reallyme-mdoc = { path = "../ssi/crates/envelopes/mdoc" }'));
  const sibling = plan.repositories.ssi;
  const select = fields => ({ ...plan, repositories: { ssi: { ...sibling, ...fields } } });
  assert.equal(reviewedSdkConfig(select({ root: "/other/location" })), config);
  for (const bad of [
    null, { ...plan, consumer: "wallet" }, { ...plan, extra: true },
    select({ paths: ["Cargo.toml"] }), select({ root: "../other" }), select({ commit: "1".repeat(40) }),
    { ...plan, patches: { ...plan.patches, extra: "ssi/crates/mdoc" } },
    { ...plan, patches: { ...plan.patches, "reallyme-mdoc": "ssi/crates/status" } },
    { ...plan, patches: { ...plan.patches, "reallyme-mdoc": "../other" } },
    { ...plan, patches: { ...plan.patches, "reallyme-mdoc": 'ssi/x" }\n[build]' } },
  ]) assert.equal(reviewedSdkConfig(bad), undefined);
});

test("Cloud lock evidence requires tracked bytes and preserves byte identity", () => {
  const path = "conformance/sd-jwt-wallet/Cargo.lock";
  const trackedFiles = new Set([path]);
  const bytes = Uint8Array.of(0x80);
  const digest = trackedLockDigest({ trackedFiles, readBytes: () => bytes });
  const original = digest(path);
  assert.equal(original, createHash("sha256").update(bytes).digest("hex"));
  // Both bytes decode as the same replacement character in UTF-8.
  bytes[0] = 0x81;
  assert.notEqual(digest(path), original);
  assert.equal(trackedLockDigest({ trackedFiles })(path), undefined);
  trackedFiles.clear();
  assert.equal(digest(path), undefined);
});

const graphs = [
  {
    commit: "4a10e09ddfe0d680b53bd6097ce2f950ff8f0449",
    digest: "c494b90c56668149cfc2a91bf5de600e67300e5ab35fcacc2fd6eb0935437a6f",
  },
  {
    commit: "ed322daa6423f5b0eb71da79c80fb487b7d3e8d7",
    digest: "0dd5e5719b0cde617f5a63714a306fd1d935bff193ea9a13e8db105988da345c",
  },
  {
    commit: "ed322daa6423f5b0eb71da79c80fb487b7d3e8d7",
    digest: "0dd5e5719b0cde617f5a63714a306fd1d935bff193ea9a13e8db105988da345c",
    host: "6b878d7e5ff4fab9c0ff397d64932e64a7ddaaee",
  },
  {
    commit: "a4355d468fb5b0418ec4cfa93aa3122df8c98857",
    digest: "05fac893ee47ff182c912f2aeb8888d44a5b9d50d37311b82b42a31891fc3c20",
    host: "07622fcef9e4abbaf5e5bf93831ff0548b472d19",
  },
  {
    commit: "a4355d468fb5b0418ec4cfa93aa3122df8c98857",
    digest: "0a174fe2cdae95f958758c1d8cefadb41110ada382fdbeb3717fda03ee851b4e",
    host: "47f4ca0512d5f64e1b4b5aa08aab39dae1743c4c",
  },
];
for (const graph of graphs) {
  const source = graph.host ? "private host " + graph.host.slice(0, 12) : "Identity " + graph.commit.slice(0, 12);
  test("Cloud binds both locks to the exact sibling graph for " + source, () => verifyCloudProviders(graph));
}

function verifyCloudProviders({ commit, digest, host }) {
  const repositories = {
    identity: {
      root: "/checkout/identity",
      commit,
      paths: [
        "Cargo.toml", "crates/dispatch", "crates/executor", "crates/openid4vp-product",
        "crates/openid4vp-product-store", "crates/proto", "crates/proto-codec", "crates/provider",
        "crates/runtime",
      ],
    },
    openid4vci: {
      root: "/checkout/openid4vci",
      commit: "94640a401f4e00f01d9ce9b4d27c1b28f34cff14",
      paths: [
        "Cargo.toml", "crates/attestation", "crates/issuer", "crates/profiles", "crates/proto",
        "crates/proto-codec", "crates/types", "crates/wallet",
      ],
    },
    openid4vp: {
      root: "/checkout/openid4vp",
      commit: "bdae8d7308ed574b0d302c8a49411aa7b8df646c",
      paths: [
        "Cargo.toml", "crates/dc-api", "crates/dcql", "crates/formats", "crates/http", "crates/proto",
        "crates/proto-codec", "crates/runtime", "crates/types", "crates/verifier", "crates/wallet",
      ],
    },
    platform: {
      root: "/checkout/platform",
      commit: "d7106ab98a4425490763a7f38ae62b367776c448",
      paths: [
        "Cargo.toml", "conformance/contracts/vendor/connectrpc", "kits/app", "kits/hsm", "kits/mcp",
        "kits/server",
      ],
    },
    rmdoc: {
      root: "/checkout/rmdoc",
      commit: "7eeed0880f5ffb07fc700d9a9a9a49b8da20b1b5",
      paths: [
        "Cargo.toml", "crates/mdoc-core", "crates/proto", "crates/proto-codec",
      ],
    },
    signing: {
      root: "/checkout/signing",
      commit: "fa05a249097177ec68e9a71a98af1bb9eb9df09f",
      paths: [
        "securosys-hsm",
      ],
    },
    ssi: {
      root: "/checkout/ssi",
      commit: "75be0cd361fe6764dcd07d1b344680d01b890dea",
      paths: [
        "Cargo.toml", "crates/audit", "crates/claims", "crates/compression/brotli", "crates/credential",
        "crates/did/core/api", "crates/did/core/common", "crates/did/core/engine", "crates/did/core/types",
        "crates/did/methods/cheqd", "crates/did/methods/ebsi", "crates/did/methods/ion", "crates/did/methods/jwk",
        "crates/did/methods/key", "crates/did/methods/me", "crates/did/methods/web", "crates/disclosure-policy",
        "crates/envelopes/data_integrity", "crates/envelopes/mdoc", "crates/envelopes/sd_jwt",
        "crates/eudi/etsi-eaa-conformance", "crates/keys", "crates/oauth", "crates/presentation/api",
        "crates/presentation/core", "crates/presentation/policy", "crates/profiles", "crates/proto",
        "crates/proto-codec", "crates/revocation", "crates/status", "crates/trust/core", "crates/trust/facade",
        "crates/trust/x509",
      ],
    },
    trust: {
      root: "/checkout/trust",
      commit: "4d0a3456daf867dc5b47f260133110f222277849",
      paths: [
        "Cargo.toml", "crates/trust",
      ],
    },
    wallet: {
      root: "/checkout/wallet",
      commit: "7a4f9e8f8fe0b3ab2ba1090e547316fc93cb314a",
      paths: [
        "Cargo.toml", "crates/attestation", "crates/consent", "crates/flows", "crates/inventory",
        "crates/keystore", "crates/lifecycle", "crates/log", "crates/proto", "crates/proto-codec",
        "crates/provider", "crates/runtime", "crates/storage", "crates/types",
      ],
    },
    zk: {
      root: "/checkout/zk",
      commit: "ea54bd9d7b972e0b384090269e86856bcd18df57",
      paths: [
        "Cargo.toml", "crates/api",
      ],
    },
  };
  const patches = {
    "openid4vci-attestation": "openid4vci/crates/attestation",
    "openid4vci-issuer": "openid4vci/crates/issuer",
    "openid4vci-profiles": "openid4vci/crates/profiles",
    "openid4vci-proto-codec": "openid4vci/crates/proto-codec",
    "reallyme-app-kit": "platform/kits/app",
    "reallyme-compression-brotli": "ssi/crates/compression/brotli",
    "reallyme-credential": "ssi/crates/credential",
    "reallyme-credential-audit": "ssi/crates/audit",
    "reallyme-credential-claims": "ssi/crates/claims",
    "reallyme-credential-status": "ssi/crates/status",
    "reallyme-data-integrity": "ssi/crates/envelopes/data_integrity",
    "reallyme-did-api": "ssi/crates/did/core/api",
    "reallyme-did-core": "ssi/crates/did/core/engine",
    "reallyme-did-method-cheqd": "ssi/crates/did/methods/cheqd",
    "reallyme-did-method-ebsi": "ssi/crates/did/methods/ebsi",
    "reallyme-did-method-ion": "ssi/crates/did/methods/ion",
    "reallyme-did-method-jwk": "ssi/crates/did/methods/jwk",
    "reallyme-did-method-key": "ssi/crates/did/methods/key",
    "reallyme-did-method-me": "ssi/crates/did/methods/me",
    "reallyme-did-method-web": "ssi/crates/did/methods/web",
    "reallyme-did-types": "ssi/crates/did/core/types",
    "reallyme-disclosure-policy": "ssi/crates/disclosure-policy",
    "reallyme-etsi-eaa-conformance": "ssi/crates/eudi/etsi-eaa-conformance",
    "reallyme-keys": "ssi/crates/keys",
    "reallyme-mcp-kit": "platform/kits/mcp",
    "reallyme-mdoc": "ssi/crates/envelopes/mdoc",
    "reallyme-mdoc-reader-core": "rmdoc/crates/mdoc-core",
    "reallyme-mdoc-reader-proto-codec": "rmdoc/crates/proto-codec",
    "reallyme-openid-oauth": "ssi/crates/oauth",
    "reallyme-openid4vc-profiles": "ssi/crates/profiles",
    "reallyme-openid4vci-proto": "openid4vci/crates/proto",
    "reallyme-openid4vci-types": "openid4vci/crates/types",
    "reallyme-openid4vci-wallet": "openid4vci/crates/wallet",
    "reallyme-openid4vp-dc-api": "openid4vp/crates/dc-api",
    "reallyme-openid4vp-dcql": "openid4vp/crates/dcql",
    "reallyme-openid4vp-formats": "openid4vp/crates/formats",
    "reallyme-openid4vp-http": "openid4vp/crates/http",
    "reallyme-openid4vp-proto": "openid4vp/crates/proto",
    "reallyme-openid4vp-proto-codec": "openid4vp/crates/proto-codec",
    "reallyme-openid4vp-runtime": "openid4vp/crates/runtime",
    "reallyme-openid4vp-types": "openid4vp/crates/types",
    "reallyme-openid4vp-verifier": "openid4vp/crates/verifier",
    "reallyme-openid4vp-wallet": "openid4vp/crates/wallet",
    "reallyme-revocation": "ssi/crates/revocation",
    "reallyme-sd-jwt": "ssi/crates/envelopes/sd_jwt",
    "reallyme-server-kit": "platform/kits/server",
    "reallyme-ssi-core": "ssi/crates/did/core/common",
    "reallyme-ssi-proto": "ssi/crates/proto",
    "reallyme-ssi-proto-codec": "ssi/crates/proto-codec",
    "reallyme-trust": "ssi/crates/trust/facade",
    "reallyme-trust-core": "ssi/crates/trust/core",
    "reallyme-trust-x509": "ssi/crates/trust/x509",
    "reallyme-vp-api": "ssi/crates/presentation/api",
    "reallyme-vp-core": "ssi/crates/presentation/core",
    "reallyme-vp-policy": "ssi/crates/presentation/policy",
    "reallyme-wallet-attestation": "wallet/crates/attestation",
    "reallyme-wallet-consent": "wallet/crates/consent",
    "reallyme-wallet-flows": "wallet/crates/flows",
    "reallyme-wallet-keystore": "wallet/crates/keystore",
    "reallyme-wallet-lifecycle": "wallet/crates/lifecycle",
    "reallyme-wallet-log": "wallet/crates/log",
    "reallyme-wallet-proto": "wallet/crates/proto",
    "reallyme-wallet-proto-codec": "wallet/crates/proto-codec",
    "reallyme-wallet-provider": "wallet/crates/provider",
    "reallyme-wallet-runtime": "wallet/crates/runtime",
    "reallyme-wallet-storage": "wallet/crates/storage",
    "reallyme-wallet-types": "wallet/crates/types",
    "reallyme-zk-api": "zk/crates/api",
  };
  const original = structuredClone(repositories.ssi);
  if (host) {
    repositories.ssi.commit = "c56b45f687bc5d8c4c1c04020be2afe95ee4c8f1";
    repositories.servers = {
      root: "/checkout/servers",
      commit: host,
      paths: ["crates/reallyme-cloud-server"],
    };
  }
  const plan = { consumer: "cloud", repositories, patches };
  const fixture = "512d55df69076cabe3ff8ce83834aeebfb70696836b275ead55217a1be24ffac";
  const pins = { "Cargo.lock": digest, "conformance/sd-jwt-wallet/Cargo.lock": fixture };
  const env = { RELEASE_READINESS_CI_CARGO_LOCKS: JSON.stringify(pins) };
  const config = input => reviewedSdkConfig(input, env, path => pins[path]);
  const catalog = (raw, hash = path => pins[path]) => reviewedCloudCatalog(hash, {
    ...env, RELEASE_READINESS_CI_CARGO_SIBLINGS: raw,
  });
  const encoded = JSON.stringify(plan);
  assert.equal(catalog(encoded), host === "47f4ca0512d5f64e1b4b5aa08aab39dae1743c4c");
  for (const raw of [undefined, "{", "null", encoded.replace(commit, "0".repeat(40))]) {
    assert.equal(catalog(raw), false);
  }
  for (const path of Object.keys(pins)) {
    for (const changed of [undefined, "0".repeat(64)]) {
      assert.equal(catalog(encoded, key => key === path ? changed : pins[key]), false);
    }
  }
  assert.equal(reviewedSdkConfig(plan, env), undefined);
  for (const path of Object.keys(pins)) {
    // Keep the reviewed operator values intact while changing one local input.
    for (const tracked of [false, true]) {
      const trackedFiles = new Set(Object.keys(pins));
      if (!tracked) trackedFiles.delete(path);
      const hash = trackedLockDigest({ trackedFiles, readBytes: () => Buffer.from("version = 4\n") });
      assert.equal(reviewedSdkConfig(plan, env, key => key === path ? hash(key) : pins[key]), undefined);
    }
    assert.equal(reviewedSdkConfig(plan, env, key => {
      if (key === path) throw new RangeError();
      return pins[key];
    }), undefined);
  }
  if (host) {
    assert.equal(config({ ...plan, repositories: { ...repositories, ssi: original } }), undefined);
    for (const other of graphs) {
      if (!other.host || other.host === host) continue;
      const swapped = structuredClone(plan);
      swapped.repositories.servers.commit = other.host;
      assert.equal(config(swapped), undefined);
    }
    const missing = structuredClone(plan);
    delete missing.repositories.servers;
    assert.equal(config(missing), undefined);
  }
  const other = graphs.filter(graph => graph.digest !== digest);
  for (const bad of [
    {}, { RELEASE_READINESS_CI_CARGO_LOCKS: "{" },
    { ...env, RELEASE_READINESS_CI_CARGO_LOCK_SHA256: digest },
    ...[
      { "Cargo.lock": digest }, ...other.map(graph => ({ ...pins, "Cargo.lock": graph.digest })),
      { ...pins, "Cargo.lock": fixture, "conformance/sd-jwt-wallet/Cargo.lock": digest },
      { ...pins, "conformance/sd-jwt-wallet/Cargo.lock": "0".repeat(64) },
      { ...pins, "extra/Cargo.lock": digest },
    ].map(values => ({ RELEASE_READINESS_CI_CARGO_LOCKS: JSON.stringify(values) })),
  ]) assert.equal(reviewedSdkConfig(plan, bad, path => pins[path]), undefined);
  const expected = Object.entries(patches).map(([name, directory]) => name + ' = { path = "../' + directory + '" }');
  assert.equal(config(plan), ["[patch.crates-io]", ...expected, ""].join("\n"));
  for (const [name, repo] of Object.entries(repositories)) {
    const relocated = { ...repo, root: "/mirror/" + name };
    assert.equal(config({ ...plan, repositories: { ...repositories, [name]: relocated } }), config(plan));
    for (const change of [{ commit: "0".repeat(40) }, { paths: repo.paths.slice(1) }]) {
      assert.equal(config({ ...plan, repositories: { ...repositories, [name]: { ...repo, ...change } } }), undefined);
    }
  }
  for (const name of Object.keys(patches)) {
    assert.equal(config({ ...plan, patches: { ...patches, [name]: "other/crates/dispatch" } }), undefined);
  }
  assert.equal(config({ ...plan, consumer: "identity" }), undefined);
}

test("a local generated Identity file alone cannot authorize sibling message aliases", () => {
  const sources = { trackedFiles: new Set(), readText: () => "" };
  const repository = { root: "/missing", commit: "0".repeat(40), paths: ["crates"] };
  const partial = { consumer: "identity", repositories: { ssi: repository } };
  for (const plan of [undefined, "{", "[]", "{}", JSON.stringify(partial)]) {
    assert.equal(reviewedAliasSupplier(sources, { RELEASE_READINESS_CI_CARGO_SIBLINGS: plan }), false);
  }
});

test("a matching crate name without its exact staged library and message chain fails closed", () => {
  const base = mkdtempSync(join(tmpdir(), "message-origin-"));
  try {
    const dir = join(base, "ssi/crates/proto");
    const pkg = {
      id: "provider", name: "reallyme-ssi-proto", version: "0.10.0", source: null,
      manifest_path: join(dir, "Cargo.toml"),
      targets: [{ name: "reallyme_ssi_proto", kind: ["lib"], src_path: join(dir, "src/lib.rs") }],
    };
    const edge = { name: "reallyme_ssi_proto", pkg: pkg.id, dep_kinds: [{ kind: null, target: null }] };
    const node = { id: "consumer", deps: [edge] };
    const graph = { resolve: { nodes: [node] }, packages: [pkg] };
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/lib.rs"), "pub struct DidDocument;");
    assert.equal(stagedAliasSupplier(graph, node.id, base), false);
    for (const alternate of [
      [], [edge, edge], [{ ...edge, name: "other" }], [{ ...edge, pkg: "alternate" }],
      [{ ...edge, dep_kinds: [{ kind: "dev", target: null }] }],
    ]) {
      const resolve = { nodes: [{ ...node, deps: alternate }] };
      assert.equal(stagedAliasSupplier({ ...graph, resolve }, node.id, base), false);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
