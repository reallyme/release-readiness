// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import {
  checkRecordShapes,
  tokenize,
  MAX_DEPTH,
  hasUnreboundTomllib,
  checkJson,
  TYPE_KEYWORDS,
  nameKey,
  CONTRACT_SUFFIX,
} from "./protobuf-lex.mjs";
import { nextApplicationFile, nextStaticRoute, nextFrameworkExport } from "./protobuf-framework.mjs";
import {
  kotlinJoseExceptions,
  rustTestLiteralIndices,
  fuzzJsonUse,
  fixtureJson,
  hasRestrictedRustVisibility,
  internalPolicyObject,
  isPrivateRustStructField,
  smokePath,
  launcher,
  joseActivity,
} from "./protobuf-runtime.mjs";
import { authorizeCapabilityTokens } from "./architecture-capabilities.mjs";
import { privatePackageDeclaration } from "./protobuf-package-surface.mjs";
import { codecPrimitives, storageBindings } from "./protobuf-json.mjs";
import { bindFunctions, nativeDeclarations } from "./protobuf-rust.mjs";
import {
  privateCryptoHelperExport,
  privateHelperExport,
  privateScriptHelperExport,
  writerPath,
} from "./protobuf-typescript.mjs";

function isContractType(names, name, privateStruct, internalObject) {
  const key = nameKey(name);
  if (names.has(key) || names.has(key.replace(/(?:dto|model|wire|record|data)$/u, ""))) return true;
  // Private execution policies are allowed only after checking schema
  // identity. Field shapes and serialization remain independently checked.
  if (privateStruct && name.endsWith("Policy")) return false;
  return CONTRACT_SUFFIX.test(name) && !internalObject;
}

function checkSource(path, tokens, language, contract, rejectAt, generatedModule) {
  const { names, operations, shapes } = contract;
  checkRecordShapes(tokens, shapes, rejectAt);
  const rust = language === "rs";
  const kotlin = language === "kt";
  const swift = language === "swift";
  const javascript = /^[cm]?[jt]sx?$/u.test(language);
  const nextFile = javascript ? nextApplicationFile(path, contract.nextApplications) : undefined;
  const staticRoute = nextFile && nextStaticRoute(nextFile.file, tokens);
  const linkage = swift ? contract.references.swift(tokens) : undefined;
  const kotlinAllowed = kotlin ? contract.references.kotlin(tokens) : undefined;
  const scopes = [];
  let restricted = false;
  let override = false;
  let pendingScope;
  let parens = 0;
  const projected = kotlin && path === "packages/kotlin/src/main/kotlin/me/really/jose/Errors.kt"
    ? kotlinJoseExceptions(tokens, contract.joseSdkCodes, rejectAt)
    : rust ? contract.rustProjections.get(path) : contract.sdkBindings.get(path);
  const capabilityAllowed = authorizeCapabilityTokens(path, tokens, language, contract.verifiedCapabilities);
  const isAuthorized = (index) => projected?.has(index) || capabilityAllowed.has(index) ||
    (javascript && scopes.length === 0 && tokens[index]?.value === "export" &&
      privatePackageDeclaration(tokens, index, contract.packagePrivate.get(path)));
  const testLiterals = rust ? rustTestLiteralIndices(tokens) : undefined;
  const fuzzUse = rust ? fuzzJsonUse(path, tokens, contract.fuzzManifest) : undefined;
  const primitives = rust ? codecPrimitives(path, tokens, contract, (code) => tokenize(code, "rs", rejectAt), rejectAt) : undefined;
  // An extern ABI determines calling convention, not visibility. A private
  // function can still export a symbol through linkage attributes, so check
  // those independently of the ordinary Rust pub check below.
  const bindings = rust ? nativeDeclarations(tokens, rejectAt, MAX_DEPTH, contract.schemaNative.get(path) ?? contract.native) : undefined;
  if (rust) {
    contract.references.constants(path, tokens, bindings);
    bindFunctions(tokens, contract.checks.sources.get(path), bindings, contract.checks.methods?.get(path));
    const lex = (code) => tokenize(code, "rs", rejectAt);
    storageBindings(path, tokens, contract, lex, bindings);
  }
  const unreboundTomllib = language === "py" ? hasUnreboundTomllib(tokens) : false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const { value, line } = token;
    const before = tokens[i - 1]?.value;
    const next = tokens[i + 1];
    const after = next?.value;
    if (!primitives?.has(i) && !isAuthorized(i) && !testLiterals?.has(i) && !(value === "serde_json" && fuzzUse?.(i)) &&
        !(contract.joseFixture && fixtureJson(path, tokens, i))) {
      checkJson(token, before, after, language, rejectAt, { tokens, index: i, unreboundTomllib });
    }
    if (value === "(") parens++;
    if (value === ")") parens--;
    if (value === "{") {
      if (scopes.length >= MAX_DEPTH) rejectAt(line, "source nesting limit exceeded");
      scopes.push(pendingScope ?? "block");
    } else if (value === "}") scopes.pop();
    if (["{", "}", ";", "="].includes(value)) {
      pendingScope = undefined;
      restricted = false;
      override = false;
      continue;
    }
    if (["internal", "private", "fileprivate"].includes(value)) restricted = true;
    if (value === "override" || (language === "java" && value === "Override" && before === "@")) override = true;
    if (rust && value === "type" && scopes.at(-1) === "implementation" && tokens[i + 2]?.value === "=") continue;
    if (rust && value === "impl") pendingScope = "implementation";
    if (rust && value === "mod" && after && /^[A-Za-z_]\w*$/u.test(after) && scopes.every((s) => s === "mod")) {
      pendingScope = "mod";
    }
    if (rust && value === "struct" && after && /^[A-Za-z_]\w*$/u.test(after) && parens === 0 &&
        scopes.every((s) => s === "mod") &&
        hasRestrictedRustVisibility(tokens, i, { allowQualifiers: false, allowOpenBrace: scopes.length > 0 })) {
      pendingScope = "privateStruct";
    }
    if (!isAuthorized(i) && TYPE_KEYWORDS.has(value) && after && before !== "." && before !== "import" &&
        !(value === "type" && javascript && tokens[i + 2]?.value !== "=" && tokens[i + 2]?.value !== "<")) {
      const privatePolicy = rust && value === "struct" && pendingScope === "privateStruct";
      const internalObject = kotlin && scopes.length === 0 && internalPolicyObject(tokens, i);
      if (isContractType(names, after, privatePolicy, internalObject)) {
        rejectAt(line, "duplicate or handwritten contract type");
      }
      if (kotlin || swift) pendingScope = restricted ? "private" : "type";
    }

    if (rust && !isAuthorized(i) && value === "pub" && after === "use") {
      // An unchanged re-export preserves the original declaration. Check the
      // declaration at its source and forbid aliases that mint a new API name.
      for (let j = i + 2; j < tokens.length && tokens[j].value !== ";"; j++) {
        const part = tokens[j].value;
        if (part === "as" || part === "pub") rejectAt(line, "handwritten public API");
      }
    }
    if (rust && value === "pub" && !["(", "mod", "use"].includes(after)) {
      if (!bindings.has(i) && !isAuthorized(i) && !isPrivateRustStructField(tokens, i, scopes, parens) &&
          !contract.privateRustUnitStructs?.get(path)?.has(i)) {
        rejectAt(line, "handwritten public API");
      }
    }
    if (javascript && value === "export" && before !== "." && !isAuthorized(i) &&
        !(nextFile && scopes.length === 0 && nextFrameworkExport(nextFile, staticRoute, tokens, i)) &&
        !(path === writerPath && contract.writerExport === i) &&
        !(scopes.length === 0 && privateHelperExport(tokens, i, contract.helpers.get(path), operations)) &&
        !(scopes.length === 0 && privateCryptoHelperExport(tokens, i, contract.cryptoHelpers?.get(path), operations)) &&
        !(scopes.length === 0 && contract.scriptHelpers?.has(path) && privateScriptHelperExport(tokens, i))) {
      // A direct re-export of a generated module introduces no declaration.
      let j = i + 1;
      if (tokens[j]?.value === "type") j++;
      if (tokens[j]?.value === "{") {
        while (j < tokens.length && !["}", "as", "export", ";"].includes(tokens[j].value)) j++;
        if (tokens[j]?.value !== "}") rejectAt(line, "handwritten public API");
      } else if (tokens[j]?.value !== "*") rejectAt(line, "handwritten public API");
      if (tokens[j + 1]?.value !== "from" || !generatedModule(tokens[j + 2]?.literal)) {
        rejectAt(line, "handwritten public API");
      }
    }
    if (javascript && (value === "exports" || (before === "[" && token.literal === "exports") ||
        (value === "module" && after === "[") ||
        (value === "declare" && ["global", "module", "function", "class", "namespace"].includes(after)) ||
        (value === "public" && before !== "." && after !== ":"))) {
      rejectAt(line, "handwritten public API");
    }
    if (swift && !linkage.has(i) && !isAuthorized(i) && (["public", "_cdecl", "_silgen_name"].includes(value) ||
        (["package", "open"].includes(value) && before !== "." && /^[a-zA-Z_]/u.test(after ?? "")))) {
      rejectAt(line, "handwritten public API");
    }
    if ((language === "java" || language === "cs") && ["public", "protected"].includes(value) && !override &&
        !(path === smokePath && contract.launcher && scopes.length === 0 && launcher(tokens, i, "codec")) &&
        !(path === joseActivity && contract.joseFixture && scopes.length === 0 && launcher(tokens, i, "jose"))) {
      rejectAt(line, "handwritten public API");
    }
    if (language === "go" && value === "func" && after && /^[A-Z]/u.test(after) && scopes.length === 0) {
      rejectAt(line, "handwritten public API");
    }
    if (language === "py" && value === "def" && after && !after.startsWith("_") && scopes.length === 0) {
      rejectAt(line, "handwritten public API");
    }
    // Kotlin declarations are public by default. Local variables and members
    // confined to an internal implementation class have no external surface.
    const kotlinDeclaration = kotlin &&
      ["fun", "val", "var", "class", "interface", "typealias", "object", "constructor"].includes(value);
    if (kotlinDeclaration) {
      const local = scopes.includes("block") || scopes.includes("private");
      if (!local && !restricted && !override && parens === 0 && !(value === "object" && after === ":") &&
          !isAuthorized(i) && !kotlinAllowed?.has(i)) {
        rejectAt(line, "handwritten public API");
      }
      if (value === "fun") pendingScope = "block";
    }
    if (["fn", "func", "fun", "function"].includes(value) && after &&
        !primitives?.has(i) && !isAuthorized(i) && /^(?:to|from|parse|decode|encode|serialize|deserialize|build)_?json$/iu.test(after)) {
      rejectAt(line, "handwritten JSON codec");
    }
    if (["fn", "func", "fun", "function"].includes(value) && after &&
        !bindings?.has(i) && !isAuthorized(i) && operations.has(nameKey(after)) && !override && !scopes.length && !restricted &&
        !(rust && hasRestrictedRustVisibility(tokens, i))) {
      rejectAt(line, "parallel protobuf operation");
    }
    if (kotlinDeclaration) {
      restricted = false;
      override = false;
    }
  }
}

export { checkSource };
