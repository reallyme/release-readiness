// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

// Only an attribute attached to this declaration can authorize an export.
// Looking at the whole file would also exempt unrelated public functions.
function rustAttributes(tokens, start, rejectAt, maxDepth) {
  const attributes = [];
  let cursor = start;
  while (tokens[cursor]?.value === "#" && tokens[cursor + 1]?.value === "[") {
    cursor += 2;
    const begin = cursor;
    let depth = 1;
    while (cursor < tokens.length && depth > 0) {
      if (tokens[cursor].value === "[") depth++;
      if (tokens[cursor].value === "]") depth--;
      if (depth > maxDepth) rejectAt(tokens[cursor].line, "attribute nesting limit exceeded");
      cursor++;
    }
    if (depth) rejectAt(tokens[start].line, "unterminated attribute");
    attributes.push(tokens.slice(begin, cursor - 1));
  }
  return { attributes, item: cursor };
}

// Match the declaration itself, including parameter names, type paths, safety,
// linkage and return type. Never use a name alone as evidence of a binding.
function signature(tokens, fn, abi, unsafe, symbol) {
  const name = tokens[fn + 1]?.value;
  if (tokens[fn]?.value !== "fn" || !/^[a-zA-Z_]\w*$/u.test(name ?? "") ||
      tokens[fn + 2]?.value !== "(") return undefined;
  const parts = [];
  let depth = 0;
  for (let i = fn + 2; i < tokens.length; i++) {
    const { value, literal } = tokens[i];
    if (depth === 0 && (value === "{" || value === ";")) {
      return {
        key: JSON.stringify([abi, abi === "wasm" ? [name, symbol] : symbol ?? name]),
        signature: JSON.stringify([unsafe, name, parts]),
        end: i,
      };
    }
    // Fail closed on macro-expanded or incomplete signatures.
    if (["#", "!", "{", "}", "fn", "pub"].includes(value)) return undefined;
    if (value === "(") depth++;
    if (value === ")") depth--;
    if (depth < 0) return undefined;
    if (value === "," && tokens[i + 1]?.value === ")") continue;
    parts.push(literal === undefined ? value : [literal]);
  }
  return undefined;
}

function linkage(attributes) {
  let result;
  for (const attr of attributes) {
    const text = attr.map((token) => token.value).join(" ");
    let link;
    if (/^(?:no_mangle|unsafe \( no_mangle \))$/u.test(text)) {
      link = { kind: "native" };
    } else if (/^(?:export_name = <literal>|unsafe \( export_name = <literal> \))$/u.test(text)) {
      const symbol = attr.find((token) => token.literal !== undefined)?.literal;
      if (!/^[a-zA-Z_]\w*$/u.test(symbol ?? "")) return { kind: "unsupported" };
      link = { kind: "native", symbol };
    } else if (/^(?:wasm_bindgen : : )?wasm_bindgen(?: \( .* \))?$/u.test(text)) {
      // All options, including js_name and namespace, affect the JS contract.
      link = { kind: "wasm", symbol: JSON.stringify(attr.map(({ value, literal }) => [value, literal])) };
    } else if (/\b(?:no_mangle|export_name|wasm_bindgen)\b/u.test(text)) {
      return { kind: "unsupported" };
    }
    if (link && result) return { kind: "unsupported" };
    if (link) result = link;
  }
  return result;
}

function exportedFunction(tokens, item, link) {
  if (tokens[item]?.value !== "pub" || link?.kind === "unsupported") return undefined;
  let cursor = item + 1;
  const unsafe = tokens[cursor]?.value === "unsafe";
  if (unsafe) cursor++;
  let abi = "wasm";
  if (link?.kind !== "wasm") {
    abi = tokens[cursor + 1]?.literal;
    if (tokens[cursor]?.value !== "extern" || !["C", "system"].includes(abi)) return undefined;
    cursor += 2;
  }
  const entry = signature(tokens, cursor, abi, unsafe, link?.symbol);
  return entry && { ...entry, fn: cursor };
}

function recordDeclaration(index, entry, rejectAt, line) {
  const previous = index.get(entry.key);
  if (previous !== undefined && previous !== entry.signature) {
    rejectAt(line, "conflicting generated native declarations");
  }
  index.set(entry.key, entry.signature);
}

// Only collect top-level generated declarations. An identically named item
// inside a test module, macro body or disabled branch cannot grant permission.
export function indexGeneratedRust(tokens, index, rejectAt, maxDepth) {
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i].value;
    if (["{", "[", "("].includes(value)) depth++;
    if (["}", "]", ")"].includes(value)) depth--;
    if (depth !== 0 || !["#", "pub", "extern"].includes(value)) continue;
    // Inner conditions can disable the whole file. Do not use it as proof.
    if (value === "#" && tokens[i + 1]?.value === "!" &&
        ["cfg", "cfg_attr"].includes(tokens[i + 3]?.value)) return;
    const { item, attributes } = rustAttributes(tokens, i, rejectAt, maxDepth);
    i = item;
    if (attributes.some((attr) => ["cfg", "cfg_attr"].includes(attr[0]?.value))) {
      // A conditional symbol is not evidence for an unconditional binding.
      while (i < tokens.length && ![";", "{"].includes(tokens[i].value)) i++;
      if (tokens[i]?.value === "{") depth++;
      continue;
    }
    const entry = exportedFunction(tokens, item, linkage(attributes));
    if (entry) {
      recordDeclaration(index, entry, rejectAt, tokens[item].line);
      i = entry.end - 1;
      continue;
    }
    if (tokens[item]?.value !== "extern" || tokens[item + 2]?.value !== "{") continue;
    const abi = tokens[item + 1].literal;
    if (!["C", "system"].includes(abi)) continue;
    let cursor = item + 3;
    while (tokens[cursor]?.value === "pub") {
      const safe = tokens[cursor + 1]?.value === "safe";
      const explicit = safe || tokens[cursor + 1]?.value === "unsafe";
      const fn = cursor + (explicit ? 2 : 1);
      const declaration = signature(tokens, fn, abi, !safe);
      if (!declaration || tokens[declaration.end].value !== ";") break;
      recordDeclaration(index, declaration, rejectAt, tokens[cursor].line);
      cursor = declaration.end + 1;
    }
  }
}

function nativeDeclarations(tokens, rejectAt, maxDepth, index) {
  const exports = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== "#" || tokens[i + 1]?.value !== "[") continue;
    const line = tokens[i].line;
    const { attributes, item } = rustAttributes(tokens, i, rejectAt, maxDepth);
    i = item - 1;
    const link = linkage(attributes);
    if (!link) continue;
    const declaration = exportedFunction(tokens, item, link);
    if (!declaration || tokens[declaration.end].value !== "{" ||
        index.get(declaration.key) !== declaration.signature) {
      rejectAt(line, "handwritten public API without matching generated native declaration");
    }
    exports.add(item);
    exports.add(declaration.fn);
  }
  return exports;
}

// RFC 8785 operates on generic JSON values. These are algorithm inputs, not
// application records. No other JCS module may opt into a general JSON codec.
function jcsPrimitive(path, tokens, index) {
  const value = tokens[index].value;
  if (path === "crates/jcs/src/canonicalize.rs") {
    return value === "serde_json" && tokens[index + 1]?.value === ":" && tokens[index + 2]?.value === ":" &&
      ["Value", "Map", "Number"].includes(tokens[index + 3]?.value) &&
      tokens[index + 4]?.value !== ":";
  }
  if (path !== "crates/jcs/src/parse_json.rs") return false;
  if (value === "Deserializer") {
    // Only the Serde trait import and the qualified probe below need this name.
    if (tokens[index - 3]?.value === "serde_json") return true;
    const prefix = tokens.slice(Math.max(0, index - 8), index).map((token) => token.value).join(" ");
    return /use serde : : de : :(?: \{)?$/u.test(prefix);
  }
  if (value !== "serde_json") return false;
  // The number-representation probe only parses a literal, never caller input.
  return tokens.slice(index, index + 10).map((token) => token.value).join(" ") ===
    "serde_json : : Deserializer : : from_str ( <literal> )";
}

export function rustSourcePolicy(path, tokens, rejectAt, maxDepth, index) {
  const bindings = nativeDeclarations(tokens, rejectAt, maxDepth, index);
  return {
    isExport: (position) => bindings.has(position),
    jsonPrimitive: (position) => jcsPrimitive(path, tokens, position),
  };
}
