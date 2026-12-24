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

// JNI borrows local references from the environment. Preserve the entire
// lifetime list in the signature, and never admit type or const generics.
function hasParameterList(tokens, cursor) {
  if (tokens[cursor]?.value === "<") {
    cursor++;
    const names = new Set();
    while (true) {
      if (tokens[cursor++]?.value !== "'") return false;
      const name = tokens[cursor++]?.value;
      if (!/^[a-zA-Z_]\w*$/u.test(name ?? "") || name === "_" || name === "static" || names.has(name)) return false;
      names.add(name);
      if (tokens[cursor]?.value !== ",") break;
      cursor++;
      if (tokens[cursor]?.value === ">") break;
    }
    if (tokens[cursor++]?.value !== ">") return false;
  }
  return tokens[cursor]?.value === "(";
}

// Match the declaration itself, including parameter names, type paths, safety,
// linkage and return type. Never use a name alone as evidence of a binding.
function signature(tokens, fn, abi, unsafe, symbol) {
  const name = tokens[fn + 1]?.value;
  if (tokens[fn]?.value !== "fn" || !/^[a-zA-Z_]\w*$/u.test(name ?? "") ||
      !hasParameterList(tokens, fn + 2)) return undefined;
  const parts = [];
  let depth = 0;
  let parameters = true;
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
    // A trailing comma in a tuple type distinguishes (T,) from (T).
    if (parameters && depth === 1 && value === "," && tokens[i + 1]?.value === ")") continue;
    if (value === ")" && depth === 0) parameters = false;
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
  const constant = tokens[cursor]?.value === "const";
  if (constant) cursor++;
  const unsafe = tokens[cursor]?.value === "unsafe";
  if (unsafe) cursor++;
  let abi = "wasm";
  if (link?.kind !== "wasm") {
    abi = tokens[cursor + 1]?.literal;
    if (tokens[cursor]?.value !== "extern" || !["C", "system"].includes(abi)) return undefined;
    cursor += 2;
  }
  const entry = signature(tokens, cursor, abi, unsafe, link?.symbol);
  return entry && { ...entry, fn: cursor, signature: constant ? "const " + entry.signature : entry.signature };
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

// Only explicit function entry points belong to the isolated harness.
// Other exports, duplicate records and serialization remain governed.
function probeFunction(tokens, item, attributes) {
  if (tokens[item]?.value !== "pub") return false;
  const head = tokens.slice(item + 1, item + 4);
  if (head[0]?.value !== "fn" && !(head[0]?.value === "extern" && head[1]?.literal === "C" && head[2]?.value === "fn")) return false;
  const links = attributes.map(parts => parts.map(t => t.value).join(" ")).filter(attr => !attr.startsWith("cfg ("));
  return links.length === 1 && ["unsafe ( no_mangle )", "no_mangle", "wasm_bindgen : : prelude : : wasm_bindgen"].includes(links[0]);
}

// A private foreign declaration imports a host function. Only skip a
// complete block of bodyless imports. A Rust definition, public binding,
// or additional linkage attribute still needs generated ownership.
function privateWasmImports(tokens, item, rejectAt, maxDepth) {
  if (tokens[item]?.value !== "extern" || tokens[item + 1]?.literal !== "C" ||
      tokens[item + 2]?.value !== "{") return;
  let cursor = item + 3;
  while (tokens[cursor]?.value === "#") {
    const member = rustAttributes(tokens, cursor, rejectAt, maxDepth);
    if (member.attributes.length !== 1 || linkage(member.attributes)?.kind !== "wasm") return;
    const entry = signature(tokens, member.item, "C", false);
    if (!entry || tokens[entry.end]?.value !== ";") return;
    cursor = entry.end + 1;
  }
  if (cursor > item + 3 && tokens[cursor]?.value === "}") return cursor;
}

export function nativeDeclarations(tokens, rejectAt, maxDepth, index, isolatedProbe = false) {
  const exports = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== "#" || tokens[i + 1]?.value !== "[") continue;
    const line = tokens[i].line;
    const { attributes, item } = rustAttributes(tokens, i, rejectAt, maxDepth);
    i = item - 1;
    const link = linkage(attributes);
    if (!link) continue;
    if (link.kind === "wasm" && attributes.length === 1) {
      const end = privateWasmImports(tokens, item, rejectAt, maxDepth);
      if (end !== undefined) {
        i = end;
        continue;
      }
    }
    if (isolatedProbe && probeFunction(tokens, item, attributes)) {
      exports.add(item);
      continue;
    }
    const declaration = exportedFunction(tokens, item, link);
    if (!declaration || tokens[declaration.end].value !== "{" ||
        index.get(declaration.key) !== declaration.signature) {
      rejectAt(line, "handwritten public API without matching generated native declaration");
      continue;
    }
    exports.add(item);
    exports.add(declaration.fn);
  }
  return exports;
}

export { rustAttributes, exportedFunction, linkage };
