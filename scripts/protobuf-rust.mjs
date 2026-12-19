// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";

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

export function nativeDeclarations(tokens, rejectAt, maxDepth, index) {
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
      continue;
    }
    exports.add(item);
    exports.add(declaration.fn);
  }
  return exports;
}

const ARRAY_LENGTH_FORBIDDEN = new Set([
  "unsafe", "extern", "pub", "fn", "impl", "where", "Self", "mut", "ref",
  "const", "static", "let", "if", "else", "match", "for", "while", "loop",
]);

function isValidArrayLength(lenTokens) {
  if (lenTokens.length === 0 || lenTokens.some((token) => token.literal !== undefined)) return false;
  if (lenTokens.every((token) => /^[0-9]$/u.test(token.value))) return true;
  let index = 0;
  let segments = 0;
  while (index < lenTokens.length) {
    const seg = lenTokens[index].value;
    if (!/^[A-Za-z_]\w*$/u.test(seg) || ARRAY_LENGTH_FORBIDDEN.has(seg)) return false;
    segments++;
    index++;
    if (index === lenTokens.length) {
      return seg !== "crate" && seg !== "super" && seg !== "self";
    }
    if (lenTokens[index]?.value !== ":" || lenTokens[index + 1]?.value !== ":" || index + 2 >= lenTokens.length) {
      return false;
    }
    index += 2;
  }
  return segments > 0;
}

// A generated function-pointer assignment checks the implementation at compile
// time, without introducing a second callable function. Keep evidence local to
// the including module or its explicitly named, private, direct child.
function functionType(tokens, start, end, named, owner = null) {
  const parts = [];
  const brackets = [];
  let parameters = true;
  if (tokens[start]?.value !== "(" || end - start > 256) return undefined;
  for (let i = start; i < end; i++) {
    const { value, literal } = tokens[i];
    if (value === ";") {
      if (brackets.at(-1) !== "[") return undefined;
      let close = i + 1;
      while (close < end && tokens[close].value !== "]") close++;
      if (close >= end || !isValidArrayLength(tokens.slice(i + 1, close))) return undefined;
      parts.push(";");
      for (let j = i + 1; j < close; j++) parts.push(tokens[j].value);
      parts.push("]");
      brackets.pop();
      i = close;
      continue;
    }
    if (owner && value === "Self") {
      parts.push(owner);
      continue;
    }
    if (owner && parameters && named && brackets.length === 1) {
      if (value === "mut" && tokens[i - 1]?.value === "(" && tokens[i + 1]?.value === "self") continue;
      if (value === "self" && (tokens[i + 1]?.value === "," || tokens[i + 1]?.value === ")")) {
        parts.push(owner);
        continue;
      }
    }
    if (literal !== undefined || !/^(?:[a-zA-Z_]\w*|[(),'&<>:\[\]-])$/u.test(value) ||
        ["unsafe", "extern", "pub", "fn", "impl", "where", "self", "Self"].includes(value)) return undefined;
    if (value === "(" || value === "<" || value === "[") brackets.push(value);
    if (value === ")" || value === "]" || (value === ">" && tokens[i - 1]?.value !== "-")) {
      const expected = value === ")" ? "(" : value === "]" ? "[" : "<";
      if (brackets.pop() !== expected) return undefined;
    }
    const depth = brackets.length;
    if (parameters && named && depth === 1 && value === "mut" &&
        ["(", ","].includes(tokens[i - 1]?.value) && /^[a-z_]\w*$/u.test(tokens[i + 1]?.value ?? "") &&
        tokens[i + 2]?.value === ":" && tokens[i + 3]?.value !== ":") {
      i += 2;
      continue;
    }
    if (parameters && named && depth === 1 && ["(", ","].includes(tokens[i - 1]?.value) &&
        tokens[i + 1]?.value === ":" && tokens[i + 2]?.value !== ":") {
      i++;
      continue;
    }
    if (parameters && depth === 1 && value === "," && tokens[i + 1]?.value === ")") continue;
    if (value === ")" && depth === 0) parameters = false;
    parts.push(value);
  }
  return brackets.length === 0 ? parts.join(" ") : undefined;
}

function topLevel(tokens, visit) {
  let depth = 0;
  let start = 0;
  // Unconditional crate-wide lint settings may precede the first module.
  while (tokens[start]?.value === "#" && tokens[start + 1]?.value === "!" &&
      tokens[start + 2]?.value === "[" && ["forbid", "deny"].includes(tokens[start + 3]?.value) &&
      tokens[start + 4]?.value === "(" && tokens[start + 5]?.value === "unsafe_code" &&
      tokens[start + 6]?.value === ")" && tokens[start + 7]?.value === "]") start += 8;
  for (let i = start; i < tokens.length; i++) {
    const value = tokens[i].value;
    // An inner condition applies to every subsequent item in the module,
    // including proofs after unrelated imports or declarations.
    if (depth === 0 && value === "#" && tokens[i + 1]?.value === "!" &&
        ["cfg", "cfg_attr"].includes(tokens[i + 3]?.value)) return false;
    if (depth === 0 && (i === start || [";", "}"].includes(tokens[i - 1].value))) visit(i);
    if (["{", "(", "["].includes(value)) depth++;
    if (["}", ")", "]"].includes(value)) depth--;
    if (depth < 0) return false;
  }
  return depth === 0;
}

const FEATURE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/u;

// Parse contiguous outer attributes (#[...]) attached to a top-level item.
// Recognize at most one exact `#[cfg(feature = "<name>")]` guard; reject
// cfg_attr, multiple cfg attributes, cfg(test), compound cfg predicates, and
// malformed or deeply nested attributes.
function parseFeatureGuard(tokens, start, { allowOtherAttributes = false } = {}) {
  let cursor = start;
  let guard = null;
  let supported = true;
  while (tokens[cursor]?.value === "#" && tokens[cursor + 1]?.value === "[") {
    cursor += 2;
    const begin = cursor;
    let depth = 1;
    while (cursor < tokens.length && depth > 0) {
      if (tokens[cursor].value === "[") depth++;
      if (tokens[cursor].value === "]") depth--;
      if (depth > 256) return { supported: false, guard: null, item: cursor };
      cursor++;
    }
    if (depth !== 0) return { supported: false, guard: null, item: cursor };
    const attr = tokens.slice(begin, cursor - 1);
    const head = attr[0]?.value;
    if (head === "cfg_attr") {
      supported = false;
    } else if (head === "cfg") {
      const singleFeature =
        attr.length === 6 &&
        attr[1]?.value === "(" &&
        attr[2]?.value === "feature" &&
        attr[3]?.value === "=" &&
        attr[4]?.quote === '"' &&
        FEATURE_NAME.test(attr[4]?.literal ?? "") &&
        attr[5]?.value === ")";
      const kaniTestVectors =
        attr.length === 11 &&
        attr[1]?.value === "(" &&
        attr[2]?.value === "any" &&
        attr[3]?.value === "(" &&
        attr[4]?.value === "kani" &&
        attr[5]?.value === "," &&
        attr[6]?.value === "feature" &&
        attr[7]?.value === "=" &&
        attr[8]?.quote === '"' &&
        attr[8]?.literal === "test-vectors" &&
        attr[9]?.value === ")" &&
        attr[10]?.value === ")";
      if (guard !== null || (!singleFeature && !kaniTestVectors)) {
        supported = false;
      } else {
        guard = singleFeature ? `feature:${attr[4].literal}` : 'any(kani,feature="test-vectors")';
      }
    } else if (!allowOtherAttributes || attr.some((token) => token.value === "cfg" || token.value === "cfg_attr")) {
      supported = false;
    }
  }
  return { supported, guard, item: cursor };
}

export function indexFunctionChecks(tokens) {
  const aliases = new Map();
  const aliasPass = topLevel(tokens, (i) => {
    // Reject conditional or public type aliases from ever authorizing a proof,
    // and poison any conflicting alias name so a duplicate cannot leave a match.
    const parsed = parseFeatureGuard(tokens, i, { allowOtherAttributes: true });
    const cursor = parsed.item;
    const isPub = tokens[cursor]?.value === "pub";
    const typePos = isPub ? cursor + 1 : cursor;
    if (tokens[typePos]?.value !== "type") return;
    const aliasName = tokens[typePos + 1]?.value;
    if (!/^[A-Za-z_]\w*$/u.test(aliasName ?? "")) return;
    // Must be private, unconditional (zero attributes), and non-generic (`type Name = ...`).
    if (cursor !== i || isPub || tokens[typePos + 2]?.value !== "=") {
      aliases.set(aliasName, undefined);
      return;
    }
    const rhs = typePos + 3;
    const lifetime = tokens.slice(rhs, rhs + 6).map(({ value }) => value).join("") === "for<'a>fn";
    if (!lifetime && tokens[rhs]?.value !== "fn") {
      // Reject non-fn-pointer aliases and alias chains (`type A = B;`).
      aliases.set(aliasName, undefined);
      return;
    }
    let end = rhs + (lifetime ? 6 : 1);
    let aliasDepth = 0;
    while (end < tokens.length && end - rhs < 256 && !(aliasDepth === 0 && tokens[end].value === ";")) {
      const tok = tokens[end].value;
      if (tok === "(" || tok === "[" || tok === "<") aliasDepth++;
      else if (tok === ")" || tok === "]" || (tok === ">" && tokens[end - 1]?.value !== "-")) aliasDepth--;
      if (aliasDepth < 0) break;
      end++;
    }
    const type = functionType(tokens, rhs + (lifetime ? 6 : 1), end, false);
    if (type && tokens[end]?.value === ";") {
      aliases.set(aliasName, aliases.has(aliasName) ? undefined : (lifetime ? "for " : "") + type);
    } else {
      aliases.set(aliasName, undefined);
    }
  });
  if (!aliasPass) return [];

  const checks = [];
  const valid = topLevel(tokens, (i) => {
    const parsed = parseFeatureGuard(tokens, i, { allowOtherAttributes: false });
    if (!parsed.supported) return;
    const cursor = parsed.item;
    if (tokens[cursor]?.value !== "const" || tokens[cursor + 1]?.value !== "_" ||
        tokens[cursor + 2]?.value !== ":") return;
    const typeToken = tokens[cursor + 3]?.value;
    if (typeToken === "fn" || typeToken === "for") {
      let end = cursor + 4;
      while (end < tokens.length && end - cursor < 256 && tokens[end].value !== "=") end++;
      const lifetime = tokens.slice(cursor + 3, cursor + 9).map(({ value }) => value).join("") === "for<'a>fn";
      if (!lifetime && typeToken !== "fn") return;
      const type = functionType(tokens, cursor + (lifetime ? 9 : 4), end, false);
      const target = tokens[end + 1]?.value;
      const name = tokens[end + 4]?.value;
      if (type && tokens[end]?.value === "=" && tokens[end + 2]?.value === ":" &&
          tokens[end + 3]?.value === ":" && tokens[end + 5]?.value === ";" &&
          /^[a-z]\w*$/u.test(name ?? "")) {
        const fullType = (lifetime ? "for " : "") + type;
        if (/^[a-z]\w*$/u.test(target ?? "")) {
          checks.push({ module: target, name, type: fullType, guard: parsed.guard });
        } else if (/^[A-Z]\w*$/u.test(target ?? "")) {
          checks.push({ owner: target, name, type: fullType, guard: parsed.guard });
        }
      }
      return;
    }
    // Resolve a unique, unconditional, private, non-generic fn-pointer alias
    // defined in this same verified generated file.
    if (/^[A-Za-z_]\w*$/u.test(typeToken ?? "") && tokens[cursor + 4]?.value === "=") {
      const resolvedType = aliases.get(typeToken);
      const end = cursor + 4;
      const target = tokens[end + 1]?.value;
      const name = tokens[end + 4]?.value;
      if (resolvedType && tokens[end + 2]?.value === ":" &&
          tokens[end + 3]?.value === ":" && tokens[end + 5]?.value === ";" &&
          /^[a-z]\w*$/u.test(name ?? "")) {
        if (/^[a-z]\w*$/u.test(target ?? "")) {
          checks.push({ module: target, name, type: resolvedType, guard: parsed.guard });
        } else if (/^[A-Z]\w*$/u.test(target ?? "")) {
          checks.push({ owner: target, name, type: resolvedType, guard: parsed.guard });
        }
      }
    }
  });
  return valid ? checks : [];
}

export function checkedFunctions(path, tokens, checks, resolve) {
  const children = new Set();
  const includes = [];
  const valid = topLevel(tokens, (i) => {
    if (tokens[i].value === "mod" && tokens[i + 2]?.value === ";") children.add(tokens[i + 1].value);
    if (tokens[i].value === "include" && tokens[i + 1]?.value === "!" && tokens[i + 2]?.value === "(" &&
        tokens[i + 3]?.quote === '"' && tokens[i + 4]?.value === ")" && tokens[i + 5]?.value === ";") {
      includes.push(tokens[i + 3].literal);
    }
  });
  if (!valid) return;
  for (const relative of includes) {
    if (!/^(?:\.\.\/)*(?:gen|generated)(?:\/[a-z_][a-z_0-9]*)*\/[a-z_0-9]+\.rs$/u.test(relative)) continue;
    for (const entry of checks.generated.get(resolve(relative)) ?? []) {
      const { module, owner, name, type, guard } = entry;
      if (owner) {
        if (!checks.methods) checks.methods = new Map();
        if (!checks.methods.has(path)) checks.methods.set(path, new Map());
        const methodEntries = checks.methods.get(path);
        const key = `${owner}::${name}`;
        methodEntries.set(key, methodEntries.has(key) ? undefined : { type, guard });
        continue;
      }
      const local = module === "self";
      if (!local && (!children.has(module) || !/(?:^|\/)(lib|mod)\.rs$/u.test(path))) continue;
      const target = local ? path : resolve(module + ".rs");
      if (!checks.sources.has(target)) checks.sources.set(target, new Map());
      const entries = checks.sources.get(target);
      entries.set(name, entries.has(name) ? undefined : { type, guard });
    }
  }
}

export function bindFunctions(tokens, types, bindings, methods) {
  if (!types?.size && !methods?.size) return;
  const candidates = new Map();
  let depth = 0;
  let attrStart;
  let implOwner = null;
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i].value;
    if (depth === 0 && value === "#" && tokens[i + 1]?.value === "!" && tokens[i + 2]?.value === "[") {
      let cursor = i + 3;
      let bracketDepth = 1;
      while (cursor < tokens.length && bracketDepth > 0) {
        if (tokens[cursor].value === "[") bracketDepth++;
        if (tokens[cursor].value === "]") bracketDepth--;
        cursor++;
      }
      if (bracketDepth !== 0) return;
      const inner = tokens.slice(i + 3, cursor - 1);
      if (inner.some((token) => token.value === "cfg" || token.value === "cfg_attr")) return;
      attrStart = undefined;
      i = cursor - 1;
      continue;
    }
    if ((depth === 0 || (depth === 1 && implOwner !== null)) && value === "#" && tokens[i + 1]?.value === "[") {
      if (attrStart === undefined) attrStart = i;
      let cursor = i + 2;
      let bracketDepth = 1;
      while (cursor < tokens.length && bracketDepth > 0) {
        if (tokens[cursor].value === "[") bracketDepth++;
        if (tokens[cursor].value === "]") bracketDepth--;
        cursor++;
      }
      if (bracketDepth !== 0) return;
      i = cursor - 1;
      continue;
    }
    if (depth === 0 && value === "impl" && /^[A-Z]\w*$/u.test(tokens[i + 1]?.value ?? "") &&
        tokens[i + 2]?.value === "{") {
      const parsed = parseFeatureGuard(tokens, attrStart ?? i, { allowOtherAttributes: true });
      attrStart = undefined;
      implOwner = parsed.supported && parsed.guard === null && parsed.item === i ? tokens[i + 1].value : null;
      depth++;
      i += 2;
      continue;
    }
    const atTopFn = depth === 0 && types?.size;
    const atImplMethod = depth === 1 && implOwner !== null && methods?.size;
    if ((atTopFn || atImplMethod) && value === "pub" &&
        (tokens[i + 1]?.value === "fn" || (tokens[i + 1]?.value === "const" && tokens[i + 2]?.value === "fn"))) {
      const fnPos = tokens[i + 1].value === "fn" ? i + 1 : i + 2;
      const parsed = parseFeatureGuard(tokens, attrStart ?? i, { allowOtherAttributes: true });
      attrStart = undefined;
      const name = tokens[fnPos + 1]?.value;
      const key = atImplMethod ? `${implOwner}::${name}` : name;
      const expected = atImplMethod ? methods.get(key) : types.get(name);
      if (!expected) continue;
      if (candidates.has(key)) {
        candidates.set(key, undefined);
        continue;
      }
      if (!parsed.supported || parsed.item !== i || parsed.guard !== expected.guard) {
        candidates.set(key, undefined);
        continue;
      }
      let end = fnPos + 2;
      while (end < tokens.length && end - i < 256 && tokens[end].value !== "{") end++;
      const lifetime = tokens.slice(fnPos + 2, fnPos + 6).map(({ value }) => value).join("") === "<'a>";
      const type = functionType(tokens, fnPos + (lifetime ? 6 : 2), end, true, atImplMethod ? implOwner : null);
      candidates.set(key, tokens[end]?.value === "{" && expected.type === (lifetime ? "for " : "") + type ? [i, fnPos] : undefined);
      continue;
    }
    if (depth === 0 || (depth === 1 && implOwner !== null)) attrStart = undefined;
    if (["{", "(", "["].includes(value)) depth++;
    if (["}", ")", "]"].includes(value)) {
      depth--;
      if (depth === 0) implOwner = null;
    }
    if (depth < 0) return;
  }
  for (const match of candidates.values()) {
    if (match !== undefined) {
      bindings.add(match[0]);
      bindings.add(match[1]);
    }
  }
}

function resolveRustModFile(parentPath, modName, pathAttr, crateFileSet) {
  const parentDir = posix.dirname(parentPath);
  const parentBase = posix.basename(parentPath);
  const stemDir = parentBase === "lib.rs" || parentBase === "mod.rs"
    ? parentDir
    : posix.join(parentDir, parentBase.slice(0, -3));
  if (pathAttr) {
    const direct = posix.join(parentDir, pathAttr);
    if (crateFileSet.has(direct)) return direct;
    const nested = posix.join(stemDir, pathAttr);
    if (crateFileSet.has(nested)) return nested;
    return undefined;
  }
  const fileCandidate = posix.join(stemDir, `${modName}.rs`);
  if (crateFileSet.has(fileCandidate)) return fileCandidate;
  const dirCandidate = posix.join(stemDir, modName, "mod.rs");
  if (crateFileSet.has(dirCandidate)) return dirCandidate;
  return undefined;
}

// Recognize `pub struct Marker;` unit structs (needed for Rust E0446 when
// trait-impl macros reference a crate-private marker type) ONLY when every
// module path from the crate's `src/lib.rs` passes through a non-public `mod`
// declaration, the file is never `include!`d, and no `pub use` in the crate
// references the struct name or any module in its private chain.
export function privateRustUnitStructs({ trackedFiles, readText, lex }) {
  const allowed = new Map();
  const crates = new Map();
  for (const path of trackedFiles) {
    const match = /^((?:.*\/)?src)\/.+\.rs$/u.exec(path);
    if (!match) continue;
    const srcRoot = match[1];
    if (!crates.has(srcRoot)) crates.set(srcRoot, []);
    crates.get(srcRoot).push(path);
  }

  for (const [srcRoot, crateFiles] of crates) {
    const libPath = `${srcRoot}/lib.rs`;
    if (!trackedFiles.has(libPath)) continue;
    const crateFileSet = new Set(crateFiles);
    const candidateFiles = crateFiles.filter(
      (path) => path !== libPath && /\bpub\s+struct\s+(?:[A-Za-z_]\w*|\$[A-Za-z_]\w*)\s*;/u.test(readText(path)),
    );
    if (candidateFiles.length === 0) continue;

    const parents = new Map();
    const pubUseIdentifiers = new Set();
    const includedPaths = new Set();
    const unitStructs = new Map();

    for (const filePath of crateFiles) {
      const source = readText(filePath);
      if (source.length > 8 * 1024 * 1024) continue;
      const tokens = lex(source);
      let depth = 0;
      let pathAttr;
      let hasCfgAttr = false;
      let hasMacroExport = false;
      let inPrivateMacro = false;
      let macroDepth = -1;

      for (let i = 0; i < tokens.length; i++) {
        const value = tokens[i].value;
        // Scan include!("...") anywhere in the file.
        if (value === "include" && tokens[i + 1]?.value === "!" && tokens[i + 2]?.value === "(" &&
            tokens[i + 3]?.quote === '"') {
          includedPaths.add(posix.join(posix.dirname(filePath), tokens[i + 3].literal));
        }
        // Scan bare `pub use ...;` anywhere in the file.
        if (value === "pub" && tokens[i + 1]?.value === "use") {
          for (let j = i + 2; j < tokens.length && tokens[j].value !== ";"; j++) {
            const tok = tokens[j].value;
            if (/^[A-Za-z_]\w*$/u.test(tok)) pubUseIdentifiers.add(tok);
          }
        }
        if (depth === 0 && value === "#" && tokens[i + 1]?.value === "[") {
          let cursor = i + 2;
          let bDepth = 1;
          while (cursor < tokens.length && bDepth > 0) {
            if (tokens[cursor].value === "[") bDepth++;
            else if (tokens[cursor].value === "]") bDepth--;
            cursor++;
          }
          const attr = tokens.slice(i + 2, cursor - 1);
          if (attr[0]?.value === "path" && attr[1]?.value === "=" && attr[2]?.quote === '"') {
            pathAttr = attr[2].literal;
          } else if (attr[0]?.value === "cfg_attr") {
            hasCfgAttr = true;
          } else if (attr[0]?.value === "macro_export") {
            hasMacroExport = true;
          }
          i = cursor - 1;
          continue;
        }
        if (depth === 0 && value === "macro_rules" && tokens[i + 1]?.value === "!" &&
            /^[A-Za-z_]\w*$/u.test(tokens[i + 2]?.value ?? "")) {
          inPrivateMacro = !hasMacroExport && !hasCfgAttr;
          macroDepth = 0;
        }
        if (depth === 0 && value === "mod" && tokens[i + 2]?.value === ";" &&
            /^[A-Za-z_]\w*$/u.test(tokens[i + 1]?.value ?? "")) {
          const modName = tokens[i + 1].value;
          const isPublic = hasCfgAttr || tokens[i - 1]?.value === "pub";
          const childPath = resolveRustModFile(filePath, modName, pathAttr, crateFileSet);
          if (childPath) {
            if (!parents.has(childPath)) parents.set(childPath, []);
            parents.get(childPath).push({ parentPath: filePath, modName, isPublic });
          }
          pathAttr = undefined;
          hasCfgAttr = false;
          hasMacroExport = false;
        }
        if (depth === 0 && value === "pub" && tokens[i + 1]?.value === "struct" &&
            /^[A-Za-z_]\w*$/u.test(tokens[i + 2]?.value ?? "") && tokens[i + 3]?.value === ";") {
          if (!unitStructs.has(filePath)) unitStructs.set(filePath, []);
          unitStructs.get(filePath).push({ index: i, name: tokens[i + 2].value });
          pathAttr = undefined;
          hasCfgAttr = false;
          hasMacroExport = false;
        }
        if (inPrivateMacro && depth > 0 && value === "pub" && tokens[i + 1]?.value === "struct" &&
            /^\$[A-Za-z_]\w*$/u.test(tokens[i + 2]?.value ?? "") && tokens[i + 3]?.value === ";") {
          if (!unitStructs.has(filePath)) unitStructs.set(filePath, []);
          unitStructs.get(filePath).push({ index: i, name: undefined });
        }
        if (depth === 0 && (value === ";" || value === "}")) {
          pathAttr = undefined;
          hasCfgAttr = false;
          hasMacroExport = false;
        }
        if (["{", "(", "["].includes(value)) depth++;
        else if (["}", ")", "]"].includes(value)) {
          depth--;
          if (inPrivateMacro && depth === macroDepth) {
            inPrivateMacro = false;
            macroDepth = -1;
          }
        }
        if (depth < 0) break;
      }
    }

    const isProvablyPrivateFile = (filePath) => {
      const modNames = new Set();
      let reachedRoot = false;
      const walk = (current, sawPrivate, visited) => {
        if (includedPaths.has(current)) return false;
        if (current === libPath) {
          reachedRoot = true;
          return sawPrivate;
        }
        if (visited.has(current)) return false;
        const edges = parents.get(current);
        if (!edges || edges.length === 0) return false;
        visited.add(current);
        for (const { parentPath, modName, isPublic } of edges) {
          modNames.add(modName);
          if (!walk(parentPath, sawPrivate || !isPublic, visited)) {
            visited.delete(current);
            return false;
          }
        }
        visited.delete(current);
        return true;
      };
      const ok = walk(filePath, false, new Set()) && reachedRoot;
      return ok ? modNames : undefined;
    };

    for (const filePath of candidateFiles) {
      const structs = unitStructs.get(filePath);
      if (!structs?.length) continue;
      const modNames = isProvablyPrivateFile(filePath);
      if (!modNames) continue;
      if ([...modNames].some((name) => pubUseIdentifiers.has(name))) continue;
      for (const { index, name } of structs) {
        if (pubUseIdentifiers.has(name)) continue;
        if (!allowed.has(filePath)) allowed.set(filePath, new Set());
        allowed.get(filePath).add(index);
      }
    }
  }
  return allowed;
}

// A native proof binds the schema declaration, Rust function pointer and
// implementation in the same module. Type assignments alone cannot verify a
// JS export name or tell two adjacent equal-width parameters apart.
export function schemaNativeChecks(files, generated, readText, lex, reject) {
  const byModule = new Map();
  const cose = files.has("gen/projections/cose.json");
  const schema = cose ? "crates/proto/proto/reallyme/cose/v1/cose.proto" : "crates/proto/proto/reallyme/jose/v1/jose.proto";
  const proofs = ["ffi", "wasm"].map(lane => "crates/" + lane + "/src/generated_contract/abi.rs");
  if (!proofs.some(path => generated.has(path))) return byModule;
  const source = readText(schema);
  const version = cose && /^\/\/ Mobile ABI version: ([1-9]\d*)$/mu.exec(source)?.[1];
  const definitions = cose ? /^\/\/ Mobile ABI version: [1-9]\d*\n((?:\/\/ ABI [^\n]+\n)+)/mu.exec(source) :
    /^((?:\/\/ ABI [^\n]+\n)+)\n(?:\/\/[^\n]*\n)*enum JoseNativeAbiVersion \{[^}]*JOSE_NATIVE_ABI_VERSION_V1 = 1;/mu.exec(source);

  const expected = new Map([
    ["ffi", cose ? 'use crate::c_abi::{Callback, Input, Output, Receipt}; use core::ffi::c_void; ' +
      '#[cfg(feature = "jvm-jni")] use jni::{objects::{JByteArray, JObject},sys::{jboolean, jint},EnvUnowned,}; ' +
      'pub(crate) const ABI_VERSION: i32 = ' + version + ';' : "use crate::JoseOwnedResponse; use jni::{objects::{JByteArray, JObject},sys::{jbyteArray, jint, jlong},EnvUnowned,};"],
    ["wasm", "use js_sys::Uint8Array;"],
  ]);
  const seen = new Set();
  const invalid = () => {
    reject("missing or inconsistent native ABI assignment");
    return new Map();
  };
  if (!definitions || source.match(/^\/\/ ABI /gmu)?.length !== definitions[1].trim().split("\n").length) return invalid();
  if (cose && (Number(version) > 0x7fff_ffff || source.match(/^\/\/ Mobile ABI version:/gmu)?.length !== 1)) return invalid();
  for (const line of definitions[1].trim().split("\n")) {
    const match = /^\/\/ ABI (operation|owned_response|kotlin|wasm|c_abi|jni): ((?:#\[wasm_bindgen\(js_name = \w+\)\] )?pub (?:const )?((?:unsafe )?extern "(?:C|system)" )?fn (\w+)(<'local>)?\(([\w :*<>'&,]*)\) -> (\w+))$/u.exec(line);
    if (!match) return invalid();
    const [, module, declaration, abi, name, lifetime, parameters, result] = match;
    const lane = module === "wasm" ? "wasm" : "ffi";
    if (cose ? !["c_abi", "jni", "wasm"].includes(module) : ["c_abi", "jni"].includes(module)) return invalid();
    if ((module === "c_abi" && !abi?.endsWith('extern "C" ')) ||
        (module === "jni" && abi !== 'extern "system" ')) return invalid();
    if (seen.has(name) || Boolean(abi) !== (lane === "ffi") ||
        declaration.startsWith("#") !== (lane === "wasm")) return invalid();
    seen.add(name);
    const path = "crates/" + lane + "/src/" + (lane === "wasm" ? "operation" : module) + ".rs";
    if (!files.has(path)) return invalid();
    const signature = lex(declaration + ";");
    const { item, attributes } = rustAttributes(signature, 0, reject, 256);
    const entry = exportedFunction(signature, item, linkage(attributes));
    if (!entry || entry.end !== signature.length - 1) return invalid();
    if (!byModule.has(path)) byModule.set(path, new Map());
    byModule.get(path).set(entry.key, entry.signature);
    const target = lane === "wasm" ? "operation" : module;
    const gate = module === "jni" ? '#[cfg(feature = "jvm-jni")] ' : "";
    expected.set(lane, expected.get(lane) + gate + " const _: " + (lifetime ? "for<'local> " : "") +
      (abi ?? "") + "fn(" + parameters + ") -> " + result + " = crate::" + target + "::" + name + ";");
  }
  if (cose && byModule.size !== 3) return invalid();
  for (const [path, required] of byModule) {
    const tokens = lex(readText(path));
    const remaining = new Set(required.keys());
    if (!topLevel(tokens, i => {
      if (tokens[i].value !== "#") return;
      const { item, attributes } = rustAttributes(tokens, i, reject, 256);
      const link = linkage(attributes);
      if (!link || attributes.some(attr => ["cfg", "cfg_attr"].includes(attr[0]?.value))) return;
      const entry = exportedFunction(tokens, item, link);
      if (entry && tokens[entry.end].value === "{" && required.get(entry.key) === entry.signature) {
        remaining.delete(entry.key);
      }
    }) || remaining.size) return invalid();
  }
  // rustfmt may add a trailing parameter comma in a multiline pointer type.
  const canonical = tokens => JSON.stringify(tokens.filter((token, i) =>
    token.value !== "," || tokens[i + 1]?.value !== ")").map(({ value, literal }) => [value, literal]));
  for (const [lane, declarations] of expected) {
    const root = "crates/" + lane + "/src/";
    const proof = root + "generated_contract/abi.rs";
    if (!generated.has(proof) || !files.has(root + "lib.rs") ||
        canonical(lex(readText(proof))) !== canonical(lex(declarations))) return invalid();
    let tokens = lex(readText(root + "lib.rs"));
    // The FFI crate is absent on wasm32. No other condition may disable a proof.
    const nativeOnly = lex('#![cfg(not(target_arch = "wasm32"))]');
    if (lane === "ffi" && canonical(tokens.slice(0, nativeOnly.length)) === canonical(nativeOnly)) {
      tokens = tokens.slice(nativeOnly.length);
    }
    if (cose && lane === "wasm") {
      const prefix = lex('#![forbid(unsafe_code)] #![cfg(target_arch = "wasm32")]');
      if (canonical(tokens.slice(0, prefix.length)) !== canonical(prefix)) return invalid();
      tokens = tokens.slice(prefix.length);
    }
    const gate = cose && lane === "ffi" ? '#[cfg(all(feature = "native", not(target_arch = "wasm32")))] ' : "";
    const binding = lex(gate + '#[path = "generated_contract/abi.rs"] mod abi;');
    let count = 0;
    if (!topLevel(tokens, i => {
      if (tokens[i].value === "#" &&
          canonical(tokens.slice(i, i + binding.length)) === canonical(binding)) count++;
    }) || count !== 1) return invalid();
  }
  return byModule;
}

// Match the start of a unique top-level item, including its attributes.
// An inactive item or a matching fragment inside a macro is not evidence.
export function rustItemMatcher(files, readText, lex) {
  const cache = new Map();
  function unique(path, pattern) {
    if (!files.has(path)) return undefined;
    if (!cache.has(path)) {
      const source = readText(path);
      if (Buffer.byteLength(source) > 8 * 1024 * 1024) return undefined;
      const tokens = lex(source);
      const starts = [];
      if (!topLevel(tokens, i => starts.push(i))) return undefined;
      cache.set(path, { tokens, starts });
    }
    const { tokens, starts } = cache.get(path);
    const parts = lex(pattern);
    const hits = starts.filter(i => parts.every(({ value, literal }, j) =>
      tokens[i + j]?.value === value && tokens[i + j]?.literal === literal));
    return hits.length === 1 ? hits[0] : undefined;
  }
  return unique;
}

// Only the declared source module may forward a named contract limit. Check
// the generated numeric value too, so updating the inventory alone cannot
// silently change the meaning of an otherwise correct symbolic reference.
export function joseRustBindings(files, generated, native, readText, lex, reject) {
  const bindings = new Map();
  const schema = "crates/proto/proto/reallyme/jose/v1/jose.proto";
  const values = "crates/proto/src/generated/contract_values.rs";
  if (!generated.has(values) || !files.has(schema)) return bindings;
  const unique = rustItemMatcher(files, readText, lex);
  const allow = (path, index) => {
    if (!bindings.has(path)) bindings.set(path, new Set());
    bindings.get(path).add(index);
  };
  const source = readText(schema);
  const limits = /^enum JoseContractLimit \{([^}]*)\}/mu.exec(source)?.[1] ?? "";
  const numbers = new Map([...limits.matchAll(/^  JOSE_CONTRACT_LIMIT_([A-Z_0-9]+) = ([1-9]\d*);$/gmu)]
    .map(([, name, value]) => [name, value]));
  const declarations = [...limits.matchAll(/^  \/\/ Rust constant: ([a-z_0-9/]+\.rs)#([A-Z_0-9]+) = ([A-Z_0-9]+)$/gmu)];
  if (declarations.length > 128) {
    reject("too many JOSE limit declarations");
    return bindings;
  }
  for (const [, file, name, target] of declarations) {
    const path = "crates/jose/src/" + file;
    const value = numbers.get(target);
    const index = unique(path, "pub const " + name + ": usize = reallyme_jose_proto::generated::contract_values::" + target + ";");
    if (!value || unique(values, "pub const " + target + ": usize = " + value + ";") === undefined ||
        index === undefined || bindings.get(path)?.has(index)) {
      reject("missing or inconsistent JOSE limit declaration");
      continue;
    }
    allow(path, index);
  }
  const operation = "crates/ffi/src/operation.rs";
  const version = unique(operation, "pub use reallyme_jose_proto::generated::contract_values::NATIVE_ABI_VERSION as JOSE_ABI_VERSION;");
  if (version !== undefined && native.get(operation)?.has(JSON.stringify(["C", "rm_jose_abi_version"])) &&
      source.includes('\n// ABI operation: pub const extern "C" fn rm_jose_abi_version() -> u32\n') &&
      unique(values, "pub const NATIVE_ABI_VERSION: u32 = 1;") !== undefined) allow(operation, version);

  // Opaque C ownership is process-local. A payload field, public storage,
  // conditional definition or unguarded allocation must never qualify.
  const owner = "crates/ffi/src/owned_response.rs";
  const header = "crates/ffi/include/reallyme_jose.h";
  const symbols = native.get(owner);
  if (symbols && files.has(header) &&
      ["view", "release"].every(action => symbols.has(JSON.stringify(["C", "rm_jose_owned_response_" + action + "_v1"]))) &&
      source.includes('\n// ABI owned_response: pub unsafe extern "C" fn rm_jose_owned_response_view_v1(abi_version: u32, owner: *const JoseOwnedResponse, data_out: *mut *const u8, len_out: *mut usize) -> i32\n') &&
      source.includes('\n// ABI owned_response: pub unsafe extern "C" fn rm_jose_owned_response_release_v1(abi_version: u32, owner_slot: *mut *mut JoseOwnedResponse) -> i32\n') &&
      /^typedef struct rm_jose_owned_response rm_jose_owned_response_t;$/mu.test(
        readText(header).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "")) &&
      unique(owner, "use zeroize::{ZeroizeOnDrop, Zeroizing};") !== undefined &&
      unique(owner, "impl ZeroizeOnDrop for JoseOwnedResponse {}") !== undefined) {
    const index = unique(owner, "pub struct JoseOwnedResponse { bytes: Zeroizing<Vec<u8>>, }");
    if (index !== undefined) {
      allow(owner, index);
      allow(owner, index + 1);
    }
  }
  bindAdapterProofs(source, generated, readText, unique, allow, lex, reject);
  bindViewAccessors(source, generated, readText, unique, allow, lex);
  bindJweCapabilities(source, unique, allow, lex);
  bindFailureEnums(source, generated, readText, unique, lex, allow);
  // Generic wire adapters are only valid for the sealed set of generated
  // messages. In particular, Serialize + Message alone is insufficient.
  const wire = "crates/jose/src/wire.rs";
  const names = [...source.matchAll(/^message (Jose[A-Z]\w*) \{/gmu)].map(match => match[1]);
  if (names.length > 512 || !names.includes("JoseOperationRequest") || !names.includes("JoseOperationResponse")) return bindings;
  const sealed = "mod sealed { use super::super::proto::reallyme::jose::v1; " +
    "pub trait Sealed: buffa::Message + serde::Serialize + serde::de::DeserializeOwned + zeroize::ZeroizeOnDrop {} " +
    names.map(name => "impl Sealed for v1::" + name + " {}").join(" ") + " }";
  if (unique(values, sealed) === undefined ||
      unique(values, "pub trait JoseMessage: sealed::Sealed {}") === undefined ||
      unique(values, "impl<T> JoseMessage for T where T: sealed::Sealed {}") === undefined ||
      unique(wire, "pub use reallyme_jose_proto::generated::contract_values::JoseMessage;") === undefined) return bindings;

  const bind = (file, name, declaration) => {
    const path = "crates/jose/src/" + file;
    if (!source.includes("\n// Rust adapter: " + file + "#" + name + "\n")) return;
    const index = unique(path, declaration);
    if (index === undefined) return;
    for (const [offset, token] of lex(declaration).entries()) {
      if (["pub", "fn", "serde_json"].includes(token.value)) allow(path, index + offset);
    }
  };
  const bytes = "Zeroizing<Vec<u8>>";
  bind("wire.rs", "encode_protobuf", "#[must_use] pub fn encode_protobuf<M: JoseMessage>(message: &M) -> " +
    bytes + " { Zeroizing::new(message.encode_to_vec()) }");
  bind("wire.rs", "decode_protobuf", "pub fn decode_protobuf<M: JoseMessage>(bytes: &[u8]) -> JoseWireResult<M> " +
    "{ decode_protobuf_with_limit(bytes, MAX_JOSE_PROTO_MESSAGE_BYTES) }");
  bind("wire.rs", "encode_json", "pub fn encode_json<M: JoseMessage>(message: &M) -> JoseWireResult<" + bytes + `> {
    let mut output = reallyme_jose_proto::SecretBytes::default();
    serde_json::to_writer(&mut output, message)
      .map(|()| output.into_zeroizing())
      .map_err(|_| { JoseWireError::backend_internal(JoseErrorReason::JOSE_ERROR_REASON_BACKEND_JSON_SERIALIZATION,) })
  }`);
  const oversized = "return Err(JoseWireError::primitive_internal(JoseErrorReason::JOSE_ERROR_REASON_COMMON_RESOURCE_LIMIT_EXCEEDED,));";
  const malformed = ".map_err(|_| { JoseWireError::primitive_internal(JoseErrorReason::JOSE_ERROR_REASON_COMMON_MALFORMED_JSON) })?;";
  bind("wire.rs", "decode_json", `pub fn decode_json<M: JoseMessage>(bytes: &[u8]) -> JoseWireResult<M> {
    if bytes.len() > MAX_JOSE_PROTO_JSON_BYTES { ${oversized} }
    reject_duplicate_json_members(bytes)${malformed}
    let message: M = serde_json::from_slice(bytes)${malformed}
    let encoded_len = message.try_encoded_len().ok().and_then(|length| usize::try_from(length).ok());
    if encoded_len.is_none_or(|length| length > MAX_JOSE_PROTO_MESSAGE_BYTES) { ${oversized} }
    Ok(message)
  }`);
  const api = "crates/jose/src/api.rs";
  const module = unique(api, "pub use reallyme_jose_proto::generated::proto::reallyme::jose::v1 as contract;");
  if (module !== undefined) {
    allow(api, module);
    bind("api.rs", "execute", `#[must_use] pub fn execute(request: contract::JoseOperationRequest) -> contract::JoseOperationResponse {
      execute_with_providers(request, &mut BuiltinProviders)
    }`);
    bind("api.rs", "execute_with_providers", `#[must_use] pub fn execute_with_providers(
      request: contract::JoseOperationRequest, providers: &mut dyn OperationProviders,
    ) -> contract::JoseOperationResponse {
      crate::wire::execute_operation_request_with_providers(request, &mut crate::OsSecureRandom, providers,)
    }`);
  }
  return bindings;
}

// A caller-selected JSON payload is application data. Accept only a thin
// adapter that uses the admitted byte route, including its policy and provider.
function bindJwePayload(path, encrypt, unique, allow, lex) {
  if (!encrypt) {
    const module = "crates/jose/src/reject_duplicate_json_members.rs";
    const decode = `
      pub(crate) fn decode_unique_json<T: serde::de::DeserializeOwned>(bytes: &[u8],)
        -> Result<T, DuplicateJsonMemberError> {
        reject_duplicate_json_members(bytes)?;
        serde_json::from_slice(bytes).map_err(|_| DuplicateJsonMemberError)
      }`;
    const decoder = unique(module, decode);
    const reader = unique(path, "use crate::reject_duplicate_json_members::decode_unique_json;");
    const adapter = unique(path, `pub fn decrypt_compact_jwe_json<T: DeserializeOwned>(
      compact_jwe: &str, policy: &CompactJwePolicy<'_>, key_resolver: &dyn JweContentEncryptionKeyResolver,
    ) -> Result<T, JweError> {
      let plaintext = crate::operation_contract::jwe::decrypt_jwe(compact_jwe, policy, key_resolver)?;
      decode_unique_json(&plaintext).map_err(|_| JweError::InvalidPayloadJson)
    }`);
    if (decoder !== undefined && reader !== undefined && adapter !== undefined) {
      allow(path, adapter);
      allow(module, decoder + lex(decode).findIndex(token => token.value === "serde_json"));
    }
    return;
  }
  const serializer = "use serde::Serialize;";
  const adapter = `pub fn encrypt_compact_jwe_json<T: Serialize, R: SecureRandom + ?Sized>(
    payload: &T, enc: JweContentEncryptionAlgorithm, key_encryptor: &mut dyn JweContentEncryptionKeyEncryptor,
    rng: &mut R,
  ) -> Result<String, JweError> {
    let plaintext = crate::serialize_bounded::encode(
      payload, MAX_DECOMPRESSED_JWE_BYTES, JweError::InputTooLarge, JweError::InvalidPayloadJson,
    )?;
    crate::reject_duplicate_json_members::reject_duplicate_json_members(&plaintext)
      .map_err(|_| JweError::InvalidPayloadJson)?;
    crate::operation_contract::jwe::encrypt_jwe(
      &CompactJweEncryptRequest::new(&plaintext, enc), key_encryptor, rng,
    )
  }`;
  if (unique(path, serializer) === undefined || unique(path, adapter) === undefined) return;
  for (const pattern of [serializer, adapter]) {
    const start = unique(path, pattern);
    for (const [offset, { value }] of lex(pattern).entries()) {
      if (value === "pub" || value === "Serialize") allow(path, start + offset);
    }
  }
}

function bindJweCapabilities(source, unique, allow, lex) {
  // Capabilities remain process-local. Match annotations only on the
  // corresponding provider request, with its typed handle and operation.
  // Block comments can contain decoy annotation lines. This schema
  // uses line comments exclusively for all binding declarations.
  if (source.includes("/*")) return;
  const lines = source.split("\n");
  function annotationsBefore(item, prefix) {
    const found = new Set();
    const index = lines.indexOf(item);
    if (index < 0 || index !== lines.lastIndexOf(item)) return found;
    for (let i = index - 1; i >= 0 && lines[i].startsWith(prefix); i--) {
      found.add(lines[i].slice(prefix.length));
    }
    return found;
  }
  const keyFile = "jwe/encrypt/key_management.rs";
  const methods = {
    Encryptor: "fn prepare_content_encryption_key(&mut self, request: &CompactJweEncryptRequest<'_>,) " +
      "-> Result<PreparedJweEncryptionKey, JweError>",
    Resolver: "fn resolve_content_encryption_key(&self, header: &CompactJweProtectedHeader, encrypted_key: &[u8],) " +
      "-> Result<Zeroizing<Vec<u8>>, JweError>",
  };
  for (const role of ["Encryptor", "Resolver"]) {
    const encrypt = role === "Encryptor";
    const verb = encrypt ? "encrypt" : "decrypt";
    const request = "JoseJwe" + (encrypt ? "Encrypt" : "Decrypt") + "WithProviderRequest";
    const start = source.indexOf("\nmessage " + request + " {\n");
    const end = source.indexOf("\n}", start);
    if (start < 0 || end < 0) continue;
    const fields = source.slice(start, end).split("\n").slice(2)
      .filter(line => line.trim() && !line.trim().startsWith("//")).map(line => line.trim());
    const expected = encrypt
      ? ["JoseJweEncryptRequest parameters = 1;", "optional uint64 provider_handle = 2;"]
      : ["string compact = 1;", "JoseJwePolicy policy = 2;", "optional uint64 provider_handle = 3;"];
    if (fields.length !== expected.length || fields.some((field, i) => field !== expected[i])) continue;
    const capabilities = annotationsBefore("message " + request + " {", "// Rust capability: ");
    const adapterFile = "jwe/" + verb + ".rs";
    const file = encrypt ? keyFile : adapterFile;
    const trait = "JweContentEncryptionKey" + role;
    const traitPath = "crates/jose/src/" + file;
    const signature = methods[role];
    const definition = unique(traitPath, "pub trait " + trait + " { " + signature + "; }");
    if (definition === undefined || !capabilities.has(file + "#" + trait)) continue;
    allow(traitPath, definition);
    allow(traitPath, definition + 1);

    // The public byte adapter must forward every argument, in order,
    // to the same execution signature as the protobuf implementation.
    const name = verb + "_compact_jwe_bytes";
    const operation = verb + "_jwe";
    const params = encrypt
      ? "<R: SecureRandom + ?Sized>(request: &CompactJweEncryptRequest<'_>, key_encryptor: &mut dyn " +
        trait + ", rng: &mut R,) -> Result<String, JweError>"
      : "(compact_jwe: &str, policy: &CompactJwePolicy<'_>, key_resolver: &dyn " + trait +
        ",) -> Result<Zeroizing<Vec<u8>>, JweError>";
    const args = encrypt ? "(request, key_encryptor, rng)" : "(compact_jwe, policy, key_resolver)";
    const entry = "pub(crate) fn " + operation + params + " { " + name + "_core" + args + " }";
    const adapter = "pub fn " + name + params + " { crate::operation_contract::jwe::" + operation + args + " }";
    const path = "crates/jose/src/" + adapterFile;
    const index = unique(path, adapter);
    const route = "    " + request + " jwe_" + verb + "_with_provider = " + (encrypt ? "3011" : "3012") + ";";
    const adapters = annotationsBefore(route, "    // Rust adapter: ");
    if (index !== undefined && adapters.has(adapterFile + "#" + name) &&
        unique("crates/jose/src/operation_contract/jwe/execute.rs", entry) !== undefined) {
      allow(path, index);
      if (adapters.has(adapterFile + "#" + verb + "_compact_jwe_json")) {
        bindJwePayload(path, encrypt, unique, allow, lex);
      }
    }

    const prepared = encrypt && capabilities.has(keyFile + "#PreparedJweEncryptionKey") &&
      preparedKeyOwner(traitPath, unique, lex, allow);
    for (const curve of ["Direct", "P256", "P384", "P521"]) {
      const direct = curve === "Direct";
      const module = direct ? file : keyFile;
      const keyPath = "crates/jose/src/" + module;
      const provider = curve + (direct ? "" : "EcdhEs") + "JweKey" + role;
      if (!capabilities.has(module + "#" + provider)) continue;
      const guard = direct || curve === "P256" ? "" : '#[cfg(feature = "native")] ';
      const field = direct ? "key" : encrypt ? "recipient_public_key_sec1" : "recipient_private_key";
      const wrapper = guard + "pub struct " + provider + "<'a> { " + field + ": &'a [u8], }";
      const constructor = guard + "impl<'a> " + provider + "<'a> { #[must_use] pub const fn new(" +
        field + ": &'a [u8]) -> Self { Self { " + field + (direct ? "" : ",") + " } } }";
      const prefix = curve.toLowerCase();
      const backend = "reallyme_crypto::" + prefix + "::";
      const agree = backend + "derive_" + prefix + "_shared_secret";
      let body;
      if (direct) {
        if (encrypt && !prepared) continue;
        body = encrypt
          ? "validate_content_encryption_key_length(request.enc(), self.key.len())?; " +
            "PreparedJweEncryptionKey::new(JweKeyManagementAlgorithm::Direct, Zeroizing::new(self.key.to_vec()), Vec::new(), None,)"
          : "validate_resolver_key_management(JweKeyManagementAlgorithm::Direct, header.alg, encrypted_key.len(),)?; " +
            "validate_content_encryption_key_length(header.enc, self.key.len())?; Ok(Zeroizing::new(self.key.to_vec()))";
      } else {
        body = encrypt
          ? "prepare_ecdh_es_cek(request, self." + field + ", " + backend + "generate_" + prefix + "_keypair(), " +
            agree + ", " + prefix + "_epk_from_sec1_public_key,)"
          : "resolve_ecdh_es_cek(header, encrypted_key, self." + field + ", " + prefix + "_public_key_from_jwk, " + agree + ",)";
      }
      const implementation = guard + "impl " + trait + " for " + provider + "<'_> { " + signature + " { " + body + " } }";
      const declarations = [wrapper, constructor, implementation];
      const indices = declarations.map(declaration => unique(keyPath, declaration));
      if (indices.some(index => index === undefined)) continue;
      for (const i of [0, 1]) {
        for (const [offset, token] of lex(declarations[i]).entries()) {
          if (["pub", "struct"].includes(token.value)) allow(keyPath, indices[i] + offset);
        }
      }
    }
  }
}

// The schema declares each adapter beside its operation. A regenerated
// signature proof is valid only in that module, for that one free function.
function bindAdapterProofs(source, generated, readText, unique, allow, lex, reject) {
  const adapters = new Set();
  for (const [, file, name] of source.matchAll(/^ *\/\/ Rust adapter: ((?:jw[ekst]|wire)(?:\/[a-z][a-z_0-9]*)*)\.rs#([a-z]\w*)$/gmu)) {
    const key = "crates/jose/src/" + file + ".rs#" + name;
    if (adapters.has(key)) return reject("duplicate JOSE adapter binding");
    adapters.add(key);
  }
  for (const output of generated) {
    if (!output.endsWith(".adapters.rs")) continue;
    const path = output.slice(0, -".adapters.rs".length) + ".rs";
    const text = readText(output);
    const tokens = lex(text);
    const checks = indexFunctionChecks(tokens);
    const types = new Map();
    const malformed = () => reject("invalid JOSE adapter signature proof");
    if (source.includes("/*") || checks.length === 0 || checks.length > 64 ||
        unique(path, 'include!("' + posix.basename(output) + '");') === undefined) return malformed();
    // Permit only private function pointer declarations and assignments.
    // Reusing a projection as an implementation file must fail closed.
    let cursor = 0;
    for (const { module, name, type, guard } of checks) {
      if (module !== "self" || guard !== null || types.has(name) || !adapters.has(path + "#" + name)) return malformed();
      const alias = tokens[cursor + 1]?.value;
      if (tokens[cursor]?.value !== "type" || !/^[A-Z]\w*$/u.test(alias ?? "")) return malformed();
      const proof = lex("const _: " + alias + " = self::" + name + ";");
      let arrays = 0;
      while (cursor < tokens.length) {
        const token = tokens[cursor++].value;
        if (token === "[") arrays++;
        if (token === "]") arrays--;
        if (token === ";" && arrays === 0) break;
      }
      if (!proof.every(({ value }, offset) => tokens[cursor + offset]?.value === value)) return malformed();
      cursor += proof.length;
      types.set(name, { type, guard });
    }
    if (cursor !== tokens.length) return malformed();
    const matches = new Set();
    bindFunctions(lex(readText(path)), types, matches);
    if (matches.size !== types.size * 2) return malformed();
    for (const index of matches) allow(path, index);
  }
}

// Public parameter order need not follow storage order. Require an exact
// name and type match, then consume each field once by shorthand. Only
// an omitted optional request field can be initialized to None.
function viewConstructor(tokens, start, fields, optionalRequest, lex) {
  let cursor = start;
  const consume = pattern => {
    const parts = lex(pattern);
    if (!parts.every((part, j) => tokens[cursor + j]?.value === part.value &&
        tokens[cursor + j]?.literal === undefined)) return false;
    cursor += parts.length;
    return true;
  };
  if (!consume("#[must_use] pub const fn new(")) return false;
  const supplied = new Set();
  while (tokens[cursor]?.value !== ")") {
    const key = tokens[cursor]?.value;
    if (!fields.has(key) || supplied.has(key) || !consume(key + ": " + fields.get(key))) return false;
    supplied.add(key);
    if (!consume(",")) break;
  }
  if (!consume(") -> Self { Self {")) return false;
  const remaining = new Map(fields);
  while (remaining.size) {
    const key = tokens[cursor]?.value;
    if (!remaining.has(key)) return false;
    if (supplied.has(key)) {
      if (!consume(key)) return false;
    } else if (!optionalRequest || !/^Option<.+>$/u.test(remaining.get(key)) || !consume(key + ": None")) {
      return false;
    }
    remaining.delete(key);
    if (!consume(",") && remaining.size) return false;
  }
  return consume("} }");
}

// A verified native view owns its field types. Recognize mechanical accessors
// only in the module that includes that exact generated struct. Any conversion,
// default policy, mutation of a second field, or new public name stays visible.
function bindViewAccessors(source, generated, readText, unique, allow, lex) {
  if (source.includes("/*")) return;
  const protectedHeader = /^\/\/ Rust view: jwe\/validate_header\.rs#CompactJweProtectedHeader\nmessage JoseJweProtectedHeader \{([^{}]*)\}/mu.exec(source)?.[1] ?? "";
  const views = source.matchAll(/^\/\/ Rust view: (jw[ekst](?:\/\w+)+)\.rs#(\w+)$/gmu);
  let count = 0;
  const sources = new Map();
  for (const [, file, name] of views) {
    if (++count > 128) return;
    const base = "crates/jose/src/" + file;
    const output = base + "." + name + ".rs";
    const path = base + ".rs";
    if (!generated.has(output) || unique(path, 'include!("' + posix.basename(output) + '");') === undefined) continue;
    const text = readText(output);
    bindViewImports(path, text, unique, allow, lex);
    // Restrict the grammar to a single named-field struct. Do not infer
    // layout from conditional fields, macro expansion or type aliases.
    const layout = text.split("\n").filter(line => line && !line.startsWith("//") && !line.startsWith("    /// ") &&
      !/^#\[derive\([A-Za-z, ]+\)\]$/u.test(line)).join("\n");
    const declaration = /^pub struct (\w+)(<'a>)? \{\n([^{}]+)\}((?:\n(?:type [A-Z]\w* =\s+fn\(|const _: (?:fn\(|[A-Z]\w* = ))[^;{}]*;)*)$/u.exec(layout);
    if (declaration?.[1] !== name) continue;
    const fields = new Map();
    for (const line of declaration[3].trimEnd().split("\n")) {
      const field = /^    (?:pub(?:\(super\))? )?([a-z_]\w*): ([\w&' <>[\]]+),$/u.exec(line);
      if (!field || fields.has(field[1]) || fields.size >= 64) {
        fields.clear();
        break;
      }
      fields.set(field[1], field[2]);
    }
    if (fields.size === 0) continue;
    if (file === "jwe/validate_header" && name === "CompactJweProtectedHeader" &&
        fields.get("epk") === "Option<JsonValue>" &&
        protectedHeader.includes("\n  // Rust field: jwe/validate_header.rs#CompactJweProtectedHeader.epk = epk_json\n") &&
        /^  optional bytes epk_json = 7;$/mu.test(protectedHeader)) {
      bindEphemeralKeyTypes(readText, unique, allow, lex);
    }
    const lifetime = declaration[2] ?? "";
    if (!sources.has(path)) sources.set(path, lex(readText(path)));
    const tokens = sources.get(path);
    bindClaimBorrows(path, tokens, unique, allow, lex);
    const header = "impl" + lifetime + " " + name + lifetime + " {";
    const start = unique(path, header);
    if (start === undefined) continue;
    const expected = new Map();
    const add = (key, method) => expected.set(key, lex("#[must_use] pub const fn " + method));
    const optionalRequest = file === "jwe/encrypt" && name === "CompactJweEncryptRequest";
    for (const [key, type] of fields) {
      if (type === "Option<String>") {
        expected.set(key, lex("#[must_use] pub fn " + key + "(&self) -> Option<&str> { self." + key + ".as_deref() }"));
      } else if (type === "Zeroizing<Vec<u8>>") {
        expected.set(key, lex("#[must_use] pub fn " + key + "(&self) -> &[u8] { self." + key + ".as_slice() }"));
      } else {
        add(key, key + "(&self) -> " + type + " { self." + key + " }");
      }
      const optional = /^Option<(.+)>$/u.exec(type);
      if (optional) add("with_" + key, "with_" + key + "(mut self, " + key + ": " + optional[1] +
        ") -> Self { self." + key + " = Some(" + key + "); self }");
      if (type === "bool" && key.startsWith("require_")) {
        add(key + "!", key + "(mut self) -> Self { self." + key + " = true; self }");
      }
    }
    // A projection is included beside its implementation. Only proofs for
    // that exact owner apply here. Field accessors still require the exact
    // assignment or borrow above, even when their signatures coincide.
    if (declaration[4] && !lifetime) {
      const methods = new Map();
      for (const { owner, name: method, type, guard } of indexFunctionChecks(lex(text))) {
        if (owner !== name || method === "new" || expected.has(method) || guard !== null) continue;
        const key = owner + "::" + method;
        methods.set(key, methods.has(key) ? undefined : { type, guard });
      }
      const matches = new Set();
      bindFunctions(tokens, undefined, matches, methods);
      for (const index of matches) allow(path, index);
    }
    const first = start + lex(header).length;
    let depth = 1;
    for (let i = first; i < tokens.length && depth > 0; i++) {
      const value = tokens[i].value;
      if (depth === 1 && value === "#" && (i === first || tokens[i - 1].value === "}")) {
        const key = tokens[i + (tokens[i + 5]?.value === "const" ? 7 : 6)]?.value;
        if (key === "new" && viewConstructor(tokens, i, fields, optionalRequest, lex)) allow(path, i + 4);
        for (const pattern of [expected.get(key), expected.get(key + "!")]) {
          if (pattern?.every((part, j) => part.value === tokens[i + j]?.value && tokens[i + j].literal === undefined)) {
            allow(path, i + 4);
          }
        }
      }
      if (["(", "[", "{"].includes(value)) depth++;
      if ([")", "]", "}"].includes(value)) depth--;
    }
  }
}

// Generated native views may need Serde derives in the including module.
// Approve only the import tokens. Handwritten derives, codecs and aliases
// remain subject to the normal source checks.
function bindViewImports(path, output, unique, allow, lex) {
  if (!/^#\[derive\([^\n)]*\bSerialize, Deserialize\)\]$/mu.test(output)) return;
  const declaration = "use serde::{Deserialize, Serialize};";
  const index = unique(path, declaration);
  if (index === undefined) return;
  for (const [offset, token] of lex(declaration).entries()) {
    if (["Deserialize", "Serialize"].includes(token.value)) allow(path, index + offset);
  }
}

// Claim validation borrows parsed values. A type reference or an array
// match arm constructs no JSON. Owned returns, mutable references and
// constructors still require independent evidence.
function bindClaimBorrows(path, tokens, unique, allow, lex) {
  const registered = path === "crates/jose/src/jwt/validate_registered_claims.rs";
  if (!registered && path !== "crates/jose/src/jwt/validate_temporal_claims.rs") return;
  const imports = registered ? "use serde_json::{Map as JsonMap, Value as JsonValue};" : "use serde_json::Value as JsonValue;";
  const index = unique(path, imports);
  if (index === undefined) return;
  for (const [offset, token] of lex(imports).entries()) {
    if (["serde_json", "JsonValue"].includes(token.value)) allow(path, index + offset);
  }
  const patterns = [": &JsonValue,", ": &JsonValue)"];
  if (registered) patterns.push(": &JsonMap<String, JsonValue>,", "Result<&JsonMap<String, JsonValue>, JwtError>",
    "match value { JsonValue::Array(entries) => entries.as_slice(), _ => core::slice::from_ref(value), }");
  bindJsonReferences(path, tokens, patterns, allow, lex);
}

// The protected header carries an optional JSON key. Passing that value
// between key providers and the header does not authorize a JSON codec.
function bindEphemeralKeyTypes(readText, unique, allow, lex) {
  for (const [file, imports, patterns] of [
    ["validate_header", "use crate::JsonValue;", []],
    ["encrypt", "use crate::{JsonValue, SecureRandom, Zeroizing};", []],
    ["encrypt/ec_keys", "use crate::JsonValue;", [": &JsonValue,", ": &JsonValue)", "-> Result<JsonValue, JweError>"]],
    ["encrypt/key_management", "use crate::{JsonValue, Zeroizing};", [
      "FnOnce(&[u8]) -> Result<JsonValue, JweError>", "FnOnce(&JsonValue) -> Result<Vec<u8>, JweError>",
      "epk: Option<JsonValue>,", ".and_then(JsonValue::as_str)",
    ]],
    ["validate_ephemeral_key", "use crate::JsonValue;", [
      "TryFrom<&'a JsonValue> for PublicEphemeralJwk<'a>", "jwk: &'a JsonValue)", ".and_then(JsonValue::as_str)",
    ]],
  ]) {
    const path = "crates/jose/src/jwe/" + file + ".rs";
    const index = unique(path, imports);
    if (index === undefined) continue;
    allow(path, index + lex(imports).findIndex(token => token.value === "JsonValue"));
    if (patterns.length) bindJsonReferences(path, lex(readText(path)), patterns, allow, lex);
  }
}

function bindJsonReferences(path, tokens, patterns, allow, lex) {
  for (const pattern of patterns) {
    const parts = lex(pattern);
    const offset = parts.findIndex(token => token.value === "JsonValue");
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].value === "JsonValue" &&
          parts.every((part, j) => tokens[i - offset + j]?.value === part.value)) allow(path, i);
    }
  }
}

// Bind only the public tokens of an exact, unconditional Rust item. Private
// ownership guards can be prerequisites without exposing any new surface.
function joseItem(path, pattern, unique, lex, allow) {
  const start = unique(path, pattern);
  if (start === undefined) return false;
  for (const [offset, token] of lex(pattern).entries()) {
    if (["pub", "serde_json", "JsonValue", "Serialize", "Deserialize", "Deserializer", "Serializer"].includes(token.value)) {
      allow(path, start + offset);
    }
  }
  return true;
}

function preparedKeyOwner(path, unique, lex, allow) {
  const owner = `pub struct PreparedJweEncryptionKey {
    pub(super) alg: JweKeyManagementAlgorithm, pub(super) cek: Zeroizing<Vec<u8>>,
    pub(super) encrypted_key: Zeroizing<Vec<u8>>, pub(super) epk: Option<JsonValue>,
  }`;
  const cleanup = `impl Drop for PreparedJweEncryptionKey {
    fn drop(&mut self) {
      if let Some(epk) = self.epk.take() { crate::zeroize_json::zeroize_json_value(epk); }
    }
  }`;
  const methods = `impl PreparedJweEncryptionKey {
    pub(crate) const fn algorithm(&self) -> JweKeyManagementAlgorithm { self.alg }
    pub(crate) fn ephemeral_curve(&self) -> Option<&str> {
      self.epk.as_ref().and_then(|value| value.get(crate::jwk::member_names::KEY_CRV)).and_then(JsonValue::as_str)
    }
    pub fn new(alg: JweKeyManagementAlgorithm, cek: Zeroizing<Vec<u8>>, encrypted_key: Vec<u8>,
      epk: Option<JsonValue>,) -> Result<Self, JweError> {
      let prepared = Self { alg, cek, encrypted_key: Zeroizing::new(encrypted_key), epk, };
      validate_encrypted_key_segment(alg, prepared.encrypted_key.len())?;
      validate_jwe_header_structure(alg, prepared.epk.is_some(), false, false)?;
      if let Some(epk) = prepared.epk.as_ref() { PublicEphemeralJwk::try_from(epk)?; }
      Ok(prepared)
    }
  }`;
  return unique(path, cleanup) !== undefined && unique(path, "impl zeroize::ZeroizeOnDrop for PreparedJweEncryptionKey {}") !== undefined &&
    unique(path, owner) !== undefined && joseItem(path, methods, unique, lex, allow) && joseItem(path, owner, unique, lex, allow);
}

// The compiler checks exhaustiveness of the generated match. Independently
// require a bijection between its arms, the schema annotations and the
// native variants. Arbitrary payload types are never error context.
function bindFailureEnums(source, generated, readText, unique, lex, allow) {
  const base = "crates/jose/src/";
  const mapping = base + "map_failure.rs";
  if (source.includes("/*") || !generated.has(mapping) || unique(base + "lib.rs", '#[cfg(any(feature = "native", feature = "wasm"))] mod map_failure;') === undefined) return;
  const reasons = /^enum JoseErrorReason \{([^{}]*)\}/mu.exec(source)?.[1];
  if (!reasons) return;
  const arms = lex(readText(mapping));
  const positions = new Map();
  for (const [i, token] of arms.entries()) {
    if (arms[i + 1]?.value !== ":" || arms[i + 2]?.value !== ":") continue;
    const key = token.value + "::" + arms[i + 3]?.value;
    if (!positions.has(key)) positions.set(key, []);
    positions.get(key).push(i);
  }
  const identities = new Map();
  for (const [, annotations, reason] of reasons.matchAll(/((?:^  \/\/ Rust failure: [^\n]+\n)+)^  (JOSE_ERROR_REASON_[A-Z0-9_]+) = [1-9]\d*;/gmu)) {
    for (const [, identity] of annotations.matchAll(/Rust failure: (\w+::\w+(?:\(_\))?)\n/gu)) {
      if (identities.has(identity)) return;
      identities.set(identity, reason);
    }
  }
  for (const [file, name] of [
    ["wire", "JoseWireErrorConstructionError"], ["jwe/error", "JweError"], ["jwt/error", "JwtError"],
    ["jwk/error", "JwkThumbprintErrorReason"], ["jws/transport/error", "JwsTransportErrorReason"],
    ["jws/suites/eddsa", "JwsEddsaError"], ["jws/suites/es256", "JwsEs256Error"],
  ]) {
    const path = base + file + ".rs";
    const derive = name === "JwtError" || name === "JweError" ? "Debug, Error" :
      name.endsWith("Reason") ? "Debug, Error, PartialEq, Eq" : "Debug, Clone, Copy, Eq, Error, PartialEq";
    const attributes = "#[derive(" + derive + ")] #[non_exhaustive]";
    const start = unique(path, attributes + " pub enum " + name + " {");
    if (start === undefined) continue;
    const index = start + lex(attributes).length;
    const tokens = lex(readText(path));
    const expected = new Set([...identities.keys()].filter(key => key.startsWith(name + "::")));
    if (!expected.size) continue;
    let cursor = index + 4;
    const eat = text => {
      const pattern = lex(text);
      if (!pattern.every((token, j) => tokens[cursor + j]?.value === token.value)) return false;
      cursor += pattern.length;
      return true;
    };
    while (expected.size && eat("#[error(") && tokens[cursor]?.literal !== undefined) {
      cursor++;
      if (!eat(")]")) break;
      const variant = tokens[cursor++]?.value;
      let identity = name + "::" + variant;
      if (name === "JwtError" && (eat("(JwtTemporalClaim)") || eat("(JwtRegisteredClaim)"))) identity += "(_)";
      if (!eat(",") || !expected.has(identity)) break;
      const reason = identities.get(identity);
      const branch = reason.startsWith("JOSE_ERROR_REASON_PROVIDER_") ? "provider" :
        reason.startsWith("JOSE_ERROR_REASON_BACKEND_") ? "backend" : "primitive";
      const target = name === "JoseWireErrorConstructionError" ? "JoseErrorReason::" + reason :
        "JoseWireError::" + branch + "_internal(JoseErrorReason::" + reason + ")";
      const hits = positions.get(identity.replace("(_)", "")) ?? [];
      if (hits.length !== 1) break;
      const matches = text => lex(text).every((part, j) => arms[hits[0] + j]?.value === part.value);
      const prefix = identity + " => ";
      if (![target, target.replace(/\)$/u, ",)")].some(value =>
        matches(prefix + value + ",") || matches(prefix + "{ " + value + " }"))) break;
      expected.delete(identity);
    }
    if (!expected.size && eat("}")) allow(path, index);
  }
}
