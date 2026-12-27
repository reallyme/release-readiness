// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { createHash } from "node:crypto";
import { compilePreview } from "./preview-compiler.mjs";
import { reviewedCompiler } from "./typescript-overlay.mjs";
import { compiler } from "./typescript-compiler.mjs";
import { tokenize } from "./protobuf-lex.mjs";

const root = "integrations/mcp/";
const generated = root + "generated/";
const port = generated + "workflow-ports.ts";
const descriptor = "scripts/contracts/reallyme/agents/native/v1/workflow_ports.proto";
/** @typedef {import("typescript-compiler-api").SourceFile} SourceFile
 * @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {Parameters<typeof import("./typescript-overlay.mjs").operationExports>[0]} Sources
 * @type {readonly [string,string,string,string][]} */
const profile = [
  ["control", "ActionController", "ControlMethods", "ActionController"],
  ["conversation", "MessagingConversation", "ConversationMethods", "ConversationEngine"],
  ["trust", "AgentTrust", "TrustMethods", "AgentTrust"],
  ["tasks", "TaskCollaboration", "TaskMethods", "TaskEngine"],
  ["workflow", "MessagingWorkflow", "WorkflowMethods", "WorkflowEngine"],
  ["supervisor", "MessagingSupervisor", "SupervisorMethods", "SupervisorEngine"],
];

/** @param {Sources} input @param {Map<string,Set<number>>} bindings */
export function previewContracts(input, bindings) {
  if (!input.trackedFiles.has(descriptor)) return;
  // Check the exact same bytes used by the AST and both strict builds.
  /** @type {Map<string,string>} */
  const snapshot = new Map();
  /** @type {Sources} */
  const sources = {
    ...input,
    readText(file) {
      const text = snapshot.get(file) ?? input.readText(file);
      snapshot.set(file, text);
      return text;
    },
  };
  if (!reviewedCompiler(sources)) return;
  const required = [port, ...profile.map(([module]) => root + "messaging-" + module + ".ts")];
  // The regeneration receipt covers every tracked .proto separately from extra inputs.
  if (
    createHash("sha256").update(sources.readText(descriptor)).digest("hex") !==
      "58f096e0504ec788c80c3668ec055ae5a7d3cc1d77f181ca5a71c87923f7c6f0" ||
    !sources.generated.has(port) ||
    !compilePreview(sources, required)
  )
    return;
  return verifiedAdapters(sources, bindings);
}

/** @param {Sources} sources @param {Map<string,Set<number>>} bindings */
function verifiedAdapters(sources, bindings) {
  const ts = compiler();
  /** @type {Map<string, SourceFile>} */
  const cache = new Map();
  /** @param {string} file */
  function tree(file) {
    if (!file.startsWith(root) || !sources.trackedFiles.has(file)) return;
    if (!cache.has(file))
      cache.set(file, ts.createSourceFile(file, sources.readText(file), ts.ScriptTarget.Latest, true));
    return cache.get(file);
  }
  /** @type {Map<string, Set<number>>} */
  const sites = new Map();
  /** @type {Map<string,number>} */
  const typeOffsets = new Map();
  /** @type {Map<string,string>} */
  const boundClasses = new Map();
  const owner = tree(port);
  if (!owner) return;
  /** @param {string} file @param {Node} node */
  const pathOf = (file, node) =>
    ts.isStringLiteral(node) && (node.text.startsWith("./") || node.text.startsWith("../"))
      ? posix.join(posix.dirname(file), node.text)
      : "";
  /** @param {import("typescript-compiler-api").NamedImports | import("typescript-compiler-api").NamedExports} node @param {string} key */
  const selected = (node, key) => node.elements.find((element) => !element.propertyName && element.name.text === key);
  /** @param {string} file @param {string} key @param {boolean} runtime */
  function imported(file, key, runtime) {
    const imports = tree(file)?.statements.filter(
      (statement) =>
        ts.isImportDeclaration(statement) &&
        statement.importClause?.namedBindings &&
        ts.isNamedImports(statement.importClause.namedBindings) &&
        selected(statement.importClause.namedBindings, key),
    );
    if (imports?.length !== 1) return;
    const entry = imports[0];
    if (
      !entry ||
      !ts.isImportDeclaration(entry) ||
      !entry.importClause?.namedBindings ||
      !ts.isNamedImports(entry.importClause.namedBindings)
    )
      return;
    if (runtime && (entry.importClause.isTypeOnly || selected(entry.importClause.namedBindings, key)?.isTypeOnly))
      return;
    return pathOf(file, entry.moduleSpecifier);
  }
  for (const [module, name, api, handle] of profile) {
    const file = root + "messaging-" + module + ".ts";
    const found = tree(file)?.statements.filter((node) => ts.isClassDeclaration(node) && node.name?.text === name);
    const node = found?.[0];
    if (
      found?.length !== 1 ||
      !node ||
      !ts.isClassDeclaration(node) ||
      imported(file, api, false) !== port ||
      imported(port, name, false) !== file ||
      !classSurface(node, owner, api) ||
      !constructorService(sources.readText(descriptor), api, handle)
    )
      return;
    const cls = node.getChildren().find((child) => child.kind === ts.SyntaxKind.ClassKeyword);
    if (!cls) return;
    boundClasses.set(file, name);
    if (handle === name) typeOffsets.set(file, cls.getStart());
    sites.set(file, new Set([node.getStart()]));
  }

  // Preserve both spelling and runtime availability along every named edge.
  // A group qualifies only when all exports in the clause have an owner.
  /** @param {string|undefined} file @param {string} key @param {boolean} runtime @param {number} depth @returns {boolean} */
  function owns(file, key, runtime, depth) {
    if (!file || depth > 8) return false;
    const doc = tree(file);
    if (!doc) return false;
    if (file.startsWith(generated)) {
      if (!sources.generated.has(file)) return false;
      return doc.statements.some((node) => {
        if (
          !ts.canHaveModifiers(node) ||
          !ts.getModifiers(node)?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword)
        )
          return false;
        if (ts.isVariableStatement(node))
          return node.declarationList.declarations.some((item) => item.name.getText() === key);
        if (!("name" in node) || !node.name || !("text" in node.name) || node.name.text !== key) return false;
        return (
          ts.isClassDeclaration(node) ||
          ts.isFunctionDeclaration(node) ||
          ts.isEnumDeclaration(node) ||
          (!runtime && (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)))
        );
      });
    }
    if (boundClasses.get(file) === key) return true;
    for (const node of doc.statements) {
      if (!ts.isExportDeclaration(node) || !node.exportClause || !ts.isNamedExports(node.exportClause)) continue;
      const member = selected(node.exportClause, key);
      if (!member || (runtime && (node.isTypeOnly || member.isTypeOnly))) continue;
      if (!node.moduleSpecifier && bindings.get(file)?.has(node.getStart())) return true;
      const next = node.moduleSpecifier ? pathOf(file, node.moduleSpecifier) : imported(file, key, runtime);
      return owns(next, key, runtime, depth + 1);
    }
    return false;
  }
  for (const slug of ["messaging-workflow", "local-transport", "verification-sessions"]) {
    const file = root + slug + ".ts";
    const group = sites.get(file) ?? new Set();
    for (const node of tree(file)?.statements ?? []) {
      if (!ts.isExportDeclaration(node) || !node.exportClause || !ts.isNamedExports(node.exportClause)) continue;
      if (
        node.exportClause.elements.length &&
        node.exportClause.elements.every(
          (item) => !item.propertyName && owns(file, item.name.text, !node.isTypeOnly && !item.isTypeOnly, 0),
        )
      )
        group.add(node.getStart());
    }
    sites.set(file, group);
  }
  for (const [file, offsets] of sites) bindings.set(file, new Set([...(bindings.get(file) ?? []), ...offsets]));
  return typeOffsets;
}

// This is a positive check on the already authenticated schema. A field-bearing
// message or a same-named declaration nested inside another message cannot
// explain a runtime class with private state.
/** @param {string} schema @param {string} api @param {string} handle */
export function constructorService(schema, api, handle) {
  let valid = true;
  const tokens = tokenize(schema, "proto", () => {
    valid = false;
  });
  if (!valid) return false;
  const request = api.replace(/Methods$/u, "Creation");
  const declarations = new Map([
    ["message " + request, "{"],
    ["message " + handle, "{ }"],
    ["service " + api, "{ rpc Create ( " + request + " ) returns ( " + handle + " ) ;"],
  ]);
  let depth = 0;
  for (const [i, token] of tokens.entries()) {
    if (token.value === "{") depth++;
    if (token.value === "}") depth--;
    if (depth < 0) return false;
    const name = token.value + " " + tokens[i + 1]?.value;
    const signature = declarations.get(name);
    if (signature === undefined) continue;
    if (depth || !signature || !signature.split(" ").every((part, j) => tokens[i + 2 + j]?.value === part))
      return false;
    declarations.set(name, "");
  }
  return !depth && [...declarations.values()].every((value) => !value);
}

/** @param {import("typescript-compiler-api").ClassDeclaration} node */
function instanceOnly(node) {
  const ts = compiler();
  let constructors = 0;
  for (const member of node.members) {
    if (ts.isConstructorDeclaration(member)) {
      if (member.modifiers?.length || !member.body || member.parameters.some((p) => p.modifiers?.length)) return false;
      constructors++;
      continue;
    }
    if (!ts.isPropertyDeclaration(member) && !ts.isMethodDeclaration(member)) return false;
    if (
      member.modifiers?.some((m) => m.kind !== ts.SyntaxKind.ReadonlyKeyword && m.kind !== ts.SyntaxKind.AsyncKeyword)
    )
      return false;
    if (ts.isPrivateIdentifier(member.name)) continue;
    if (!ts.isIdentifier(member.name) || member.name.text === "toJSON") return false;
    if (
      ts.isPropertyDeclaration(member) &&
      !(
        member.name.text === "collaboration" &&
        member.type?.getText() === "TaskCollaboration" &&
        member.modifiers?.[0]?.kind === ts.SyntaxKind.ReadonlyKeyword
      )
    )
      return false;
  }
  return constructors === 1;
}

// Compiling an implements clause alone permits extra members and does not
// check constructors. Require the regenerated two-sided type test to cover
// exactly this implementation, constructor tuple and method contract.
/** @param {import("typescript-compiler-api").ClassDeclaration} node @param {SourceFile} owner @param {string} api */
export function classSurface(node, owner, api) {
  const ts = compiler();
  const name = node.name?.text;
  const clause = node.heritageClauses?.[0];
  if (
    !name ||
    node.modifiers?.length !== 1 ||
    node.modifiers[0]?.kind !== ts.SyntaxKind.ExportKeyword ||
    node.heritageClauses?.length !== 1 ||
    clause?.token !== ts.SyntaxKind.ImplementsKeyword ||
    clause.types.length !== 1 ||
    clause.types[0]?.getText() !== api ||
    !instanceOnly(node)
  )
    return false;
  return generatedEquality(owner, api, name);
}

/** @param {SourceFile} owner @param {string} api @param {string} name */
function generatedEquality(owner, api, name) {
  const ts = compiler();
  const aliases = owner.statements.filter(ts.isTypeAliasDeclaration);
  const checks = aliases.filter((item) => item.name.text === api + "Check");
  const equal = checks[0]?.type;
  if (
    checks.length !== 1 ||
    !equal ||
    !ts.isTypeReferenceNode(equal) ||
    equal.typeName.getText() !== "EqualSurface" ||
    equal.typeArguments?.length !== 1
  )
    return false;
  const exact = equal.typeArguments[0];
  if (
    !exact ||
    !ts.isTypeReferenceNode(exact) ||
    exact.typeName.getText() !== "Exact" ||
    exact.typeArguments?.length !== 2
  )
    return false;
  return exactMembers(exact.typeArguments, api, name);
}

/** @param {readonly import("typescript-compiler-api").TypeNode[]} operands @param {string} api @param {string} name */
function exactMembers(operands, api, name) {
  const ts = compiler();
  const [actual, expected] = operands;
  return (
    actual?.getText() ===
      "[keyof " + name + ", ConstructorParameters<typeof " + name + ">, CallSignatures<" + name + ">]" &&
    !!expected &&
    ts.isTupleTypeNode(expected) &&
    expected.elements.length === 3 &&
    expected.elements[0]?.getText() === "keyof " + api &&
    constructorTuple(expected.elements[1]) &&
    expected.elements[2]?.getText() === "CallSignatures<" + api + ">"
  );
}

/** @param {import("typescript-compiler-api").TypeNode | undefined} node */
function constructorTuple(node) {
  const ts = compiler();
  return (
    !!node &&
    ts.isTupleTypeNode(node) &&
    node.elements.length > 0 &&
    node.elements.every(
      (t) =>
        ts.isNamedTupleMember(t) &&
        !t.dotDotDotToken &&
        t.type.kind !== ts.SyntaxKind.AnyKeyword &&
        t.type.kind !== ts.SyntaxKind.UnknownKeyword,
    )
  );
}
