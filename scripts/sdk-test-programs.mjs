// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";

// Both installed-package suites rely on the reviewed build roots, package
// selection, workflow and all potential test importers. Pin unfamiliar
// source types too. The independent generator checks still apply to data.
const graph = "d810120c0bb6cb7cfd235315dbb4f4551e39e048b8cfc4b8348aa21b33c96e71";
const projections = "b53db895e07cf95b007c2088a4434e5243aef2c723e53d9036f8c77e381bc3d8";

/** @param {ReadonlySet<string>} files @param {(file:string)=>string} readText @param {ReadonlySet<string>} generated */
export function wheelSuite(files, readText, generated) {
  const workflow = ".github/workflows/python-package.yml";
  if (!files.has(workflow) || !files.has("packages/python/pyproject.toml")) return false;
  const outputs = [...generated].filter(file => file.endsWith(".py")).sort();
  if (outputs.some(file => !files.has(file)) ||
      createHash("sha256").update(outputs.join("\0")).digest("hex") !== projections) return false;
  return installedGraph(files, readText);
}

/** @param {ReadonlySet<string>} files @param {(file:string)=>string} readText */
export function installedGraph(files, readText) {
  const digest = createHash("sha256");
  for (const file of [...files].sort()) {
    if (/\.(?:md|binpb|pb|cbor|bin|der|jar|lock|hex|jwt|pem|sec1)$/u.test(file)) continue;
    const text = readText(file);
    if (Buffer.byteLength(text) > 8 * 1024 * 1024) return false;
    digest.update(file).update("\0").update(createHash("sha256").update(text).digest());
  }
  return digest.digest("hex") === graph;
}
