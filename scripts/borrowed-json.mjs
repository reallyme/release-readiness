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
  if (before.endsWith(". get ( <literal> ) . and_then (") &&
      /^JsonValue : : as_object \) \. ok_or_else \( \w+ \) \? ;/u.test(after)) return "inspect";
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
  if (unsupported(tokens)) return [];
  if (scope.value) {
    if (included.some(file => !serde.generated.has(file))) return [];
    return borrowedMembers(tokens, scope.value, matcher(tokens, lex));
  }
  if (!tokens.some(t => t.value === "JsonValue")) return qualifiedReads(tokens);
  if (included.some(file => !serde.generated.has(file))) return [];
  const { find } = matcher(tokens, lex);
  const range = find("use serde_json::Value as JsonValue;") ??
    find("use serde_json::{Map as JsonMap, Value as JsonValue};");
  if (!range || range.start && ![";", "}"].includes(tokens[range.start - 1]?.value)) return [];
  if (tokens.some((t, i) => t.value === "serde_json" && i !== range.start + 1)) {
    return included.length ? [] : drainingValues(tokens, range, find, hasZeroize);
  }
  if (!included.length && range.start === 0) {
    const depth = depthValidator(tokens, range, find);
    if (depth) return closedValueSites(tokens, [range, depth]);
  }
  return viewSites(tokens, range, included.length > 0);
}

// Array and Object are also constructors. Only treat them as patterns when
// the whole module proves a borrowed walk with the same reduced budget on
// both branches. The caller chooses the initial budget.
function depthValidator(tokens, range, find) {
  const prelude = tokens.slice(range.end, range.end + 10).map(t => t.value).join(" ");
  const error = /^use crate : : \{ ([A-Z]\w*Error) , \1Reason \} ;$/u.exec(prelude)?.[1];
  if (!error) return;
  const body = find(`use crate::{${error}, ${error}Reason};
    pub(crate) fn validate_json_depth(value: &JsonValue, remaining: usize,) -> Result<(), ${error}> {
      if !value.is_array() && !value.is_object() { return Ok(()); }
      let remaining = remaining.checked_sub(1)
        .ok_or_else(|| ${error}::new(${error}Reason::JsonDepthExceeded))?;
      match value {
        JsonValue::Array(values) => { for child in values { validate_json_depth(child, remaining)?; } }
        JsonValue::Object(map) => { for child in map.values() { validate_json_depth(child, remaining)?; } }
        _ => {}
      }
      Ok(())
    }`);
  if (body?.start === range.end && body.end === tokens.length) return body;
}

// A bare Value import can also supply constructors. Accept only private
// functions whose first argument is a shared reference. Resolve forwarding
// within this group before granting evidence to any import or type site.
function borrowedMembers(tokens, range, syntax) {
  if (range.start && ![";", "}"].includes(tokens[range.start - 1]?.value)) return [];
  const words = tokens.map(token => token.value);
  const sites = [range];
  const helpers = new Map();
  const reads = new Set([range.end - 2]);
  for (let i = 0; i < words.length; i++) {
    if (i >= range.start && i < range.end) continue;
    if (words[i] !== "serde_json" && words[i] !== "Value") continue;
    const before = words.slice(Math.max(0, i - 12), i).join(" ");
    const after = words.slice(i, i + 10).join(" ");
    if (before.endsWith(". and_then (") && /^Value : : as_str \)/u.test(after)) continue;
    const helper = memberSignature(words, i, before, after, syntax);
    if (!helper || helpers.has(helper.name)) return [];
    helpers.set(helper.name, helper);
    reads.add(helper.valueIndex);
    if (helper.map) {
      sites.push({ start: i, end: i + 1 });
      i = helper.valueIndex + 1;
    }
  }
  if (sites.length === 1 || !directCallsOnly(words, helpers)) return [];
  const typeCount = reads.size;
  for (const helper of helpers.values()) {
    if (!memberReads(words, helper, helpers, reads)) return [];
  }
  if (reads.size === typeCount) return [];
  return words.every((word, i) => word !== "Value" || reads.has(i)) ? sites : [];
}

// A local binding or nested function could redirect a call through a
// checked name. Require one declaration and direct call syntax elsewhere.
function directCallsOnly(words, helpers) {
  for (const [i, word] of words.entries()) {
    const helper = helpers.get(word);
    if (!helper || helper.nameIndex === i) continue;
    if (words[i + 1] !== "(" || [".", ":", "fn"].includes(words[i - 1])) return false;
  }
  return true;
}

// Match a shared Value or Map<String, Value> at the start of the parameter
// list. A lifetime on the borrow must not shift the recorded type site.
function memberSignature(words, index, before, after, syntax) {
  const head = /(?:^| )fn (\w+) (?:< ' \w+ > )?\( (\w+) : & (?:' \w+ )?$/u.exec(before + " ");
  if (!head) return;
  const start = index - head[0].trim().split(" ").length;
  if (!syntax.atRoot(start) || (start && ![";", "}"].includes(words[start - 1]))) return;
  const map = /^serde_json : : Map < String , Value > (?:,|\))/u.test(after);
  if (!map && !/^Value (?:,|\))/u.test(after)) return;
  const valueIndex = map ? index + 7 : index;
  let open = valueIndex;
  while (open < words.length && words[open] !== "{") {
    if (words[open] === ";" || words[open] === "fn") return;
    open++;
  }
  if (open === words.length || !syntax.atRoot(open)) return;
  const body = syntax.body({ end: open + 1 });
  if (body) return { name: head[1], arg: head[2], body, map, nameIndex: start + 1, valueIndex };
}

// Only string lookups and direct calls to another checked map reader may
// consume the borrow. Converting the value to an object preserves the borrow.
function memberReads(words, { arg, body, map }, helpers, reads) {
  let used = false;
  for (let i = body.start; i < body.end; i++) {
    if (words[i] !== arg) continue;
    const next = words.slice(i, i + 13).join(" ");
    if (!map && words[i - 1] === "let" && words[i + 1] === "=" && words[i + 2] === arg &&
        words.slice(i + 3, i + 9).join(" ") === ". as_object ( ) . ok_or") {
      map = true;
      i += 2;
      continue;
    }
    if (/^\w+ \. get \( \S+ \) \. and_then \( Value : : as_str$/u.test(next) && words[i + 13] === ")") {
      reads.add(i + 9);
    } else if (words[i - 1] !== "(" || !helpers.get(words[i - 2])?.map ||
               [".", ":"].includes(words[i - 3]) || ![",", ")"].includes(words[i + 1])) {
      return false;
    }
    used = true;
  }
  return used;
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

// The helper may observe a wipe in tests, but neither the observation nor
// any other control flow may decide whether the string is actually erased.
function observedWipe(tokens, find) {
  const helper = find(`fn zeroize_sensitive_string(value: &mut String) {
    let observe_test_zeroization = cfg!(test) && value == TEST_ZEROIZE_SENTINEL;
    value.zeroize();
    if observe_test_zeroization {
      ZEROIZE_OBSERVATION.with(|observation| {
        let (observed, cleared) = observation.get();
        observation.set((
          observed.saturating_add(1),
          cleared + usize::from(value.is_empty()),
        ));
      });
    }
  }
  pub(crate) const TEST_ZEROIZE_SENTINEL: &str =`);
  if (!helper || tokens[helper.end]?.quote !== '"') return;
  const observation = find(`;
    std::thread_local! {
      pub(crate) static ZEROIZE_OBSERVATION: std::cell::Cell<(usize, usize)> =
        const { std::cell::Cell::new((0, 0)) };
    }`);
  if (observation?.start === helper.end + 1) return { start: helper.start, end: observation.end };
}

// Both traversals move one child at a time into the loop. Checking only the
// order of calls would also match an early return, a copy or a skipped child.
function traversal(find, indirect, name) {
  const strings = indirect ? "zeroize_sensitive_string(&mut text)" : "text.zeroize()";
  const drain = find(`pub(crate) fn ${name}(value: &mut JsonValue) {
    let mut pending = Vec::new();
    let mut current = value.take();
    loop {
      match current {
        JsonValue::String(mut text) => ${strings},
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
  if (drain || !indirect) return drain;
  return find(`pub(crate) fn zeroize_json_value(value: &mut JsonValue) {
    let mut current = value.take();
    let mut pending = Vec::new();
    loop {
      match current {
        JsonValue::Array(items) => pending.push(Children::Array(items.into_iter())),
        JsonValue::Object(map) => pending.push(Children::Object(map.into_iter())),
        JsonValue::String(mut text) => zeroize_sensitive_string(&mut text),
        JsonValue::Null | JsonValue::Bool(_) | JsonValue::Number(_) => {}
      }
      while let Some(children) = pending.last_mut() {
        if let Some(item) = children.next_value() { current = item; break; }
        pending.pop();
      }
      if pending.is_empty() { return; }
    }
  }`);
}

// Require a closed module. An additional item could shadow Zeroize or
// introduce a second use of a type alias outside the reviewed traversal.
function drainingValues(tokens, range, find, hasZeroize) {
  if (range.start !== 0 || !hasZeroize()) return [];
  const prelude = find(`use zeroize::Zeroize;
    enum Children { Array(std::vec::IntoIter<JsonValue>), Object(serde_json::map::IntoIter), }`);
  if (prelude?.start !== range.end) return [];
  const helper = find("fn zeroize_sensitive_string(value: &mut String) { value.zeroize(); }") ??
    observedWipe(tokens, find);
  const wipe = helper ? "zeroize_sensitive_string(&mut key);" : "key.zeroize();";
  const iterator = name => find(`impl Children {
    fn next_value(&mut self) -> Option<JsonValue> {
      match self {
        Self::Array(${name}) => ${name}.next(),
        Self::Object(entries) => {
          let (mut key, item) = entries.next()?;
          ${wipe}
          Some(item)
        }
      }
    }
  }`);
  const iter = iterator("items") ?? (helper && iterator("values"));
  if (iter?.start !== prelude.end) return [];
  const drain = traversal(find, !!helper, "zeroize_json_value") ??
    (!helper && traversal(find, false, "zeroize_json_strings"));
  if (!drain) return [];
  const tail = helper ? [helper, drain].sort((a, b) => a.start - b.start) : [drain];
  let cursor = iter.end;
  for (const part of tail) {
    if (part.start !== cursor) return [];
    cursor = part.end;
  }
  return cursor === tokens.length ? closedValueSites(tokens, [range, prelude, iter, drain]) : [];
}

function closedValueSites(tokens, ranges) {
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
