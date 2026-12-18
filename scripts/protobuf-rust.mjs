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
    attributes.push(tokens.slice(begin, cursor - 1).map((token) => token.value).join(" "));
  }
  return { attributes, item: cursor };
}

function nativeDeclarations(tokens, rejectAt, maxDepth) {
  const exports = new Set();
  const records = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== "#" || tokens[i + 1]?.value !== "[") continue;
    const line = tokens[i].line;
    const { attributes, item } = rustAttributes(tokens, i, rejectAt, maxDepth);
    i = item - 1;
    if (attributes.includes("repr ( C )")) records.add(item);
    const linked = attributes.some((attr) =>
      /^(?:no_mangle|export_name = <literal>|unsafe \( (?:no_mangle|export_name = <literal>) \))$/u.test(attr));
    const wasm = attributes.some((attr) => /^(?:wasm_bindgen : : )?wasm_bindgen(?: \( .* \))?$/u.test(attr));
    if (!linked && !wasm) continue;

    let cursor = item + 1;
    if (tokens[cursor]?.value === "unsafe") cursor++;
    if (linked) {
      if (tokens[cursor]?.value !== "extern" || !["C", "system"].includes(tokens[cursor + 1]?.literal)) {
        rejectAt(line, "handwritten public API");
      }
      cursor += 2;
    }
    if (tokens[item]?.value !== "pub" || tokens[cursor]?.value !== "fn") {
      rejectAt(line, "handwritten public API");
    }
    exports.add(item);
    exports.add(cursor);
  }
  return { exports, records };
}

// Only forward existing constants or an enum variant's ABI identifier.
// Arithmetic, literal values and arbitrary calls require a generated declaration.
function forwardsScalar(tokens, index) {
  if (tokens[index + 1]?.value !== "const" || tokens[index + 3]?.value !== ":" ||
      !/^[iu](?:8|16|32|64|size)$/u.test(tokens[index + 4]?.value ?? "") ||
      tokens[index + 5]?.value !== "=") return false;
  let cursor = index + 6;
  while (tokens[cursor + 1]?.value === ":" && tokens[cursor + 2]?.value === ":") {
    if (!/^[a-zA-Z_]\w*$/u.test(tokens[cursor].value)) return false;
    cursor += 3;
  }
  if (/^[A-Z][A-Z0-9_]*$/u.test(tokens[cursor]?.value ?? "") && tokens[cursor + 1]?.value === ";") return true;
  return cursor > index + 6 && /^[A-Z]\w*$/u.test(tokens[cursor]?.value ?? "") &&
    tokens.slice(cursor + 1, cursor + 6).map((token) => token.value).join(" ") === ". ffi_id ( ) ;";
}

// Limit C records to byte-span and call-status layouts. repr(C) by itself
// says nothing about whether a struct duplicates a domain contract.
function isTransportRecord(tokens, index) {
  if (tokens[index + 1]?.value !== "struct" || tokens[index + 3]?.value !== "{") return false;
  const layout = [];
  for (let i = index + 4; i < index + 16 && i < tokens.length; i++) {
    if (tokens[i].value === "}") {
      return /^(?:data : \* (?:const|mut) u8 , (?:len|capacity) : usize|status : i32 , written : usize)(?: ,)?$/u.test(layout.join(" "));
    }
    layout.push(tokens[i].value);
  }
  return false;
}

// A private FFI argument bundle can group pointer/length pairs for one
// call. Schema name and field-set checks still apply even to these bundles.
function groupsNativeBuffers(tokens, index) {
  if (tokens[index].value !== "struct" || !tokens[index + 1]?.value.endsWith("FfiRequest") ||
      tokens[index + 2]?.value !== "{" || tokens[index - 1]?.value === ")") return false;
  for (let j = index + 3; j < tokens.length; j++) {
    if (["{", "}", ";", "struct"].includes(tokens[j].value)) break;
    if (tokens[j].value !== ":") continue;
    const field = tokens[j - 1].value;
    const suffix = tokens.slice(j + 1, j + 8).map((token) => token.value).join(" ");
    if (["const", "mut"].some((mode) => suffix === `* ${mode} u8 , ${field}_len : usize`)) return true;
  }
  return false;
}

// RFC 8785 operates on generic JSON values. These are algorithm inputs, not
// application records. No other JCS module may opt into a general JSON codec.
function jcsPrimitive(path, tokens, index) {
  const value = tokens[index].value;
  if (path === "crates/jcs/src/canonicalize.rs") {
    return value === "serde_json" && tokens[index + 1]?.value === ":" && tokens[index + 2]?.value === ":" &&
      ["Value", "Map", "Number"].includes(tokens[index + 3]?.value);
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

function jcsPublicItem(path, tokens, index) {
  if (path === "crates/jcs/src/error.rs") {
    return tokens[index + 1]?.value === "enum" && tokens[index + 2]?.value === "JcsError";
  }
  if (path === "crates/jcs/src/limits.rs") {
    return tokens[index + 1]?.value === "const" && tokens[index + 2]?.value === "MAX_NESTING_DEPTH";
  }
  if (path !== "crates/jcs/src/canonicalize.rs" || tokens[index + 1]?.value !== "fn") return false;
  const name = tokens[index + 2]?.value;
  const input = name === "canonicalize_trusted_json_value" ? "Value" : name === "canonicalize_json_text" ? "str" : undefined;
  if (input === undefined || tokens[index + 3]?.value !== "(" || !/^\w+$/u.test(tokens[index + 4]?.value ?? "")) return false;
  const signature = [":", "&", input, ")", "-", ">", "Result", "<", "String", ",", "JcsError", ">", "{"];
  return signature.every((value, offset) => tokens[index + 5 + offset]?.value === value);
}

export function rustSourcePolicy(path, tokens, rejectAt, maxDepth) {
  const native = nativeDeclarations(tokens, rejectAt, maxDepth);
  return {
    isExport: (index) => native.exports.has(index),
    bufferGroup: (index) => native.exports.size > 0 && groupsNativeBuffers(tokens, index),
    publicItem: (index) => native.exports.has(index) || jcsPublicItem(path, tokens, index) ||
      (native.exports.size > 0 && (forwardsScalar(tokens, index) ||
        (native.records.has(index) && isTransportRecord(tokens, index)))),
    jsonPrimitive: (index) => jcsPrimitive(path, tokens, index),
  };
}
