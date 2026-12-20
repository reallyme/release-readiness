// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { verifyCapabilityOwnership } from "../scripts/capability-ownership.mjs";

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
    assert.match(result.diagnostics[0].message, /client -> wrapper -> common -> base64/u);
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
  const metadata = graph({ client: [], oracle: ["ring"], ring: [] });
  metadata.workspace_members.push("oracle");
  metadata.workspace_root = "/project";
  metadata.workspace_default_members = ["client"];
  const oracle = metadata.packages.find(pkg => pkg.name === "oracle");
  Object.assign(oracle, {
    publish: [], manifest_path: "/project/crates/conformance/Cargo.toml",
    targets: [{ kind: ["bin"] }, { kind: ["test"] }],
  });
  const check = () => verifyCapabilityOwnership({ cargoMetadata: metadata }).ok;
  assert.equal(check(), true);
  oracle.publish = null;
  assert.equal(check(), false);
  oracle.publish = [];
  metadata.resolve.nodes[0].dependencies.push("oracle");
  assert.equal(check(), false);
});
