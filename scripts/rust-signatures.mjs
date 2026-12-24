// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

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
  let attributes = 0;
  let supported = true;
  while (tokens[cursor]?.value === "#" && tokens[cursor + 1]?.value === "[") {
    cursor += 2;
    attributes++;
    const begin = cursor;
    let depth = 1;
    while (cursor < tokens.length && depth > 0) {
      if (tokens[cursor].value === "[") depth++;
      if (tokens[cursor].value === "]") depth--;
      if (depth > 256) return { supported: false, guard: null, item: tokens.length };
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
  return { supported, guard, item: cursor, attributes };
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

// A leading whole-module cfg guards a local self:: binding and its
// unconditional include together. It cannot certify any other module.
function localGuardEnd(tokens) {
  if (tokens[0]?.value !== "#" || tokens[1]?.value !== "!" || tokens[2]?.value !== "[" ||
      tokens[3]?.value !== "cfg" || tokens[4]?.value !== "(") return 0;
  const end = tokens.findIndex(t => t.value === "]");
  return end > 5 && tokens[end - 1].value === ")" ? end + 1 : 0;
}

export function checkedFunctions(path, tokens, checks, resolve) {
  const start = localGuardEnd(tokens);
  if (start) tokens = tokens.slice(start);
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
      if (start && (owner || module !== "self")) continue;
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
      entries.set(name, entries.has(name) ? undefined : { type, guard, localGuard: start > 0 });
    }
  }
}

function moduleAttributeEnd(tokens, i) {
  if (tokens[i].value !== "#" || tokens[i + 1]?.value !== "!" || tokens[i + 2]?.value !== "[") return i;
  let cursor = i + 3;
  let bracketDepth = 1;
  while (cursor < tokens.length && bracketDepth > 0) {
    if (tokens[cursor].value === "[") bracketDepth++;
    if (tokens[cursor].value === "]") bracketDepth--;
    cursor++;
  }
  if (bracketDepth !== 0) return;
  const inner = tokens.slice(i + 3, cursor - 1);
  if (!inner.some(token => token.value === "cfg" || token.value === "cfg_attr")) return cursor;
}

function inherentImpl(tokens, parsed) {
  const index = parsed.item;
  if (!parsed.supported || !/^[A-Z]\w*$/u.test(tokens[index + 1]?.value ?? "") ||
      tokens[index + 2]?.value !== "{") return null;
  // Only a single feature predicate can be inherited by the methods.
  // A second constraint, including an inner attribute, changes that scope.
  if (parsed.guard !== null && (!parsed.guard.startsWith("feature:") || parsed.attributes !== 1)) return null;
  if (tokens[index + 3]?.value === "#" && tokens[index + 4]?.value === "!") return null;
  return { owner: tokens[index + 1].value, guard: parsed.guard };
}

function matchesGuard(parsed, implementation, expected) {
  if (!parsed.supported) return false;
  if (implementation?.guard) return parsed.guard === null && implementation.guard === expected.guard;
  return parsed.guard === expected.guard;
}

function collectFunction(tokens, parsed, implementation, checks, candidates, localGuard) {
  const i = parsed.item;
  const fnPos = tokens[i + 1]?.value === "const" ? i + 2 : i + 1;
  if (tokens[fnPos]?.value !== "fn") return;
  const name = tokens[fnPos + 1]?.value;
  const key = implementation ? `${implementation.owner}::${name}` : name;
  const expected = checks?.get(key);
  if (!expected || (localGuard && !expected.localGuard)) return;
  if (candidates.has(key) || !matchesGuard(parsed, implementation, expected)) {
    candidates.set(key, undefined);
    return;
  }
  let end = fnPos + 2;
  while (end < tokens.length && end - i < 256 && tokens[end].value !== "{") end++;
  const lifetime = tokens.slice(fnPos + 2, fnPos + 6).map(({ value }) => value).join("") === "<'a>";
  const type = functionType(tokens, fnPos + (lifetime ? 6 : 2), end, true, implementation?.owner);
  candidates.set(key, tokens[end]?.value === "{" && expected.type === (lifetime ? "for " : "") + type ? [i, fnPos] : undefined);
}

export function bindFunctions(tokens, types, bindings, methods) {
  if (!types?.size && !methods?.size) return;
  const candidates = new Map();
  let depth = 0;
  let implementation = null;
  const start = localGuardEnd(tokens);
  for (let i = start; i < tokens.length; i++) {
    if (depth === 0) {
      const cursor = moduleAttributeEnd(tokens, i);
      if (cursor === undefined) return;
      if (cursor !== i) {
        i = cursor - 1;
        continue;
      }
    }
    if (depth === 0 || (depth === 1 && implementation)) {
      const parsed = parseFeatureGuard(tokens, i, { allowOtherAttributes: true });
      i = parsed.item;
      if (depth === 0 && tokens[i]?.value === "impl") implementation = inherentImpl(tokens, parsed);
      if (tokens[i]?.value === "pub") {
        collectFunction(tokens, parsed, implementation, implementation ? methods : types, candidates, start);
      }
    }
    const value = tokens[i]?.value;
    if (["{", "(", "["].includes(value)) depth++;
    if (["}", ")", "]"].includes(value)) {
      depth--;
      if (depth === 0) implementation = null;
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

export { parseFeatureGuard, topLevel };
