// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { RELEASE_READINESS_VERSION } from "../core.mjs";
import assert from "node:assert/strict";

const coreUrl = new URL("../core.mjs", import.meta.url).href;
const fullSha = "0123456789abcdef0123456789abcdef01234567";

const createTempRepo = (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "reallyme-improvements-")));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  return root;
};

const runCoreSnippet = (root, body, { requireTrackedFiles = false } = {}) => {
  const scriptPath = join(root, "scripts/check_release_readiness.mjs");
  writeFileSync(
    scriptPath,
    `import { createReleaseReadinessContext } from ${JSON.stringify(coreUrl)};
const context = createReleaseReadinessContext({
  scriptUrl: import.meta.url,
  requireTrackedFiles: ${JSON.stringify(requireTrackedFiles)},
});
${body}
`,
  );
  return spawnSync(process.execPath, [scriptPath], {
    cwd: root,
    encoding: "utf8",
    env: requireTrackedFiles
      ? {
          ...process.env,
          RELEASE_READINESS_CORE_URL: coreUrl,
          RELEASE_READINESS_ENFORCED_VERSION: RELEASE_READINESS_VERSION,
        }
      : process.env,
  });
};

const initGit = (root) => {
  for (const args of [
    ["init", "-q"],
    ["config", "user.email", "test@example.com"],
    ["config", "user.name", "Test User"],
    ["add", "-A"],
    ["commit", "-q", "-m", "initial"],
  ]) {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
};

export { createTempRepo, runCoreSnippet, initGit, fullSha };
