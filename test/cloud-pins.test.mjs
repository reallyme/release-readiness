// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { cloudPinSource } from "../scripts/compiler-descriptors.mjs";

const revision = "a".repeat(40);
const workflow = ".github/workflows/contracts.yml";
const launcher = "scripts/release-readiness/check.sh";

test("Cloud catalog binds the two pins without erasing any adjacent input", () => {
  for (const [path, prefix] of [[workflow, "          ref: "], [launcher, "readonly revision="]]) {
    const before = "other " + revision + "\n" + prefix;
    const text = before + revision + "\nnext\n";
    assert.equal(cloudPinSource(path, text, revision), before + "<verified-revision>\nnext\n");
    assert.equal(cloudPinSource(path, text + text, revision), undefined);
    assert.equal(cloudPinSource(path, text, "b".repeat(40)), undefined);
    assert.equal(cloudPinSource(path, text, ""), undefined);
    assert.equal(cloudPinSource(path, text + "<verified-revision>", revision), undefined);
    assert.equal(cloudPinSource("unreviewed.yml", text, revision), undefined);
    assert.equal(cloudPinSource(path === workflow ? launcher : workflow, text, revision), undefined);
    for (const invalid of ["", "HEAD", revision.slice(1), revision + "a", revision.toUpperCase(),
      "<verified-revision>", revision + " # other", revision + "\r"]) {
      const altered = before + invalid + "\nnext\n";
      assert.equal(cloudPinSource(path, altered, revision), undefined);
      assert.equal(cloudPinSource(path, altered, invalid), undefined);
    }
  }
});
