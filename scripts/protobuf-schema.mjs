// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { MAX_DEPTH, MAX_SOURCE_BYTES, reject, tokenize } from "./protobuf-lex.mjs";
import { sha256String } from "./provenance-inventory.mjs";
import { addSchema } from "./protobuf-ownership.mjs";
import { rustTypeOption } from "./protobuf-rust-fields.mjs";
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
/** @typedef {{file: string, scope: string, emptyLine?: number, references: Set<string>, signature: Set<string>, markerLine?: number, markerType?: string, convention?: number, violation?: number}} Declaration
 * @typedef {Readonly<{scope: string, declaration?: Declaration}>} Scope
 * @typedef {Map<string, Declaration[]>} Declarations
 */

/** @param {string} file @param {string} scope @returns {Declaration} */
function declaration(file, scope) {
  return { file, scope, references: new Set(), signature: new Set() };
}

// Name lookup strips package and enclosing types one component at a time.
// Bound both the prefix length and the number of candidate scopes.
const MAX_QUALIFIED_NAME = 4096;
const VALUE_OPTIONS = /^\.?google\.protobuf\.EnumValueOptions$/u;
const FILE_OPTIONS = /^\.?google\.protobuf\.FileOptions$/u;
const CONVENTIONS = new Set([
  "trait", "traits", "traitname", "traitbound", "traitbounds", "supertrait", "supertraits", "outlives",
  "borrow", "borrows", "borrowing", "borrowed", "borrowmut", "borrowmode", "borrowkind", "borrowfield",
  "borrowself", "borrowreceiver", "borrowinput", "borrowoutput", "borrowresult", "borrowreturn",
  "borrowedreceiver", "mutablereceiver", "whereclause", "pubfn", "pubfnimpl", "fnimpl", "methodimpl",
  "fnsignature", "functionsignature", "methodsignature", "operationsignature", "traitimpl", "traitmethod", "traitmethods",
  "lifetimeparam", "lifetimeparams", "lifetimeparameter", "lifetimeparameters", "lifetimebounds",
  "plainconstructor", "functionimpl", "implfn", "implname", "implfunction", "implmethod", "impltarget", "implsymbol", "shim", "shims",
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

// The published Buffa options declare capabilities for several languages.
// Only the exact upstream definition is trusted. Consumer settings, including
// port traits, still undergo the ordinary option checks.
const BUFFA_OPTIONS = "544906883afa7fa900628393cf191a2a77ce17f4b5a8a71f445c59d6beb227da";

/** @param {Tokens} tokens */
function wireViews(tokens) {
  const views = new Set();
  let pkg = "";
  let depth = 0;
  let message;
  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i]?.value;
    if (word === "{") depth++;
    else if (word === "}") depth--;
    if (!depth && word === "package") {
      pkg = ".";
      while (++i < tokens.length && tokens[i]?.value !== ";") pkg += tokens[i]?.value;
      pkg += ".";
    }
    if (!depth && word === "enum") views.add(pkg + tokens[i + 1]?.value);
    if (!depth && word === "message") message = pkg + tokens[i + 1]?.value;
    if (message && depth === 1 && word === "oneof") views.add(message + "." + tokens[i + 1]?.value);
    if (!depth && word === "}") message = undefined;
  }
  return views;
}

// A shared view must point directly to an enum or oneof in this schema.
// Check only the group name here. Its members are scanned independently.
/** @param {Tokens} statement @param {number} i @param {ReadonlySet<string>} views */
function viewSource(statement, i, views) {
  if (!views.size || statement.slice(0, 12).map(t => t.value).join("") !== "option(buffa.ext.file).adapters={") return false;
  const block = statement.slice(i, i + 23);
  if (block.map(t => t.literal === undefined ? t.value : "_").slice(0, 12).join(" ") !==
      "borrowed { file : _ name : _ source { kind :") return false;
  const key = block[15]?.literal;
  if (!key || block[14]?.value !== ":") return false;
  if (block[12]?.value === "NATIVE_BORROWED_SOURCE_ENUM") {
    return block[13]?.value === "source" && block[16]?.value === "}" && views.has(key);
  }
  return block[12]?.value === "NATIVE_BORROWED_SOURCE_ONEOF" && block[13]?.value === "message" &&
    block[16]?.value === "name" && block[17]?.value === ":" && block[19]?.value === "}" &&
    views.has(key + "." + block[18]?.literal);
}

// Protobuf concatenates adjacent literals even across comments. Restrict the
// scan to custom file options so imports and field-level options cannot match.
/** @param {Tokens} statement @param {ReadonlySet<string>} [views] @returns {number | undefined} */
function optionViolation(statement, views = new Set()) {
  for (let i = 0; i < statement.length; i++) {
    const token = statement[i];
    if (!token) continue;
    if (token.literal === undefined) {
      // Namespace segments and enum values can share names with the DSL.
      const after = statement[i + 1]?.value;
      if (token.value === "borrowed" && viewSource(statement, i, views)) continue;
      if (after && [")", "=", ":", "{", "<"].includes(after) && nativeName(token.value)) return token.line;
      continue;
    }
    const field = statement[i - 2]?.value;
    let text = decodeEscapes(token.literal);
    while (statement[i + 1]?.literal !== undefined) text += decodeEscapes(statement[++i]?.literal ?? "");
    if (RUST_SYNTAX.test(text) || rustTypeOption(text)) return token.line;
    if (field === "generics" && /^<\s*[A-Z]\w*\b/u.test(text)) return token.line;
  }
}

// These roles select Rust receivers, parameters or return conventions. Require
// a path from an option extension before interpreting them as a call table.
const RUST_OPTION_VALUE = /_(?:RECEIVER_(?:SHARED|BORROW|MUTABLE)|(?:SIGNATURE|RETURN)_BORROWED_\w+|SIGNATURE_SHARED_\w+_REF|(?:RESULT|ARGUMENT|MODE)_BORROW(?:ED)?(?:_\w+)?|MODE_ASYNC_FREE)$/u;

/** @param {Declaration} owner @param {Tokens[number]} field @param {boolean} enumValue */
function checkSignature(owner, field, enumValue) {
  // An enum can encode dispatch and borrowing just as a string can.
  // Keep ordinary service selectors and resource limits independent.
  if (enumValue && /(?:^|_)(?:BORROWED_(?:ENV|CONTENTS_RESULT)|BORROW_RECEIVER|RECEIVER_SHARED|RECEIVER_MUTABLE)$/u.test(field.value)) {
    owner.violation ??= field.line;
  }
  if (enumValue && RUST_OPTION_VALUE.test(field.value)) owner.convention ??= field.line;
  // A shared mode alone is common for wire-level resources. A separate
  // constructor on the same API table establishes receiver selection.
  if (enumValue && /_API_MODE_(?:CONSTRUCTOR|SHARED)$/u.test(field.value)) {
    owner.signature.add(field.value);
    const prefix = field.value.slice(0, field.value.lastIndexOf("_") + 1);
    if (owner.signature.has(prefix + "CONSTRUCTOR") && owner.signature.has(prefix + "SHARED")) {
      owner.convention ??= field.line;
    }
  }
  if (enumValue && /_OPERATION_(?:AS_STR|NEW_FOR_FIELD)$/u.test(field.value)) owner.violation ??= field.line;
  // Renaming a wire message can preserve its language spelling. Supplying
  // the underlying Rust type instead defines a separate native alias.
  if (field.value === "rust_type" && /(?:^|\.)(?:Rust|Native)Alias$/u.test(owner.scope)) {
    owner.violation ??= field.line;
  }
  const role = field.value.toLowerCase();
  if (["name", "owner", "input", "arguments", "result", "output"].includes(role)) owner.signature.add(role);
  const shape = owner.signature;
  if (shape.has("owner") && shape.has("name") && (shape.has("input") || shape.has("arguments")) &&
      (shape.has("result") || shape.has("output"))) owner.violation ??= field.line;
}

/** @param {Declaration} owner @param {Tokens} statement */
function addField(owner, statement) {
  delete owner.emptyLine;
  const equals = statement.findIndex(token => token.value === "=");
  const field = statement[equals - 1];
  if (!field || statement[0]?.value === "option") return;
  checkSignature(owner, field, equals === 1);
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
 * @param {Declarations} types @param {Declaration[]} extensions @param {Declaration[]} values @returns {Scope} */
function openScope(file, parent, header, types, extensions, values) {
  const kind = header[0]?.value;
  if (parent.declaration) delete parent.declaration.emptyLine;
  if (kind === "oneof") return parent;
  const target = kind === "extend" ? header.slice(1).map(t => t.value).join("") : "";
  if (FILE_OPTIONS.test(target) || VALUE_OPTIONS.test(target)) {
    const option = declaration(file, parent.scope);
    if (VALUE_OPTIONS.test(target)) values.push(option);
    else extensions.push(option);
    return { scope: parent.scope, declaration: option };
  }
  const name = header[1]?.value;
  if (!name || (kind !== "message" && kind !== "enum")) return { scope: parent.scope };
  const scope = parent.scope ? parent.scope + "." + name : name;
  const item = declaration(file, scope);
  if (kind === "message") item.emptyLine = header[1]?.line;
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

// Some native tables split the call and the receiver into sibling types.
/** @param {Declaration} table @param {Tokens} header */
function markReceiver(table, header) {
  const [type, field, eq, number] = header;
  if (type && /Call$/u.test(table.scope) && /^(?:Shared|Exclusive|Owned)Receiver$/u.test(type.value) &&
      field?.value === "receiver" && eq?.value === "=" && number?.value === "1") {
    table.markerLine = type.line;
    table.markerType = type.value;
  }
}

/** @param {readonly Scope[]} stack @param {Tokens} header */
function markReturnSlot(stack, header) {
  const table = stack[0]?.declaration;
  if (!table || table.markerLine) return;
  const [type, field, eq, number] = header;
  if (!type || !field) return;
  if (stack.length === 1) return markReceiver(table, header);
  if (/(?:^|\.)NativeOperations$/u.test(table.scope) && type.value === "Types" &&
      field.value === "." && header[3]?.value === "returns" && header[4]?.value === "=" &&
      header[5]?.value === "1") {
    table.markerType = "Types";
  } else if (eq?.value === "=" && /(?:^|\.)\w+Operations$/u.test(table.scope) &&
      field.value === "returns" && number?.value === "1") {
    table.markerType = type.value;
  } else if (eq?.value === "=" && /(?:^|\.)\w+(?:Access|Records)$/u.test(table.scope) &&
      /^Borrowed[A-Z]/u.test(type.value)) {
    table.markerType = type.value;
  } else return;
  table.markerLine = type.line;
}

// Resolve the field before consulting an emitter. An imported wire type,
// an unused empty declaration or a similarly named record carrying data
// cannot establish a Rust ownership convention.
/** @typedef {ReturnType<typeof checkNativeGeneration>} Bindings */
/** @param {Declaration} owner @param {Declarations} types @param {Bindings} bindings */
function mappedMarker(owner, types, bindings) {
  if (!bindings.size || !owner.scope.split(".").includes("native")) return;
  for (const type of owner.references) {
    const matches = resolveType(types, owner.scope, type);
    const target = matches?.[0];
    if (!target?.emptyLine || matches?.length !== 1 || target.file !== owner.file) continue;
    const parts = target.scope.split(".");
    const leaf = parts.at(-1) ?? "";
    const qualified = parts.slice(-2).join(".");
    const from = /^From[A-Z]/u.test(leaf) ? parts.at(-2) + ".From*" : "";
    // Descriptor paths are relative to the generator's protobuf import root.
    for (let path = owner.file; path; path = path.slice(path.indexOf("/") + 1)) {
      if (bindings.get(path)?.some(keys => keys.has(leaf) || keys.has(qualified) || keys.has(from))) return target.emptyLine;
      if (!path.includes("/")) break;
    }
  }
}

// Only a locally declared type dictionary can turn a return slot or a
// borrowed getter into a call table. Imported wire records stay independent.
/** @param {Inputs} inputs @param {Declarations} types @param {Bindings} bindings */
function checkMarkerTables(inputs, types, bindings) {
  const reported = new Set();
  for (const [name, entries] of types) {
    for (const entry of entries) {
      if (reported.has(entry.file)) continue;
      const marker = mappedMarker(entry, types, bindings);
      const at = marker ?? entry.markerLine;
      if (!at) continue;
      const scope = name.endsWith("Call") ? name.slice(0, name.lastIndexOf(".") + 1) : name + ".";
      if (!marker && !types.get(scope + entry.markerType)?.some(t => t.file === entry.file)) continue;
      reported.add(entry.file);
      reportNativeViolation(inputs, entry.file, at, "markers");
    }
  }
}

// A method-level key ownership switch is still a Rust borrowing convention.
// Leave unrelated method options (including wire signatures) alone.
/** @param {Inputs} inputs @param {string} file @param {Tokens} tokens */
function methodOptions(inputs, file, tokens) {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.value !== "extend") continue;
    const name = tokens.slice(i + 1, i + 8).map(t => t.value).join("");
    if (!/^\.?google\.protobuf\.MethodOptions\{/u.test(name)) continue;
    for (; i < tokens.length && tokens[i]?.value !== "}"; i++) {
      const token = tokens[i];
      if (token?.value === "borrow_key" && tokens[i + 1]?.value === "=") {
        reportNativeViolation(inputs, file, token.line, "markers");
      }
    }
  }
}

// Only Rust-specific convention values are significant on enum options.
// General enums may carry service selectors or wire-level resource policies.
/** @param {Inputs} inputs @param {Declarations} types @param {Declaration[]} values */
function checkConventionOptions(inputs, types, values) {
  const reachable = new Set(values);
  for (const option of reachable) {
    if (option.convention) reportNativeViolation(inputs, option.file, option.convention, "markers");
    for (const name of option.references) {
      for (const target of resolveType(types, option.scope, name) ?? []) reachable.add(target);
    }
  }
}

/** @param {Inputs} inputs */
function fileOptions(inputs) {
  /** @type {Declarations} */
  const types = new Map();
  /** @type {Declaration[]} */
  const extensions = [];
  /** @type {Declaration[]} */
  const values = [];
  const shared = [...inputs.trackedFiles].some(path => /(?:^|\/)buffa\/ext\/options\.proto$/u.test(path) &&
    sha256String(inputs.readText(path)) === BUFFA_OPTIONS);
  /** @param {string} file @param {Tokens} tokens @param {import("./protobuf-lex.mjs").RejectAt} invalid */
  function index(file, tokens, invalid) {
    /** @type {Scope[]} */
    const stack = [];
    const views = shared && tokens.some(t => t.literal === "buffa/ext/options.proto") ? wireViews(tokens) : undefined;
    let pkg = "";
    for (const { value, line, header } of statements(tokens, invalid)) {
      const parent = stack.at(-1) ?? { scope: pkg };
      const kind = header[0]?.value;
      if (value === "{") {
        if (stack.length >= MAX_DEPTH) return invalid(line, "schema nesting limit exceeded");
        const scope = openScope(file, parent, header, types, extensions, values);
        if (scope.scope.length > MAX_QUALIFIED_NAME) return invalid(line, "schema name limit exceeded");
        stack.push(scope);
      } else if (value === "}") {
        if (!stack.pop()) return invalid(line, "unmatched schema delimiter");
      } else if (kind === "package" && !stack.length) {
        pkg = header.slice(1).map(t => t.value).join("");
        if (pkg.length > MAX_QUALIFIED_NAME || pkg.split(".").length > MAX_DEPTH) return invalid(line, "schema name limit exceeded");
      } else if (kind === "option" && !stack.length && header[1]?.value === "(") {
        const violation = optionViolation(header, views);
        if (violation) reportNativeViolation(inputs, file, violation, "options");
      } else if (parent.declaration) {
        addField(parent.declaration, header);
        markReturnSlot(stack, header);
      }
    }
    if (stack.length) invalid(tokens.at(-1)?.line ?? 1, "unclosed schema declaration");
  }
  /** @param {Bindings} bindings */
  function check(bindings) {
    checkMarkerTables(inputs, types, bindings);
    checkConventionOptions(inputs, types, values);
    const reachable = new Set(extensions);
    for (const item of reachable) {
      const line = item.violation ?? item.convention;
      if (line) reportNativeViolation(inputs, item.file, line, "options");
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
    const directive = /^([ \t]*\/\/[ \t]*Rust (?:signatures|callbacks):[^\n]+\.rs[^\n]*\n)[ \t]*\/\/[ \t]+(?:\[[\w-]+\] )?(?:[A-Z]\w*::)?[a-z_]\w*\([^\n]*\)[ \t]*->/mu.exec(source);
    if (directive) reportNativeViolation(inputs, path, source.slice(0, directive.index).split("\n").length, "markers");
    methodOptions(inputs, path, schemaTokens);
    if (!/(?:^|\/)buffa\/ext\/options\.proto$/u.test(path) || sha256String(source) !== BUFFA_OPTIONS) {
      options.index(path, schemaTokens, rejectAt);
    }
    addSchema(path, schemaTokens, contract);
    if (path === "crates/proto/proto/reallyme/jose/v1/jose.proto") {
      contract.joseSdkCodes = positiveEnumDiscriminators(schemaTokens, "JoseSdkErrorCode");
    }
  }
  options.check(checkNativeGeneration(inputs, schemas.length > 0));
  return contract;
}
