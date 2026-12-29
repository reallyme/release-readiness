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
    if (tokens[i]?.value !== "pub") continue;
    // The forwarding call needs access from the parent module only. A
    // dead-code allowance for the independent test must not mask a cfg.
    let start = i;
    if (i >= 7 && tokens.slice(i - 7, i).map(t => t.value).join(" ") === "# [ allow ( dead_code ) ]") {
      start -= 7;
    }
    if (start && ![";", "}"].includes(tokens[start - 1]?.value ?? "")) continue;
    const restricted = tokens.slice(i + 1, i + 4).map(t => t.value).join(" ") === "( super )";
    const fn = i + (restricted ? 4 : 1);
    if (tokens.slice(fn, fn + 3).map(t => t.value).join(" ") === "fn fuzz (" &&
        /^[A-Za-z_]\w*$/u.test(tokens[fn + 3]?.value ?? "") &&
        tokens.slice(fn + 4, fn + 11).map(t => t.value).join(" ") === ": & [ u8 ] ) {") return modules;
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

/** @param {Tokens} attr @param {string[]} conditional */
function conditionalPaths(attr, conditional) {
  for (const [i, part] of attr.entries()) {
    if (part.value !== "path" || attr[i + 1]?.value !== "=") continue;
    const target = attr[i + 2]?.literal;
    if (!target) return false;
    conditional.push(target);
  }
  return true;
}

// Only accept a single, direct conjunction on a file module. An any(),
// cfg_attr, macro argument or another attribute is not a routing proof.
/** @param {Tokens} tokens @param {number} cursor */
function moduleTarget(tokens, cursor) {
  if (tokens[cursor]?.value !== "]") return;
  let start = cursor;
  while (start > 0 && tokens[start]?.value !== "[") start--;
  if (tokens[start - 1]?.value !== "#" || tokens[start - 2]?.value === "]") return;
  const shape = tokens.slice(start + 1, cursor).map(token =>
    token.literal === "wasm32" ? '"wasm32"' : token.value).join(" ");
  if (shape === 'cfg ( all ( feature = <literal> , target_arch = "wasm32" ) )') return "wasm";
  if (shape === 'cfg ( all ( not ( target_arch = "wasm32" ) , feature = <literal> ) )' ||
      shape === 'cfg ( all ( feature = <literal> , not ( target_arch = "wasm32" ) ) )') return "host";
}

// Only an unconditional test guard proves that this edge is absent in
// production. cfg(any(test, feature = ...)) and cfg_attr cannot do so.
/** @param {Tokens} tokens @param {number} index */
export function rustItemAttributes(tokens, index) {
  let cursor = index - 1;
  if (tokens[cursor]?.value === ")") {
    while (cursor >= 0 && tokens[cursor]?.value !== "(") cursor--;
    cursor--;
  }
  if (tokens[cursor]?.value === "pub") cursor--;
  const attributed = tokens[cursor]?.value === "]";
  const target = moduleTarget(tokens, cursor);
  let test = false;
  let proof = false;
  /** @type {string[]} */
  const conditional = [];
  let unresolved = false;
  /** @type {string | undefined} */
  let path;
  let pathIndex;
  while (cursor >= 0 && tokens[cursor]?.value === "]") {
    const end = cursor;
    while (cursor >= 0 && tokens[cursor]?.value !== "[") cursor--;
    if (tokens[cursor - 1]?.value !== "#") break;
    const attr = tokens.slice(cursor + 1, end);
    if (attr[0]?.value === "cfg" && attr[1]?.value === "(" && attr.at(-1)?.value === ")") {
      const flags = requiredFlags(attr.slice(2, -1));
      test ||= flags.has("test");
      proof ||= flags.has("kani");
    }
    if (attr[0]?.value === "path" && attr[1]?.value === "=") {
      if (path !== undefined || !attr[2]?.literal) unresolved = true;
      path = attr[2]?.literal;
      pathIndex = cursor + 1;
    }
    if (attr[0]?.value === "cfg_attr" && !conditionalPaths(attr, conditional)) unresolved = true;
    cursor -= 2;
  }
  // Escaped literals may designate a different file after Rust decodes them.
  const unsafe = [...conditional, path].some(p => p && (posix.isAbsolute(p) || /[\\:\x00-\x1f\x7f]/u.test(p)));
  return { test, proof, path, pathIndex, conditional, attributed, target, unresolved: unresolved || unsafe };
}

// The second pass needs only sibling names. Keep the same per-item token
// budget as the initial scan of regenerated Rust. Publish no partial list
// if a later group is malformed or a single item exceeds the budget.
/** @param {string} source @param {boolean} generated @param {boolean} production
 * @param {(reason:string)=>void} reject */
function siblingModules(source, generated, production, reject) {
  /** @type {string[]} */
  const names = [];
  let complete = true;
  /** @param {Tokens} tokens */
  function collect(tokens) {
    if (!complete || !tokens.length) return;
    const groups = rustTokenGroups(tokens);
    const items = groups && [...rustItems(tokens, groups, 0, tokens.length)];
    if (!items || items.at(-1)?.end !== tokens.length) {
      complete = false;
      return;
    }
    for (const { start, item, end } of items) {
      // Visibility and conditional attributes can introduce a production
      // route. They cannot establish exclusive test ownership.
      let index = start;
      if (production) {
        index = item;
        if (tokens[index]?.value === "pub") {
          index++;
          if (tokens[index]?.value === "(") index = (groups.get(index) ?? end) + 1;
        }
      }
      if (end !== index + 3 || tokens[index]?.value !== "mod" || tokens[index + 2]?.value !== ";") continue;
      if (production) {
        const attr = rustItemAttributes(tokens, index);
        if (attr.test || attr.path || attr.unresolved) continue;
      }
      const name = tokens[index + 1]?.value;
      if (name && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) names.push(name);
    }
  }
  collect(tokenize(source, "rs", (_line, reason) => {
    complete = false;
    reject(reason);
  }, generated ? collect : undefined));
  return complete ? names : [];
}

// Both literal include! expansions and files selected by #[path] resolve
// plain out-of-line modules relative to the directory, without the file
// stem. Defer resolution until all incoming edges are known. Only an
// explicit module route can establish that a sibling is test-only.
/** @param {import("./rust-targets.mjs").Graph} graph @param {ReadonlySet<string>} guarded
 * @param {import("./rust-targets.mjs").Sources} sources @param {(path:string, reason:string)=>void} reject */
export function includedModuleRoutes(graph, guarded, sources, reject) {
  /** @type {Map<string, string[]>} */
  const replacements = new Map();
  for (const [file, parents] of graph) {
    const included = !guarded.has(file) && parents.some(edge => edge.included && !edge.test);
    const production = !guarded.has(file) && parents.some(edge => edge.relocated !== undefined && !edge.test);
    const relocated = production || parents.some(edge => edge.relocated);
    if ((!included && !relocated) || /(?:^|\/)(?:lib|main|mod)\.rs$/u.test(file)) continue;
    const source = sources.readText(file);
    if (!/\bmod\b/u.test(source) || Buffer.byteLength(source) > MAX_SOURCE_BYTES) continue;
    // A literal include expands here, including pub and feature-gated mod
    // items. A possible production edge is enough to require inspection.
    // It never establishes that a declaration is private or test-only.
    const names = siblingModules(source, sources.generated?.has(file) === true, production || included, reason => reject(file, reason));
    if (relocated) replacements.set(file, names);
    for (const name of names) {
      const suffixes = [name + ".rs", name + "/mod.rs"];
      const paths = suffixes.map(suffix => posix.join(posix.dirname(file), suffix));
      const matches = paths.filter(path => graph.has(path));
      if (matches.length === 1 && matches[0]) graph.get(matches[0])?.push({ parent: file, test: false });
    }
  }
  // A file under the apparent stem must not inherit test-only status
  // from a guessed route. Retain both paths when the same source is
  // also loaded as an ordinary module, including via a later sibling.
  for (const [file, names] of replacements) {
    if (!graph.get(file)?.every(edge => edge.relocated)) continue;
    for (const name of names) {
      for (const suffix of [name + ".rs", name + "/mod.rs"]) {
        const path = posix.join(file.slice(0, -3), suffix);
        const edges = graph.get(path);
        if (edges) graph.set(path, edges.filter(edge => edge.parent !== file || edge.stem !== name));
      }
    }
  }
}

// Some harnesses use the same tests under rustc and Kani. Both declarations
// must be private, name the same child, and keep it out of production builds.
// Graph ownership rules out a second, unguarded route to the same file.
/** @param {Tokens} tokens @param {number} i @param {string} file
 * @param {ReadonlySet<string>} proofs @param {Set<number>} indices */
export function pairedHarness(tokens, i, file, proofs, indices) {
  const test = "# [ cfg ( test ) ]";
  const excludeProof = "# [ cfg ( not ( kani ) ) ]";
  const path = "# [ path = <literal> ]";
  const prefix = [test, excludeProof, path].join(" ");
  const start = i - prefix.split(" ").length;
  if (start < 0 || (start && ![";", "}"].includes(tokens[start - 1]?.value ?? ""))) return false;
  if (tokens.slice(start, i).map(token => token.value).join(" ") !== prefix) return false;
  const name = tokens[i + 1]?.value;
  const child = tokens[i - 2]?.literal;
  if (!name || !/^[a-z_][a-z0-9_]*$/u.test(name) || !child || !/^[a-z_][a-z0-9_]*\.rs$/u.test(child)) return false;
  const proof = "# [ cfg ( kani ) ] " + path;
  const next = i + 3;
  const mod = next + proof.split(" ").length;
  if (tokens.slice(next, mod).map(token => token.value).join(" ") !== proof ||
      tokens[mod - 2]?.literal !== child || tokens[mod]?.value !== "mod" ||
      tokens[mod + 1]?.value !== name || tokens[mod + 2]?.value !== ";" ||
      !proofs.has(posix.join(posix.dirname(file), child))) return false;
  // The existing positive Kani route must independently pass proofModule.
  indices.add(start + 2);
  indices.add(start + test.split(" ").length + 2);
  indices.add(i - path.split(" ").length + 2);
  return true;
}

/** @param {Tokens} tokens @param {number} i @param {string} file
 * @param {ReadonlySet<string>} proofs @param {Set<number>} indices */
export function privateProofChild(tokens, i, file, proofs, indices) {
  // For an ordinary child module, use the same module directory as the
  // source graph. Never infer ownership from a proof-like filename alone.
  const startGuard = i - 7;
  if (startGuard >= 0 && (!startGuard || [";", "}"].includes(tokens[startGuard - 1]?.value ?? "")) &&
      tokens.slice(startGuard, i).map(t => t.value).join(" ") === "# [ cfg ( kani ) ]") {
    const name = tokens[i + 1]?.value;
    if (!name || !/^[a-z_][a-z0-9_]*$/u.test(name)) return true;
    const dir = /(?:^|\/)(?:main|lib|mod)\.rs$/u.test(file) ? posix.dirname(file) : file.slice(0, -3);
    const stem = posix.join(dir, name);
    if (proofs.has(stem + ".rs") !== proofs.has(stem + "/mod.rs")) indices.add(startGuard + 2);
    return true;
  }
  return false;
}

// Keep marker names distinct from input tokens. Only feature names and
// the single supported target can contribute atoms to these predicates.
/** @param {Tokens} tokens */
function featurePredicate(tokens) {
  const parts = [];
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i]?.value;
    if (value === "target_arch" || value === "feature") {
      const name = tokens[i + 2]?.literal;
      if (tokens[i + 1]?.value !== "=" || !name) return;
      if (value === "feature" ? !/^[A-Za-z0-9_+.-]+$/u.test(name) : name !== "wasm32") return;
      parts.push(value === "feature" ? "feature" : "wasm32");
      i += 2;
    } else if (value && ["all", "any", "not", "(", ")", ","].includes(value)) parts.push(value);
    else return;
  }
  return parts.join("");
}

// These guards select a native implementation or a portable fallback.
// They authorize scheduling both targets, never excluding a feature row.
const portable = "not(all(feature,not(wasm32)))";
const selected = "all(feature,any(feature,all(feature,wasm32)))";
const paired = new Set([
  "all(feature," + portable + ")", "not(any(feature,all(feature,not(wasm32))))",
  "all(feature,not(wasm32),not(feature))", selected, "not(" + selected + ")",
]);

/** @param {Tokens} tokens @param {number} i @param {boolean} inner */
export function pairedFeatures(tokens, i, inner) {
  if (tokens[i]?.value !== "cfg" || tokens[i + 1]?.value !== "(") return false;
  const length = tokens.slice(i, i + 64).findIndex(token => token.value === "]");
  if (length < 4 || tokens[i + length - 1]?.value !== ")") return false;
  const predicate = featurePredicate(tokens.slice(i + 2, i + length - 1));
  if (!predicate) return false;
  // A bare fallback is also the native-only harness guard. Keep its
  // existing feature check unless it selects the reviewed Ed448 backend.
  if (!inner && predicate === portable) return tokens[i + 8]?.literal === "ed448-openssl";
  if (!inner) return paired.has(predicate);
  return predicate === "any(feature,all(feature," + portable + "))" ||
    predicate === "all(any(feature,feature),not(wasm32))";
}

// Only a mandatory Kani arm on the exact private module edge qualifies.
// A group of features can further restrict that arm. Do not skip tokens
// carrying feature names: the compiler still verifies each one in Cargo.
/** @param {Tokens} tokens @param {number} path */
export function proofGuardStart(tokens, path) {
  let start = path - 1;
  while (start >= 0 && path - start <= 64 && tokens[start]?.value !== "#") start--;
  if (start < 0 || path - start > 64) return;
  if (start && ![";", "}"].includes(tokens[start - 1]?.value ?? "")) {
    // A single inner cfg can also precede the first item. Outer attributes
    // could transform the private item, so never skip a general attribute list.
    if (start > 96 || tokens.slice(0, 5).map(t => t.value).join(" ") !== "# ! [ cfg (" ||
        tokens[start - 2]?.value !== ")" || tokens[start - 1]?.value !== "]" ||
        !featurePredicate(tokens.slice(5, start - 2))) return;
  }
  const guard = tokens.slice(start, path);
  const text = guard.map(token => token.value).join(" ");
  if (text === "# [ cfg ( kani ) ]") return start;
  if (!text.startsWith("# [ cfg ( all ( kani , ") || !text.endsWith(" ) ) ]")) return;
  const tail = featurePredicate(guard.slice(8, -3));
  if (!tail) return;
  if (/^feature(?:,feature)*$/u.test(tail) || /^feature,any\(feature(?:,feature)+\)$/u.test(tail) ||
      /^feature,feature,not\(any\(feature(?:,feature)+\)\)$/u.test(tail)) return start;
}
