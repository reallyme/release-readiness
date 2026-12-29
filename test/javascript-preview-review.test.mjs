// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { boundPreviewSource, verifiedPreview } from "../scripts/javascript-preview-review.mjs";

const commit = "a".repeat(40);

test("preview review preserves all bytes other than the exact active pin", () => {
  const input = "  ref: " + commit + "\nother: " + commit + "\n";
  assert.equal(boundPreviewSource(input, commit), "  ref: <verified-revision>\nother: " + commit + "\n");
  assert.equal(boundPreviewSource(input + input, commit), undefined);
  assert.equal(boundPreviewSource(input, "b".repeat(40)), undefined);
  assert.equal(boundPreviewSource("ref: <verified-revision>", commit), undefined);
  for (const revision of ["", "main", "a".repeat(39), "A".repeat(40), "a".repeat(41), commit + "\n"]) {
    assert.equal(boundPreviewSource("ref: " + revision, revision), undefined);
  }
});

test("matched pin text cannot authorize an unreviewed preview graph", () => {
  const trackedFiles = new Set(["scripts/check_release_readiness.mjs", ".github/workflows/release-readiness.yml"]);
  const sources = { trackedFiles, readText: () => "ref: " + commit };
  assert.equal(verifiedPreview(sources), false);
  trackedFiles.add("integrations/mcp/test-vectors.ts");
  assert.equal(verifiedPreview(sources), false);
  trackedFiles.delete("scripts/check_release_readiness.mjs");
  assert.equal(verifiedPreview(sources), false);
});
