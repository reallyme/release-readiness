// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { boundConstant } from "./javascript-fixtures.mjs";
import { methodCall } from "./javascript-source-slots.mjs";
import { nativeInventory } from "./rust-native-evidence.mjs";
import { importedFunction } from "./typescript-compiler.mjs";

/** @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 * @typedef {import("typescript-compiler-api").Identifier} Identifier
 * @typedef {import("typescript-compiler-api").FunctionDeclaration} FunctionNode
 * @typedef {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} Tool
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: (path:string) => string,
 *   generatorInputs?: ReadonlySet<string>, generated?: ReadonlySet<string>}>} Sources
 */

/** @param {Tool} tool @param {Node} n */
function owner({ ts }, n) {
  for (let node = n.parent; node; node = node.parent) {
    if (ts.isFunctionLike(node)) return node;
  }
}

/** @param {Sources} sources @param {string} path */
function generated(sources, path) {
  return sources.generated?.has(path) && sources.trackedFiles.has(path) ? sources.readText(path) : undefined;
}

// A native inventory has a separate producer and verifier. Recognizing its
// JSON framing must not authorize a declaration or supply a compiler proof.
/** @param {Sources} sources @param {string} prefix @param {string} [suffix] */
function inventoryOutputs(sources, prefix, suffix = "") {
  let matches = 0;
  for (const path of sources.generated ?? []) {
    if (!path.endsWith(".native-api.json") || !path.startsWith(prefix) || !path.endsWith(suffix)) continue;
    if (!suffix && prefix !== path) continue;
    const body = generated(sources, path);
    const data = body && nativeInventory(body);
    if (!data || typeof data.schema !== "string" || !sources.generatorInputs?.has(data.schema) ||
        typeof data.root !== "string" || !sources.trackedFiles.has(data.root) ||
        !Array.isArray(data.items) || !data.items.every(item => item && typeof item.source === "string" &&
          sources.trackedFiles.has(item.source) && typeof item.probe === "string" &&
          typeof item.guard === "string" && typeof item.declaration === "string")) return false;
    matches++;
  }
  return matches > 0;
}

/** @param {Tool} tool @param {Node} node @param {Sources} sources */
function outputPath(tool, node, sources) {
  const { ts } = tool;
  const value = boundConstant(tool, node)?.initializer ?? node;
  if (ts.isCallExpression(value) && importedFunction(tool, value.expression, "node:path", "resolve") &&
      value.arguments.length === 2 && value.arguments[0]?.getText() === "root") {
    const path = value.arguments[1];
    if (!path) return false;
    if (ts.isStringLiteral(path)) return inventoryOutputs(sources, path.text);
    const match = path.getText().match(/^"(scripts\/(?:proto-hardening|native)\/)" \+ pkg \+ "((?:-operations)?\.native-api\.json)"$/u);
    return !!match?.[1] && inventoryOutputs(sources, match[1], match[2]);
  }
  if (value.getText() === 'root + "scripts/native/framing-" + schema + ".native-api.json"') {
    return inventoryOutputs(sources, "scripts/native/framing-", ".native-api.json");
  }
  if (!ts.isBinaryExpression(value) || value.left.getText() !== "root" ||
      value.operatorToken.kind !== ts.SyntaxKind.PlusToken || !ts.isStringLiteral(value.right)) return false;
  return inventoryOutputs(sources, value.right.text);
}

/** @param {Tool} tool @param {Call} put @param {Node} payload */
function conversionEntry(tool, put, payload) {
  const { ts } = tool;
  if (ts.isCallExpression(payload) && payload.arguments.length === 1 && payload.arguments[0]?.getText() === "schemaSet") {
    return importedFunction(tool, payload.expression, "./generate-conversions.mjs", "conversionInventory") ||
      importedFunction(tool, payload.expression, "./generate-error-bindings.mjs", "errorInventory");
  }
  const loop = put.parent.parent.parent;
  return payload.getText() === "inventory" && ts.isForOfStatement(loop) &&
    loop.initializer.getText() === "const [schema, inventory]" &&
    ts.isCallExpression(loop.expression) && loop.expression.getText() === "framingInventories(schemaSet)" &&
    importedFunction(tool, loop.expression.expression, "./generate-framing.mjs", "framingInventories");
}

/** @param {Tool} tool @param {Sources} sources @param {Node} schema @param {Node} root @param {Node} items */
function transportRecord({ ts }, sources, schema, root, items) {
  return ts.isStringLiteral(schema) && sources.generatorInputs?.has(schema.text) &&
    ts.isStringLiteral(root) && sources.trackedFiles.has(root.text) &&
    ts.isPropertyAssignment(items) && ts.isArrayLiteralExpression(items.initializer) && items.initializer.elements.length === 1;
}

/** @param {Tool} tool @param {FunctionNode} fn @param {Identifier} receiver @param {Identifier} payload
 * @param {Sources} sources @param {boolean} localMap */
function nativeRecord(tool, fn, receiver, payload, sources, localMap) {
  const { ts } = tool;
  const binding = boundConstant(tool, payload);
  const record = binding?.initializer;
  if (!record || !ts.isObjectLiteralExpression(record) || tool.references(payload)?.length !== 2 ||
      record.properties.map(p => p.name?.getText()).join(",") !== "version,schema,root,items" ||
      record.properties[0]?.getText() !== "version: 1") return false;
  const [, schema, root, items] = record.properties;
  if (!schema || !ts.isPropertyAssignment(schema) || !root || !ts.isPropertyAssignment(root) || !items) return false;
  if (fn.name?.text === "transportParser") {
    return localMap && transportRecord(tool, sources, schema.initializer, root.initializer, items);
  }
  const output = fn.parameters[fn.name?.text === "accessInventory" ? 3 : 2];
  return output?.getText() === "outputs" && tool.checker.getSymbolAtLocation(receiver)?.valueDeclaration === output &&
    schema.initializer.getText() === '"crates/proto/native/" + source' &&
    ['"crates/" + pkg + "/src/lib.rs"', 'packageRoot(pkg) + "/src/lib.rs"'].includes(root.initializer.getText()) &&
    ts.isShorthandPropertyAssignment(items) && !items.objectAssignmentInitializer;
}

/** @param {Tool} tool @param {Call} call @param {Sources} sources */
function mapEntry(tool, call, sources) {
  const { ts } = tool;
  const line = call.parent;
  const put = line.parent;
  if (!ts.isCallExpression(put) || put.arguments.length !== 2 || put.arguments[1] !== line ||
      !put.arguments[0] || !ts.isPropertyAccessExpression(put.expression) ||
      methodCall(ts, put.expression, "set") !== put || !ts.isExpressionStatement(put.parent)) return false;
  const receiver = put.expression.expression;
  const payload = call.arguments[0];
  if (!ts.isIdentifier(receiver) || !payload || !outputPath(tool, put.arguments[0], sources)) return false;
  const map = boundConstant(tool, receiver)?.initializer;
  const localMap = map && ts.isNewExpression(map) && map.getText() === "new Map()" &&
    !tool.checker.getSymbolAtLocation(map.expression);
  if (receiver.text === "inventories" && localMap) return conversionEntry(tool, put, payload);
  return generatedMap(tool, put, sources, receiver, payload, !!localMap);
}

/** @param {Tool} tool @param {Call} put @param {Sources} sources @param {Identifier} receiver
 * @param {Node} payload @param {boolean} localMap */
function generatedMap(tool, put, sources, receiver, payload, localMap) {
  const { ts } = tool;
  const fn = owner(tool, put);
  if (!fn || !ts.isFunctionDeclaration(fn) || !fn.name ||
      !["operationInventories", "accessInventory", "transportParser"].includes(fn.name.text) ||
      receiver.text !== "outputs" || !ts.isIdentifier(payload)) return false;
  return nativeRecord(tool, fn, receiver, payload, sources, localMap);
}

/** @param {Tool} tool @param {Call} call @param {Sources} sources */
function fileEntry(tool, call, sources) {
  const { ts } = tool;
  const decl = call.parent.parent;
  if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) || boundConstant(tool, decl.name) !== decl) return false;
  let written = false;
  const references = tool.references(decl.name);
  const valid = references?.every(ref => {
    if (ref === decl.name) return true;
    const use = ref.parent;
    if (ts.isBinaryExpression(use) && use.right === ref && use.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken &&
        ts.isCallExpression(use.left) && importedFunction(tool, use.left.expression, "node:fs", "readFileSync")) return true;
    if (!ts.isCallExpression(use) || use.arguments[1] !== ref || !use.arguments[0] ||
        !importedFunction(tool, use.expression, "node:fs", "writeFileSync")) return false;
    const path = use.arguments[0];
    written = true;
    if (call.arguments[0]?.getText() === "bindings") return outputPath(tool, path, sources);
    const loop = decl.parent.parent.parent.parent;
    const target = boundConstant(tool, path)?.initializer;
    return call.arguments[0]?.getText() === "inventory" && ts.isForOfStatement(loop) &&
      loop.initializer.getText() === "const [name, inventory]" &&
      loop.expression.getText().replace(/\s+/gu, "") === '[["conversions",bindingsInventory],["documents",documentInventory()],]' &&
      !!target && ts.isCallExpression(target) && importedFunction(tool, target.expression, "node:path", "resolve") &&
      target.getText() === 'resolve(inventoryRoot, name + ".native-api.json")' &&
      ["conversions", "documents"].every(stem => inventoryOutputs(sources, "scripts/proto-hardening/" + stem + ".native-api.json"));
  });
  return valid && written;
}

/** @param {Tool} tool @param {Call} call @param {Sources} sources */
function inventory(tool, call, sources) {
  const { ts } = tool;
  const line = call.parent;
  return call.arguments.length === 3 && call.arguments[1]?.getText() === "null" &&
    call.arguments[2]?.getText() === "2" && ts.isBinaryExpression(line) && line.left === call &&
    line.operatorToken.kind === ts.SyntaxKind.PlusToken && line.right.getText() === '"\\n"' &&
    (mapEntry(tool, call, sources) || fileEntry(tool, call, sources));
}

// Match the static portions of large source literals to an independently
// reproduced output. Never admit an arbitrary expression in an interpolation:
// the lexer attributes the entire template to one offset.
/** @param {Tool} tool @param {Node} node @param {Sources} sources */
function sourceBody(tool, node, sources) {
  const { ts } = tool;
  if ((!ts.isTemplateExpression(node) && !ts.isNoSubstitutionTemplateLiteral(node)) || node.getWidth() < 256) return false;
  const raw = ts.isTaggedTemplateExpression(node.parent);
  if (raw && (node.parent.tag.getText() !== "String.raw" ||
      tool.names.some(id => id.text === "String" && tool.checker.getSymbolAtLocation(id)))) return false;
  const destination = templateDestination(tool, raw ? node.parent : node);
  if (!destination) return false;
  const output = generated(sources, destination);
  return !!output && matchesSource(tool, node, output, raw, destination.endsWith(".rs"));
}

/** @param {Tool} tool @param {Node} site */
function templateDestination(tool, site) {
  const { ts } = tool;
  const use = site.parent;
  if (ts.isVariableDeclaration(use) && ts.isIdentifier(use.name) && use.initializer === site) {
    return templateFile(tool, use.name);
  }
  if (ts.isReturnStatement(use)) {
    const fn = owner(tool, use);
    if (!fn || !ts.isFunctionDeclaration(fn)) return;
    if (fn.name?.text === "suiteProjection") return "scripts/conformance/oidf_suite_json.py";
    if (fn.name?.text === "proofPayload") return "crates/issuer/src/proof/process_native_projection.rs";
  }
  if (!ts.isArrayLiteralExpression(use)) return;
  const call = use.parent;
  if (ts.isCallExpression(call) && call.expression.getText() === "output" &&
      call.arguments[1] === use && call.arguments[0] && ts.isStringLiteral(call.arguments[0])) {
    return "crates/" + call.arguments[0].text;
  }
  if (ts.isPropertyAccessExpression(call) && call.name.text === "join" &&
      methodCall(ts, call, "join")?.parent.getText().startsWith("output = ")) return "conformance/scripts/control_projection.py";
}

/** @param {Tool} tool @param {Identifier} binding */
function templateFile(tool, binding) {
  const { ts } = tool;
  const refs = tool.references(binding)?.filter(n => n !== binding);
  const pair = refs?.length === 1 && refs[0]?.parent;
  if (!pair || !ts.isArrayLiteralExpression(pair) || pair.elements.length !== 2 || pair.elements[1] !== refs?.[0]) return;
  const name = pair.elements[0];
  if (!name || !ts.isStringLiteral(name) || !ts.isArrayLiteralExpression(pair.parent) ||
      !ts.isForOfStatement(pair.parent.parent)) return;
  const loop = pair.parent.parent;
  if (loop.initializer.getText() !== "const [name, source]" ||
      !loop.statement.getText().includes('writeFileSync(path, source);')) return;
  return (name.text === "formal_trace_projection" ? "scripts/" : "scripts/conformance/") + name.text + ".py";
}

/** @param {Tool} tool @param {import("typescript-compiler-api").TemplateExpression | import("typescript-compiler-api").NoSubstitutionTemplateLiteral} node
 * @param {string} output @param {boolean} raw @param {boolean} rust */
function matchesSource({ ts }, node, output, raw, rust) {
  /** @type {import("typescript-compiler-api").TemplateLiteralLikeNode[]} */
  const fragments = [ts.isTemplateExpression(node) ? node.head : node];
  if (ts.isTemplateExpression(node)) {
    for (const span of node.templateSpans) {
      const slot = span.expression.getText();
      if (!/^\w+(?:\[\d+\])?(?:\.\w+)?$/u.test(slot) &&
          !["encoded.length + 1", 'declarations.join("\\n")', 'accessors.join("\\n")',
            `roots.map(name => 'message_type("' + name + '")').join(", ")`].includes(slot)) return false;
      fragments.push(span.literal);
    }
  }
  /** @param {string} text */
  const normalize = text => rust ? text.replace(/\s+/gu, "").replaceAll(",)", ")").replaceAll(",}", "}") : text;
  const body = normalize(output);
  let cursor = 0;
  for (const part of fragments) {
    const literal = normalize(raw ? part.rawText ?? "" : part.text);
    const at = body.indexOf(literal, cursor);
    if (at < 0) return false;
    cursor = at + literal.length;
  }
  return true;
}

/** @param {Tool} tool @param {Call} call @param {Sources} sources */
function fixedRejection(tool, call, sources) {
  const { ts } = tool;
  const decl = call.parent;
  const fn = owner(tool, call);
  if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) || decl.name.text !== "body" ||
      !fn || !ts.isFunctionDeclaration(fn) || fn.name?.text !== "browserRejection" ||
      call.getText() !== "JSON.stringify({ [outer.jsonName]: details })") return false;
  const schema = [...sources.generatorInputs ?? []].find(f => f.endsWith("/browser_rejection.proto"));
  if (!schema || !sources.trackedFiles.has(schema)) return false;
  const expected = generated(sources, "conformance/scripts/browser_rejection.py");
  const proto = sources.readText(schema);
  const values = [...proto.matchAll(/optional string (\w+) = [12] \[default = "([\w ]+)"\];/gu)];
  if (values.length !== 2 || !proto.includes("optional BrowserException exception = 1;") ||
      !fn.getText().includes("details[field.jsonName] = field.defaultValue;")) return false;
  const literal = "BROWSER_REJECTION = b'{" + '"exception":{' +
    values.map(match => '"' + match[1] + '":"' + match[2] + '"').join(",") + "}}'";
  const refs = tool.references(decl.name)?.filter(id => id !== decl.name);
  return expected?.split("\n").includes(literal) && refs?.length === 1 &&
    refs[0]?.parent.getText() === '"BROWSER_REJECTION = b\'" + body';
}

/** @param {Tool} tool @param {Call} call @param {Sources} sources */
function fieldQuote(tool, call, sources) {
  const { ts } = tool;
  const fn = owner(tool, call);
  if (call.getText() === "JSON.stringify(value)" && fn && ts.isArrowFunction(fn) &&
      ts.isBlock(fn.body) && fn.body.statements.length === 2 && fn.body.statements[0]?.getText() ===
        'if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(value)) throw new TypeError("Unsupported identifier");' &&
      ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name) && fn.parent.name.text === "quote") {
    const binding = fn.parent.name;
    const uses = tool.references(binding)?.filter(id => id !== binding);
    return !!generated(sources, "crates/http/src/oidf_json_profile.rs") && !!uses?.length &&
      uses.every(id => ["quote(field.jsonName)", "quote(value)"].includes(id.parent.getText()));
  }
  return fieldTable(tool, call, sources);
}

/** @param {Tool} tool @param {Call} call @param {Sources} sources */
function fieldTable(tool, call, sources) {
  const { ts } = tool;
  const fn = owner(tool, call);
  if (call.getText() === "JSON.stringify(field.name)" && fn && ts.isArrowFunction(fn) &&
      fn.parent.getText() === "fixed.map((field) => JSON.stringify(field.name))") {
    return fn.parent.parent.parent?.parent?.getText().startsWith('"const RESERVED_TRANSACTION_MEMBERS: &[&str] = &[" +') &&
      generated(sources, "crates/types/src/transaction_members_projection.rs")?.includes("const RESERVED_TRANSACTION_MEMBERS:");
  }
  if (call.getText() !== "JSON.stringify(row)" || !fn || !ts.isArrowFunction(fn) ||
      !ts.isReturnStatement(call.parent.parent) || call.parent.getText() !== '"        " + JSON.stringify(row)' ||
      !ts.isBlock(fn.body) || fn.body.statements.at(-3)?.getText() !==
      "const row = { jsonName, type, typeName, label, proto3Optional };") return false;
  return !!generated(sources, "scripts/release_evidence_contract.mjs") &&
    fn.parent.getText().startsWith("message.field.map(field => {");
}

/** @param {Tool} tool @param {Sources} sources @param {Set<number>} sites */
export function projectionSites(tool, sources, sites) {
  const { ts } = tool;
  if (!sources.generated?.size || !sources.generatorInputs?.size) return;
  for (const id of tool.names) {
    if (id.text === "JsonDecoder" && ts.isPropertyAssignment(id.parent) && id.parent.name === id &&
        id.parent.initializer.getText() === '"raw:Bytes reason:Text returns:JsonTree"' &&
        ts.isVariableDeclaration(id.parent.parent.parent) && id.parent.parent.parent.name.getText() === "signatures" &&
        generated(sources, "conformance/scripts/conformance_types.py")?.includes("class JsonDecoder(Protocol):") &&
        [...sources.generatorInputs].some(p => p.endsWith("/conformance.proto") &&
          sources.trackedFiles.has(p) && sources.readText(p).includes("message JsonDecoder {"))) sites.add(id.getStart());
    if (id.text !== "JSON") continue;
    const call = methodCall(ts, id.parent, "stringify");
    if (call && (inventory(tool, call, sources) || fixedRejection(tool, call, sources) ||
        fieldQuote(tool, call, sources))) sites.add(id.getStart());
  }
  /** @param {Node} node */
  function visit(node) {
    if (ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (sourceBody(tool, node, sources)) sites.add(node.getStart());
      return;
    }
    if (ts.isStringLiteral(node) && node.text === '        value = {**value, "archive_sha256": None}' &&
        node.parent.getText().startsWith("lines.push(") &&
        generated(sources, "conformance/scripts/release_projection.py")?.includes(node.text)) sites.add(node.getStart());
    ts.forEachChild(node, visit);
  }
  visit(tool.file);
}
