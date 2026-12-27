// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { MAX_DEPTH } from "./protobuf-lex.mjs";
import { previewCompilations, verifiedPreview } from "./javascript-test-programs.mjs";
import { parseTool } from "./typescript-compiler.mjs";

/** @typedef {Parameters<typeof verifiedPreview>[0]} Sources */

// These entrypoints are package checks or installation-only probes. They
// never enter the archive. The versioned graph binds the command scripts,
// package allowlist, fixture sources, metadata and every private caller.
const packaging = new Map([
  ["scripts/check-artifacts.mjs", ["class ArtifactError", "function validateArtifacts", "function readPluginRelease"]],
  ["scripts/check-local-contracts.mjs", ["function verifyLocalContracts"]],
  ["scripts/package-plugins.mjs", ["function buildPluginRelease"]],
  ["scripts/preview-consumer.mts", ["async function currentStatus"]],
  ["scripts/check-package.mjs", []],
]);

/** @param {Sources} sources @param {string} path */
export function packageChecks(sources, path) {
  const declarations = packaging.get(path);
  if (!declarations) return;
  if (!verifiedPreview(sources) || !previewCompilations(sources, "integrations/mcp/test-vectors.ts")) return;
  const tool = parseTool(sources.readText(path), MAX_DEPTH, path.endsWith(".mts"));
  if (!tool) return;
  const { ts, file } = tool;
  const independent = new Set();
  const sites = new Set();
  for (const statement of file.statements) {
    if (!(ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement))) continue;
    const marked = statement.modifiers?.find((mod) => mod.kind === ts.SyntaxKind.ExportKeyword);
    if (!marked) continue;
    const label = declarations[independent.size];
    if (
      !label ||
      !statement.name ||
      !statement.getText(file).startsWith("export " + label) ||
      statement.name.text !== label.split(" ").at(-1)
    )
      return;
    independent.add(marked.getStart(file));
  }
  if (independent.size !== declarations.length) return;
  if (path === "scripts/check-package.mjs") {
    // The synthetic reply is compared by the installed package consumer.
    // The other reads cover two tracked versions and the size- and time-
    // limited offline npm archive listing, with lifecycle scripts disabled.
    const calls = new Set([
      'JSON.parse(readFileSync(join(root, "plugin.json"), "utf8"))',
      'JSON.parse(readFileSync(join(root, "package.json"), "utf8"))',
      "JSON.parse(output)",
      "JSON.stringify(decision)",
    ]);
    /** @param {import("typescript-compiler-api").Node} item */
    function inspect(item) {
      if (ts.isCallExpression(item) && calls.delete(item.getText(file))) sites.add(item.getStart(file));
      ts.forEachChild(item, inspect);
    }
    inspect(file);
    if (calls.size) return;
  }
  return { independent, sites, uncertain: new Set() };
}
