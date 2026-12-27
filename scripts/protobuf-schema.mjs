// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { MAX_DEPTH, MAX_SOURCE_BYTES, reject, tokenize } from "./protobuf-lex.mjs";
import { addSchema } from "./protobuf-ownership.mjs";
import { checkNativeGeneration, reportNativeViolation } from "./protobuf-native-policy.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {import("./protobuf-native-policy.mjs").Inputs} Inputs
 * @typedef {Parameters<typeof addSchema>[2] & {schemas: readonly string[], joseSdkCodes: ReadonlySet<string>}} Index
 */

// Only direct members of the top-level SDK enum can authorize a branch.
// Option assignments and nested declarations are not discriminators.
/** @param {Tokens} tokens @param {string} name @returns {ReadonlySet<string>} */
function positiveEnumDiscriminators(tokens, name) {
  /** @type {Set<string>} */
  const codes = new Set();
  /** @type {Set<string>} */
  const numbers = new Set();
  let depth = 0;
  let selected = false;
  let found = false;
  for (const [i, token] of tokens.entries()) {
    if (token.value === "{") {
      if (depth === 0 && tokens[i - 2]?.value === "enum" && tokens[i - 1]?.value === name) {
        if (found) return new Set();
        found = true;
        selected = true;
      }
      depth++;
    } else if (token.value === "}") {
      if (--depth < 0) return new Set();
      if (!depth) selected = false;
    } else if (selected && depth === 1 && ["{", ";"].includes(tokens[i - 1]?.value ?? "")) {
      if (tokens[i + 1]?.value !== "=" || ![";", "["].includes(tokens[i + 3]?.value ?? "")) continue;
      const number = tokens[i + 2]?.value ?? "";
      if (!/^[1-9]\d*$/u.test(number) || Number(number) > 2_147_483_647) continue;
      if (codes.has(token.value) || numbers.has(number)) return new Set();
      codes.add(token.value);
      numbers.add(number);
    }
  }
  return depth === 0 ? codes : new Set();
}

// A file option can point at a message in a different package, including a
// recursively defined type. Keep those edges until all schemas are indexed.
// An unrelated wire message with the same short name must stay independent.
/** @typedef {{file: string, scope: string, references: Set<string>, violation?: number}} Declaration
 * @typedef {Readonly<{scope: string, declaration?: Declaration}>} Scope
 * @typedef {Map<string, Declaration[]>} Declarations
 */

/** @param {string} file @param {string} scope @returns {Declaration} */
function declaration(file, scope) {
  return { file, scope, references: new Set() };
}

// Name lookup strips package and enclosing types one component at a time.
// Bound both the prefix length and the number of candidate scopes.
const MAX_QUALIFIED_NAME = 4096;
const FILE_OPTIONS = /^\.?google\.protobuf\.FileOptions$/u;
const CONVENTIONS = new Set([
  "trait", "traits", "traitname", "traitbound", "traitbounds", "supertrait", "supertraits", "outlives",
  "borrow", "borrows", "borrowing", "borrowed", "borrowmut", "borrowmode", "borrowkind", "borrowfield",
  "borrowself", "borrowreceiver", "borrowinput", "borrowoutput", "borrowresult", "borrowreturn",
  "borrowedreceiver", "mutablereceiver", "whereclause", "pubfn", "pubfnimpl", "fnimpl", "methodimpl",
  "fnsignature", "functionsignature", "methodsignature", "traitimpl", "traitmethod", "traitmethods",
  "lifetimeparam", "lifetimeparams", "lifetimeparameter", "lifetimeparameters", "lifetimebounds",
  "functionimpl", "implfn", "implname", "implfunction", "implmethod", "impltarget", "implsymbol", "shim", "shims",
]);
const LIFETIME = /^(?:owner|receiver|return|result|input|output|borrow|type|generic|param|parameter|self|ref)?lifetimes?$/u;
const SIGNATURE = /^(?:rust|native)(?:signatures?|fn|functions?|methods?|receiver|bounds?|declarations?|impl|api|operations?|interface)$/u;
const RUST_SYNTAX = /\b(?:pub\s+(?:(?:async|const|unsafe)\s+)*(?:fn|trait)\b|(?:fn|trait)\s+\w+\s*[<({]|dyn\s+\w+)|[&<]\s*'\w+|^'\w+$|&(?:mut\s+)?(?:str|self|\[u8\])|\b\w+_impl\b/u;

/** @param {string} identifier */
function nativeName(identifier) {
  const key = identifier.replaceAll("_", "").toLowerCase();
  // Native scalar types and digital signatures can describe wire constants.
  // Require calling-convention metadata or a language-specific signature.
  const convention = key.replace(/^(?:rust|native)/u, "");
  return CONVENTIONS.has(convention) || LIFETIME.test(convention) || SIGNATURE.test(key);
}

/** @param {string} literal */
function decodeEscapes(literal) {
  /** @param {string} _ @param {string} code */
  function decode(_, code) {
    if (/^[0-7]/u.test(code)) return String.fromCharCode(Number.parseInt(code, 8));
    if (code.length > 1) {
      const scalar = Number.parseInt(code.slice(1), 16);
      return scalar <= 0x10ffff ? String.fromCodePoint(scalar) : "\uFFFD";
    }
    if (["t", "n", "r"].includes(code)) return " ";
    return code;
  }
  return literal.replace(/\\(x[\da-f]{1,2}|[0-7]{1,3}|u[\da-f]{4}|U[\da-f]{8}|.)/gu, decode);
}

// Protobuf concatenates adjacent literals even across comments. Restrict the
// scan to custom file options so imports and field-level options cannot match.
/** @param {Tokens} statement @returns {number | undefined} */
function optionViolation(statement) {
  for (let i = 0; i < statement.length; i++) {
    const token = statement[i];
    if (!token) continue;
    if (token.literal === undefined) {
      // Namespace segments and enum values can share names with the DSL.
      const after = statement[i + 1]?.value;
      if (after && [")", "=", ":", "{", "<"].includes(after) && nativeName(token.value)) return token.line;
      continue;
    }
    let text = decodeEscapes(token.literal);
    while (statement[i + 1]?.literal !== undefined) text += decodeEscapes(statement[++i]?.literal ?? "");
    if (RUST_SYNTAX.test(text)) return token.line;
  }
}

/** @param {Declaration} owner @param {Tokens} statement */
function addField(owner, statement) {
  const equals = statement.findIndex(token => token.value === "=");
  const field = statement[equals - 1];
  if (!field || statement[0]?.value === "option") return;
  const first = /^(?:repeated|required|optional)$/u.test(statement[0]?.value ?? "") ? 1 : 0;
  const map = statement[first]?.value === "map" && statement[first + 1]?.value === "<";
  const type = statement.slice(map ? first + 4 : first, equals - (map ? 2 : 1)).map(t => t.value).join("");
  if (nativeName(field.value) || nativeName(type.split(".").at(-1) ?? "")) owner.violation ??= field.line;
  if (type && !/^(?:double|float|bool|string|bytes|(?:s?fixed|[su]?int)(?:32|64))$/u.test(type)) {
    owner.references.add(type);
  }
  const fallback = statement.findIndex(token => token.value === "default");
  if (fallback > equals) owner.violation ??= optionViolation(statement.slice(fallback + 2));
}

/** @param {string} file @param {Scope} parent @param {Tokens} header
 * @param {Declarations} types @param {Declaration[]} extensions @returns {Scope} */
function openScope(file, parent, header, types, extensions) {
  const kind = header[0]?.value;
  if (kind === "oneof") return parent;
  if (kind === "extend" && FILE_OPTIONS.test(header.slice(1).map(t => t.value).join(""))) {
    const option = declaration(file, parent.scope);
    extensions.push(option);
    return { scope: parent.scope, declaration: option };
  }
  const name = header[1]?.value;
  if (!name || (kind !== "message" && kind !== "enum")) return { scope: parent.scope };
  const scope = parent.scope ? parent.scope + "." + name : name;
  const item = declaration(file, scope);
  const entries = types.get(scope) ?? [];
  entries.push(item);
  types.set(scope, entries);
  return { scope, declaration: item };
}

/** @param {Declarations} types @param {string} scope @param {string} type */
function resolveType(types, scope, type) {
  if (type.startsWith(".")) return types.get(type.slice(1));
  let prefix = scope;
  while (prefix) {
    const local = types.get(prefix + "." + type);
    if (local) return local;
    const dot = prefix.lastIndexOf(".");
    if (dot < 0) break;
    prefix = prefix.slice(0, dot);
  }
  return types.get(type);
}

const closes = new Map([["{", "}"], ["[", "]"], ["<", ">"], ["(", ")"]]);

// Semicolons and braces inside an aggregate, including a field annotation,
// belong to its value. They must never change declaration scope.
/** @param {Tokens} tokens @param {number} start */
function optionEnd(tokens, start) {
  const stack = [];
  for (let i = start; i < tokens.length; i++) {
    const value = tokens[i]?.value ?? "";
    const close = closes.get(value);
    if (close) {
      if (stack.length >= MAX_DEPTH) return;
      stack.push(close);
    } else if (["}", "]", ">", ")"].includes(value)) {
      if (stack.pop() !== value) return;
    } else if (value === ";" && !stack.length) return i;
  }
}

/** @param {Tokens} tokens @param {import("./protobuf-lex.mjs").RejectAt} invalid */
function* statements(tokens, invalid) {
  let start = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    let value = token.value;
    if (value === "[" || (i === start && value === "option")) {
      const end = optionEnd(tokens, i);
      if (end === undefined) return invalid(token.line, "invalid or deeply nested protobuf option");
      i = end;
      value = ";";
    }
    if (value !== "{" && value !== "}" && value !== ";") continue;
    yield { value, line: token.line, header: tokens.slice(start, i) };
    start = i + 1;
  }
}

/** @param {Inputs} inputs */
function fileOptions(inputs) {
  /** @type {Declarations} */
  const types = new Map();
  /** @type {Declaration[]} */
  const extensions = [];
  /** @param {string} file @param {Tokens} tokens @param {import("./protobuf-lex.mjs").RejectAt} invalid */
  function index(file, tokens, invalid) {
    /** @type {Scope[]} */
    const stack = [];
    let pkg = "";
    for (const { value, line, header } of statements(tokens, invalid)) {
      const parent = stack.at(-1) ?? { scope: pkg };
      const kind = header[0]?.value;
      if (value === "{") {
        if (stack.length >= MAX_DEPTH) return invalid(line, "schema nesting limit exceeded");
        const scope = openScope(file, parent, header, types, extensions);
        if (scope.scope.length > MAX_QUALIFIED_NAME) return invalid(line, "schema name limit exceeded");
        stack.push(scope);
      } else if (value === "}") {
        if (!stack.pop()) return invalid(line, "unmatched schema delimiter");
      } else if (kind === "package" && !stack.length) {
        pkg = header.slice(1).map(t => t.value).join("");
        if (pkg.length > MAX_QUALIFIED_NAME || pkg.split(".").length > MAX_DEPTH) return invalid(line, "schema name limit exceeded");
      } else if (kind === "option" && !stack.length && header[1]?.value === "(") {
        const violation = optionViolation(header);
        if (violation) reportNativeViolation(inputs, file, violation, "options");
      } else if (parent.declaration) addField(parent.declaration, header);
    }
    if (stack.length) invalid(tokens.at(-1)?.line ?? 1, "unclosed schema declaration");
  }
  function check() {
    const reachable = new Set(extensions);
    for (const item of reachable) {
      if (item.violation) reportNativeViolation(inputs, item.file, item.violation, "options");
      for (const type of item.references) {
        for (const target of resolveType(types, item.scope, type) ?? []) reachable.add(target);
      }
    }
  }
  return { index, check };
}

/** @param {Inputs} inputs */
export function indexContracts(inputs) {
  const { trackedFiles, readText, fail, collector } = inputs;
  const schemas = [...trackedFiles].filter(path => path.endsWith(".proto"));
  /** @type {Index} */
  const contract = {
    schemas, joseSdkCodes: new Set(), names: new Map(), operations: new Set(),
    requests: new Set(), rpcPairs: new Set(), shapes: new Map(), fieldsByName: new Set(),
  };
  const options = fileOptions(inputs);
  for (const path of schemas) {
    const source = readText(path);
    /** @type {import("./protobuf-lex.mjs").RejectAt} */
    const rejectAt = (line, reason) => reject(fail, path, line, reason, collector);
    if (Buffer.byteLength(source) > MAX_SOURCE_BYTES || /[\0\uFFFD]/u.test(source)) {
      rejectAt(1, "invalid or oversized source");
      continue;
    }
    const schemaTokens = tokenize(source, "proto", rejectAt);
    options.index(path, schemaTokens, rejectAt);
    addSchema(path, schemaTokens, contract);
    if (path === "crates/proto/proto/reallyme/jose/v1/jose.proto") {
      contract.joseSdkCodes = positiveEnumDiscriminators(schemaTokens, "JoseSdkErrorCode");
    }
  }
  options.check();
  checkNativeGeneration(inputs, schemas.length > 0);
  return contract;
}
