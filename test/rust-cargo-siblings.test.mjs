// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { reviewedSdkConfig } from "../scripts/rust-cargo-siblings.mjs";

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
