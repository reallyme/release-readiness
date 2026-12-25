// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { matcher } from "./codec-framing.mjs";

// Record only references to existing values. Constructors, type aliases,
// conversions and unqualified parser imports cannot borrow this evidence.
function readKind(before, after) {
  if (/[:(,] & (?:' \w+ )?$/u.test(before + " ") &&
      /^JsonMap < String , JsonValue > (?:,|\))/u.test(after)) return "map";
  if (/: & (?:' \w+ )?$/u.test(before + " ") && /^JsonValue (?:,|\))/u.test(after)) return "borrow";
  if (/: Option < &$/u.test(before) && /^JsonValue > (?:,|\))/u.test(after)) return "borrow";
  if (/: (?:& mut )?Vec < & (?:' \w+ )?$/u.test(before + " ") && /^JsonValue > ,/u.test(after)) return "view";
  if (/- > & \[ & ' \w+$/u.test(before) && /^JsonValue \] \{/u.test(after)) return "view";
  if (/- > & ' \w+$/u.test(before) && /^JsonValue \{ &? ?self \. \w+ \}/u.test(after)) return "view";
  if (/\. and_then \($/u.test(before) && /^JsonValue : : (?:as_str|as_array|as_bool) \)/u.test(after)) return "inspect";
  if (/let$/u.test(before) && /^JsonValue : : (?:Object|Array) \( \w+ \) = \w+ else \{/u.test(after)) return "destructure";
}

// The alias is private and comes from registry Serde. A generated include
// may supply a view's backing storage, but never authorizes other operations.
function viewSites(tokens, range, projected) {
  const sites = [range];
  let parameters = 0;
  let reads = 0;
  const words = tokens.map(token => token.value);
  for (let i = 0; i < words.length; i++) {
    if (i >= range.start && i < range.end) continue;
    if (words[i] !== "JsonValue" && words[i] !== "JsonMap") continue;
    const role = readKind(words.slice(Math.max(0, i - 10), i).join(" "), words.slice(i, i + 15).join(" "));
    if (!role) return [];
    sites.push({ start: i, end: i + 1 });
    if (role === "borrow" || role === "map") parameters++;
    if (role === "map") {
      sites.push({ start: i + 4, end: i + 5 });
      i += 4;
    }
    if (role === "inspect" || role === "destructure") reads++;
  }
  return parameters && (reads || projected) ? sites : [];
}

const forbidden = new Set(["serde", "Serialize", "Deserialize", "Serializer", "Deserializer", "serialize",
  "deserialize", "json", "from_slice", "from_str", "from_reader", "from_value", "to_value", "to_writer",
  "to_string", "to_vec", "to_string_pretty", "to_vec_pretty", "cfg_attr", "macro_rules", "macro_use"]);

function unsupported(tokens) {
  return tokens.some(({ value }, i) => {
    // A slice method pointer copies existing query identifiers. It cannot
    // be the free serializer exposed under the same name.
    if (value === "to_vec" && i >= 7 &&
        /^< \[ \w+ \] > : :$/u.test(tokens.slice(i - 7, i).map(t => t.value).join(" "))) return false;
    if (forbidden.has(value) || value === "*" && tokens[i - 1]?.value === ":") return true;
    if (value !== "!" || !["(", "{", "["].includes(tokens[i + 1]?.value)) return false;
    const name = tokens[i - 1]?.value;
    if (name === "vec" && tokens[i + 1]?.value === "[" && tokens[i + 3]?.value === "]" &&
        /^[a-z_][a-z0-9_]*$/u.test(tokens[i + 2]?.value)) return false;
    return /^\w+$/u.test(name) && !["if", "matches", "include", "cfg", "thread_local"].includes(name);
  });
}

export function inspectedBorrows(tokens, scope, included, serde, lex, hasZeroize) {
  if (scope.value || unsupported(tokens)) return [];
  if (!tokens.some(t => t.value === "JsonValue")) return qualifiedReads(tokens);
  if (included.some(file => !serde.generated.has(file))) return [];
  const { find, body, ordered } = matcher(tokens, lex);
  const range = find("use serde_json::Value as JsonValue;") ??
    find("use serde_json::{Map as JsonMap, Value as JsonValue};");
  if (!range || range.start && ![";", "}"].includes(tokens[range.start - 1]?.value)) return [];
  if (tokens.some((t, i) => t.value === "serde_json" && i !== range.start + 1)) {
    return included.length ? [] : drainingValues(tokens, range, find, body, ordered, hasZeroize);
  }
  return viewSites(tokens, range, included.length > 0);
}

// Fully qualified type references and method pointers have no imported alias
// that another module could reuse. Only inspect the exact borrowed signatures.
function qualifiedReads(tokens) {
  const words = tokens.map(t => t.value);
  const sites = [];
  let borrows = 0;
  let reads = 0;
  for (let i = 0; i < words.length; i++) {
    if (words[i] === "JsonValue" || words[i] === "JsonMap") return [];
    if (words[i] !== "serde_json") continue;
    const before = words.slice(Math.max(0, i - 3), i).join(" ");
    const after = words.slice(i, i + 13).join(" ");
    if (before.endsWith(" : &") && /^serde_json : : Map < String , serde_json : : Value > (?:,|\))$/u.test(after)) {
      sites.push({ start: i, end: i + 1 }, { start: i + 7, end: i + 8 });
      i += 7;
      borrows++;
    } else if (before === ". and_then (" && /^serde_json : : Value : : (?:as_str|as_array|as_bool) \)/u.test(after)) {
      sites.push({ start: i, end: i + 1 });
      reads++;
    } else return [];
  }
  return borrows && reads ? sites : [];
}

// A cleanup routine may move children out of the current value so that
// Drop never needs recursion. Grant only the typed iterator, the drain
// parameter and the variant patterns, with key and string erasure intact.
function drainingValues(tokens, range, find, body, ordered, hasZeroize) {
  const iter = body(find("impl Children {"));
  const header = find("pub(crate) fn zeroize_json_value(value: &mut JsonValue) {");
  const take = body(header);
  const erase = body(find("fn zeroize_sensitive_string(value: &mut String) {"));
  const trait = find("use zeroize::Zeroize;");
  const children = find("enum Children { Array(std::vec::IntoIter<JsonValue>), Object(serde_json::map::IntoIter), }");
  if (!iter || !header || !take || !trait || !children) return [];
  if (!erase) {
    if (!hasZeroize()) return [];
    return directDrain(tokens, find, range, trait, children);
  }
  if (!find("value.zeroize();", erase) ||
      !ordered(iter, "let (mut key, item) = entries.next()?;", "zeroize_sensitive_string(&mut key);", "Some(item)") ||
      !ordered(take, "let mut current = value.take();", "match current {",
        "pending.last_mut()", "children.next_value()", "pending.pop();")) return [];
  return eraseSites(tokens, [
    range, header, children,
    find("fn next_value(&mut self) -> Option<JsonValue> {", iter),
    find("JsonValue::String(mut text) => zeroize_sensitive_string(&mut text),", take, false),
    find("JsonValue::Array(items) => pending.push(Children::Array(items.into_iter())),", take, false),
    find("JsonValue::Object(map) => pending.push(Children::Object(map.into_iter())),", take, false),
    find("JsonValue::Null | JsonValue::Bool(_) | JsonValue::Number(_) => {}", take, false),
  ]);
}

// A direct drain has no separate erasure helper to resolve. Match the whole
// iterator and loop so an early return or an intervening copy invalidates the
// evidence. Extra module items could shadow the trait or reuse the alias.
function directDrain(tokens, find, range, trait, children) {
  const iter = find(`impl Children {
    fn next_value(&mut self) -> Option<JsonValue> {
      match self {
        Self::Array(items) => items.next(),
        Self::Object(entries) => {
          let (mut key, item) = entries.next()?;
          key.zeroize();
          Some(item)
        }
      }
    }
  }`);
  const drain = find(`pub(crate) fn zeroize_json_value(value: &mut JsonValue) {
    let mut pending = Vec::new();
    let mut current = value.take();
    loop {
      match current {
        JsonValue::String(mut text) => text.zeroize(),
        JsonValue::Array(items) => pending.push(Children::Array(items.into_iter())),
        JsonValue::Object(map) => pending.push(Children::Object(map.into_iter())),
        JsonValue::Null | JsonValue::Bool(_) | JsonValue::Number(_) => {}
      }
      current = loop {
        let Some(children) = pending.last_mut() else { return; };
        if let Some(child) = children.next_value() { break child; }
        pending.pop();
      };
    }
  }`);
  if (!iter || !drain || range.start !== 0 || range.end !== trait.start || trait.end !== children.start ||
      children.end !== iter.start || iter.end !== drain.start || drain.end !== tokens.length) return [];
  return eraseSites(tokens, [range, children, iter, drain]);
}

function eraseSites(tokens, ranges) {
  if (ranges.some(range => !range)) return [];
  const sites = [];
  for (const [i, token] of tokens.entries()) {
    if (token.value === "#" || token.value === "JsonMap") return [];
    if (token.value !== "JsonValue" && token.value !== "serde_json") continue;
    if (!ranges.some(range => i >= range.start && i < range.end)) return [];
    sites.push({ start: i, end: i + 1 });
  }
  return sites;
}
