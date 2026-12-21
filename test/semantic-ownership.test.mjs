// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import { extractProtoDescriptorContract, verifySemanticContracts } from "../scripts/semantic-analysis.mjs";

/** @param {string} pkg @param {string} name */
function descriptor(pkg, name) {
  return {
    name: pkg + ".proto",
    package: pkg,
    messageType: [{ name, field: [
      { name: "record_id", number: 1, type: "TYPE_STRING" },
      { name: "payload", number: 2, type: "TYPE_BYTES" },
    ] }],
  };
}

/** @param {ReadonlyArray<unknown>} file @param {string} name */
function check(file, name) {
  const collector = createDiagnosticCollector();
  const result = verifySemanticContracts({
    protoContract: extractProtoDescriptorContract({ file }),
    typescriptApis: [{ symbols: [{
      name, file: "main.d.ts", kind: "InterfaceDeclaration", fields: ["payload", "recordId"],
    }] }],
    approvedPlatformSymbols: new Set(["TypeScript#main.d.ts#InterfaceDeclaration#" + name]),
    collector,
  });
  assert.equal(result.ok, false);
  assert.equal(collector.hasErrors(), true);
  const [diagnostic] = collector.all();
  assert.ok(diagnostic);
  assert.equal(diagnostic.rule, "CONTRACT-001");
  return diagnostic;
}

test("neither descriptor order nor an approved binding resolves an ambiguous contract", () => {
  const first = descriptor("first", "Envelope");
  const second = descriptor("second", "En_velope");
  for (const symbol of ["Envelope", "EnvelopeDTO", "Other"]) {
    const finding = check([first, second], symbol);
    assert.deepEqual(check([second, first], symbol), finding);
    assert.equal(finding.authoritativeSource, null);
    assert.equal(finding.classification, "insufficient-verification-evidence");
    assert.equal(finding.rootCause, "ambiguous-contract-owner");
  }
});

test("an ambiguous exact name cannot fall back to a unique shortened name", () => {
  const finding = check([
    descriptor("base", "Envelope"),
    descriptor("first", "EnvelopeModel"),
    descriptor("second", "Envelope_Model"),
  ], "EnvelopeModel");
  assert.equal(finding.authoritativeSource, null);
  assert.match(finding.message, /normalized name/u);
});

test("message and enum names share the same collision index", () => {
  const finding = check([descriptor("data", "Status"), {
    name: "codes.proto", package: "codes",
    enumType: [{ name: "Status", value: [{ name: "UNSPECIFIED", number: 0 }] }],
  }], "Status");
  assert.equal(finding.rootCause, "ambiguous-contract-owner");
});

test("unique matches retain the qualified identity and the kind of evidence", () => {
  const file = [descriptor("owner", "Envelope")];
  for (const name of ["Envelope", "EnvelopeRecord", "Other"]) {
    const finding = check(file, name);
    assert.equal(finding.authoritativeSource, "owner.proto");
    assert.equal(finding.classification, "policy-violation");
    assert.match(finding.message, /owner\.Envelope/u);
    assert.match(finding.message, name === "Other" ? /field shape/u : /normalized name/u);
  }
});
