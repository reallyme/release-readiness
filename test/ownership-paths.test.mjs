// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { extractCargoDependencyClosure, extractNpmDependencyClosure, verifyCapabilityOwnership } from "../scripts/capability-ownership.mjs";

/** @param {Record<string, string[]>} edges */
function graph(edges) {
  return {
    workspace_members: ["client"],
    packages: Object.keys(edges).map(name => ({ name, id: name })),
    resolve: { nodes: Object.entries(edges).map(([id, dependencies]) => ({ id, dependencies })) },
  };
}

test("owner and consumer paths to the same crate are checked independently, including cycles", () => {
  for (const roots of [["reallyme-buffa", "wrapper"], ["wrapper", "reallyme-buffa"]]) {
    const cargoMetadata = graph({
      client: roots,
      "reallyme-buffa": ["common"],
      wrapper: ["common"],
      common: ["wrapper", "base64"],
      base64: [],
    });
    const result = verifyCapabilityOwnership({ cargoMetadata });
    assert.deepEqual(result.diagnostics.map(d => d.symbol), ["base64"]);
    assert.match(result.diagnostics[0]?.message ?? "", /client -> wrapper -> common -> base64/u);
  }
});

test("a ProtoJSON dependency grants no general exemption for other encodings or lookalike owners", () => {
  for (const owner of ["reallyme-buffa", "reallyme-crypto", "reallyme-buffa-unrelated"]) {
    const cargoMetadata = graph({ client: [owner], [owner]: ["base64", "minicbor"], base64: [], minicbor: [] });
    const expected = owner.endsWith("unrelated") ? ["minicbor", "base64"] : ["minicbor"];
    assert.deepEqual(verifyCapabilityOwnership({ cargoMetadata }).diagnostics.map(d => d.symbol), expected);
  }
});

test("temporary approvals apply only at the named boundary, with a valid expiry", () => {
  const boundary = {
    dependency: "ring",
    ownerBoundary: "transport",
    capability: "cryptographic-primitives",
    justification: "Used only for the reviewed transport integration.",
    expires: "2028-01-01",
  };
  /** @param {boolean} direct @param {Partial<typeof boundary>} [overrides] */
  const check = (direct, overrides) => verifyCapabilityOwnership({
    cargoMetadata: graph({ client: direct ? ["transport", "ring"] : ["transport"], transport: ["ring"], ring: [] }),
    approvedBoundaries: [{ ...boundary, ...overrides }],
    todayIso: "2027-01-01",
  }).ok;
  assert.equal(check(false), true);
  assert.equal(check(true), false);
  for (const expires of ["2026-12-30", "2028-02-31", undefined]) assert.equal(check(false, { expires }), false);
});

test("unverified ownership and aliases cannot suppress findings", () => {
  const { diagnostics } = verifyCapabilityOwnership({
    registry: {},
    ownedCapabilities: ["jose-processing"],
    npmPackageJson: { name: "client", dependencies: { token: "npm:jose@^5" } },
    npmPackageLockJson: { packages: { "node_modules/encoding": { name: "cbor" } } },
  });
  assert.deepEqual(diagnostics.map(d => d.symbol).sort(), ["cbor", "jose", "jose-processing"]);
  assert.throws(() => verifyCapabilityOwnership({ cargoMetadata: { packages: [] } }), { code: "INVALID_GRAPH_INPUT" });
});

test("standalone oracle tooling cannot shelter production or publishable dependency paths", () => {
  /** @param {string[] | null} publish @param {string[]} client */
  const check = (publish, client) => {
    const metadata = graph({ client, oracle: ["ring"], ring: [] });
    const packages = metadata.packages.map(pkg => pkg.id !== "oracle" ? pkg : {
      ...pkg, publish, manifest_path: "/project/crates/conformance/Cargo.toml",
      targets: [{ kind: ["bin"] }, { kind: ["test"] }],
    });
    const cargoMetadata = {
      ...metadata, packages, workspace_root: "/project",
      workspace_members: ["client", "oracle"], workspace_default_members: ["client"],
    };
    return verifyCapabilityOwnership({ cargoMetadata }).ok;
  };
  assert.equal(check([], []), true);
  assert.equal(check(null, []), false);
  assert.equal(check([], ["oracle"]), false);
});

test("flat and named Cargo edges must agree before dev-only paths are excluded", () => {
  const cargoMetadata = graph({ client: ["wrapper", "ring"], wrapper: [], ring: [] });
  const [, ...others] = cargoMetadata.resolve.nodes;
  const dev = { pkg: "ring", name: "test_backend", dep_kinds: [{ kind: "dev" }] };
  const normal = { pkg: "wrapper", dep_kinds: [{ kind: null }] };
  const build = { pkg: "ring", name: "platform_backend", dep_kinds: [{ kind: "build" }] };
  const check = (/** @type {unknown} */ deps, dependencies = ["wrapper", "ring"]) => verifyCapabilityOwnership({
    cargoMetadata: { ...cargoMetadata, resolve: { nodes: [{ id: "client", deps, dependencies }, ...others] } },
  });
  assert.equal(check([dev, normal]).ok, true);
  assert.deepEqual(check([dev, normal, build]).diagnostics.map(d => d.symbol), ["ring"]);
  assert.equal(check([normal, { ...dev, dep_kinds: [{ kind: "dev" }, { kind: null }] }]).ok, false);
  for (const deps of [null, [], [normal], [dev], [normal, { ...dev, pkg: "unknown" }]]) {
    assert.throws(() => check(deps), { code: "INVALID_GRAPH_INPUT" });
  }
  assert.throws(() => check([dev, normal], ["wrapper"]), { code: "INVALID_GRAPH_INPUT" });
});

test("malformed graph evidence raises a domain error even for unreachable dev dependencies", () => {
  const cargoMetadata = graph({ client: [], helper: [], ring: [] });
  const [root, , ring] = cargoMetadata.resolve.nodes;
  const check = (/** @type {unknown} */ dep) => extractCargoDependencyClosure({
    ...cargoMetadata, resolve: { nodes: [root, { id: "helper", deps: [dep] }, ring] },
  });
  for (const dep_kinds of [null, true, [null], [{}], [{ kind: "dev" }, { kind: "test" }]]) {
    assert.throws(() => check({ pkg: "ring", dep_kinds }), { code: "INVALID_GRAPH_INPUT" });
  }
  assert.throws(() => check({ pkg: "missing", dep_kinds: [{ kind: "dev" }] }), { code: "INVALID_GRAPH_INPUT" });
  for (const patch of [
    { workspace_members: ["client", "client"] }, { workspace_default_members: ["ring"] },
    { workspace_default_members: "client" },
  ]) assert.throws(() => extractCargoDependencyClosure({ ...cargoMetadata, ...patch }), { code: "INVALID_GRAPH_INPUT" });
  for (const patch of [{ repository: {} }, { name: 1 }, { targets: [null] }, { dependencies: [null] }]) {
    const packages = [{ ...cargoMetadata.packages[0], ...patch }, ...cargoMetadata.packages.slice(1)];
    assert.throws(() => extractCargoDependencyClosure({ ...cargoMetadata, packages }), { code: "INVALID_GRAPH_INPUT" });
  }
});

test("path reconstruction preserves shortest witnesses and handles deep dependency chains", () => {
  const cargoMetadata = graph({ client: ["branch", "leaf"], branch: ["leaf"], leaf: ["client", "ring"], ring: [] });
  const closure = extractCargoDependencyClosure(cargoMetadata);
  assert.deepEqual(closure.get("ring"), ["client", "leaf", "ring"]);
  assert.deepEqual(closure.get("client"), ["client", "leaf", "client"]);

  const depth = 12_000;
  /** @type {Record<string, string[]>} */
  const edges = { client: ["lib0"], ring: [] };
  for (let i = 0; i < depth; i++) edges[`lib${i}`] = [i + 1 === depth ? "ring" : `lib${i + 1}`];
  const { diagnostics } = verifyCapabilityOwnership({ cargoMetadata: graph(edges) });
  assert.deepEqual(diagnostics.map(d => d.symbol), ["ring"]);
  assert.match(diagnostics[0]?.message ?? "", /client -> lib0 -> .*lib11999 -> ring/u);
});

test("npm ownership rejects malformed dependency declarations and resolved package identities", () => {
  for (const input of [true, 1, "invalid", []]) {
    assert.throws(() => extractNpmDependencyClosure({ packageJson: input }), { code: "INVALID_GRAPH_INPUT" });
    assert.throws(() => extractNpmDependencyClosure({ packageLockJson: input }), { code: "INVALID_GRAPH_INPUT" });
  }
  for (const npmPackageJson of [
    { name: 1 }, { dependencies: [] }, { peerDependencies: { token: false } }, { optionalDependencies: null },
  ]) assert.throws(() => verifyCapabilityOwnership({ npmPackageJson }), { code: "INVALID_GRAPH_INPUT" });
  for (const pkg of [null, false, { name: 123 }, { name: "" }, { name: null }, { name: " jose" }]) {
    const npmPackageLockJson = { packages: { "node_modules/token": pkg } };
    assert.throws(() => verifyCapabilityOwnership({ npmPackageLockJson }), { code: "INVALID_GRAPH_INPUT" });
  }
});
