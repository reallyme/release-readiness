// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { hasGeneratorHeader, MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { rustTokenGroups, rustTokens } from "./rust-native-declarations.mjs";

// A local emitter may live in a helper with no generator-specific name.
// Require both a descriptor field projection and a concrete binding to
// a Rust trait object. A provider in an operation body or an ABI function
// pointer does not turn an ordinary wire field into a runtime dependency.
/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens */

/** @param {Tokens} tokens @param {number} index */
function runtimeField(tokens, index) {
  const type = tokens[index]?.literal;
  if (!type || !/\bdyn\s+(?:::)?[A-Za-z_]\w*/u.test(type) || tokens[index - 1]?.value !== ",") return false;
  const source = tokens[index - 2]?.literal;
  if (!source) return false;
  // (field_name, placeholder_message, rust_type)
  if (/^[A-Z]\w*Binding$/u.test(source)) {
    return tokens[index - 3]?.value === "," && /^[a-z_]\w*$/u.test(tokens[index - 4]?.literal ?? "");
  }
  // (Message.field, (descriptor_kind, rust_type, repeated))
  return source === "TYPE_BYTES" && ["[", "("].includes(tokens[index - 3]?.value ?? "") &&
    [",", ":"].includes(tokens[index - 4]?.value ?? "") &&
    /^(?:\w+\.)+[a-z_]\w*$/u.test(tokens[index - 5]?.literal ?? "");
}

// Split Python plugins often hand the driver an in-memory inventory. A
// generic filename, no filesystem write and a separate transport projection
// cannot hide a signature built from private option selectors.
/** @param {Tokens} tokens */
function signatureInventory(tokens) {
  const output = tokens.find(t => t.literal?.endsWith(".native-api.json"));
  if (!output) return;
  const keys = new Set(tokens.filter((_, i) => tokens[i + 1]?.value === ":").map(t => t.literal));
  if (!keys.has("probe") || !keys.has("declaration")) return;
  const provider = tokens.some(t => /\bdyn\s+(?:::)?[A-Za-z_]\w*/u.test(t.literal ?? ""));
  const selectors = tokens.some(t => /^\.?google\.protobuf\.EnumValueOptions$/u.test(t.literal ?? ""));
  if (!provider && !selectors) return;
  // The output must actually include a declaration template. A verifier
  // reading the inventory or calling an existing RPC is independent.
  if (tokens.some(t => /\bpub\s+(?:(?:async|const)\s+)?(?:trait|fn)\b/u.test(t.literal ?? ""))) return output;
  if (provider && tokens.some(t => t.literal?.includes("fn verify"))) return output;
}

/** @param {Tokens} tokens */
export function runtimeBinding(tokens) {
  const inventory = signatureInventory(tokens);
  if (inventory) return inventory;
  if (!tokens.some(t => /\bpub\s+struct\b/u.test(t.literal ?? ""))) return;
  if (!tokens.some(t => t.value === "field" || t.value === "fields")) return;
  return tokens.find((_, i) => runtimeField(tokens, i));
}

// A generic parameter can occupy a field directly, inside a payload
// type, or as the parameter list of a generated Rust alias.
/** @param {string} target @param {ReadonlySet<string | undefined>} parameters @param {boolean} aliases */
function nativeTypeBinding(target, parameters, aliases) {
  if (/^&'\w+\s|^<'\w+>$/u.test(target)) return true;
  if (aliases && parameters.has(target)) return true;
  const parameter = /^(?:[\w:]+<([A-Z])>|([A-Z]))$/u.exec(target);
  return !!parameter && parameters.has("<" + (parameter[1] ?? parameter[2]) + ">");
}

// A generator can encode Rust types as a dictionary of empty protobuf
// messages. Record only concrete bindings for the exact schemas it reads.
// A field named "borrowed" or a lifetime in a wire adapter proves neither.
/** @typedef {Map<string, Set<string>[]>} Bindings */
/** @param {Bindings} bindings @param {Tokens} tokens */
export function collectBindings(bindings, tokens) {
  if (!tokens.some(t => t.literal?.endsWith(".rs"))) return;
  const schemas = new Set(tokens.map(t => t.literal).filter(path => path?.endsWith(".proto")));
  if (!schemas.size) return;
  const parameters = new Set(tokens.map(t => t.literal).filter(text => /^<[A-Z]>$/u.test(text ?? "")));
  const aliases = tokens.some(t => t.literal?.includes("pub type "));
  const exports = tokens.some(t => t.literal?.includes("pub use ")) &&
    tokens.some((t, i) => t.literal === "From" && tokens[i + 1]?.value === "+");
  const selectors = new Set();
  for (const [i, token] of tokens.entries()) {
    const name = token.literal ?? token.value;
    if (exports && /^[A-Z]\w*Exports$/u.test(name)) selectors.add(name + ".From*");
    if (aliases && /^(?:ResultOf|AliasOf)\.[A-Z]\w*$/u.test(name)) selectors.add(name);
    if (!/^\.?(?:[A-Z]\w*\.)*[A-Z]\w*$/u.test(name) || ![":", ","].includes(tokens[i + 1]?.value ?? "")) continue;
    const type = tokens[i + 2]?.value === "[" ? tokens[i + 3] : tokens[i + 2];
    const target = type?.literal ?? "";
    if (nativeTypeBinding(target, parameters, aliases)) selectors.add(name.replace(/^\./u, ""));
  }
  if (!selectors.size) return;
  for (const literal of schemas) {
    if (!literal) continue;
    if (!bindings.has(literal)) bindings.set(literal, []);
    bindings.get(literal)?.push(selectors);
  }
}

// Inspect the emitted Rust as well as the driver. The public signature is
// available even when several helpers assemble the Rust text. Wire serializers
// and FFI callbacks do not prove that the generator chose a local provider.
/** @typedef {import("./protobuf-native-policy.mjs").Inputs} Inputs */

/** @param {Inputs} inputs */
function authoredTraits(inputs) {
  /** @type {Set<string>} */
  const traits = new Set();
  for (const path of inputs.trackedFiles) {
    if (!path.endsWith(".rs") || GENERATED.test(path) || /(?:^|\/)(?:tests?|fixtures)\//u.test(path)) continue;
    const source = inputs.readText(path);
    if (!source.includes("trait") || hasGeneratorHeader(source, true) || Buffer.byteLength(source) > MAX_SOURCE_BYTES) continue;
    const module = posix.basename(path, ".rs");
    const owner = module === "mod" ? posix.basename(posix.dirname(path)) : module;
    const tokens = rustTokens(source);
    for (const [i, token] of tokens.entries()) {
      if (token.value !== "trait") continue;
      const name = tokens[i + 1]?.value;
      if (name && /^\w+$/u.test(name)) {
        traits.add(name);
        traits.add(owner + "::" + name);
      }
    }
  }
  return traits;
}

/** @param {Tokens} tokens @param {number} index @param {ReadonlySet<string>} traits */
function localTrait(tokens, index, traits) {
  let i = index;
  const root = tokens[i]?.value;
  while (tokens[i + 1]?.value === ":" && tokens[i + 2]?.value === ":") i += 3;
  const name = tokens[i]?.value;
  if (i !== index && !["crate", "self", "super"].includes(root ?? "")) {
    return traits.has(tokens[i - 3]?.value + "::" + name);
  }
  return traits.has(name ?? "");
}

// Check one field or parameter type. Ownership, optionality and array
// cardinality do not turn a live trait object into a protocol value.
// Stop at the declaration boundary so private fields, initializers and
// callback signatures cannot supply evidence for an adjacent public field.
/** @param {Tokens} tokens @param {number} index @param {ReadonlySet<string>} traits */
function localProvider(tokens, index, traits) {
  if (tokens[index]?.value !== ":" || tokens[index - 1]?.value === ":") return false;
  // A field separator may itself be followed by an absolute path.
  if (tokens[index + 1]?.value === ":" && tokens[index + 2]?.value !== ":") return false;
  let depth = 0;
  for (let i = index + 1; i < tokens.length; i++) {
    const word = tokens[i]?.value;
    if (word === "dyn" || word === "impl") return localTrait(tokens, i + 1, traits);
    if (word === "<" || word === "[" || word === "(") depth++;
    if (word === ">" || word === "]" || word === ")") depth--;
    if (depth < 0 || (word === "," && depth === 0) ||
        [";", "{", "}", "=", "!", "fn", "extern", "pub"].includes(word ?? "")) break;
  }
  return false;
}

/** @param {Tokens} tokens @param {Map<number, number>} groups @param {number} index @param {ReadonlySet<string>} traits */
function providerDeclaration(tokens, groups, index, traits) {
  let cursor = index + 1;
  if (tokens[cursor]?.value === "(") cursor = (groups.get(cursor) ?? cursor) + 1;
  if (localProvider(tokens, cursor + 1, traits)) return true;
  while (["const", "async", "unsafe"].includes(tokens[cursor]?.value ?? "")) cursor++;
  if (tokens[cursor]?.value !== "fn") return false;
  // Only inspect formal arguments. An implementation may use a provider
  // internally without exposing it to a caller.
  for (cursor += 2; cursor < tokens.length; cursor++) {
    const word = tokens[cursor]?.value;
    if (word === "(") break;
    if (word === "{" || word === ";" || word === "pub" || word === "}") return false;
  }
  const end = groups.get(cursor);
  if (!end) return false;
  for (let i = cursor + 1; i < end; i++) {
    if (localProvider(tokens, i, traits)) return true;
    i = groups.get(i) ?? i;
  }
  return false;
}

const GENERATED = /(?:^|\/)(?:generated(?:_\w+)?|gen)\//u;

/** @param {Inputs} inputs @param {(file:string, line:number) => void} report */
export function checkProviderDeclarations(inputs, report) {
  let traits;
  for (const file of inputs.trackedFiles) {
    if (!file.endsWith(".rs")) continue;
    const source = inputs.readText(file);
    if (!GENERATED.test(file) && !hasGeneratorHeader(source, true)) continue;
    if (!/\b(?:dyn|impl)\b/u.test(source)) continue;
    traits ??= authoredTraits(inputs);
    if (!traits.size || Buffer.byteLength(source) > MAX_SOURCE_BYTES) continue;
    const tokens = rustTokens(source);
    const groups = rustTokenGroups(tokens);
    if (!groups) continue;
    for (const [index, token] of tokens.entries()) {
      if (token.value === "pub" && providerDeclaration(tokens, groups, index, traits)) {
        report(file, token.line);
        break;
      }
    }
  }
}

// A complete parameter list taken from an operation record carries more
// than a wire name or field type. An unqualified variable alone can also
// be a list of ABI arguments or a fixed mapping of fields to byte slices.
const CALL_TABLE = /\bpub\s+(?:(?:const|async|unsafe)\s+)*fn\s+(?:\w+|\$?\{[\w.]+\})\s*\(\s*\$?\{(?:\w+\.)+(?:args|arguments|params|parameters)\}\s*\)/u;

/** @param {Tokens} tokens @param {number} index */
export function splicesParameters(tokens, index) {
  const start = tokens[index]?.literal ?? "";
  if (CALL_TABLE.test(start)) return true;
  if (!/\bfn\s/u.test(start)) return false;
  // Reconstruct only a name and a parameter slot joined by direct string
  // concatenation. Never search the function body for an argument list.
  let header = start;
  let cursor = index;
  for (let part = 0; part < 2; part++) {
    if (tokens[cursor + 1]?.value !== "+") return false;
    cursor += 2;
    const begin = cursor;
    while (tokens[cursor + 1]?.value === ".") cursor += 2;
    const after = tokens[cursor + 2]?.literal;
    if (tokens[cursor + 1]?.value !== "+" || after === undefined) return false;
    header += "{" + tokens.slice(begin, cursor + 1).map(t => t.value).join("") + "}" + after;
    if (CALL_TABLE.test(header)) return true;
    cursor += 2;
  }
  return false;
}

// Type-only option values can carry Rust calling conventions without a
// named function. Keep an ordinary RPC arrow or an ampersand in prose valid.
/** @param {string} text */
export function rustTypeOption(text) {
  if (/\)\s*->/u.test(text) && /(?:\bfn\s*\(|[(,:]\s*&\s*(?:\w|\[))/u.test(text)) return true;
  if (/^\s*&mut\s+(?:\w|\[)/u.test(text)) return true;
  if (/\bimpl\s+(?:\w+::)*[A-Z]\w*/u.test(text)) return true;
  if (/\bwhere\s+\w+\s*:\s*(?:\w+::)*[A-Z]\w*/u.test(text)) return true;
  return /^\s*[A-Z]\w*\s*:\s*(?:\w+::)*[A-Z]\w*\s*\+\s*[A-Z]\w*/u.test(text);
}
