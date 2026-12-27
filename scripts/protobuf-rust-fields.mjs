// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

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
