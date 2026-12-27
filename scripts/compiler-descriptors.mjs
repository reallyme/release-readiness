// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";

// The host builds its catalog from compiler output. The catalog, routes
// and codecs must all be independently reproduced before classifying the
// intermediate compiler I/O. Applications consuming the catalog are outside
// this proof, as are JSON strings in code templates.
const catalog = "crates/proto/src/generated/mcp/tools.json";
const adapters = "crates/application/src/adapters/";
const outputs = [
  catalog, "crates/proto/src/generated/capabilities.rs",
  adapters + "hosted_projection.rs", adapters + "mcp_projection.rs",
  adapters + "status_source_store/revision_projection.rs",
  "conformance/connect-request.ts", "conformance/inspection.ts",
];
const driver = "scripts/generate-contracts.sh";
const tools = new Map([
  ["generate-revision-codec", ["loads(data.decode("]],
  ["generate-hosted-codecs", ["loads(data.decode("]],
  ["generate-mcp-inputs", ["loads(data.decode("]],
  ["check-trust-tool-enums", ["loads(path.read_text("]],
  ["close-own-wallet-mcp-schema", ["loads(descriptor_path.read_text(", "loads(catalog_path.read_text(", "dumps(catalog, indent=2)"]],
  ["project-hosted-mcp-descriptor", ["loads(source.read_text(", "dumps(descriptor)"]],
  ["extract-mcp-tool", ["loads(text, object_pairs_hook=unique,", "JSONEncoder(indent=2, allow_nan=False)"]],
  ["generate-capabilities", ["loads(catalog)", "loads(args.descriptor_json.read_bytes())",
    "dumps(tool)", "dumps(operation_id)"]],
]);

/** @param {ReadonlySet<string>} trackedFiles @param {(path: string) => string} readText
 * @param {ReadonlySet<string>} generatorInputs @param {ReadonlySet<string>} generated */
function sameCatalog(trackedFiles, readText, generatorInputs, generated) {
  // Bind both authenticated sets. Unchanged files that have merely been
  // removed from the regeneration plan cannot supply compiler evidence.
  const inputSet = createHash("sha256").update([...generatorInputs].sort().join("\0")).digest("hex");
  const outputSet = createHash("sha256").update([...generated].sort().join("\0")).digest("hex");
  if (inputSet !== "9a15966944b7e15c146a74437c1e8cc018b698bd42edba2d61524bb97ae42563" ||
      outputSet !== "e937ec912c06fe0af066098f4a0d91ee60d517a6ee631883bf7e521df1cd86db") return false;
  const digest = createHash("sha256");
  for (const file of [...trackedFiles].sort()) {
    // Ignore only non-source resources. An unfamiliar executable or caller
    // needs review even if its language is new to this catalog.
    if (!generatorInputs.has(file) && (/^(?:\.gitignore|LICENSE|LICENSES\/LicenseRef-ReallyMe-Proprietary\.txt)$/u.test(file) ||
        /\.(?:md|binpb|bin|sd-jwt|sql|lock)$/u.test(file))) continue;
    digest.update(file).update("\0").update(createHash("sha256").update(readText(file)).digest());
  }
  return digest.digest("hex") === "c909841c7dc6f26e43222a95141538c76ff88fb62da91a335a58bf93b11c5cec";
}

/**
 * @param {{trackedFiles: ReadonlySet<string>, readText: (path: string) => string,
 *   generated: ReadonlySet<string>, generatorInputs?: ReadonlySet<string>}} sources
 * @param {import("./protobuf-package-surface.mjs").PythonAnalysis} analysis
 */
export function compilerDescriptors({trackedFiles, readText, generated, generatorInputs}, analysis) {
  if (analysis.failure || !generatorInputs?.has(driver) || !outputs.every(file => generated.has(file))) return analysis;
  if (!sameCatalog(trackedFiles, readText, generatorInputs, generated)) return analysis;
  const scopes = new Map(analysis.scopes);
  for (const tool of tools.keys()) {
    const file = "scripts/" + tool + ".py";
    const scope = scopes.get(file);
    if (!scope || scope.source !== readText(file) || !generatorInputs.has(file) || !readText(driver).includes(file)) return analysis;
    const offsets = descriptorOffsets(tool, scope.source);
    if (!offsets) return analysis;
    const quotes = new Set([...scope.quotes, ...offsets]);
    scopes.set(file, { ...scope, quotes });
  }
  return { ...analysis, scopes };
}

/** @param {string} tool @param {string} source */
export function descriptorOffsets(tool, source) {
  const calls = tools.get(tool);
  if (!calls) return;
  const quotes = new Set();
  for (const call of calls) {
    const token = "json." + call;
    const start = source.indexOf(token);
    if (start < 0 || start !== source.lastIndexOf(token)) return;
    quotes.add(start);
    quotes.add(start + "json.".length);
  }
  const members = [...source.matchAll(/\bjson\.[A-Za-z_]\w*/gu)];
  if (members.length !== calls.length || !members.every(m => quotes.has(m.index))) return;
  const binding = /^import (json)$/mu.exec(source);
  if (binding) quotes.add(binding.index + "import ".length);
  if (tool === "generate-revision-codec") {
    const value = /^MODULES = '.*'$/mu.exec(source);
    if (!value) return;
    quotes.add(value.index + "MODULES = ".length);
  }
  return quotes;
}
