// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { rustItems, rustTokenGroups } from "./rust-native-declarations.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {import("./rust-native-declarations.mjs").Item} Item
 * @typedef {Map<string, {derive:number, fields:string[]}>} Records
 */

/** @param {Tokens} tokens @param {number} i @param {string} pattern */
function matches(tokens, i, pattern) {
  return pattern.split(" ").every((part, n) => tokens[i + n]?.value === part);
}

// Permit private data only. In particular, no serde hooks, defaults,
// transparent wrappers, arbitrary field attributes or custom readers.
/** @param {Tokens} tokens @param {Item} item @param {Records} records */
function record(tokens, { start, item, body, end }, records) {
  if (!matches(tokens, start, "# [ derive ( Deserialize ) ]")) return;
  let i = start + 7;
  if (matches(tokens, i, "# [ serde ( rename_all = <literal> ) ]")) i += 9;
  const name = tokens[item + 1]?.value;
  if (i !== item || !name || tokens[item]?.value !== "struct" || item + 2 !== body ||
      tokens[body]?.value !== "{") return;
  const fields = [];
  i = body + 1;
  while (i < end - 1) {
    if (!/^\w+$/u.test(tokens[i]?.value ?? "") || tokens[i + 1]?.value !== ":") return;
    i += 2;
    const vector = matches(tokens, i, "Vec <");
    if (vector) i += 2;
    const field = tokens[i++]?.value;
    if (!field || !/^\w+$/u.test(field) || (vector && tokens[i++]?.value !== ">")) return;
    fields.push(field);
    if (i < end - 1 && tokens[i++]?.value !== ",") return;
  }
  if (fields.length && i === end - 1) records.set(name, { derive: start + 4, fields });
}

/** @param {Tokens} tokens @param {number} i */
function fileRead(tokens, i) {
  if (!matches(tokens, i, "std : : fs : : read (") ||
      !matches(tokens, i + 9, ". join ( <literal> ) )")) return;
  const file = tokens[i + 12]?.literal;
  if (!file || !/^(?:[\w.-]+\/)*[\w.-]+\.json$/u.test(file) || file.split("/").includes("..")) return;
  return resultEnd(tokens, i + 15);
}

/** @param {Tokens} tokens @param {number} i */
function resultEnd(tokens, i) {
  if (tokens[i]?.value === "?") return i + 1;
  if (matches(tokens, i, ". unwrap ( )")) return i + 4;
  if (matches(tokens, i, ". map_err ( | _ |") && matches(tokens, i + 7, ": :") &&
      matches(tokens, i + 10, ") ?")) return i + 12;
}

// A named buffer must come from the immediately preceding immutable read.
// Do not grant evidence to other expressions in the same test or helper.
/** @param {Tokens} tokens @param {Item} current @param {Item | undefined} previous */
function reader(tokens, current, previous) {
  const i = current.start;
  if (tokens[i]?.value !== "let" || tokens[i + 2]?.value !== ":" ||
      !matches(tokens, i + 4, "= serde_json : : from_slice ( &")) return;
  let next = fileRead(tokens, i + 11);
  if (!next) {
    if (!previous || previous.end !== i || tokens[previous.start]?.value !== "let" ||
        tokens[previous.start + 1]?.value !== tokens[i + 11]?.value ||
        tokens[previous.start + 2]?.value !== "=" || fileRead(tokens, previous.start + 3) !== i - 1) return;
    next = i + 12;
  }
  if (tokens[next]?.value === ",") next++;
  // A mapping step could deserialize a different type before conversion.
  if (tokens[next]?.value === ")" && resultEnd(tokens, next + 1) === current.end - 1) {
    return tokens[i + 3]?.value;
  }
}

/** @param {Records} records @param {string} root */
function dependencies(records, root) {
  const sites = [];
  const names = new Set([root]);
  for (const name of names) {
    const type = records.get(name);
    if (!type) return;
    sites.push(type.derive);
    for (const field of type.fields) {
      if (!/^(?:String|bool|[iu](?:8|16|32|64|128))$/u.test(field)) names.add(field);
    }
  }
  return sites;
}

/** @param {Tokens} tokens @param {boolean} isolated @param {Set<number>} allowed */
export function fixtureReaders(tokens, isolated, allowed) {
  const start = matches(tokens, 0, "# ! [ cfg ( test ) ]") ? 8 : 0;
  if ((!isolated && !start) || !tokens.some(t => t.value === "Deserialize")) return;
  const groups = rustTokenGroups(tokens);
  if (!groups) return;
  const items = [...rustItems(tokens, groups, start, tokens.length)];
  /** @type {Records} */
  const records = new Map();
  /** @type {number | undefined} */
  let imported;
  for (const item of items) {
    record(tokens, item, records);
    if (matches(tokens, item.start, "use serde : : Deserialize ;")) {
      if (imported !== undefined) return;
      imported = item.start + 4;
    }
  }
  if (imported === undefined) return;
  for (const item of items) testReaders(tokens, groups, item, records, allowed);
  if (allowed.size && tokens.every((t, i) => t.value !== "Deserialize" || i === imported || allowed.has(i))) {
    allowed.add(imported);
  }
}

/** @param {Tokens} tokens @param {Map<number,number>} groups @param {Item} item
 * @param {Records} records @param {Set<number>} allowed */
function testReaders(tokens, groups, { start, body, end }, records, allowed) {
  if (!matches(tokens, start, "# [ test ] fn") || !matches(tokens, start + 6, "( )") ||
      tokens[body]?.value !== "{") return;
  const statements = [...rustItems(tokens, groups, body + 1, end - 1)];
  if (!statements.some(s => ["assert", "assert_eq", "assert_ne"].includes(tokens[s.start]?.value ?? "") &&
      tokens[s.start + 1]?.value === "!")) return;
  const local = new Map(records);
  for (const [i, statement] of statements.entries()) {
    record(tokens, statement, local);
    const name = reader(tokens, statement, statements[i - 1]);
    const sites = name && dependencies(local, name);
    if (!sites) continue;
    allowed.add(statement.start + 5);
    for (const index of sites) allowed.add(index);
  }
}

const MAX_ASSERTION_LOOKBACK = 128;

// An independent expected null distinguishes an absent value from an empty
// object. Do not extend this to a general Value constructor or a codec import.
/** @param {Tokens} tokens @param {number} i */
export function expectedNull(tokens, i) {
  if (tokens[i]?.value !== "serde_json" || !matches(tokens, i - 1, ", serde_json : : Value : : Null")) return false;
  const end = tokens[i + 7]?.value === "," ? i + 8 : i + 7;
  if (tokens[end]?.value !== ")") return false;
  let depth = 0;
  for (let j = i - 2; j >= Math.max(0, i - MAX_ASSERTION_LOOKBACK); j--) {
    const value = tokens[j]?.value;
    if (value === ")" || value === "}" || value === "]") depth++;
    else if (value === "(" || value === "{" || value === "[") {
      if (!depth) return matches(tokens, j - 2, "assert_eq ! (") || matches(tokens, j - 2, "assert_ne ! (");
      depth--;
    } else if (!depth && (value === "," || value === ";")) return false;
  }
  return false;
}
