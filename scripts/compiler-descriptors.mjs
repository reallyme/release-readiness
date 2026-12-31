// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { checkoutRevision } from "./javascript-preview-review.mjs";
import { reviewedCloudCatalog, trackedLockDigest } from "./rust-cargo-siblings.mjs";
import { rustTokens } from "./rust-native-declarations.mjs";
import { cloudCommandGraph } from "./cloud-command-graph.mjs";
import { calledByTest } from "./sdk-test-programs.mjs";
import { parseTool } from "./typescript-compiler.mjs";

// The host builds its catalog from compiler output. The catalog, routes
// and codecs must all be independently reproduced before classifying the
// intermediate compiler I/O. Applications consuming the catalog are outside
// this proof, as are JSON strings in code templates.
const transportCatalog = "dedb79d58a2c3e0111e0ebfb19ea232f0e7ae6933398aa919576bbb88e57b111";
const currentCatalog = "98f408b3c5f881044b67659d410e7995c8c051e13d78501e71a5a7224f57ae9f";
const catalogVersions = new Map([
  ["809fc2c1080d34c5984ab02beac8c4462e581f9372e7b6a4ea8941b384989915",
    "2b97e8bf4b8e26c32175052220326b8386f552afdd38279329e7047df7b5c9b8"],
  [currentCatalog,
    "ff629f4c51116e4baef5558dafbe2950ca0221845fc6d30aeb101ba9b6e79225"],
]);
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
  ["generate-host-api", ["loads(data.decode("]],
  ["generate-hosted-codecs", ["loads(data.decode("]],
  ["generate-mcp-inputs", ["loads(data.decode("]],
  ["check-trust-tool-enums", ["loads(path.read_text("]],
  ["close-own-wallet-mcp-schema", ["loads(descriptor_path.read_text(", "loads(catalog_path.read_text(", "dumps(catalog, indent=2)"]],
  ["project-hosted-mcp-descriptor", ["loads(source.read_text(", "dumps(descriptor)"]],
  ["extract-mcp-tool", ["loads(text, object_pairs_hook=unique,", "JSONEncoder(indent=2, allow_nan=False)"]],
  ["generate-capabilities", ["loads(catalog)", "loads(args.descriptor_json.read_bytes())",
    "dumps(tool)", "dumps(operation_id)"]],
]);

const workflow = ".github/workflows/contracts.yml";
const launcher = "scripts/release-readiness/check.sh";

// The catalog cannot contain the future Git ID of the checker committing it.
// Authenticate both references against that checkout, then replace only the
// two revision literals. All surrounding workflow and launcher bytes still
// contribute to the reviewed digest. A consumer cannot supply this revision.
/** @param {string} file @param {string} text @param {string} revision */
export function cloudPinSource(file, text, revision) {
  if (!/^[0-9a-f]{40}$/u.test(revision)) return;
  const prefix = file === workflow ? "          ref: " : file === launcher ? "readonly revision=" : undefined;
  if (!prefix) return;
  const parts = text.split("\n" + prefix + revision + "\n");
  if (parts.length !== 2 || text.includes("<verified-revision>")) return;
  return parts.join("\n" + prefix + "<verified-revision>\n");
}

/** @param {ReadonlySet<string>} trackedFiles @param {(path: string) => string} readText
 * @param {ReadonlySet<string>} generatorInputs @param {ReadonlySet<string>} generated
 * @param {import("./provenance.mjs").ReadBytes} [readBytes] */
function catalogProfile(trackedFiles, readText, generatorInputs, generated, readBytes) {
  // Bind both authenticated sets. Unchanged files that have merely been
  // removed from the regeneration plan cannot supply compiler evidence.
  const inputSet = createHash("sha256").update([...generatorInputs].sort().join("\0")).digest("hex");
  const outputSet = createHash("sha256").update([...generated].sort().join("\0")).digest("hex");
  // The current receipt names all 24 inputs, including the driver and the
  // six schemas. Never let this profile inherit an older unbound approval.
  if (inputSet === "1cbefddcc81cbfe85ef98455e4d3017af21b0357d334b8c409440ec125485f43" && outputSet === transportCatalog) {
    const { references, bound } = catalogHashes(trackedFiles, readText, generatorInputs, true);
    const approved = references === 2 && bound === "c5c660b44f73138654990f1770dcedeca7ca43ad329f30bb8fcbb00b562f1c4f" &&
      reviewedCloudCatalog(trackedLockDigest({ trackedFiles, readBytes }));
    return approved ? "paired" : undefined;
  }
  // Keep the prior profile usable while the new guarded bindings roll out.
  // Pair each output inventory with its own reviewed inputs and consumers.
  // The split test module is a formatting input, never a generated output.
  const split = inputSet === "389fba021f0af5074aee29264a6558f140f200351adca2f2ee1985726bf639be" && outputSet === currentCatalog;
  const transport = inputSet === "af18890666fbd203bb8bf15b4993164cf1da86e13d3aea94efaaa04e3c100bf5" && outputSet === transportCatalog;
  const catalogDigest = transport ? "dd4964379c60f2b359f178fd66a60ed7f408ff18fc56db0d0daabf5801bca4dd" :
    split ? "8352459ac9d8185dc9989ad4b7603b92cecfed744c9ac941ddddcdbd7d58758c" : catalogVersions.get(outputSet);
  if (!transport && !split && inputSet !== "9a15966944b7e15c146a74437c1e8cc018b698bd42edba2d61524bb97ae42563" ||
      !catalogDigest) return;
  const { actual, references, bound } = catalogHashes(trackedFiles, readText, generatorInputs, transport);
  // Both transport deployments have the same file inventory. Bind the
  // single-type issuer to its own schema, generator and consumer bytes.
  if (transport && actual === "ac1324a9fd4f61e0e8cacf3c6abaafc1ce89033427d316b5b4ef5c5206b55ccb") return "historical";
  if (actual === catalogDigest) return "historical";
  const approved = transport && references === 2 && bound === "af109bf8d0aebc4a16b679e8064c98e171ce01143562dedd557f98c13a57444f";
  return approved ? "historical" : undefined;
}

/** @param {ReadonlySet<string>} trackedFiles @param {(path: string) => string} readText
 * @param {ReadonlySet<string>} generatorInputs @param {boolean} transport */
function catalogHashes(trackedFiles, readText, generatorInputs, transport) {
  const digest = createHash("sha256");
  const revision = transport ? checkoutRevision() : undefined;
  const bound = createHash("sha256");
  let references = 0;
  for (const file of [...trackedFiles].sort()) {
    // Ignore only non-source resources. An unfamiliar executable or caller
    // needs review even if its language is new to this catalog.
    if (!generatorInputs.has(file) && (/^(?:\.gitignore|LICENSE|LICENSES\/LicenseRef-ReallyMe-Proprietary\.txt)$/u.test(file) ||
        /\.(?:md|binpb|bin|sd-jwt|sql|lock)$/u.test(file))) continue;
    const text = readText(file);
    const hash = createHash("sha256").update(text).digest();
    digest.update(file).update("\0").update(hash);
    if (!revision) continue;
    const source = cloudPinSource(file, text, revision);
    if (source !== undefined) references++;
    bound.update(file).update("\0").update(source === undefined ? hash : createHash("sha256").update(source).digest());
  }
  return { actual: digest.digest("hex"), references, bound: bound.digest("hex") };
}

/**
 * @param {{trackedFiles: ReadonlySet<string>, readText: (path: string) => string,
 *   readBytes?: import("./provenance.mjs").ReadBytes, generated: ReadonlySet<string>, generatorInputs?: ReadonlySet<string>}} sources
 * @param {import("./protobuf-package-surface.mjs").PythonAnalysis} analysis
 */
export function compilerDescriptors({trackedFiles, readText, readBytes, generated, generatorInputs}, analysis) {
  if (analysis.failure || !generatorInputs?.has(driver) || !outputs.every(file => generated.has(file))) return analysis;
  if (!catalogProfile(trackedFiles, readText, generatorInputs, generated, readBytes)) return analysis;
  const scopes = new Map(analysis.scopes);
  for (const tool of tools.keys()) {
    if (tool === "generate-host-api" && !generated.has("crates/proto/src/generated/transport.rs")) continue;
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
export function loopbackHelpers({trackedFiles, readText, readBytes, generated, generatorInputs}) {
  /** @type {Map<string, Set<number>>} */
  const result = new Map();
  if (!generatorInputs?.has(driver) || !outputs.every(file => generated.has(file))) return result;
  const profile = catalogProfile(trackedFiles, readText, generatorInputs, generated, readBytes);
  if (!profile) return result;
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
  // Cold regeneration formats the generated modules directly. Its receipt
  // omits the handwritten test module used by the older formatting pass.
  if (profile === "paired" || generatorInputs.has("crates/proto/src/generated_issuer_lifecycle_tests.rs")) {
    const commands = cloudCommandGraph(trackedFiles, readText);
    if (!commands) return new Map();
    for (const [file, sites] of commands) result.set(file, sites);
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
 * @param {ReadonlySet<string> | undefined} inputs @param {ReadonlySet<string> | undefined} generated
 * @param {import("./provenance.mjs").ReadBytes} [readBytes] */
export function catalogServices(files, readText, inputs, generated, readBytes) {
  /** @type {Map<string, string>} */
  const result = new Map();
  const base = "crates/proto/src/generated/";
  if (!generated || !inputs?.has(driver) || !files.has(base + "connect/mod.rs") ||
      !catalogProfile(files, readText, inputs, generated, readBytes)) return result;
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

// A suffix match alone can confuse host authorization and delivery state
// with a second implementation of the catalog. Check only the declaration
// token. Public API, duplicate field sets and codecs remain independent.
/** @typedef {import("./protobuf-lex.mjs").Token} CatalogToken
 * @typedef {Readonly<{kind:string, name:string, line:number, match:string}>} HostItem */
/** @type {ReadonlyArray<readonly [string, string, string, ...string[]]>} */
const hostItems = [
  ["adapters/own_wallet_release", "struct PreparedOwnWalletResponse",
    "writer: OwnWalletResponseWriter", "delivery: Arc<Mutex<Delivery>>", "protocol: ReplyProtocol",
    "fn try_accept(", "impl FnOnce(&OwnWalletReply)"],
  ["certified_presentation", "struct CertifiedPresentationPolicy",
    "trust: Arc<ScopedIssuerTrust>", "evaluation: TrustEvaluateRequest", "query_id: QueryId", "pub fn for_caller<"],
  ["presentation_challenges", "struct BoundPresentationPolicy",
    "scope: PresentationScope", "policy: CredentialValidateRequest", "challenges: ProcessPresentationAuthority", "pub(crate) fn issue("],
  ["sqlite_issuer_status", "trait IssuerStatusPolicy", "fn authorize(",
    "policy: Arc<dyn IssuerStatusPolicy>", "impl IssuerStatusAuthorizer for ScopedPolicy"],
  ["sqlite_suspension_issuance", "trait SuspensionIssuancePolicy", "fn permits(",
    "policy: Arc<dyn SuspensionIssuancePolicy>", "impl SuspensionIssuanceAuthorizer for ScopedPolicy"],
  ["status_source_config", "struct ManagedStatusSource", "id: StatusSourceId",
    "publication: ManagedStatusPublication", "lifecycle: StatusSourceLifecycle", "pub fn reconstitute(",
    "if lifecycle.created_at > lifecycle.updated_at"],
  ["status_sources/diagnostics", "fn test_status_source", "resolve: impl FnOnce",
    "retrieve: impl FnOnce", "clock: impl FnOnce", "Result<CheckedStatusSource, StatusSourceTestError>"],
  ["presentation", "enum HolderPolicy", "Pinned(Jwk)", "IssuerBound,", "fn pin(&self)", "fn configured_holder("],
];

/** @param {string} source @param {string} declaration @param {readonly string[]} requirements */
export function hostDeclaration(source, declaration, requirements) {
  const [kind, name] = declaration.split(" ");
  if (!kind || !name || !requirements.length) return;
  const tokens = rustTokens(source);
  const code = " " + tokens.map(t => t.value).join(" ") + " ";
  for (const part of requirements) {
    const terms = rustTokens(part);
    if (!terms.length || !code.includes(" " + terms.map(t => t.value).join(" ") + " ")) return;
  }
  const matches = tokens.filter((t, i) => t.value === kind && tokens[i + 1]?.value === name);
  const item = matches[0];
  if (matches.length !== 1 || !item) return;
  if (kind === "struct") {
    const start = tokens.indexOf(item) + 2;
    const end = tokens.findIndex((t, i) => i > start && t.value === "}");
    if (tokens[start]?.value !== "{" || end < 0) return;
    const fields = tokens.slice(start + 1, end);
    if (fields.some(t => ["pub", "#", "{", "!"].includes(t.value))) return;
    const body = " " + fields.map(t => t.value).join(" ") + " ";
    for (const part of requirements.filter(part => /^[a-z_]+: /u.test(part))) {
      if (!body.includes(" " + rustTokens(part).map(t => t.value).join(" ") + " ")) return;
    }
  }
  const prefix = kind === "enum" ? "" : kind === "fn" ? "pub async " : "pub ";
  if (!source.split("\n")[item.line - 1]?.startsWith(prefix + declaration)) return;
  return { kind, name, line: item.line, match: name === "ManagedStatusSource" ? "schema" : "suffix" };
}

/** @param {string} source @param {"CertifiedIssuerTrust"|"PinnedTrust"} owner */
export function trustBorrow(source, owner) {
  const pinned = owner === "PinnedTrust";
  const tokens = rustTokens(source);
  // A quoted call or commented-out include cannot account for a live import.
  const code = " " + tokens.map(t => t.literal ?? t.value).join(" ") + " ";
  /** @param {string} fragment */
  const contains = fragment => code.includes(" " + rustTokens(fragment).map(t => t.literal ?? t.value).join(" ") + " ");
  const values = tokens.filter(t => t.value === "Value");
  const binding = tokens.findIndex(t => t.value === "serde_json");
  if (binding < 1 || tokens.filter(t => t.value === "serde_json").length !== 1 || tokens[binding - 1]?.value !== "use" ||
      tokens.slice(binding, binding + 5).map(t => t.value).join("") !== "serde_json::Value;" ||
      values.length !== (pinned ? 4 : 7) ||
      tokens.filter((t, i) => t.value === "Value" && tokens[i - 1]?.value === "&").length !== values.length - 1 ||
      !contains("impl SdJwtTrustProvider for " + owner)) return;
  const parameters = tokens.filter((t, i) => t.value === "Value" && tokens[i - 1]?.value === "&");
  const expected = pinned ? ["resolved", "issuer", "disclosed"] : ["issuer", "disclosed", "issuer", "disclosed", "issuer", "disclosed"];
  if (!parameters.every((t, j) => {
    const i = tokens.indexOf(t);
    return tokens[i - 2]?.value === ":" && tokens[i - 3]?.value === expected[j];
  })) return;
  if (pinned) {
    if (!contains('include!("provision/presentation_claims.rs");') ||
        !contains("if has_status(issuer) || has_status(disclosed)") ||
        !contains("age_answer(resolved).is_none()")) return;
  } else if (!["verify_credential_status(issuer, disclosed)", "verify_credential_status_with_freshness(issuer, disclosed, now_unix)",
    "verify_credential_status_with_evidence(issuer, disclosed, now_unix)"].every(call => contains("." + call))) return;
  return tokens[binding]?.line;
}

// The private domain aggregate is validated on reconstitution. Require
// the separate public message, adapter and RPC, including their bindings.
/** @param {(path:string)=>string} read */
function statusMapping(read) {
  const path = "crates/proto/src/generated/status_sources/";
  const stem = "reallyme.cloud.status.v1.status_source.";
  const wire = read(path + "buffa/" + stem + "rs");
  const service = read(path + "connect/" + stem + "__connect.rs");
  const convert = read(adapters + "status_source_admin/convert.rs");
  const rpc = read(adapters + "status_source_admin/rpc.rs");
  return wire.includes("pub struct ManagedStatusSource {") && wire.includes("pub id: ::reallyme_codec_proto::guarded::SecretBytes,") &&
    service.includes("pub trait StatusSourceAdminService:") && service.includes("fn test_status_source<'a>(") &&
    rpc.includes("impl StatusSourceAdminService for StatusSourceAdmin") &&
    rpc.includes("request: ServiceRequest<'_, TestStatusSourceRequestView<'_>>") &&
    convert.includes("ManagedStatusSource as WireSource") &&
    convert.includes("fn wire_source(source: &ManagedStatusSource) -> WireSource") &&
    convert.includes(".with_id(source.id().bytes().to_vec())") && convert.includes(".with_revision(lifecycle.revision.value())");
}

// A policy checks this exact piece of source text. It is never an
// application JSON value. Do not grant the role to another required list.
/** @param {string} source @param {"conformance/biome.json" | "biome.json"} config */
export function presetAssertion(source, config) {
  const tool = parseTool(source, 128, true);
  if (!tool) return;
  const { file, ts } = tool;
  const calls = file.statements.filter(s => ts.isExpressionStatement(s) && ts.isCallExpression(s.expression) &&
    s.expression.expression.getText() === "context.assertTypeScriptSourcePolicy");
  const statement = calls[0];
  if (calls.length !== 1 || !statement || !ts.isExpressionStatement(statement) ||
      !ts.isCallExpression(statement.expression) || statement.expression.arguments.length !== 1) return;
  const argument = statement.expression.arguments[0];
  if (!argument || !ts.isObjectLiteralExpression(argument)) return;
  if (!argument.properties.every(p => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name))) return;
  const fields = argument.properties.filter(p => p.name?.getText() === "staticAnalysis");
  if (fields.length !== 1) return;
  const field = fields[0];
  if (!field || !ts.isPropertyAssignment(field)) return;
  const expected = `{ files: [{ path: "${config}", required: ['"preset": "recommended"'] }] }`;
  const text = field.initializer.getText();
  if (text.replace(/\s+/gu, " ").replace(", }", " }") !== expected) return;
  const at = text.indexOf(`'"preset": "recommended"'`);
  if (at >= 0) return field.initializer.getStart() + at;
}

/** @param {(path:string) => string} read @param {string} template */
function catalogLiterals(read, template) {
  const test = "scripts/test_extract_mcp_tool.py";
  const harness = "scripts/check_release_readiness.mjs";
  const source = read(template);
  const fixture = read(test);
  if (!source.includes("const routes = new Map<string, readonly Alias[]>([") ||
      !source.includes("connect = connect_requests(image)") || !source.includes("CONNECT.write_bytes(connect.encode(") ||
      !fixture.includes("self.module.write_text(SOURCE") || !fixture.includes("expected = catalog(paths)") ||
      !read(".github/workflows/contracts.yml").includes("run: scripts/verify-contracts.sh") ||
      !read("scripts/verify-contracts.sh").includes("unittest discover")) return;
  return new Map([
    [harness, presetAssertion(read(harness), "conformance/biome.json")],
    [test, fixture.indexOf("'''const IN_SCHEMA_JSON")],
    [template, source.indexOf("'''\n]);\nconst object = z.record(")],
  ]);
}

/** @param {ReadonlySet<string>} files @param {(path:string) => string} read
 * @param {ReadonlySet<string>|undefined} inputs @param {ReadonlySet<string>|undefined} generated
 * @param {import("./provenance.mjs").ReadBytes} [readBytes] */
export function catalogRoles(files, read, inputs, generated, readBytes) {
  // The earlier inventory certifies the service adapters alone. A
  // different catalog must never inherit this host and caller review.
  if (!inputs || !generated) return;
  const inventory = createHash("sha256").update([...generated].sort().join("\0")).digest("hex");
  if (inventory !== currentCatalog && inventory !== transportCatalog) return;
  const claims = "crates/loopback/src/provision/presentation_claims.rs";
  const template = "scripts/generate-hosted-codecs.py";
  if (!inputs.has(template) || !generated.has(claims) || !generated.has("conformance/connect-request.ts") ||
      ![...generated, ...inputs].every(file => files.has(file)) ||
      catalogServices(files, read, inputs, generated, readBytes).size !== services.length || !statusMapping(read)) return;
  const application = "crates/application/src/";
  const host = "crates/loopback/src/presentation.rs";
  /** @type {Map<string, HostItem>} */
  const items = new Map();
  for (const [module, declaration, ...requirements] of hostItems) {
    const path = module === "presentation" ? host : application + module + ".rs";
    const item = hostDeclaration(read(path), declaration, requirements);
    if (!item) return;
    items.set(path, item);
  }
  const policy = application + "certified_presentation.rs";
  const imports = new Map([[policy, trustBorrow(read(policy), "CertifiedIssuerTrust")],
    [host, trustBorrow(read(host), "PinnedTrust")]]);
  if (!read(claims).includes("fn age_answer(payload: &serde_json::Value)") ||
      !read(claims).includes("fn has_status(payload: &serde_json::Value)")) return;
  const literals = catalogLiterals(read, template);
  if (!literals) return;
  return {
    /** @param {string} path @param {CatalogToken} token */
    literal(path, token) {
      if (token.value === "serde_json") return imports.has(path) && imports.get(path) === token.line;
      return token.value === "<literal>" && token.offset !== undefined && literals.get(path) === token.offset;
    },
    /** @param {string} path @param {CatalogToken} token @param {string} name @param {string} match */
    type(path, token, name, match) {
      const site = items.get(path);
      return site?.line === token.line && site.kind === token.value && site.kind !== "fn" && site.name === name && site.match === match;
    },
    /** @param {string} path @param {CatalogToken} token @param {string} name */
    operation(path, token, name) {
      const site = items.get(path);
      return site?.line === token.line && token.value === "fn" && site.kind === "fn" && site.name === name;
    },
  };
}
