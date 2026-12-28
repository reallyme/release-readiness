// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { installedPackage } from "./sdk-test-programs.mjs";
import { MAX_DEPTH } from "./protobuf-lex.mjs";
import { parseTool, importedFunction } from "./typescript-compiler.mjs";

/** @typedef {Parameters<typeof installedPackage>[0] & {commands?:ReadonlySet<string>}} Sources
 * @typedef {NonNullable<ReturnType<typeof parseTool>>} Tool
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 * @typedef {import("typescript-compiler-api").Node} Node
 */

const root = "scripts/release-readiness/";
const vectorCheck = root + "validate_didme_vectors.mjs";
const manifestCheck = root + "verify_swift_release_artifact.mjs";
const publisher = root + "publish_crates_in_order.mjs";
const registry = root + "verify_contract_sources.mjs";
const runner = root + "check.mjs";
const sizes = new Map([[vectorCheck, 21], [runner, 8], [registry, 3], [manifestCheck, 1], [publisher, 3]]);

// Keep the exact commands, assertions, fixed inputs and CLI entry points
// separate from the general package graph. Changing either requires review.
const evidence = [
  ".github/workflows/rust-ci.yml", ".github/workflows/taxonomy.yml",
  ".github/workflows/crates-release.yml", ".github/workflows/crates-package-preflight.yml",
  ".github/workflows/swift-package-preflight.yml", ".github/workflows/swift-package-release.yml",
  "scripts/check_release_readiness.mjs", "contracts/coverage/taxonomy.lock.json",
  ...[...sizes.keys()], ...[manifestCheck, publisher, registry].map(p => p.replace(".mjs", ".test.mjs")),
  ...["schemas", "taxonomy", "fixtures", "hosted-api"].map(s => "contracts/sources/" + s + ".lock"),
  ...["p256", "ed25519", "secp256k1", "x25519", "mldsa87", "mlkem768", "mlkem1024", "didme-genesis",
    "messaging-service", "manifest"].map(s => "vectors/" + s + ".json"),
].sort();

/** @param {Sources} sources */
function reviewed(sources) {
  const { trackedFiles, readText } = sources;
  const digest = createHash("sha256");
  for (const file of evidence) {
    if (!trackedFiles.has(file)) return false;
    digest.update(file).update("\0").update(createHash("sha256").update(readText(file)).digest());
  }
  if (digest.digest("hex") !== "cacb4c039ba2639886ce02cbe8e20c26d7788f6d82111b381428c382afa12a3b") return false;
  // A newer package review must not silently authorize a new importer.
  const callers = createHash("sha256");
  for (const file of [...trackedFiles].sort()) {
    if (/(?:\.(?:[cm]?[jt]sx?|vue|astro|svelte)|(?:^|\/)(?:package|tsconfig[^\/]*)\.json)$/iu.test(file)) {
      callers.update(file).update("\0").update(createHash("sha256").update(readText(file)).digest());
    }
  }
  if (callers.digest("hex") !== "c3c58987032b92c0e9ad349b77b6349da154a3595dbd2b5add9ea504d93732e3") return false;
  const { commands } = sources;
  return commands?.has(vectorCheck) && commands.has(publisher) && installedPackage(sources);
}

/** @param {Tool} tool @param {Node} expression @param {number} argument */
function assertion({ ts, references }, expression, argument) {
  const call = expression.parent;
  if (!ts.isCallExpression(call) || call.arguments[argument] !== expression ||
      !ts.isIdentifier(call.expression) || call.expression.text !== "check" ||
      !ts.isExpressionStatement(call.parent)) return false;
  const refs = references(call.expression);
  if (!refs) return false;
  const declarations = refs.filter(ref => ts.isFunctionDeclaration(ref.parent) && ref.parent.name === ref);
  return declarations.length === 1 && refs.every(ref => ref === declarations[0]
    ? ts.isSourceFile(ref.parent.parent) : ts.isCallExpression(ref.parent) && ref.parent.expression === ref);
}

/** @param {Tool} tool @param {Node} expression */
function equality(tool, expression) {
  const { ts } = tool;
  const eq = expression.parent;
  if (!ts.isBinaryExpression(eq) || eq.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return false;
  const next = eq.parent;
  if (ts.isBinaryExpression(next) && next.left === eq &&
      next.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return assertion(tool, next, 1);
  return assertion(tool, eq, 1);
}

// Only the boolean comparison reaches the assertion. The one detail string
// lists field names. Neither the vector parser nor the proof decoder qualifies.
/** @param {Tool} tool @param {Call} call */
export function assertionOperand(tool, call) {
  const { ts } = tool;
  const target = call.expression;
  if (!ts.isPropertyAccessExpression(target) || !ts.isIdentifier(target.expression) ||
      target.expression.text !== "JSON" || tool.references(target.expression) ||
      target.name.text !== "stringify" || call.arguments.length !== 1 ||
      target.questionDotToken || call.questionDotToken) return false;
  if (equality(tool, call)) return true;
  if (call.arguments[0]?.getText() === "Object.keys(proof)" && assertion(tool, call, 2)) return true;
  if (!ts.isArrowFunction(call.parent) || call.parent.body !== call) return false;
  const declaration = call.parent.parent;
  if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name) ||
      declaration.name.text !== "attNorm" || !ts.isVariableDeclarationList(declaration.parent) ||
      !(declaration.parent.flags & ts.NodeFlags.Const)) return false;
  const uses = tool.references(declaration.name)?.filter(id => id !== declaration.name);
  return uses?.length === 2 && uses.every(id => ts.isCallExpression(id.parent) &&
    id.parent.expression === id && equality(tool, id.parent));
}

/** @param {Tool} tool @param {Node} property */
function cargoOutput(tool, property) {
  const { ts, references } = tool;
  if (!ts.isPropertyAccessExpression(property) || !ts.isIdentifier(property.expression) ||
      property.name.text !== "stdout" || property.expression.text !== "metadataCheck") return false;
  const refs = references(property.expression);
  const def = refs?.find(id => ts.isVariableDeclaration(id.parent) && id.parent.name === id)?.parent;
  if (!def || !ts.isVariableDeclaration(def) || !def.initializer || !ts.isCallExpression(def.initializer)) return false;
  const invocation = def.initializer;
  const [command, flags] = invocation.arguments;
  return importedFunction(tool, invocation.expression, "node:child_process", "spawnSync") &&
    command?.getText() === '"cargo"' && flags &&
    ['["metadata", "--locked", "--format-version", "1"]',
      '["metadata", "--locked", "--no-deps", "--format-version", "1"]'].includes(flags.getText());
}

/** @param {Tool} tool @param {string} path @param {Call} call */
function privateRead(tool, path, call) {
  const arg = call.arguments[0];
  if (!arg) return false;
  const text = arg.getText();
  if (path === runner) {
    if (cargoOutput(tool, arg)) return true;
    return /^await readFile\(join\(ROOT, "contracts\/sources\/(?:schemas|taxonomy|fixtures|hosted-api)\.lock"\), "utf8"\)$/u.test(text);
  }
  if (path === registry) {
    return text === 'readFileSync(join(root, "contracts/coverage/taxonomy.lock.json"), "utf8")' ||
      text === 'readFileSync(join(root, "contracts/sources", name + ".lock"), "utf8")' ||
      text.replace(/\s+/gu, " ") === 'command(root, "cargo", ["metadata", "--locked", "--all-features", "--format-version", "1"], 128 * 1024 * 1024)';
  }
  // Both call sites of the private helper consume Cargo metadata stdout.
  if (path !== publisher || text !== "encoded") return false;
  const { ts } = tool;
  const name = tool.names.find(id => id.text === "parseMetadata" && ts.isVariableDeclaration(id.parent));
  const callers = name && tool.references(name)?.filter(id => id !== name);
  return callers?.length === 2 && callers.every(id => ts.isCallExpression(id.parent) &&
    id.parent.expression === id && id.parent.arguments.length === 1 &&
    /^(?:result|metadata)\.stdout$/u.test(id.parent.arguments[0]?.getText() ?? ""));
}

/** @param {Tool} tool @param {string} path */
function assertionLiterals(tool, path) {
  const { ts } = tool;
  /** @type {Set<number>} */
  const sites = new Set();
  if (path === vectorCheck) {
    for (const str of tool.strings) {
      // The assertion label and the expected list of keys are literals,
      // not inputs to the adjacent protected-header decoder.
      if (str.text === 'proof: protected header exactly {"alg":"ES256"}' && assertion(tool, str, 0)) sites.add(str.getStart());
      if (str.text === '["alg"]' && equality(tool, str)) sites.add(str.getStart());
    }
  }
  if (path === manifestCheck) {
    for (const str of tool.strings) {
      if (str.text === "[0-9a-f]{64}" && ts.isCallExpression(str.parent) && str.parent.arguments[1] === str &&
          str.parent.expression.getText() === "exactAssignment") sites.add(str.getStart());
    }
  }
  return sites;
}

/** @param {Sources} sources @param {string} path */
export function releaseObservations(sources, path) {
  if (path === licensingCheck) return licensingAssertions(sources);
  if (!sizes.has(path) || !reviewed(sources)) return;
  const tool = parseTool(sources.readText(path), MAX_DEPTH);
  if (!tool) return;
  const { ts } = tool;
  const sites = path === publisher ? workspaceQuotes(tool) : assertionLiterals(tool, path);
  if (!sites) return;
  for (const id of tool.names) {
    if (id.text !== "JSON" || tool.references(id) || !ts.isPropertyAccessExpression(id.parent)) continue;
    const call = id.parent.parent;
    if (!ts.isCallExpression(call) || call.expression !== id.parent || call.arguments.length !== 1) continue;
    if (path === vectorCheck ? id.parent.name.text === "stringify" && assertionOperand(tool, call) :
        id.parent.name.text === "parse" && privateRead(tool, path, call)) sites.add(id.getStart());
  }
  return sites.size === sizes.get(path) ? sites : undefined;
}

// The release runner starts the private licensing command as a child. It
// reads only pinned local package policy and locked Cargo metadata. Keep
// this closure separate from the release checks that do not consume it.
export const licensingCheck = "scripts/check_licensing_boundaries.mjs";
const licenseInputs = [
  licensingCheck, "scripts/licensing/source_headers.mjs", "licensing/components.json",
  "conformance/eudi-rust-test-selection.json", "conformance/identity-conformance-releases.json",
  "contracts/coverage/taxonomy.lock.json", "packages/go/protobuf-sources.lock.json",
  "packages/ts/package.json", "packages/ts/package-lock.json", "packages/ts-runtime/package.json",
  "examples/quickstart/typescript/package.json", "Cargo.lock",
];

/** @param {Sources} sources */
function licensingAssertions(sources) {
  if (!reviewed(sources)) return;
  const digest = createHash("sha256");
  for (const file of licenseInputs) {
    if (!sources.trackedFiles.has(file)) return;
    digest.update(file).update("\0").update(createHash("sha256").update(sources.readText(file)).digest());
  }
  if (digest.digest("hex") !== "b333d35436952efdf5a8b79cbb58a1a034dd675ba52e216f3ad2a60edcc6506a") return;
  const tool = parseTool(sources.readText(licensingCheck), MAX_DEPTH);
  return tool && licensingSites(tool);
}

const manifestReads = new Map([
  ["matrix", 'readFileSync(matrixPath, "utf8")'],
  ["record", 'readFileSync(resolve(root, path), "utf8")'],
  ["metadata", "metadataResult.stdout"],
  ["tsManifest", 'readFileSync(resolve(root, "packages/ts/package.json"), "utf8")'],
  ["npmLock", 'readFileSync(resolve(root, "packages/ts/package-lock.json"), "utf8")'],
  ["tsRuntimeManifest", 'readFileSync(resolve(root, "packages/ts-runtime/package.json"), "utf8")'],
  ["serializedTsManifest", "tsManifest"],
]);

/** @param {Tool} tool @param {Call} call */
function localManifest(tool, call) {
  const { ts } = tool;
  const decl = call.parent;
  if (!ts.isVariableDeclaration(decl) || decl.initializer !== call || !ts.isIdentifier(decl.name) ||
      !ts.isVariableDeclarationList(decl.parent) || !(decl.parent.flags & ts.NodeFlags.Const) ||
      !ts.isPropertyAccessExpression(call.expression) || !ts.isIdentifier(call.expression.expression) ||
      call.expression.expression.text !== "JSON" || tool.references(call.expression.expression) ||
      call.questionDotToken || call.expression.questionDotToken || call.arguments.length !== 1) return false;
  const key = decl.name.text;
  const method = key === "serializedTsManifest" ? "stringify" : "parse";
  return call.expression.name.text === method && call.arguments[0]?.getText() === manifestReads.get(key);
}

/** @param {Tool} tool */
export function licensingSites(tool) {
  const { ts } = tool;
  /** @type {Set<number>} */
  const sites = new Set();
  /** @type {Set<string>} */
  const seen = new Set();
  for (const name of tool.names) {
    const call = name.parent;
    if (ts.isVariableDeclaration(call) && call.name === name && call.initializer &&
        ts.isCallExpression(call.initializer) && localManifest(tool, call.initializer)) {
      seen.add(name.text);
      sites.add(call.initializer.getStart());
    }
    if (name.text !== "requireMetadata" || !ts.isCallExpression(call) || call.expression !== name ||
        call.arguments.length !== 2 || call.arguments[0]?.getText() !== '"examples/quickstart/typescript/package.json"') continue;
    const terms = call.arguments[1];
    if (!terms || !ts.isArrayLiteralExpression(terms) || terms.elements.length !== 1) continue;
    const label = terms.elements[0];
    if (label?.getText() === '`"license": "SEE LICENSE IN ../../../${sdkLicenseFile}"`') sites.add(label.getStart());
  }
  return seen.size === manifestReads.size && sites.size === seen.size + 1 ? sites : undefined;
}

// The archive checker places one directory in both the temporary Cargo
// workspace and its sibling patch. Only quote the reviewed directory when
// both TOML positions are present and the binding has no other readers.
/** @param {Tool} tool */
export function workspaceQuotes(tool) {
  const { ts } = tool;
  const declarations = tool.names.filter(id => id.text === "directory" &&
    ts.isVariableDeclaration(id.parent) && id.parent.name === id &&
    id.parent.parent.getText() === 'const directory = `${entry.name}-${entry.version}`');
  if (declarations.length !== 1) return;
  const targets = new Set([
    'memberLines.push(`  ${JSON.stringify(directory)},`)',
    'patchLines.push(`${entry.name} = { path = ${JSON.stringify(directory)} }`)',
  ]);
  /** @type {Set<number>} */
  const sites = new Set();
  for (const name of tool.names) {
    if (name.text !== "JSON" || tool.references(name) || !ts.isPropertyAccessExpression(name.parent)) continue;
    const call = name.parent.parent;
    if (!ts.isCallExpression(call) || call.getText() !== "JSON.stringify(directory)") continue;
    const span = call.parent;
    if (!ts.isTemplateSpan(span) || !ts.isTemplateExpression(span.parent)) continue;
    const push = span.parent.parent;
    if (!ts.isCallExpression(push) || !ts.isExpressionStatement(push.parent) || !targets.delete(push.getText())) continue;
    const directory = call.arguments[0];
    if (!directory || !ts.isIdentifier(directory)) return;
    const uses = tool.references(directory);
    if (uses?.length !== 3 || !uses.some(id => id === declarations[0])) return;
    sites.add(name.getStart());
  }
  return targets.size === 0 ? sites : undefined;
}
