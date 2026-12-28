// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { MAX_DEPTH, MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";
import { PolicyError, POLICY_ERROR_CODES } from "./diagnostics.mjs";
import { rustItems, rustTokenGroups, rustTokens } from "./rust-native-declarations.mjs";
import { createHash } from "node:crypto";
import { importedFunction, parseTool } from "./typescript-compiler.mjs";

/** @typedef {NonNullable<ReturnType<typeof parseTool>>} Tool
 * @typedef {import("typescript-compiler-api").Expression} Expr
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, generatorInputs?: ReadonlySet<string>,
 *   generated: ReadonlySet<string>, readText: (file:string) => string}>} Sources
 * @typedef {Readonly<{roles: ReadonlyMap<string,string>, edges: ReadonlyMap<string,ReadonlySet<string>>}>} Graph
 * @typedef {ReadonlyMap<string,Expr>} Fields
 * @typedef {Map<string,Map<string,string>>} Declarations
 * @typedef {{targets:Set<string>, schemas:Map<string,Declarations>, remaining:number}} Review
 */

const enumDriver = "scripts/generate-domain-enums.mjs";
const recordDriver = "scripts/generate-domain-records.mjs";
const entry = "scripts/generate-consent-views.mjs";

// These tables are compiler inputs. They must have exactly one private
// consumer, and that consumer must use the binding only as projection data.
// A second reference (even in a re-export) changes the role of the import.
/** @param {Tool} tool @param {string} stem @param {boolean} records */
function consumes(tool, stem, records) {
  const { ts, file, references } = tool;
  const specifier = "./native/" + stem + ".mjs";
  const imports = file.statements.filter(node => ts.isImportDeclaration(node) &&
    ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === specifier);
  const statement = imports[0];
  if (imports.length !== 1 || !statement || !ts.isImportDeclaration(statement) ||
      statement.importClause?.namedBindings || statement.attributes) return false;
  const name = statement.importClause?.name;
  if (!name) return false;
  const uses = references(name);
  if (uses?.length !== 2 || uses[0] !== name) return false;
  const use = uses[1];
  if (!use) return false;
  return inputPosition(tool, use, stem, records);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").Identifier} use
 * @param {string} stem @param {boolean} records */
function inputPosition(tool, use, stem, records) {
  const { ts, file } = tool;
  const row = use.parent;
  const table = row.parent;
  if (!ts.isArrayLiteralExpression(table)) return false;
  const owner = table.parent;
  if (records) {
    return ts.isSpreadElement(row) && ts.isForOfStatement(owner) && owner.expression === table &&
      ts.isBlock(owner.parent) && ts.isFunctionDeclaration(owner.parent.parent) &&
      owner.parent.parent.name?.text === "domainRecords" && owner.parent.parent.parent === file;
  }
  if (!ts.isArrayLiteralExpression(row)) return false;
  const key = row.elements[0];
  return key && ts.isStringLiteral(key) && key.text === stem && row.elements.length === 2 &&
    row.elements[1] === use && ts.isNewExpression(owner) && privateGroups(tool, owner);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").NewExpression} owner */
function privateGroups({ ts, file, checker }, owner) {
  if (!ts.isIdentifier(owner.expression) || owner.expression.text !== "Map" ||
      checker.getSymbolAtLocation(owner.expression) || owner.arguments?.length !== 1) return false;
  const decl = owner.parent;
  if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) || decl.name.text !== "groups") return false;
  const list = decl.parent;
  if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const) || list.declarations.length !== 1) return false;
  const statement = list.parent;
  return ts.isVariableStatement(statement) && !statement.modifiers?.length && statement.parent === file;
}

/** @param {Tool} tool @param {Expr} value */
function assignments({ ts }, value) {
  if (!ts.isObjectLiteralExpression(value)) return;
  /** @type {Map<string, Expr>} */
  const fields = new Map();
  for (const p of value.properties) {
    if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name) || p.name.text === "__proto__" ||
        fields.has(p.name.text)) return;
    fields.set(p.name.text, p.initializer);
  }
  return fields;
}

/** @param {Tool} tool @param {Expr} expr */
function errorDetails(tool, expr) {
  const fields = assignments(tool, expr);
  const keys = ["doc", "derive", "display", "field", "result", "resultDoc", "constructorDoc"];
  return fields && keys.slice(0, 4).every(k => fields.has(k)) &&
    fields.has("result") === fields.has("resultDoc") &&
    [...fields].every(([k, v]) => keys.includes(k) && tool.ts.isStringLiteral(v));
}

/** @param {Tool} tool @param {Fields} fields @param {boolean} records */
function dataOnly(tool, fields, records) {
  const { ts } = tool;
  const keys = ["name", "nativeName", "target", "doc", "derive"];
  if (records) keys.push("schema", "scalar", "member", "visibility");
  for (const [key, expr] of fields) {
    if (keys.includes(key) && ts.isStringLiteral(expr)) continue;
    if (key === (records ? "fields" : "variants") && ts.isArrayLiteralExpression(expr)) continue;
    if (!records && key === "error" && errorDetails(tool, expr)) continue;
    if (!records && ["open", "arbitrary"].includes(key) &&
        [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(expr.kind)) continue;
    return false;
  }
  return true;
}

// Look up the declaration at file scope. Names in comments, string
// literals, nested modules and macro arguments do not establish ownership.
/** @param {string} source @param {string} name @param {boolean} record */
function generatedType(source, name, record) {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return false;
  const tokens = rustTokens(source);
  const groups = rustTokenGroups(tokens);
  if (!groups) return false;
  let count = 0;
  for (const { item } of rustItems(tokens, groups, 0, tokens.length)) {
    if (tokens[item]?.value !== "pub") continue;
    let start = item + 1;
    if (tokens[start]?.value === "(") {
      if (!["crate", "super"].includes(tokens[start + 1]?.value ?? "") || groups.get(start) !== start + 2) continue;
      start += 3;
    }
    if (tokens[start]?.value === (record ? "struct" : "enum") && tokens[start + 1]?.value === name) count++;
  }
  return count === 1;
}

/** @param {string} source @param {boolean} record */
function schemaDeclarations(source, record) {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return;
  let valid = true;
  const tokens = tokenize(source, "proto", () => { valid = false; });
  if (!valid) return;
  const groups = rustTokenGroups(tokens);
  if (!groups) return;
  // Ignore bracketed field options. An option's numeric assignment is
  // never the enclosing field's number.
  const options = new Map();
  for (const [start, end] of groups) {
    if (tokens[start]?.value === "[") options.set(end, start);
  }
  /** @type {Declarations} */
  const declarations = new Map();
  for (const { item, body, end } of rustItems(tokens, groups, 0, tokens.length)) {
    if (tokens[item]?.value !== (record ? "message" : "enum")) continue;
    const name = tokens[item + 1]?.value;
    if (!name || declarations.has(name) || body !== item + 2 || tokens[body]?.value !== "{") return;
    const members = directMembers(tokens, groups, options, body, end, record);
    if (!members) return;
    declarations.set(name, members);
  }
  return declarations;
}

/** @param {import("./protobuf-lex.mjs").Tokens} tokens
 * @param {Map<number,number>} groups @param {Map<number,number>} options
 * @param {number} body @param {number} end @param {boolean} record */
function directMembers(tokens, groups, options, body, end, record) {
  const members = new Map(), numbers = new Set();
  for (const row of rustItems(tokens, groups, body + 1, end - 1)) {
    if (tokens[row.body]?.value !== ";" || ["reserved", "option"].includes(tokens[row.item]?.value ?? "")) continue;
    const stop = options.get(row.body - 1) ?? row.body;
    const field = tokens[stop - 3]?.value, number = tokens[stop - 1]?.value;
    if (!field || !number || !/^\d+$/u.test(number) || tokens[stop - 2]?.value !== "=" ||
        (record ? stop - row.item < 4 : stop - row.item !== 3) || members.has(field) || numbers.has(number)) return;
    numbers.add(number);
    members.set(field, number);
  }
  return members;
}

/** @param {Tool["ts"]} ts @param {Expr} row @param {boolean} records
 * @returns {row is import("typescript-compiler-api").ArrayLiteralExpression} */
function literalRow(ts, row, records) {
  return ts.isArrayLiteralExpression(row) && row.elements.length >= (records ? 4 : 2) &&
    row.elements.length <= (records ? 7 : 5) && row.elements.slice(2).every(value =>
      ts.isStringLiteral(value) || value.kind === ts.SyntaxKind.NullKeyword);
}

/** @param {Tool["ts"]} ts @param {Fields} fields @param {Map<string,string>} members */
function singleField(ts, fields, members) {
  const member = fields.get("member");
  return !fields.has("fields") && member && ts.isStringLiteral(member) && fields.has("scalar") &&
    members.size === 1 && members.get(member.text) === "1";
}

// The registered generator validates refinements, types and presence.
// Independently bind the selectors to the original schema, including the
// numbers. A local-only member has no field number and no wire type.
/** @param {Tool} tool @param {Fields} fields @param {Map<string,string>} members
 * @param {string} name @param {boolean} records */
function selectors({ ts }, fields, members, name, records) {
  const rows = fields.get(records ? "fields" : "variants");
  if (records && (fields.has("member") || fields.has("scalar"))) {
    return singleField(ts, fields, members);
  }
  if (!rows || !ts.isArrayLiteralExpression(rows)) return false;
  const prefix = records ? "" : name.replace(/[A-Z]/gu, letter => "_" + letter).slice(1).toUpperCase() + "_";
  const seen = new Set();
  let bound = false;
  for (const row of rows.elements) {
    if (!literalRow(ts, row, records)) return false;
    const [number, key, type] = row.elements;
    if (!key || !ts.isStringLiteral(key) || !number || seen.has(key.text)) return false;
    seen.add(key.text);
    if (records && number.kind === ts.SyntaxKind.NullKeyword) {
      if (type?.kind !== ts.SyntaxKind.NullKeyword || members.has(key.text)) return false;
    } else {
      if (!ts.isNumericLiteral(number) || members.get(prefix + key.text) !== number.getText()) return false;
      bound = true;
    }
  }
  return bound;
}

/** @param {Sources} sources @param {Tool} tool @param {Expr} row @param {string} stem
 * @param {boolean} records @param {Review} review */
function projection(sources, tool, row, stem, records, review) {
  const fields = assignments(tool, row);
  if (!fields || !dataOnly(tool, fields, records)) return false;
  /** @param {string} key */
  const text = key => {
    const expr = fields.get(key);
    return expr && tool.ts.isStringLiteral(expr) ? expr.text : "";
  };
  const name = text("name"), target = text("target");
  const schema = records ? text("schema") : stem;
  if (!/^[a-z_]+$/u.test(schema) || !/^[A-Z]\w*$/u.test(name) || review.targets.has(target) ||
      !/^crates\/[a-z0-9-]+\/src\/(?:[a-z0-9_]+\/)*define_[a-z0-9_]+\.rs$/u.test(target)) return false;
  const proto = "crates/proto/proto/reallyme/wallet/v1/" + schema + ".proto";
  if (!sources.generatorInputs?.has(proto) || !sources.trackedFiles.has(proto) ||
      !sources.generated.has(target) || !sources.trackedFiles.has(target)) return false;
  review.targets.add(target);
  let declarations = review.schemas.get(proto);
  if (!declarations) {
    const source = sources.readText(proto);
    review.remaining -= Buffer.byteLength(source);
    if (review.remaining < 0) return false;
    declarations = schemaDeclarations(source, records);
    if (!declarations) return false;
    review.schemas.set(proto, declarations);
  }
  const output = sources.readText(target);
  review.remaining -= Buffer.byteLength(output);
  if (review.remaining < 0) return false;
  const members = declarations.get(name);
  return members && selectors(tool, fields, members, name, records) &&
    generatedType(output, fields.has("nativeName") ? text("nativeName") : name, records);
}

/** @param {string} source */
function parse(source) {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return;
  try {
    return parseTool(source, MAX_DEPTH);
  } catch (error) {
    if (!(error instanceof PolicyError) || error.code !== POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY) throw error;
  }
}

/** @param {Sources} sources @param {Graph} graph @param {string} path */
export function generatorDataExport(sources, graph, path) {
  const stem = /^scripts\/native\/([a-z_]+)\.mjs$/u.exec(path)?.[1];
  if (!stem || !sources.generatorInputs?.has(path)) return;
  const parents = [...graph.edges].filter(([, children]) => children.has(path));
  const parent = parents[0]?.[0];
  if (!parent || parents.length !== 1 || ![recordDriver, enumDriver].includes(parent) ||
      !graph.edges.get(entry)?.has(parent) || ![entry, parent, path].every(file =>
        graph.roles.has(file) && sources.generatorInputs?.has(file) && sources.trackedFiles.has(file) &&
        !sources.generated.has(file))) return;
  const records = parent === recordDriver;
  const driver = parse(sources.readText(parent));
  if (!driver || !consumes(driver, stem, records)) return;
  const tool = parse(sources.readText(path));
  const statement = tool?.file.statements[0];
  if (!tool || !statement || tool.file.statements.length !== 1 ||
      !tool.ts.isExportAssignment(statement) || statement.isExportEquals ||
      !tool.ts.isArrayLiteralExpression(statement.expression) || !statement.expression.elements.length) return;
  // A compact input can reference many large artifacts. Bound the total
  // source inspected for one export, parsing each schema only once.
  const review = { targets: new Set(), schemas: new Map(), remaining: MAX_SOURCE_BYTES };
  for (const row of statement.expression.elements) {
    if (!projection(sources, tool, row, stem, records, review)) return;
  }
  // Prove only the export keyword. No other tokens inherit this role.
  return new Set([statement.getStart()]);
}

// This is a second, narrower proof after the complete generator plan and
// installed caller graph checks. Bind each sink to bytes regenerated from
// the reviewed tools, never to a filename or a generator comment alone.
/** @param {Sources} sources @param {string[]} inputs @param {string[]} outputs @param {string} expected */
function reproduced(sources, inputs, outputs, expected) {
  if (inputs.some(path => !sources.generatorInputs?.has(path))) return false;
  const digest = createHash("sha256");
  for (const path of [...inputs, ...outputs].sort()) {
    if (!sources.trackedFiles.has(path)) return false;
    digest.update(path).update("\0").update(createHash("sha256").update(sources.readText(path)).digest());
  }
  return digest.digest("hex") === expected;
}

/** @param {Tool} tool */
function descriptorCall(tool) {
  const { ts, file, names, checker } = tool;
  const ids = names.filter(id => id.text === "JSON");
  const json = ids[0];
  if (!json || ids.length !== 1 || checker.getSymbolAtLocation(json)) return;
  const method = json.parent;
  if (!ts.isPropertyAccessExpression(method) || !ts.isCallExpression(method.parent)) return;
  const call = method.parent;
  const input = call.arguments[0];
  if (call.getText(file) !== 'JSON.parse(readFileSync(0, "utf8"))' || !input ||
      !ts.isCallExpression(input) || !importedFunction(tool, input.expression, "node:fs", "readFileSync")) return;
  return call;
}

// Only the top-level descriptor sink of the checked shell pipeline qualifies.
// A decoder of user input elsewhere, even in the same script, stays visible.
/** @param {string} source @param {"did"|"native"} target */
export function sdkDescriptorOffset(source, target) {
  const tool = parseTool(source, MAX_DEPTH);
  if (!tool || tool.dynamicImports.length) return;
  const call = descriptorCall(tool);
  if (!call) return;
  const { ts, file } = tool;
  if (target === "did") {
    const member = call.parent;
    if (!ts.isPropertyAccessExpression(member) || member.name.text !== "file" ||
        !ts.isForOfStatement(member.parent) || member.parent.expression !== member ||
        member.parent.parent !== file) return;
  } else {
    const decl = call.parent;
    if (!ts.isVariableDeclaration(decl) || decl.name.getText(file) !== "{ file: files }" ||
        decl.parent.parent.parent !== file) return;
  }
  return call.getStart(file);
}

// The text "[32]byte" begins like a JSON array but is the Go type of
// AttemptID. Require the exact mapping, its unaliased compiler call and
// the actual six Wallet outputs, including the fixed-width Go members.
/** @param {Tool} tool */
function attemptType({ ts, file, strings }) {
  const literals = strings.filter(item => item.text === "[32]byte");
  const key = literals[0];
  if (literals.length !== 1 || !key || !ts.isPropertyAssignment(key.parent) ||
      key.parent.name.getText(file) !== "go") return;
  const record = key.parent.parent;
  if (!ts.isObjectLiteralExpression(record) || !ts.isArrayLiteralExpression(record.parent)) return;
  const [wire, types] = record.parent.elements;
  if (types !== record || !wire || !ts.isStringLiteral(wire) || wire.text !== "TYPE_BYTES") return;
  return key.getStart(file);
}

/** @param {Sources} sources @param {Tool|undefined} wallet */
export function sdkGenerationData(sources, wallet) {
  const dir = "scripts/generation/generate-";
  const paths = [...sources.generated];
  const native = paths.filter(p => p.endsWith("_projection.rs") || p === "bindings/ffi/src/status.rs");
  const models = paths.filter(p => /(?:walletviews|wallet_views)\./iu.test(p));
  /** @type {Map<string, number>} */
  const result = new Map();
  const did = dir + "did-views.mjs";
  const rust = dir + "native-views.mjs";
  const driver = dir + "identity-platform-protos.sh";
  const nativeInputs = [
    driver, did, rust, dir + "key-views.mjs", dir + "status-choices.mjs",
    dir + "abi-status.mjs", dir + "eudi-requirements.mjs",
    "scripts/generation/verify-request-member.mjs",
  ];
  if (reproduced(sources, nativeInputs, native,
    "4f2d266fd571f5e16a315cf0455a2133bc94d38c3d0c0dd77ec4b71517c23a29")) {
    const first = sdkDescriptorOffset(sources.readText(did), "did");
    const second = sdkDescriptorOffset(sources.readText(rust), "native");
    if (first !== undefined) result.set(did, first);
    if (second !== undefined) result.set(rust, second);
  }
  const view = dir + "wallet-views.mjs";
  const inputs = [dir + "wallet-native-sdk-protos.sh", dir + "sdk-views.mjs", view];
  if (wallet && reproduced(sources, inputs, models,
    "d72976db929af1e46f297db6ebd9a57e03909493e0a0025389206f225cc95b52") &&
    wallet.file.text === sources.readText(view)) {
    const offset = attemptType(wallet);
    if (offset !== undefined) result.set(view, offset);
  }
  return result;
}
