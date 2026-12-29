// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";

const workflow = ".github/workflows/release-readiness.yml";
const policy = "scripts/check_release_readiness.mjs";
const metadata = new Set([".gitignore", "LICENSE-APACHE", "LICENSE-MIT", "NOTICE"]);

// The checker cannot include its own future commit ID in an approval.
// Bind the two pins to the running checkout, never to the consumer's HEAD
// or a revision supplied in an environment variable.
export function checkoutRevision() {
  const directory = fileURLToPath(new URL("../", import.meta.url));
  const result = spawnSync("git", ["--no-replace-objects", "--no-optional-locks",
    "--git-dir=.git", "rev-parse", "--verify", "HEAD^{commit}"], {
    cwd: directory, encoding: "utf8", maxBuffer: 4096, timeout: 5000,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "file", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  if (!result.error && result.status === 0 && /^[a-f0-9]{40}\n$/u.test(result.stdout)) return result.stdout.trim();
}

/** @param {string} source @param {string} revision */
export function boundPreviewSource(source, revision) {
  if (!/^[a-f0-9]{40}$/u.test(revision)) return;
  const parts = source.split("ref: " + revision);
  if (parts.length !== 2) return;
  return parts.join("ref: <verified-revision>");
}

/** @param {{trackedFiles:ReadonlySet<string>, readText:(file:string)=>string}} sources */
export function verifiedPreview({ trackedFiles, readText }) {
  if (!trackedFiles.has("integrations/mcp/test-vectors.ts")) return false;
  const original = createHash("sha256");
  const revised = createHash("sha256");
  const revision = checkoutRevision();
  let bindings = 0;
  for (const file of [...trackedFiles].sort()) {
    if (metadata.has(file) || file.endsWith(".md")) continue;
    const text = readText(file);
    if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return false;
    const bytes = createHash("sha256").update(text).digest();
    original.update(file).update("\0").update(bytes);
    if (revision && (file === workflow || file === policy)) {
      const bound = boundPreviewSource(text, revision);
      if (bound === undefined) continue;
      revised.update(file).update("\0").update(createHash("sha256").update(bound).digest());
      bindings++;
    } else {
      revised.update(file).update("\0").update(bytes);
    }
  }
  return original.digest("hex") === "1b793a703f8cd639f709857497d1941f65af245bd1826706e195fa7a3015667f" ||
    bindings === 2 && revised.digest("hex") === "bf31ba7069275f21b2ff42bb415a3208acc51aa0889bf7bfb9dc6c6e459c352f";
}
