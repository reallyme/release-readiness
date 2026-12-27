// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { rustTokens } from "./rust-native-declarations.mjs";
import { calledByTest } from "./sdk-test-programs.mjs";
import { parseTool } from "./typescript-compiler.mjs";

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
  "crates/loopback/src/verification_sessions/binding_projection.rs",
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
      outputSet !== "809fc2c1080d34c5984ab02beac8c4462e581f9372e7b6a4ea8941b384989915") return false;
  const digest = createHash("sha256");
  for (const file of [...trackedFiles].sort()) {
    // Ignore only non-source resources. An unfamiliar executable or caller
    // needs review even if its language is new to this catalog.
    if (!generatorInputs.has(file) && (/^(?:\.gitignore|LICENSE|LICENSES\/LicenseRef-ReallyMe-Proprietary\.txt)$/u.test(file) ||
        /\.(?:md|binpb|bin|sd-jwt|sql|lock)$/u.test(file))) continue;
    digest.update(file).update("\0").update(createHash("sha256").update(readText(file)).digest());
  }
  return digest.digest("hex") === "2b97e8bf4b8e26c32175052220326b8386f552afdd38279329e7047df7b5c9b8";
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

// The private no-emit compilation is exercised by the installed client
// checks and the Rust loopback harness. The catalog digest covers both
// roots, the package contents, workflow, and every caller. Only the named
// helper exports are internal. File handling and decoding remain checked.
/** @param {Parameters<typeof compilerDescriptors>[0]} sources */
export function loopbackHelpers({trackedFiles, readText, generated, generatorInputs}) {
  /** @type {Map<string, Set<number>>} */
  const result = new Map();
  if (!generatorInputs?.has(driver) || !outputs.every(file => generated.has(file))) return result;
  if (!sameCatalog(trackedFiles, readText, generatorInputs, generated)) return result;
  const groups = new Map([
    ["verification-handoff", ["loadLaunch", "saveLaunch", "loadReceipt", "saveReceipt"]],
    ["suspension-issuance-localhost", ["agentsIssuanceFailureCode"]],
  ]);
  for (const [name, helpers] of groups) {
    const path = "conformance/" + name;
    const source = parseTool(readText(path + ".ts"), 128, true);
    const suite = parseTool(readText(path + ".test.ts"), 128, true);
    if (!source || !suite) return new Map();
    const sites = helperExports(source, suite, "./" + name + ".ts", helpers);
    if (sites.size !== helpers.length) return new Map();
    result.set(path + ".ts", sites);
  }
  return result;
}

/** @typedef {NonNullable<ReturnType<typeof parseTool>>} Module */
/** @param {Module} source @param {Module} suite @param {string} path @param {string[]} helpers */
function helperExports(source, suite, path, helpers) {
  const {ts, file} = source;
  /** @type {Set<number>} */
  const result = new Set();
  for (const statement of file.statements) {
    if (!ts.isFunctionDeclaration(statement) || !statement.name || !statement.body) continue;
    const name = statement.name.text;
    if (!helpers.includes(name)) continue;
    const item = statement.modifiers?.find(m => m.kind === ts.SyntaxKind.ExportKeyword);
    if (item && !statement.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword) &&
        calledByTest(suite, path, name)) result.add(item.getStart(file));
  }
  return result;
}

// These private hosts implement generated Connect services with generic
// storage or authority parameters. A name match alone cannot establish
// that relationship. Tie the exact impl and import to the checked crate,
// its module chain and the regenerated trait. Methods remain in scope.
const services = [
  ["holder_credential_lifecycle", "HolderService", "HolderCredentialLifecycleService", "credential_lifecycle"],
  ["issuer_lifecycle", "LifecycleService", "IssuerCredentialLifecycleService", "credential_lifecycle"],
  ["tenant_read", "TenantReadService", "TenantService", "tenant"],
  ["verifier_read", "VerifierReadService", "VerifierService", "verifier"],
  ["registrar_read", "RegistrarReadService", "EudiRegistrarService", "eudi_registrar"],
];

/** @param {ReadonlySet<string>} files @param {(path:string) => string} readText
 * @param {ReadonlySet<string> | undefined} inputs @param {ReadonlySet<string>} generated */
export function catalogServices(files, readText, inputs, generated) {
  /** @type {Map<string, string>} */
  const result = new Map();
  const base = "crates/proto/src/generated/";
  if (!inputs?.has(driver) || !files.has(base + "connect/mod.rs") ||
      !sameCatalog(files, readText, inputs, generated)) return result;
  for (const [host, name, trait, stem] of services) {
    if (!host || !name || !trait || !stem) return new Map();
    const path = adapters + host + ".rs";
    const lifecycle = stem === "credential_lifecycle";
    const dir = base + (lifecycle ? "issuer_lifecycle/connect/" : "connect/");
    const namespace = lifecycle ? "reallyme.cloud.issuer.v1" : "reallyme.api.identity.v1";
    const module = namespace + ".mod.rs";
    const binding = namespace + "." + stem + ".__connect.rs";
    if (![dir + "mod.rs", dir + module, dir + binding].every(f => generated.has(f) && files.has(f)) ||
        !readText(dir + "mod.rs").includes(`include!("${module}");`) ||
        !readText(dir + module).includes(`include!("${binding}");`) ||
        !readText(dir + binding).includes(`pub trait ${trait}: Send + Sync + 'static {`)) continue;
    const source = readText(path);
    const prefix = (lifecycle ? "issuer_lifecycle_connect" : "connect") + "::" + namespace.replaceAll(".", "::");
    if (catalogHost(source, name, trait, prefix)) result.set(path, name);
  }
  return result;
}

// The graph pins the complete source. Check the code tokens as well so
// documentation, strings or similarly named traits cannot stand in for an impl.
/** @param {string} source @param {string} name @param {string} trait @param {string} prefix */
export function catalogHost(source, name, trait, prefix) {
  const tokens = rustTokens(source);
  const code = tokens.map(t => t.value).join(" ");
  const host = tokens.findIndex((token, i) => token.value === "struct" && tokens[i + 1]?.value === name);
  if (host < 0 || !source.includes("\nstruct " + name) || tokens[host - 1]?.value === "pub") return false;
  const namespace = prefix.replaceAll("::", " : : ") + " : : { ";
  const imports = [...code.matchAll(/\buse reallyme_cloud_contract : : generated : : (?:\{ )?([^;]+) ;/gu)];
  const exact = imports.some(([, path]) => {
    if (!path?.startsWith(namespace)) return false;
    return path.slice(namespace.length).split(" }")[0]?.split(" , ").includes(trait);
  });
  if (!exact || code.includes("trait " + trait + " ")) return false;
  return [...code.matchAll(/\bimpl (?:< [^>{};]+ > )?(\w+) for (\w+) (?:<|\{)/gu)]
    .some(([, implemented, owner]) => implemented === trait && owner === name);
}
