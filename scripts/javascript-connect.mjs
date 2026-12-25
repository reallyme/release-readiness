// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { MAX_DEPTH, MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { importedFunction, parseTool } from "./typescript-compiler.mjs";

/** @typedef {NonNullable<ReturnType<typeof parseTool>>} Tool
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, generated: ReadonlySet<string>,
 *   generatorInputs?: ReadonlySet<string>, readText: (path:string) => string}>} Sources
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 */

const root = "integrations/passkey/";
const generated = "generated/reallyme/auth/v1/";
const signin = "crates/authn-oidc/oauth/src/sso/assets/signin.js";
const inputs = ["build.mjs", "generate.sh", "buf.gen.yaml",
  "client.mjs", "service.mjs", "device.mjs", "worker.mjs", "signin.mjs"];

/** @param {string} text */
function closedPackage(text) {
  if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return false;
  try {
    /** @type {unknown} */
    const pkg = JSON.parse(text);
    return !!pkg && typeof pkg === "object" && "private" in pkg && pkg.private === true &&
      "type" in pkg && pkg.type === "module" && "exports" in pkg && !!pkg.exports &&
      typeof pkg.exports === "object" && !Array.isArray(pkg.exports) && !Object.keys(pkg.exports).length &&
      Object.keys(pkg).every(key => ["name", "version", "private", "type", "exports", "scripts", "engines",
        "dependencies", "devDependencies"].includes(key));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return false;
  }
}

// Only consume descriptors reproduced in the same isolated generation as
// the bundle. The service and its error detail must belong to the same file.
/** @param {Sources} sources @param {string} file @param {string} name @param {boolean} service */
function descriptor(sources, file, name, service) {
  const path = root + generated + file + "_pb.js";
  const proto = "contract/proto/reallyme/auth/v1/" + file + ".proto";
  if (!sources.generated.has(path) || !sources.trackedFiles.has(proto)) return false;
  const type = service ? "service" : "message";
  const schema = new RegExp("^" + type + " " + name + "\\s*\\{", "mu");
  const symbol = new RegExp("^export const " + name + (service ? "" : "Schema") +
    " = /\\*@__PURE__\\*/\\s+" + type + "Desc\\(file_reallyme_auth_v1_" + file + ", \\d+\\);$", "mu");
  return schema.test(sources.readText(proto)) && symbol.test(sources.readText(path));
}

/** @param {Tool} tool @param {string} module @param {string} name */
function calls(tool, module, name) {
  /** @type {Call[]} */
  const result = [];
  for (const id of tool.names) {
    const call = id.parent;
    if (tool.ts.isCallExpression(call) && call.expression === id && importedFunction(tool, id, module, name)) {
      result.push(call);
    }
  }
  return result;
}

/** @param {Tool} tool @param {Call} call @param {number} index @param {string} file @param {string} symbol */
function argument(tool, call, index, file, symbol) {
  const node = call.arguments[index];
  return !!node && importedFunction(tool, node, "./" + generated + file + "_pb.js", symbol);
}

/** @param {Tool} tool */
function clientBinding(tool) {
  const [call] = calls(tool, "@connectrpc/connect", "createClient");
  const [transport] = calls(tool, "@connectrpc/connect-web", "createConnectTransport");
  return !!call && !!transport && argument(tool, call, 0, "passkey", "PasskeyService") &&
    call.arguments[1] === transport && tool.ts.isReturnStatement(call.parent) &&
    tool.ts.isBlock(call.parent.parent) && tool.ts.isFunctionDeclaration(call.parent.parent.parent) &&
    call.parent.parent.parent.name?.text === "passkeyClient";
}

/** @param {Tool} tool */
function routerBinding(tool) {
  const { ts } = tool;
  const [call] = calls(tool, "@connectrpc/connect", "createConnectRouter");
  if (!call || !ts.isVariableDeclaration(call.parent) || !ts.isIdentifier(call.parent.name)) return false;
  const references = tool.references(call.parent.name);
  const bound = references?.some(id => {
    const access = id.parent;
    if (!ts.isPropertyAccessExpression(access) || access.expression !== id || access.name.text !== "rpc") return false;
    const rpc = access.parent;
    if (!ts.isCallExpression(rpc) || !ts.isExpressionStatement(rpc.parent)) return false;
    const loop = rpc.parent.parent.parent;
    return ts.isForOfStatement(loop) && loop.initializer.getText() === "const method" &&
      loop.expression.getText() === "service.methods" && rpc.arguments[0]?.getText() === "method" &&
      ts.isBlock(loop.parent) && ts.isFunctionDeclaration(loop.parent.parent) &&
      loop.parent.parent.name?.text === "unaryHandler";
  });
  return bound && tool.names.some(id => ts.isCallExpression(id.parent) && id.parent.expression.getText() === "unaryHandler" &&
    argument(tool, id.parent, 1, "passkey", "PasskeyService"));
}

/** @param {Sources} sources @param {Tool} tool @param {string} file @param {string} service @param {string} detail */
function dispatch(sources, tool, file, service, detail) {
  return descriptor(sources, file, service, true) && descriptor(sources, file, detail, false) &&
    calls(tool, "./service.mjs", "unaryHandler").some(call =>
      argument(tool, call, 1, file, service) && argument(tool, call, 3, file, detail + "Schema"));
}

/** @param {Tool} tool */
function fetchEntry(tool) {
  const { ts } = tool;
  return tool.file.statements.some(node => {
    if (!ts.isExportAssignment(node) || node.isExportEquals || !ts.isObjectLiteralExpression(node.expression)) return false;
    const [method] = node.expression.properties;
    return node.expression.properties.length === 1 && !!method && ts.isMethodDeclaration(method) &&
      method.name.getText() === "fetch" && method.parameters.map(p => p.getText()).join() === "request,env,ctx";
  });
}

/** @param {Sources} sources @param {string} name */
function parse(sources, name) {
  const text = sources.readText(root + name + ".mjs");
  if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return;
  return parseTool(text, MAX_DEPTH);
}

// Bundled sources are generation *data*, not reviewed generator programs.
// Rebuilding a bundle alone cannot establish the semantics of its inputs.
const bindings = new Map([
  ["client", "6e1b8bff5f95bb2f5a78bcf7903e0d7045b2530898131929b27fde7d7919a0b5"],
  ["service", "2942ae4319ee26fc348ce2105aee39e230dd359bf41d47e263b62b028b65de03"],
  ["device", "400484dd59faec9433b54cf652646d7f171cf799497748b38362bf63e43894de"],
  ["worker", "8bb0b6280364c3132613b681860b3705ac20138b405eb374cd8a2f8ba86c4c30"],
]);

/** @param {Sources} sources */
export function connectSurface(sources) {
  if (!inputs.every(input => sources.generatorInputs?.has(root + input) && sources.trackedFiles.has(root + input)) ||
      ![signin, root + "dist/device.mjs", root + "dist/worker.mjs"].every(output => sources.generated.has(output)) ||
      !sources.trackedFiles.has(root + "package.json") || !closedPackage(sources.readText(root + "package.json")) || !descriptor(sources, "passkey", "PasskeyService", true)) return false;
  const client = parse(sources, "client"), service = parse(sources, "service");
  const device = parse(sources, "device"), worker = parse(sources, "worker");
  return !!client && !!service && !!device && !!worker && clientBinding(client) && routerBinding(service) &&
    fetchEntry(device) && fetchEntry(worker) && dispatch(sources, device, "device", "DeviceService", "DeviceError") &&
    dispatch(sources, worker, "credential_authority", "CredentialAuthorityService", "CredentialAuthorityFailure") &&
    dispatch(sources, worker, "vault_session", "VaultSessionService", "VaultSessionFailure") &&
    calls(worker, "./service.mjs", "passkeyHandler").length === 1;
}

/** @param {Tool} tool */
function externalStoreList(tool) {
  const { ts } = tool;
  const [list, other] = tool.file.statements.filter(ts.isExportDeclaration);
  if (!list || other || list.isTypeOnly || list.attributes || !list.moduleSpecifier ||
      !ts.isStringLiteral(list.moduleSpecifier) || list.moduleSpecifier.text !== "./index.js" ||
      !list.exportClause || !ts.isNamedExports(list.exportClause) || !list.exportClause.elements.length) return;
  return { offset: list.getStart(), elements: list.exportClause.elements };
}

// The linker resolves these names against the external Worker build. Only
// the declared JS surface is established here. The target still needs its
// own compiler evidence, independently of the bundle and its export list.
/** @param {Sources} sources */
export function storeExportSites(sources) {
  const inventory = "contract/src/generated/transport/worker_exports.tsv";
  if (!sources.generated.has(inventory) || !sources.trackedFiles.has(inventory) ||
      !sources.generatorInputs?.has("scripts/worker_exports.py") ||
      !sources.trackedFiles.has("contract/proto/reallyme/auth/native/v1/worker_exports.proto")) return;
  const rows = [];
  const sites = new Map();
  for (const entry of ["device", "worker"]) {
    const file = root + entry + ".mjs";
    if (!sources.trackedFiles.has(file)) return;
    const tool = parse(sources, entry);
    if (!tool) return;
    const { ts } = tool;
    const list = externalStoreList(tool);
    if (!list) return;
    const names = new Set();
    for (const item of list.elements) {
      if (item.isTypeOnly || item.propertyName || !ts.isIdentifier(item.name) ||
          !/^[A-Z][A-Za-z0-9]+Store$/u.test(item.name.text) || names.has(item.name.text)) return;
      names.add(item.name.text);
      rows.push(entry + ".mjs\t" + item.name.text + "\n");
    }
    sites.set(file, list.offset);
  }
  if (rows.join("") === sources.readText(inventory)) return sites;
}

// Bundle-internal bindings and the runtime's fetch hook implement generated
// services. External re-exports and all codec sites need their own evidence.
/** @param {Sources} sources */
export function connectExports(sources) {
  const names = new Map([
    ["client.mjs", ["passkeyClient"]], ["service.mjs", ["passkeyHandler", "unaryHandler"]],
    ["device.mjs", ["default"]], ["worker.mjs", ["default"]],
  ]);
  const valid = sources.generatorInputs?.has(root + "build.mjs") &&
    [...bindings].every(([name, digest]) => {
      const file = root + name + ".mjs";
      if (!sources.trackedFiles.has(file)) return false;
      const text = sources.readText(file);
      return Buffer.byteLength(text) <= MAX_SOURCE_BYTES && createHash("sha256").update(text).digest("hex") === digest;
    }) && connectSurface(sources);
  const stores = valid ? storeExportSites(sources) : undefined;
  /** @param {string} path @param {readonly import("./protobuf-lex.mjs").Token[]} tokens */
  return (path, tokens) => {
    if (!valid || !path.startsWith(root)) return;
    const selected = names.get(path.slice(root.length));
    if (!selected) return;
    /** @type {Set<number>} */
    const sites = new Set();
    for (const [i, token] of tokens.entries()) {
      if (token.value !== "export" || token.offset === undefined) continue;
      const kind = tokens[i+1]?.value;
      const name = kind === "function" ? tokens[i+2]?.value : kind;
      if ((name && selected.includes(name)) || stores?.get(path) === token.offset) sites.add(token.offset);
    }
    return sites;
  };
}
