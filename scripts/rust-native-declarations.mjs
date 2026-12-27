// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { tokenize } from "./protobuf-lex.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {{start: number, end: number, item: number, body: number}} Item
 * @typedef {{index:number, offset:number, name:string, kind:string, fn?:number, unsafe?:boolean, projected?:boolean, unit?:boolean, methods?:string[]}} Site
 */

const closing = new Map([["(", ")"], ["[", "]"], ["{", "}"]]);

/** @param {string} source */
export function rustTokens(source) {
  let valid = true;
  const tokens = tokenize(source, "rs", () => { valid = false; });
  return valid ? tokens : [];
}

/** @param {Tokens} tokens */
function groups(tokens) {
  /** @type {Map<number,number>} */
  const pairs = new Map();
  /** @type {number[]} */
  const open = [];
  for (const [i, token] of tokens.entries()) {
    if (closing.has(token.value)) open.push(i);
    if (![")", "]", "}"].includes(token.value)) continue;
    const start = open.pop();
    if (start === undefined || closing.get(tokens[start]?.value ?? "") !== token.value) return;
    pairs.set(start, i);
  }
  if (!open.length) return pairs;
}

export { groups as rustTokenGroups, items as rustItems, candidate as rustDeclaration };

/** @param {Tokens} tokens @param {Map<number,number>} pairs @param {number} start @param {number} end */
function* items(tokens, pairs, start, end) {
  let first = start;
  for (let i = start; i < end; i++) {
    const value = tokens[i]?.value;
    if (value === "#" && i === first && tokens[i + 1]?.value === "!") {
      const close = pairs.get(i + 2);
      if (close === undefined || !["allow", "deny", "forbid", "warn"].includes(tokens[i + 3]?.value ?? "")) return;
      i = close;
      first = i + 1;
    } else if (value === "{" && tokens[first]?.value === "use" &&
        tokens[i - 2]?.value === ":" && tokens[i - 1]?.value === ":") {
      // A grouped import ends at the semicolon, including nested use trees.
      const close = pairs.get(i);
      if (close === undefined || tokens[close + 1]?.value !== ";") return;
      i = close;
    } else if (value === "{" || value === ";") {
      let item = first;
      while (tokens[item]?.value === "#" && pairs.has(item + 1)) item = (pairs.get(item + 1) ?? end) + 1;
      const body = i;
      i = pairs.get(i) ?? i;
      yield { start: first, end: i + 1, item, body };
      first = i + 1;
    } else i = pairs.get(i) ?? i;
  }
}

// Compare token sequences, including separators, attribute arguments and
// literal values. Joining identifiers can silently change generic bounds.
/** @param {Tokens} tokens */
function key(tokens) {
  return JSON.stringify(tokens.map(t => t.literal === undefined ? t.value : [t.quote, t.literal]));
}

/** @param {Tokens} tokens @param {Item} item */
function header(tokens, item) {
  return tokens.slice(item.start, item.body);
}

// A private field may be read only by a feature-specific consumer. This
// lint leaves the handle available in both builds. Keep its feature in
// the signature and reject extra attributes, including conditional derives.
const conditionalLint = rustTokens('#[cfg_attr(not(feature = "name"), allow(dead_code))]');

/** @param {Tokens} attrs @param {number} start */
function conditionalDeadCode(attrs, start) {
  return conditionalLint.length > 0 && conditionalLint.every((expected, offset) => {
    const token = attrs[start + offset];
    if (expected.literal === undefined) return token?.value === expected.value;
    return token?.quote === '"' && /^[A-Za-z0-9_-]+$/u.test(token.literal ?? "");
  });
}

/** @param {Tokens} tokens @param {Item} item */
function allowedAttributes(tokens, item) {
  const attrs = tokens.slice(item.start, item.item);
  return attrs.every((t, i) => t.value !== "#" ||
    (tokens[item.item + 1]?.value === "struct" && conditionalDeadCode(attrs, i)) ||
    ["cfg", "must_use", "inline", "allow", "expect", "deny", "derive", "non_exhaustive"].includes(attrs[i + 2]?.value ?? ""));
}

/** @param {Tokens} state @param {Tokens} signature @param {boolean} skeleton */
function opaque(state, signature, skeleton) {
  if (skeleton) return state.length === 0;
  // Only private storage can be omitted. Wire ownership and duplicate
  // contract checks still inspect the complete original field list.
  return state.length > 0 && !state.some((t, i) =>
    (t.value === "pub" && !(state[i + 1]?.value === "(" && state[i + 3]?.value === ")" &&
      ["self", "super", "crate"].includes(state[i + 2]?.value ?? ""))) || ["serde", "prost", "buffa", "!"].includes(t.value)) &&
    !signature.some(t => /^(?:Serialize|Deserialize|Message|Error)$/u.test(t.value));
}

/** @param {Tokens} tokens @param {Item} item @param {boolean} skeleton */
function declaration(tokens, item, skeleton) {
  const index = item.item;
  const offset = tokens[index]?.offset;
  if (offset === undefined || tokens[index]?.value !== "pub" || !allowedAttributes(tokens, item)) return;
  let at = index + 1;
  while (["async", "const", "unsafe"].includes(tokens[at]?.value ?? "")) at++;
  const kind = tokens[at]?.value;
  const name = tokens[at + 1]?.value;
  if (!kind || !name || !/^[a-zA-Z_]\w*$/u.test(name)) return;
  if (kind === "struct") {
    const unit = item.body === index + 3 && tokens[item.body]?.value === ";";
    return { index, offset, kind, name, unit };
  }
  if (tokens[item.body]?.value !== "{") return;
  if (kind === "fn" && (!skeleton || item.body + 2 === item.end)) {
    const unsafe = tokens.slice(index, at).some(token => token.value === "unsafe");
    return { index, offset, kind, name, fn: at, unsafe };
  }
  if (kind === "trait") return { index, offset, kind, name };
}

/** @param {Tokens} tokens @param {Item} item @param {boolean} skeleton */
function structShape(tokens, item, skeleton) {
  const signature = header(tokens, item);
  if (tokens[item.body]?.value === "{") {
    const fields = tokens.slice(item.body + 1, item.end - 1);
    return opaque(fields, signature, skeleton) ? signature : undefined;
  }
  // Preserve the semicolon so a unit constructor cannot bind an opaque
  // declaration with private fields or an empty tuple constructor.
  if (item.body === item.item + 3) {
    if (signature.some(t => /^(?:Serialize|Deserialize|Message|Error)$/u.test(t.value))) return;
    return tokens.slice(item.start, item.end);
  }
  // A tuple handle may have bounds following its private storage. Retain
  // every predicate and the distinction between tuple and named handles.
  const pairs = groups(signature);
  if (!pairs) return;
  let depth = 0;
  for (let i = item.item - item.start + 3; i < signature.length; i++) {
    const value = signature[i]?.value;
    if (value === "<") depth++;
    if (value === ">" && signature[i - 1]?.value !== "-") depth--;
    if (!depth && value === "where") return;
    if (!depth && value === "(") {
      const close = pairs.get(i);
      if (!close || !opaque(signature.slice(i + 1, close), signature, skeleton)) return;
      return [...signature.slice(0, i + 1), ...signature.slice(close)];
    }
  }
}

/** @param {Tokens} tokens @param {Item} item @param {boolean} skeleton @param {string[]} methods */
function traitShape(tokens, item, skeleton, methods) {
  const shape = tokens.slice(item.start, item.body + 1);
  const body = tokens.slice(item.body + 1, item.end - 1);
  const pairs = groups(body);
  if (!pairs) return;
  for (const member of items(body, pairs, 0, body.length)) {
    const method = body[member.item]?.value === "fn";
    if (method) methods.push(body[member.item + 1]?.value ?? "");
    if (!method && body[member.item]?.value !== "type") return;
    const declaration = method ?
      functionShape(body, member, member.item) : header(body, member);
    if (!declaration || declaration.some(t => ["!", "#"].includes(t.value))) return;
    shape.push(...declaration);
    if (body[member.body]?.value === "{") {
      if (skeleton && member.body + 2 !== member.end) return;
      if (!declaration.some(t => t.value === "fn")) return;
      shape.push(...body.slice(member.body, member.body + 1));
    }
    shape.push(...body.slice(member.end - 1, member.end));
  }
  return shape;
}

// Rustfmt can add a trailing parameter comma when it wraps a line.
// Only remove it at the argument list itself. In a nested type the same
// comma can distinguish a tuple from its element.
/** @param {Tokens} tokens @param {Item} item @param {number | undefined} fn */
function functionShape(tokens, item, fn) {
  if (fn === undefined) return;
  const signature = header(tokens, item);
  const pairs = groups(signature);
  let depth = 0;
  for (let i = fn - item.start + 2; i < signature.length; i++) {
    const value = signature[i]?.value;
    if (value === "<") depth++;
    if (value === ">" && signature[i - 1]?.value !== "-") depth--;
    if (depth || value !== "(") continue;
    const close = pairs?.get(i);
    if (!close) return;
    if (signature[close - 1]?.value === ",") signature.splice(close - 1, 1);
    return signature;
  }
}

/** @param {Tokens} tokens @param {Item} item @param {Item | undefined} outer @param {boolean} skeleton */
function candidate(tokens, item, outer, skeleton) {
  const site = declaration(tokens, item, skeleton);
  if (!site) return;
  const prefix = outer ? header(tokens, outer) : [];
  if (outer && !allowedAttributes(tokens, outer)) return;
  if (outer && site.kind === "fn" && tokens[outer.item]?.value !== "impl") return;
  if (outer && site.kind !== "fn" && (site.kind !== "struct" || key(prefix) !== key(rustTokens("pin_project!")))) return;
  /** @type {string[]} */
  const methods = [];
  const shape = site.kind === "trait" ? traitShape(tokens, item, skeleton, methods) :
    site.kind === "struct" ? structShape(tokens, item, skeleton) : functionShape(tokens, item, site.fn);
  if (!shape) return;
  return { site: { ...site, methods, projected: !!outer && site.kind === "struct" },
    identity: JSON.stringify([key(prefix), key(shape)]) };
}

/** @param {Tokens} tokens @param {boolean} skeleton */
function* declarations(tokens, skeleton) {
  const pairs = groups(tokens);
  if (!pairs) return;
  for (const outer of items(tokens, pairs, 0, tokens.length)) {
    if (skeleton && (outer.start !== 0 || outer.end !== tokens.length)) return;
    if (!["impl", "pin_project"].includes(tokens[outer.item]?.value ?? "")) {
      yield candidate(tokens, outer, undefined, skeleton);
      continue;
    }
    for (const member of items(tokens, pairs, outer.body + 1, outer.end - 1)) {
      if (skeleton && (member.start !== outer.body + 1 || member.end !== outer.end - 1)) return;
      yield candidate(tokens, member, outer, skeleton);
    }
  }
}

// Only the directly imported projection macro has a known storage
// expansion. A locally defined macro can emit unrelated public fields.
/** @param {string} source */
export function projectionImport(source) {
  const tokens = rustTokens(source);
  const pairs = groups(tokens);
  if (!pairs || tokens.some(t => t.value === "macro_rules" || t.value === "macro")) return false;
  const expected = key(rustTokens("use pin_project_lite::pin_project;"));
  return [...items(tokens, pairs, 0, tokens.length)].some(item =>
    tokens[item.start]?.value === "use" && key(tokens.slice(item.start, item.end)) === expected);
}

/** @param {string} source */
export function declarationIndex(source) {
  /** @type {Map<string, Site | undefined>} */
  const index = new Map();
  for (const match of declarations(rustTokens(source), false)) {
    if (match) index.set(match.identity, index.has(match.identity) ? undefined : match.site);
  }
  return index;
}

/** @param {ReturnType<typeof declarationIndex>} index @param {string} declaration */
export function matchingSite(index, declaration) {
  const [expected] = declarations(rustTokens(declaration), true);
  if (expected) return index.get(expected.identity);
}

// Only a regenerated consumer of the symbol is accepted. Neither comments
// nor unused imports count as a call. The compiler resolves the arguments,
// return type, obligations and borrow relationships in the library root.
/** @param {string} probe @param {Site} site */
export function consumerProbe(probe, site) {
  if (!probe.includes("fn verify") || probe.includes("//") || probe.includes("/*")) return false;
  const tokens = rustTokens(probe);
  const pairs = groups(tokens);
  if (!pairs || tokens.some(t => ["#", "!", "pub", "mod", "extern", "macro_rules"].includes(t.value))) return false;
  const parts = [...items(tokens, pairs, 0, tokens.length)];
  const verify = parts.pop();
  if (!verify || verify.end !== tokens.length || tokens[verify.body]?.value !== "{") return false;
  if (parts.some(part => tokens[part.start]?.value !== "use" ||
      !["crate", "self", ":"].includes(tokens[part.start + 1]?.value ?? "") || tokens[part.body]?.value !== ";")) return false;
  const start = verify.item + Number(tokens[verify.item]?.value === "async");
  if (tokens[start]?.value !== "fn" || tokens[start + 1]?.value !== "verify") return false;
  const body = tokens.slice(verify.body + 1, verify.end - 1);
  if (site.kind === "fn") return directCall(body, site);
  if (site.unit) {
    return key(header(tokens, verify)) === key(rustTokens(`fn verify() -> ${site.name}`)) &&
      body.length === 1 && body[0]?.value === site.name;
  }
  if (!header(tokens, verify).some(t => t.value === site.name)) return false;
  return site.kind === "struct" || traitCalls(body, site.methods);
}

// A generic bound on the trait alone never exercises its associated
// types. Check every operation through the generated consumer.
/** @param {Tokens} body @param {string[] | undefined} methods */
function traitCalls(body, methods) {
  if (!methods?.length) return false;
  const missing = new Set(methods);
  for (const [i, token] of body.entries()) {
    if ([":", "."].includes(body[i - 1]?.value ?? "") && body[i + 1]?.value === "(") missing.delete(token.value);
  }
  return !missing.size;
}

/** @param {Tokens} body @param {Site} site */
function directCall(body, site) {
  if (site.unsafe) {
    if (body[0]?.value !== "unsafe" || body[1]?.value !== "{" || body.at(-1)?.value !== "}") return false;
    body = body.slice(2, -1);
  }
  if (body.some(t => [";", "{", "}", "fn", "let", "use", "unsafe"].includes(t.value))) return false;
  return body.some((t, i) => t.value === site.name && (i === 0 || body[i - 1]?.value === ":") &&
    (body[i + 1]?.value === "(" || body.slice(i + 1, i + 4).map(token => token.value).join("") === "::<"));
}
