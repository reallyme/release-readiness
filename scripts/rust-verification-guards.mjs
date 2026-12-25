// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { tokenize, MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { OPEN, CLOSE } from "./rust-fixtures.mjs";
import { rustItems, rustTokens, rustTokenGroups } from "./rust-native-declarations.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens */

// A bare flag in a conjunction is necessary in every build satisfying
// that condition. Do not infer a requirement from any(), not() or values.
/** @param {Tokens} tokens */
export function requiredFlags(tokens) {
  const flags = new Set();
  if (tokens.length === 1) flags.add(tokens[0]?.value);
  if (tokens[0]?.value !== "all" || tokens[1]?.value !== "(" || tokens.at(-1)?.value !== ")") return flags;
  let depth = 0;
  let start = 2;
  for (let i = start; i < tokens.length; i++) {
    const value = tokens[i]?.value ?? "";
    if (depth === 0 && (value === "," || i === tokens.length - 1)) {
      if (i === start + 1) flags.add(tokens[start]?.value);
      start = i + 1;
    } else if (["(", "[", "{"].includes(value)) depth++;
    else if ([")", "]", "}"].includes(value)) depth--;
  }
  return flags;
}

// Only an inner guard covers the entire helper. Every alternative must
// positively require a verification build. A feature named "test", a
// negation or an additional runtime alternative is never sufficient.
/** @param {string} source */
export function mixedVerificationModule(source) {
  const tokens = rustTokens(source);
  if (tokens.slice(0, 7).map(t => t.value).join(" ") !== "# ! [ cfg ( any (") return false;
  const pairs = rustTokenGroups(tokens);
  const end = pairs?.get(6);
  if (!pairs || !end || tokens[end + 1]?.value !== ")" || tokens[end + 2]?.value !== "]") return false;
  let test = false;
  let proof = false;
  for (let start = 7; start < end;) {
    const last = tokens[start]?.value === "all" ? pairs.get(start + 1) : start;
    if (!last || last >= end || (last + 1 < end && tokens[last + 1]?.value !== ",")) return false;
    const flags = requiredFlags(tokens.slice(start, last + 1));
    if (!flags.has("test") && !flags.has("kani")) return false;
    test ||= flags.has("test");
    proof ||= flags.has("kani");
    start = last + 2;
  }
  return test && proof;
}

/** @param {Tokens} tokens */
export function fuzzEntry(tokens) {
  const values = tokens.map(token => token.value);
  if (values.slice(0, 5).join(" ") !== "# ! [ no_main ]" ||
      values.some(value => ["pub", "main", "macro_rules", "no_mangle", "export_name", "cfg", "cfg_attr"].includes(value))) return false;
  let depth = 0;
  let imported = false;
  for (const [i, value] of values.entries()) {
    if (OPEN.has(value)) depth++;
    if (CLOSE.has(value)) depth--;
    if (depth) continue;
    if (values.slice(i, i + 6).join(" ") === "use libfuzzer_sys : : fuzz_target ;") imported = true;
    const qualified = i === 8 && values.slice(5, i).join(" ") === "libfuzzer_sys : :";
    if ((qualified || imported) && value === "fuzz_target" && values.slice(i + 1, i + 4).join(" ") === "! ( |" &&
        /^[A-Za-z_]\w*$/u.test(values[i + 4] ?? "") && values.slice(i + 5, i + 12).join(" ") === ": & [ u8 ] | {" &&
        values[i + 12] !== "}" && (!qualified || rustTokenGroups(tokens)?.get(i + 2) === values.length - 2 &&
          values.at(-1) === ";")) return qualified ? "qualified" : "imported";
  }
  return false;
}

// A forwarding closure can share a private model with an integration test.
// Match the complete entry, including the argument, to exclude extra calls,
// macro substitution and a local module masking the runtime.
/** @param {Tokens} tokens */
function forwardedModel(tokens) {
  const values = tokens.map(t => t.value);
  if (values.slice(0, 18).join(" ") !==
      "# ! [ no_main ] use libfuzzer_sys : : fuzz_target ; # [ path = <literal> ] mod") return;
  const module = values[18];
  const input = values[24];
  if (!module || !input || !/^[A-Za-z_]\w*$/u.test(module) || !/^[A-Za-z_]\w*$/u.test(input) ||
      module === "libfuzzer_sys" || module === input) return;
  if (values.slice(19).join(" ") !==
      `; fuzz_target ! ( | ${input} : & [ u8 ] | ${module} : : fuzz ( ${input} ) ) ;`) return;
  return tokens[15]?.literal;
}

// Only direct private sibling modules are part of the shared model.
// A conditional path, include or macro cannot confer this permission.
/** @param {string} source */
function privateModelModules(source) {
  const tokens = rustTokens(source);
  const pairs = rustTokenGroups(tokens);
  if (!pairs) return;
  const modules = [];
  for (let i = 0; i + 9 <= tokens.length; i += 9) {
    const block = tokens.slice(i, i + 9);
    if (block.slice(0, 7).map(t => t.value).join(" ") !== "# [ path = <literal> ] mod" ||
        block[8]?.value !== ";") break;
    const file = block[4]?.literal;
    if (file && /^[A-Za-z_]\w*\.rs$/u.test(file)) modules.push(file);
  }
  // A similarly named method inside a trait, macro or nested scope does
  // not implement the byte entry point invoked by the harness.
  for (let i = 0; i < tokens.length; i++) {
    const end = pairs.get(i);
    if (end !== undefined) { i = end; continue; }
    if (tokens[i]?.value === "pub" && tokens[i-1]?.value === "]" &&
        tokens.slice(i-7, i).map(t => t.value).join(" ") !== "# [ allow ( dead_code ) ]") continue;
    if (tokens[i]?.value === "pub" && tokens.slice(i + 1, i + 4).map(t => t.value).join(" ") === "fn fuzz (" &&
        tokens.slice(i + 5, i + 12).map(t => t.value).join(" ") === ": & [ u8 ] ) {") return modules;
  }
}

// A private helper can hold the assertion outside the entry point. Require
// a direct call from the fuzz closure and a single assertion-only function.
// Other imports and transitive modules retain production checks.
/** @param {Tokens} tokens */
function directAssertion(tokens) {
  const values = tokens.map(t => t.value);
  const groups = rustTokenGroups(tokens);
  const start = values.indexOf("mod");
  const name = values[start + 1];
  if (!groups || start < 5 || values[start - 1] !== ";" || !name ||
      !/^[a-z_]\w*$/u.test(name) || name === "libfuzzer_sys" || values[start + 2] !== ";") return;
  const entry = start + 3;
  if (values.slice(entry, entry + 4).join(" ") !== "fuzz_target ! ( |" ||
      values.slice(entry + 5, entry + 12).join(" ") !== ": & [ u8 ] | {" ||
      groups.get(entry + 11) !== values.length - 3 || values.at(-1) !== ";") return;
  const call = values.indexOf(name, entry + 12);
  if (call < 0 || !["{", ";"].includes(values[call - 1] ?? "") ||
      values.slice(call + 1, call + 3).join(" ") !== ": :" ||
      values[call + 4] !== "(" || values.slice(call + 6, call + 8).join(" ") !== ") ;" ||
      values.slice(entry + 12).includes("!")) return;
  const method = values[call + 3];
  if (method && /^[a-z_]\w*$/u.test(method)) return { name, method };
}

/** @param {string} source @param {string} method */
function onlyAssertion(source, method) {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return false;
  const tokens = rustTokens(source);
  const groups = rustTokenGroups(tokens);
  const values = tokens.map(t => t.value);
  let start = 0;
  while (values[start] === "use") {
    const end = values.indexOf(";", start);
    if (end < 0 || !/^use \w+(?: : : \w+)+$/u.test(values.slice(start, end).join(" "))) return false;
    start = end + 1;
  }
  return values.slice(start, start + 7).join(" ") === "pub ( super ) fn " + method + " (" &&
    values.slice(start + 8, start + 13).join(" ") === ": & str ) {" &&
    ["assert", "assert_eq", "assert_ne"].includes(values[start + 13] ?? "") &&
    values[start + 14] === "!" && values[start + 15] === "(" &&
    groups?.get(start + 15) === values.length - 3 && values.slice(-2).join(" ") === "; }";
}

/** @param {string} file @param {Tokens} tokens @param {ReturnType<typeof fuzzEntry>} entry
 * @param {{sources: import("./rust-targets.mjs").Sources, inclusions: import("./rust-targets.mjs").Graph,
 * tests: ReadonlySet<string>, assertionFiles: Set<string>}} context */
export function verifyFuzzModels(file, tokens, entry, { sources, inclusions, tests, assertionFiles }) {
  if (entry === "imported") {
    const call = directAssertion(tokens);
    if (!call) return;
    const helper = posix.join(posix.dirname(file), call.name + ".rs");
    const edges = inclusions.get(helper);
    if (edges?.length === 1 && edges[0]?.parent === file && edges[0]?.module === call.name &&
        !sources.generated?.has(helper) && onlyAssertion(sources.readText(helper), call.method)) assertionFiles.add(helper);
    return;
  }
  const path = forwardedModel(tokens);
  if (!path) return;
  const model = posix.join(posix.dirname(file), path);
  const parents = inclusions.get(model);
  // A forwarding target alone cannot designate arbitrary sources as
  // harnesses. Require the same model in an independent Cargo test.
  if (parents?.length !== 2 || !parents.some(edge => edge.parent === file) ||
      !parents.some(edge => tests.has(edge.parent) &&
        inclusions.get(edge.parent)?.some(root => !root.parent && root.test)) ||
      sources.generated?.has(model)) return;
  const source = sources.readText(model);
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return;
  const children = privateModelModules(source);
  if (!children) return;
  assertionFiles.add(model);
  for (const child of children) {
    const helper = posix.join(posix.dirname(model), child);
    const edges = inclusions.get(helper);
    if (edges?.length === 1 && edges[0]?.parent === model && !sources.generated?.has(helper)) assertionFiles.add(helper);
  }
}

// In an include! expansion rustc resolves a direct mod declaration relative
// to the included file's directory, without adding its stem. Revisit literal
// inclusions after indexing so file order cannot affect the route. These are
// production edges only. A conditional item needs separate guard evidence.
/** @param {import("./rust-targets.mjs").Graph} graph @param {ReadonlySet<string>} guarded
 * @param {(path:string)=>string} readText @param {(path:string, reason:string)=>void} reject */
export function includedModuleRoutes(graph, guarded, readText, reject) {
  for (const [file, parents] of graph) {
    if (guarded.has(file)) continue;
    if (!parents.some(edge => edge.included && !edge.test) || /(?:^|\/)(?:lib|main|mod)\.rs$/u.test(file)) continue;
    const source = readText(file);
    if (!/\bmod\b/u.test(source) || Buffer.byteLength(source) > MAX_SOURCE_BYTES) continue;
    const tokens = tokenize(source, "rs", (_line, reason) => reject(file, reason));
    const groups = rustTokenGroups(tokens);
    if (!groups) continue;
    const items = [...rustItems(tokens, groups, 0, tokens.length)];
    if (items.at(-1)?.end !== tokens.length) continue;
    for (const { start, end } of items) {
      if (end !== start + 3 || tokens[start]?.value !== "mod" || tokens[start + 2]?.value !== ";") continue;
      const name = tokens[start + 1]?.value;
      if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) continue;
      const paths = [name + ".rs", name + "/mod.rs"].map(suffix => posix.join(posix.dirname(file), suffix));
      const matches = paths.filter(path => graph.has(path));
      if (matches.length === 1 && matches[0]) graph.get(matches[0])?.push({ parent: file, test: false });
    }
  }
}
