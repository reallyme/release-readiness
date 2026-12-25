// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { boundConstant, checkoutRoot } from "./javascript-fixtures.mjs";
import { methodCall } from "./javascript-source-slots.mjs";
import { metadataRead, inventoryReader, runnerMetadata, runnerRead } from "./javascript-tool-inputs.mjs";
import { importedFunction } from "./typescript-compiler.mjs";

/** @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {import("typescript-compiler-api").Identifier} Identifier
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 * @typedef {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} Tool
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, generatorInputs?: ReadonlySet<string>, readText: (path:string) => string}>} Sources
 * @typedef {ReadonlyMap<string,ReadonlySet<string>>} Edges
 */

// The generator inventory is authenticated by isolated regeneration. Even
// there, distinguish a Rust spelling from a serializer in generated code.
/** @param {Tool} tool @param {Identifier} id */
function typeSpelling(tool, id) {
  const { ts } = tool;
  const field = id.parent;
  if (!ts.isPropertyAssignment(field) || field.name !== id || !ts.isStringLiteral(field.initializer)) return false;
  const table = field.parent.parent;
  if (!ts.isVariableDeclaration(table) || !ts.isIdentifier(table.name) ||
      boundConstant(tool, table.name) !== table || table.name.text !== "mapped") return false;
  if (id.text === "JsonObject") return field.initializer.text === "BTreeMap<String, JsonValue>";
  return id.text === "JsonValue" && field.initializer.text === "JsonValue";
}

/** @param {Tool} tool @param {Call} call */
function sourceLiteral({ ts }, call) {
  const parent = call.parent;
  if (call.arguments.length !== 1) return false;
  if (ts.isReturnStatement(parent) && ts.isBlock(parent.parent)) {
    const fn = parent.parent.parent;
    return ts.isFunctionDeclaration(fn) && fn.name?.text === "literal" && fn.parameters.length === 1 &&
      fn.parameters[0]?.getText() === "text" && call.arguments[0]?.getText() === "text" &&
      parent.parent.statements.length === 2 &&
      parent.parent.statements[0]?.getText() === 'requireValid(typeof text === "string" && !/[\\x00-\\x1f]/u.test(text));';
  }
  return rustFieldLiteral(ts, call);
}

/** @param {Tool["ts"]} ts @param {Call} call */
function rustFieldLiteral(ts, call) {
  const parent = call.parent;
  if (!ts.isBinaryExpression(parent) || parent.right !== call || !ts.isStringLiteral(parent.left) ||
      !ts.isBinaryExpression(parent.parent) || parent.parent.left !== parent || !ts.isStringLiteral(parent.parent.right) ||
      parent.operatorToken.kind !== ts.SyntaxKind.PlusToken || parent.parent.operatorToken.kind !== ts.SyntaxKind.PlusToken) return false;
  const prefix = parent.left.text;
  const suffix = parent.parent.right.text;
  switch (call.arguments[0]?.getText()) {
    case "field.name": return prefix === ".with_name(" && suffix === ".to_owned())";
    case "record.diagnostic": return prefix === "#[error(" && suffix === ")]";
    case "field.jsonName": return prefix === "crate::json::append(&mut record, " && suffix === ", ";
    default: return false;
  }
}

/** @param {Tool} tool @param {Node | undefined} node @param {string[]} args */
function bufCommand(tool, node, args) {
  const { ts } = tool;
  if (!node || !ts.isCallExpression(node) || node.arguments.length !== 3 || node.questionDotToken ||
      !importedFunction(tool, node.expression, "node:child_process", "spawnSync")) return false;
  const [binary, flags, options] = node.arguments;
  return !!binary && ts.isStringLiteral(binary) && binary.text === "buf" && !!flags &&
    ts.isArrayLiteralExpression(flags) && flags.elements.length === args.length &&
    flags.elements.every((item, i) => ts.isStringLiteral(item) && item.text === args[i]) &&
    !!options && ts.isObjectLiteralExpression(options) && options.properties.every(p =>
      ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ["input", "stdio", "maxBuffer", "timeout"].includes(p.name.text));
}

/** @param {Tool} tool @param {Call} call */
function pluginInput(tool, call) {
  const { ts } = tool;
  const data = call.arguments[0];
  if (call.arguments.length !== 1 || !data || !ts.isCallExpression(data) ||
      data.getText() !== 'result.stdout.toString("utf8")' || !ts.isPropertyAccessExpression(data.expression)) return false;
  const stdout = data.expression.expression;
  if (!ts.isPropertyAccessExpression(stdout)) return false;
  const result = boundConstant(tool, stdout.expression)?.initializer;
  return bufCommand(tool, result, ["build", "-#format=binpb", "--as-file-descriptor-set", "--output", "-#format=json"]);
}

/** @param {Tool} tool @param {Call} call */
function pluginResponse(tool, call) {
  const { ts } = tool;
  const input = call.parent;
  if (!ts.isPropertyAssignment(input) || input.name.getText() !== "input" ||
      call.arguments.length !== 1 || call.arguments[0]?.getText() !== "{ file: entries.map(([name, content]) => ({ name, content })) }") return false;
  const command = input.parent.parent;
  return ts.isCallExpression(command) && command.arguments[2] === input.parent && bufCommand(tool, command,
    ["convert", "crates/proto/tools/plugin", "--type", "google.protobuf.compiler.CodeGeneratorResponse",
      "--from", "-#format=json", "--to", "-#format=binpb"]);
}

// The vector writer is an independent implementation. Bind both the complete
// reviewed program (including its CLI guard) and the test that removes and
// regenerates every output. A changed writer, caller or missing fixture needs
// fresh review. This evidence grants no rights to the product codec.
/** @param {string} text */
function digest(text) {
  return createHash("sha256").update(text).digest("hex");
}

/** @param {Tool} tool @param {string} path @param {Sources} sources @param {ReadonlyMap<string,string>} roles
 * @param {Edges | undefined} edges */
function independentCommand(tool, path, sources, roles, edges) {
  if (roles.get(path) !== "tool" || !edges || edges.get(path)?.size !== 0) return false;
  const { trackedFiles, readText } = sources;
  if (path === "scripts/check-failure-mapping.mjs") {
    return ["vectors/failure-mapping.json", "vectors/did-methods.json",
      "crates/proto/proto/reallyme/identity/common/v1/errors.proto",
      "crates/proto/proto/reallyme/identity_core/v1/errors.proto"].every(file => trackedFiles.has(file)) &&
      digest(tool.file.text) === "9762a81fd15b996274a66fb00d255c283a247ed3cd82d991671d6ae9025f4988";
  }
  if (path !== "scripts/generate_conformance_vectors.mjs") return false;
  const suite = "scripts/generate_conformance_vectors.test.mjs";
  const outputs = ["manifest", "sd-jwt-compact", "sd-jwt-json-serialization", "jwe-compact",
    "jwk-thumbprint", "mdoc-issuer-signed", "resource-limits"];
  return roles.get(suite) === "test" && edges.get(suite)?.has(path) &&
    [...edges].every(([caller, files]) => caller === suite || !files.has(path)) &&
    outputs.every(name => trackedFiles.has("vectors/" + name + ".json")) &&
    digest(tool.file.text) === "e53c1802b48d4791591ada7c06ef96e55ef3aa5979658b921cc1a23552d5e259" &&
    digest(readText(suite)) === "dec48ab34d566460758774ece5dd8ea8c8fe512779b7a3d22b4e6269d6ff86a5";
}

/** @param {Tool} tool @param {Call} call @param {Set<number>} sites */
function observation({ ts }, call, sites) {
  sites.add(call.getStart());
  // The lexer represents an entire interpolated string as one token.
  for (let node = call.parent; node; node = node.parent) {
    if (ts.isTemplateExpression(node)) sites.add(node.getStart());
  }
}

/** @param {Tool} tool @param {string} path @param {boolean} generator @param {Set<number>} sites
 * @param {Sources} sources @param {ReadonlyMap<string,string>} roles @param {Edges | undefined} edges */
export function verificationSites(tool, path, generator, sites, sources, roles, edges) {
  const runner = path === "scripts/check_release_readiness.mjs";
  if (runner) runnerMetadata(tool, sources, sites);
  const independent = independentCommand(tool, path, sources, roles, edges) ||
    descriptorBridge(tool, path, sources, roles, edges);
  for (const id of tool.names) {
    if (generator && typeSpelling(tool, id)) sites.add(id.getStart());
    if (id.text !== "JSON" || !tool.ts.isPropertyAccessExpression(id.parent) || id.parent.expression !== id) continue;
    const parse = methodCall(tool.ts, id.parent, "parse");
    const write = methodCall(tool.ts, id.parent, "stringify");
    const call = parse ?? write;
    if (!call) continue;
    if (write) {
      diagnostic(tool, write, sites);
      manifestVersion(tool, write, sites);
      if (architectureKey(tool, write, sources, path)) sites.add(id.getStart());
    }
    if (packageObservation(tool, path, sources, call)) sites.add(id.getStart());
    if (parse && privateInput(tool, sources, path, parse)) sites.add(id.getStart());
    if (independent) observation(tool, call, sites);
    if (generator && generatorCall(tool, path, call, !!parse, sources)) {
      sites.add(id.getStart());
    }
  }
}

/** @param {Tool} tool @param {Sources} sources @param {string} path @param {Call} parse */
function privateInput(tool, sources, path, parse) {
  return metadataRead(tool, sources, parse) || inventoryReader(tool, sources, parse) ||
    path === "scripts/check_release_readiness.mjs" && runnerRead(tool, sources, parse) ||
    /^scripts\/[^/]+$/u.test(path) && fixtureList(tool, sources, parse);
}

// The two descriptor readers project a historical JSON representation rather
// than standard ProtoJSON. Review the full descriptor index, immutable input
// snapshot and schema together. In particular, do not infer safe round trips
// from a parse/stringify pair alone.
const descriptorDigest = "c1a4dac162f316eb055370925d4a4841dd90c99e935b8bede11b3be18a0746f5";
const descriptorIndex = "scripts/architecture/proto.mjs";
const snapshot = "scripts/architecture/contract-data.mjs";
const bridges = new Map([
  ["scripts/architecture/inspection-contract.mjs", {
    implementation: "c2050c617447c784b57a9e062f74cd0c32fb6a6101bced7006365bc55885c14b",
    schema: "crates/proto/tools/inspection/ssi/inspection/v1/syntax.proto",
    sha256: "dda892f02a5b24dcb9608182bf459702dc83bcba5ae3d4f11b8556921c61901d",
    test: "scripts/architecture/tests/inspection-contract.test.mjs",
  }],
  ["scripts/release_evidence_contract.mjs", {
    implementation: "e0b0aa445eec21dca875ec11192652b719091a4cf29741ca8b6cdf5385528738",
    schema: "crates/proto/tools/release/ssi/release/v1/evidence.proto",
    sha256: "26371467c46dce22da7a9baced00c101306853eca5cba2bd07f24785820e10e8",
    test: "scripts/release_evidence_contract.test.mjs",
  }],
]);

/** @param {Tool} tool @param {string} path @param {Sources} sources @param {ReadonlyMap<string,string>} roles
 * @param {Edges | undefined} edges */
function descriptorBridge(tool, path, sources, roles, edges) {
  const projection = bridges.get(path);
  const imports = edges?.get(path);
  if (!projection || imports?.size !== 2 || !imports.has(descriptorIndex) || !imports.has(snapshot)) return false;
  const { readText, trackedFiles } = sources;
  return roles.has(descriptorIndex) && roles.has(snapshot) && roles.get(projection.test) === "test" &&
    trackedFiles.has(projection.schema) && digest(readText(projection.schema)) === projection.sha256 &&
    digest(tool.file.text) === projection.implementation &&
    digest(readText(snapshot)) === "54452039933559ea5fb89c7165adf236a1cac2ba3165481d59331cab0917652a" &&
    digest(readText(descriptorIndex)) === descriptorDigest;
}

// Only a human-readable failure list can consume these quoted needles.
// Reject escaping the list, replacing push, or passing the template onward.
/** @param {Tool} tool @param {Call} call @param {Set<number>} sites */
function diagnostic(tool, call, sites) {
  const { ts } = tool;
  const span = call.parent;
  if (!ts.isTemplateSpan(span) || call.arguments.length !== 1 || call.arguments[0]?.getText() !== "needle") return;
  const text = span.parent;
  const push = text.parent;
  const [first, last] = text.templateSpans;
  if (text.head.text || text.templateSpans.length !== 2 || !first || !ts.isIdentifier(first.expression) ||
      ![": missing ", ": contains forbidden "].includes(first.literal.text) || last !== span || last.literal.text) return;
  if (printedFailure(tool, push)) sites.add(text.getStart());
}

/** @param {Tool} tool @param {Node} push */
function printedFailure(tool, push) {
  const { ts } = tool;
  if (!ts.isCallExpression(push) || push.arguments.length !== 1 || push.expression.getText() !== "failures.push" ||
      !ts.isExpressionStatement(push.parent) || !ts.isPropertyAccessExpression(push.expression)) return;
  const list = boundConstant(tool, push.expression.expression);
  if (!list || !ts.isIdentifier(list.name) || list.initializer?.getText() !== "[]" ||
      !ts.isVariableStatement(list.parent.parent) || list.parent.parent.parent !== tool.file || list.parent.parent.modifiers?.length) return;
  return failureUses(tool, list.name);
}

/** @param {Tool} tool @param {Identifier} name */
function failureUses(tool, name) {
  const { ts } = tool;
  let printed = false;
  for (const ref of tool.references(name) ?? []) {
    if (ref === name) continue;
    const use = ref.parent;
    if (ts.isPropertyAccessExpression(use) && use.expression === ref &&
        (methodCall(ts, use, "push") || use.getText() === "failures.length" && use.parent.getText() === "failures.length > 0")) continue;
    if (!ts.isForOfStatement(use) || use.expression !== ref || use.initializer.getText() !== "const failure" ||
        !/^\{\s*console\.error\(`[a-z -]+: \$\{failure\}`\);\s*\}$/u.test(use.statement.getText())) return;
    printed = true;
  }
  return printed && !tool.names.some(id => id.text === "console" && tool.checker.getSymbolAtLocation(id));
}

/** @param {Tool} tool @param {Sources} sources @param {Call} call */
function fixtureList(tool, sources, call) {
  const { ts } = tool;
  const read = call.arguments[0];
  if (!read || call.arguments.length !== 1 || !ts.isCallExpression(read) || read.arguments.length !== 2 ||
      !importedFunction(tool, read.expression, "node:fs", "readFileSync") || read.arguments[1]?.getText() !== '"utf8"') return false;
  const location = read.arguments[0];
  return location && ts.isNewExpression(location) && !tool.checker.getSymbolAtLocation(location.expression) &&
    location.getText() === 'new URL("./reviewed_test_fixture_fingerprints.json", import.meta.url)' &&
    sources.trackedFiles.has("scripts/reviewed_test_fixture_fingerprints.json");
}

/** @param {Tool} tool @param {Call} call */
function fingerprint(tool, call) {
  const { ts } = tool;
  if (call.arguments.length !== 1) return false;
  const parent = call.parent;
  if (!ts.isCallExpression(parent) || !ts.isPropertyAccessExpression(parent.expression) ||
      methodCall(ts, parent.expression, "update") !== parent || parent.arguments.length !== 1) return false;
  const hash = parent.expression.expression;
  const output = parent.parent;
  return ts.isCallExpression(hash) && hash.arguments.length === 1 && hash.arguments[0]?.getText() === '"sha256"' &&
    importedFunction(tool, hash.expression, "node:crypto", "createHash") && ts.isPropertyAccessExpression(output) &&
    output.expression === parent && methodCall(ts, output, "digest")?.getText() === parent.getText() + '.digest("hex")';
}

/** @param {Tool} tool @param {Call} call */
function collectionKey(tool, call) {
  const { ts } = tool;
  const key = call.parent;
  if (!ts.isVariableDeclaration(key) || !ts.isIdentifier(key.name) || boundConstant(tool, key.name) !== key ||
      key.initializer !== call || call.arguments.length !== 1) return false;
  return localKeyUses(tool, key.name);
}

/** @param {Tool} tool @param {Identifier} name */
function localKeyUses(tool, name) {
  const { ts } = tool;
  const consumers = new Set();
  let table;
  for (const ref of tool.references(name) ?? []) {
    if (ref === name) continue;
    const use = ref.parent;
    if (!ts.isCallExpression(use) || !ts.isPropertyAccessExpression(use.expression) ||
        use.arguments[0] !== ref || use.questionDotToken || use.expression.questionDotToken) return false;
    const target = boundConstant(tool, use.expression.expression);
    const init = target?.initializer;
    if (!target || !init || !ts.isNewExpression(init) || table && table !== target ||
        !["new Set()", "new Map()"].includes(init.getText()) || tool.checker.getSymbolAtLocation(init.expression)) return false;
    table = target;
    consumers.add(use.expression.name.text);
  }
  return consumers.size === 2 && (consumers.has("has") && consumers.has("add") || consumers.has("get") && consumers.has("set"));
}

/** @param {Tool} tool @param {Call} call @param {Sources} sources @param {string} path */
function architectureKey(tool, call, sources, path) {
  const { ts } = tool;
  if (!path.startsWith("scripts/architecture/") || call.arguments.length !== 1) return false;
  const item = call.arguments[0]?.getText();
  if (path === descriptorIndex && digest(tool.file.text) === descriptorDigest) {
    if (item === "value") return fingerprint(tool, call);
    if (item === "identity") return collectionKey(tool, call);
  }
  if (item === "[entry.rule, entry.path, entry.symbol]") {
    return path === "scripts/architecture/rust-policy.mjs" && collectionKey(tool, call) &&
      digest(tool.file.text) === "8417a8329569420544d3cbda893dceb48d5780a9a7d60b42d13c475c5391338e";
  }
  // These exported composite keys are used by other checks. Verify the
  // module that resolves or compares the keys as well as its private role.
  if (item === "[entry.rule, entry.path, entry.symbol, entry.kind ?? null, entry.target ?? null]") {
    return path === "scripts/architecture/records.mjs" && sources.trackedFiles.has("contracts/architecture/records.json") &&
      digest(tool.file.text) === "6f4286246985e0456ecca12cfaef55109eb062cf633910a29e76168f0029589f";
  }
  if (item === "[manifest, packageName, kind, target ?? null]") {
    return path === "scripts/architecture/dependencies.mjs" && sources.trackedFiles.has("contracts/architecture/dependencies.json") &&
      digest(tool.file.text) === "6bff193303f3b2b1f5a2e94404b83592eed58add74942d01360649a4d959018a";
  }
  return inspectionTokens(tool, call, sources);
}

/** @param {Tool} tool @param {Call} call @param {Sources} sources */
function inspectionTokens(tool, call, sources) {
  const { ts } = tool;
  const field = call.parent;
  if (!ts.isPropertyAssignment(field) || field.name.getText() !== "tokens" || field.parent.properties.length !== 1) return false;
  const sink = field.parent.parent;
  const inspector = "scripts/architecture/inspect.mjs";
  return ts.isCallExpression(sink) && sink.arguments.length === 1 && sink.arguments[0] === field.parent &&
    importedFunction(tool, sink.expression, "./inspect.mjs", "fingerprint") &&
    sources.trackedFiles.has(inspector) && digest(sources.readText(inspector)) === "62ba2fa904e86ad0fdcd0ca4a8146e998c83840eae359e0eac0d57a133cc3361";
}

/** @param {Tool} tool @param {Call} quote @param {Set<number>} sites */
function manifestVersion(tool, quote, sites) {
  const { ts } = tool;
  if (!ts.isTemplateSpan(quote.parent) || quote.getText() !== "JSON.stringify(rustVersion)") return;
  const template = quote.parent.parent;
  if (!ts.isTemplateExpression(template) || template.templateSpans.length !== 2 ||
      !/^\[package\]\nname = "[a-z-]+"\nversion = "0\.1\.0"\nedition = "2024"\nrust-version = $/u.test(template.head.text) ||
      template.templateSpans[0] !== quote.parent || quote.parent.literal.text !== "\n\n[dependencies]\n" ||
      template.templateSpans[1]?.expression.getText() !== "dependencies" || template.templateSpans[1].literal.text !== "\n") return;
  if (!writesManifest(tool, template)) return;
  const version = quote.arguments[0];
  const source = version && tool.checker.getSymbolAtLocation(version)?.valueDeclaration;
  if (source && ts.isBindingElement(source) && source.propertyName?.getText() === "rust_version" &&
      ts.isVariableDeclaration(source.parent.parent) && source.parent.parent.initializer?.getText() === "credential" &&
      boundConstant(tool, source.parent.parent.initializer)?.initializer?.getText() === 'publishable.get("reallyme-credential")') {
    sites.add(template.getStart());
  }
}

/** @param {Tool} tool @param {string} path @param {Sources} sources @param {Call} call */
function packageObservation(tool, path, sources, call) {
  const { ts } = tool;
  if (path === "scripts/check_release_semver.mjs" && call.getText() === "JSON.parse(text + decoder.decode())") {
    // Only the size-bounded registry response checked against both crate
    // identifiers qualifies. A local decoder with the same name cannot.
    return sources.trackedFiles.has("scripts/check_release_semver.test.mjs") &&
      digest(tool.file.text) === "8ebc18fb7cee05ecf6773603e5a2a6d7294f6289da4007427cc42dd066037c0b";
  }
  if (path === "scripts/check-architecture-boundaries.mjs" && ts.isCallExpression(call.parent) &&
      call.parent.expression.getText() === "console.log" && call.arguments[0]?.getText() ===
      '{ schema: "reallyme.ssi.architecture.findings.v1", findings }') {
    return digest(tool.file.text) === "72b61e3d8a9a99e7ec73f04aa4a8fa14d0259b26c29ef3492c33669fd558efe3";
  }
  if (path !== "scripts/reused_crate_archives.mjs" || !sources.trackedFiles.has("scripts/prepublished_crates.json")) return false;
  const reader = "scripts/read_release_evidence.mjs";
  return ["JSON.parse(bytes.toString(\"utf8\"))", "JSON.stringify(value, null, 2)"].includes(call.getText()) &&
    sources.trackedFiles.has(reader) && digest(sources.readText(reader)) === "db353b5e01ec57fffbf130ffc04127536862edf589864860d8a9ad4d6ee99137" &&
    digest(tool.file.text) === "e16b253c7651a06f1dcb192cf4bf6254c07935f662b8a81dc3f2ab5d337f1f8d";
}

/** @param {Tool} tool @param {Node} template */
function writesManifest(tool, template) {
  const { ts } = tool;
  const write = template.parent;
  if (!ts.isCallExpression(write) || write.arguments[1] !== template || write.arguments.length !== 2 ||
      !ts.isPropertyAccessExpression(write.expression) || methodCall(ts, write.expression, "writeFileSync") !== write ||
      !importedFunction(tool, write.expression.expression, "node:fs", "default")) return false;
  const target = write.arguments[0];
  if (!target || !ts.isCallExpression(target) || !ts.isPropertyAccessExpression(target.expression) ||
      !importedFunction(tool, target.expression.expression, "node:path", "default") ||
      target.getText() !== 'path.join(consumerDirectory, "Cargo.toml")') return false;
  return true;
}

// The private generation commands operate on Buf descriptors. Pin the
// complete programs, including their guards and output destinations. The
// observation still requires a regenerated driver and the exact Buf call.
/** @param {string} path @param {string} source */
export function descriptorCommand(path, source) {
  if (path === "scripts/generate-release-manifest.mjs") {
    return digest(source) === "731d5059661020f75c96b796dbd08e14af47cb171faf15dfe351db5fd95bd48f";
  }
  if (path === "scripts/generate-oidf-json-profile.mjs") {
    return digest(source) === "6a39d2775ada2f188ee80ef7dbb9bb7972c7d3b5013b6e92bd258da4b701e8bd";
  }
  return path === "scripts/generate-consent-views.mjs" && [
    "3ee6df2aaa682ce7151a7f9435376eb39a6ff4156cbf83fe5fed91876c69ffd8",
    "3ae76b3c8806a429875219138fe82c5b4e74ce9c3eb310d0a081a65212fd9551",
  ].includes(digest(source));
}

/** @param {Tool} tool @param {string} path @param {Call} call */
function descriptorInput(tool, path, call) {
  const { ts } = tool;
  const arg = call.arguments[0];
  if (!descriptorCommand(path, tool.file.text) || !arg || !ts.isIdentifier(arg) || call.arguments.length !== 1) return false;
  const result = boundConstant(tool, arg)?.initializer;
  if (!result || !ts.isCallExpression(result) || !importedFunction(tool, result.expression, "node:child_process", "execFileSync")) return false;
  if (result.arguments[0]?.getText() !== '"buf"' || !result.arguments[1]?.getText().includes('"--as-file-descriptor-set"')) return false;
  if (ts.isVariableDeclaration(call.parent)) return projectionUses(tool, call);
  return ts.isCallExpression(call.parent) && call.parent.arguments[0] === call &&
    ["manifestWriter", "renderConsent"].includes(call.parent.expression.getText());
}

// A shared descriptor must be confined to the three projection builders.
// Reject aliases, additional observers and even a repeated builder call.
/** @param {Tool} tool @param {Call} call */
function projectionUses(tool, call) {
  const { ts } = tool;
  const decl = call.parent;
  if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) || decl.initializer !== call ||
      boundConstant(tool, decl.name) !== decl) return false;
  const expected = new Set(["domainEnums", "domainRecords", "renderConsent"]);
  for (const ref of tool.references(decl.name) ?? []) {
    if (ref === decl.name) continue;
    const use = ref.parent;
    if (!ts.isCallExpression(use) || use.arguments.length !== 1 || use.arguments[0] !== ref ||
        !ts.isIdentifier(use.expression) || !expected.delete(use.expression.text)) return false;
  }
  return !expected.size;
}

// Only the reviewed shell pipeline supplies the descriptor on stdin. The
// writer quotes restricted Rust source literals, never application objects.
/** @param {Tool} tool @param {Call} call @param {Sources} sources */
function profileDescriptor(tool, call, sources) {
  const launcher = "scripts/generate-oidf-wallet-descriptor.sh";
  return sources.generatorInputs?.has(launcher) && sources.trackedFiles.has(launcher) &&
    digest(sources.readText(launcher)) === "0aa0175434bf0c065385a19d6ac5375eae6dacba7d1e14b42f46f41ba4c61a0e" &&
    descriptorCommand("scripts/generate-oidf-json-profile.mjs", tool.file.text) &&
    ['JSON.parse(readFileSync(0, "utf8"))', "JSON.stringify(value)"].includes(call.getText());
}

/** @param {Tool} tool @param {string} path @param {Call} call @param {boolean} parse @param {Sources} sources */
function generatorCall(tool, path, call, parse, sources) {
  if (path === "scripts/generate-oidf-json-profile.mjs") return profileDescriptor(tool, call, sources);
  return parse ? pluginInput(tool, call) || descriptorInput(tool, path, call) :
    pluginResponse(tool, call) || sourceLiteral(tool, call);
}

/** @param {{generatorInputs?: ReadonlySet<string>, commands: ReadonlySet<string>}} sources
 * @param {string} path @param {string} source @param {() => boolean} invokesRunner */
export function managedCommand(sources, path, source, invokesRunner) {
  if (sources.generatorInputs?.has(path) && descriptorCommand(path, source)) return true;
  return path === "scripts/check_release_readiness.mjs" &&
    sources.commands.has(".release-readiness/scripts/run-consumer-check.mjs") && invokesRunner();
}
