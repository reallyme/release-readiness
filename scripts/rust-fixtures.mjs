// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { rustItems, rustTokenGroups } from "./rust-native-declarations.mjs";
import { fixtureReaders, expectedNull } from "./rust-fixture-readers.mjs";
import { tokenize, chainedJsonMethod } from "./protobuf-lex.mjs";
import { createHash } from "node:crypto";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {(index: number, parts: readonly string[]) => boolean} Matches
 */

const FIXTURE_CALLS = new Set(["from_slice", "from_str", "to_value", "to_string", "to_vec"]);
const NESTED_ITEMS = new Set(["#", "fn", "impl", "struct", "union", "enum", "trait", "mod", "extern",
  "pub", "static", "type", "macro_rules", "macro", "include"]);

/** @param {Tokens} tokens @param {number} open @param {number} limit */
function fixtureBodyEnd(tokens, open, limit) {
  let depth = 1;
  let asserted = false;
  for (let i = open + 1; i < limit; i++) {
    const value = tokens[i]?.value ?? "";
    if (NESTED_ITEMS.has(value)) return undefined;
    if (value === "{") depth++;
    if (value === "}" && --depth === 0) return asserted ? i : undefined;
    if (["assert", "assert_eq", "assert_ne"].includes(value) && tokens[i + 1]?.value === "!") asserted = true;
  }
  return undefined;
}

/** @param {Tokens} tokens @param {number} i */
function fixtureCall(tokens, i) {
  const name = tokens[i]?.value;
  if (name === "json") return tokens[i + 1]?.value === "!";
  if (name !== "serde_json" || tokens[i + 1]?.value !== ":" || tokens[i + 2]?.value !== ":") return false;
  const operation = tokens[i + 3]?.value ?? "";
  if (operation === "json") return tokens[i + 4]?.value === "!";
  if (!FIXTURE_CALLS.has(operation)) return false;
  return tokens[i + 4]?.value === "(" || [":", ":", "<"].every((v, n) => tokens[i + 4 + n]?.value === v);
}

/** @param {Tokens} tokens @param {number} i */
function fixtureImport(tokens, i) {
  if (tokens[i + 1]?.value !== "serde_json") return false;
  return [
    [":", ":", "json", ";"], [":", ":", "Value", ";"],
    [":", ":", "{", "Value", ",", "json", "}", ";"],
    [":", ":", "{", "json", ",", "Value", "}", ";"],
  ].some(parts => parts.every((value, n) => tokens[i + 2 + n]?.value === value));
}

/** @param {Tokens} tokens @param {number} start */
function fixtureCase(tokens, start) {
  /** @type {Matches} */
  const matches = (i, parts) => parts.every((part, n) => tokens[i + n]?.value === part);
  let i = start;
  if (matches(i, ["#", "[", "cfg", "(", "feature", "=", "<literal>", ")", "]"])) i += 9;
  if (matches(i, ["#", "[", "test", "]", "fn"])) i += 5;
  else if (matches(i, ["#", "[", "tokio", ":", ":", "test", "]", "async", "fn"])) i += 9;
  else return undefined;
  return matches(i + 1, ["(", ")", "{"]) ? i + 3 : undefined;
}

// An unrelated item can contain what looks like a test, especially inside
// a macro. Resume at a direct sibling, never within the item's token tree.
/** @param {Tokens} tokens @param {number} start @param {number} limit */
function afterItem(tokens, start, limit) {
  let depth = 0;
  for (let i = start; i < limit; i++) {
    const value = tokens[i]?.value ?? "";
    if (["(", "[", "{"].includes(value)) depth++;
    if ([")", "]", "}"].includes(value)) depth--;
    if (!depth && (value === ";" || value === "}" && tokens[i + 1]?.value !== ";")) return i + 1;
  }
  return limit;
}

/** @param {Tokens} tokens @param {number} open @param {number} close
 * @param {Set<number>} allowed @param {Set<string>} argumentsUsed */
function inspectFixtureBody(tokens, open, close, allowed, argumentsUsed) {
  let usesFixtures = false;
  for (let j = open + 1; j < close; j++) {
    const name = tokens[j]?.value;
    if (name && tokens[j - 1]?.value === "(" && tokens[j + 1]?.value === ")") argumentsUsed.add(name);
    if (fixtureCall(tokens, j) || expectedNull(tokens, j)) {
      usesFixtures = true;
      allowed.add(j);
    } else if (chainedJsonMethod(tokens, j)) allowed.add(j);
  }
  return usesFixtures;
}

// Only direct, private unit structs can serve as fieldless markers.
// Attributes, visibility modifiers and payloads require separate proof.
/** @param {Tokens} tokens @param {number} i */
function unitFixture(tokens, i) {
  if (tokens[i]?.value === "struct" && tokens[i + 2]?.value === ";") return tokens[i + 1]?.value;
}

// Only private, assertion-bearing unit tests may construct expected values
// and decode actual results. A sibling helper keeps its own checks and
// prevents the tests from authorizing imports shared across the module.
/** @param {Tokens} tokens @param {number} start @param {number} end @param {Set<number>} allowed */
function fixtureCalls(tokens, start, end, allowed) {
  const imports = [];
  /** @type {Map<string, number>} */
  const units = new Map();
  /** @type {Set<string>} */
  const argumentsUsed = new Set();
  let closed = true;
  let usesFixtures = false;
  let i = start;
  while (i < end) {
    if (tokens[i]?.value === "#" && tokens[i + 1]?.value === "!" && tokens[i + 2]?.value === "[" &&
        tokens[i + 3]?.value === "allow") {
      while (i < end && tokens[i]?.value !== "]") i++;
      i++;
      continue;
    }
    const open = fixtureCase(tokens, i);
    const close = open === undefined ? undefined : fixtureBodyEnd(tokens, open, end);
    if (open === undefined || close === undefined) {
      const name = unitFixture(tokens, i);
      if (name) units.set(name, i);
      if (tokens[i]?.value !== "use") closed = false;
      else if (fixtureImport(tokens, i)) imports.push(i + 1);
      i = afterItem(tokens, i, end);
      continue;
    }
    if (inspectFixtureBody(tokens, open, close, allowed, argumentsUsed)) usesFixtures = true;
    i = close + 1;
  }
  for (const [name, index] of units) if (argumentsUsed.has(name)) allowed.add(index);
  if (closed && usesFixtures) {
    for (const index of imports) allowed.add(index);
  }
}

/** @param {Tokens} tokens @param {number} start @param {Matches} matches */
function proofBody(tokens, start, matches) {
  if (!matches(start, ["#", "[", "kani", ":", ":", "proof", "]"])) return;
  let i = start + 7;
  if (matches(i, ["#", "[", "kani", ":", ":", "unwind", "("])) {
    i += 7;
    const begin = i;
    while (/^\d$/u.test(tokens[i]?.value ?? "")) i++;
    if (begin === i || !matches(i, [")", "]"])) return;
    i += 2;
  }
  if (tokens[i]?.value === "fn" && matches(i + 2, ["(", ")", "{"])) return i + 4;
}

// A proof can assemble malformed input out of fixed byte slices. Account
// for every reference to each slice so that an encoder, escaped constant
// or unrelated literal keeps its own serialization check.
/** @param {Tokens} tokens @param {number} open @param {number} end
 * @param {Matches} matches @param {Set<number>} allowed */
function proofSlices(tokens, open, end, matches, allowed) {
  /** @type {Map<string, {site: number, copied: boolean} | null>} */
  const slices = new Map();
  let symbolic = false;
  let i = open + 1;
  while (i < end && tokens[i]?.value === "const") {
    const name = tokens[i + 1]?.value;
    if (name && matches(i + 2, [":", "&", "[", "u8", "]", "=", "<literal>", ";"]) &&
        tokens[i + 8]?.quote === "b") {
      slices.set(name, slices.has(name) ? null : { site: i + 8, copied: false });
    }
    i = afterItem(tokens, i, end);
  }
  for (let j = open + 1; j < end; j++) {
    if (matches(j, ["kani", ":", ":", "any", "(", ")"])) symbolic = true;
    const name = tokens[j]?.value ?? "";
    const slice = slices.get(name);
    if (!slice || j === slice.site - 7 || matches(j + 1, [".", "len", "(", ")"])) continue;
    if (matches(j - 3, [".", "copy_from_slice", "("]) && tokens[j + 1]?.value === ")") slice.copied = true;
    else slices.set(name, null);
  }
  if (symbolic) for (const slice of slices.values()) if (slice?.copied) allowed.add(slice.site);
}

/** @param {Tokens} tokens @param {Set<number>} allowed */
function proofFixtures(tokens, allowed) {
  /** @type {Matches} */
  const matches = (i, parts) => parts.every((part, n) => tokens[i + n]?.value === part);
  for (let i = 0; i < tokens.length; i = afterItem(tokens, i, tokens.length)) {
    const open = proofBody(tokens, i, matches);
    if (open === undefined) continue;
    const end = fixtureBodyEnd(tokens, open, tokens.length);
    if (end !== undefined) proofSlices(tokens, open, end, matches, allowed);
  }
}

// Match a direct module at file scope. A macro can accept a guarded module
// as input and emit an unguarded item, so never treat its tokens as proof.
/** @param {Tokens} tokens @param {boolean} [exclusiveProof] @param {boolean} [isolated] */
export function rustTestFixtureIndices(tokens, exclusiveProof = false, isolated = false) {
  const prefix = ["#", "[", "cfg", "(", "test", ")", "]", "mod"];
  /** @type {Set<number>} */
  const allowed = new Set();
  fixtureReaders(tokens, isolated, allowed);
  if (exclusiveProof) proofFixtures(tokens, allowed);
  let depth = 0;
  let body = -1;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) return undefined;
    if (depth === 0 && token.value === "#" && tokens[i + 9]?.value === "{" &&
        /^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(tokens[i + 8]?.value ?? "") &&
        (i === 0 || [";", "}"].includes(tokens[i - 1]?.value ?? "")) &&
        prefix.every((part, offset) => tokens[i + offset]?.value === part)) {
      i += 9;
      depth = 1;
      body = i + 1;
      continue;
    }
    if (["(", "[", "{"].includes(token.value)) depth++;
    if ([")", "]", "}"].includes(token.value)) {
      if (--depth < 0) return undefined;
      if (!depth && body >= 0) {
        fixtureCalls(tokens, body, i, allowed);
        body = -1;
      }
    }
    if (body >= 0 && token.literal !== undefined) allowed.add(i);
  }
  return depth === 0 ? allowed : undefined;
}

// A temporary crate has no tracked target. The command must own its only
// input reference. Any Cargo edge, include, or additional build consumer
// invalidates that inference, even if the command still builds the probe.
/** @param {ReadonlySet<string>} files @param {(file:string) => string} readText
 * @param {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} graph
 * @param {ReadonlyMap<string, {probes: readonly string[]}>} scopes */
export function isolatedRustProbes(files, readText, graph, scopes) {
  /** @type {Set<string>} */
  const found = new Set();
  if (!graph.proofs || graph.unverified) return found;
  for (const [driver, scope] of scopes) {
    for (const path of scope.probes) {
      if (exclusiveInput({ trackedFiles: files, readText }, graph, driver, path)) found.add(path);
    }
  }
  return found;
}

/** @typedef {Pick<import("./rust-targets.mjs").Sources, "trackedFiles" | "readText">} Inputs
 * @typedef {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} Graph
 * @typedef {ReturnType<typeof import("./rust-build-evidence.mjs").compiledRoles>} Tests
 */

/** @param {Inputs} sources @param {Graph} graph @param {string} driver @param {string} path */
function exclusiveInput({ trackedFiles, readText }, graph, driver, path) {
  if (graph.inclusions.get(path)?.length !== 0) return false;
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (readText(driver).split(name).length !== 2) return false;
  for (const file of trackedFiles) {
    if (file === driver || file === path || !/\.(?:rs|py|toml|[cm]?[jt]s|sh|bash|ya?ml|json|gradle|kts|rb|cmake|bzl|swift)$|(?:^|\/)(?:Makefile|BUILD)$/iu.test(file)) continue;
    if (readText(file).includes(name)) return false;
  }
  return true;
}

// Match both ends of the copy. A library is eligible only when the compiled
// integration test actually invokes its module and no other build consumes it.
/** @param {Inputs} sources @param {Graph} graph
 * @param {import("./protobuf-package-surface.mjs").PythonAnalysis["scopes"]} scopes
 * @param {Tests} builds @param {ReadonlyMap<string, import("./rust-visibility.mjs").UnknownVisibility>} [unknown] */
export function stagedInputs(sources, graph, scopes, builds, unknown) {
  /** @type {Map<string, Set<string>>} */
  const result = new Map();
  if (!graph.proofs || graph.unverified) return result;
  for (const build of builds) {
    if (!build.test) continue;
    const { driver, test, modules, calls } = build.test;
    const inputs = new Map();
    for (const files of scopes.get(driver)?.copies.values() ?? []) {
      for (const path of files) {
        if ((unknown && !unknown.get(path)?.detached) || !exclusiveInput(sources, graph, driver, path)) continue;
        const digest = createHash("sha256").update(sources.readText(path)).digest("hex");
        inputs.set(digest, inputs.has(digest) ? null : path);
      }
    }
    const entry = inputs.get(test);
    if (!entry || modules.has(test)) continue;
    result.set(entry, new Set());
    for (const [hash, name] of modules) {
      const file = inputs.get(hash);
      if (!file) continue;
      const prefix = name + "::";
      result.set(file, new Set([...calls].filter(c => c.startsWith(prefix)).map(c => c.slice(prefix.length))));
    }
  }
  return result;
}

// Detached sources have no module edge to guard them. For a copied harness
// require either a compiler-enforced whole-file guard and an entry point,
// or the same exclusive copy and Cargo evidence as the contract checker.
/** @param {import("./rust-targets.mjs").Sources} sources @param {Graph} graph
 * @param {Set<string>} harnesses @param {Set<string>} testHarnesses
 * @param {(path: string, reason: string) => void} reject */
export function detachedHarnesses(sources, graph, harnesses, testHarnesses, reject) {
  if (sources.staged && sources.scopes) {
    const staged = stagedInputs(sources, graph, sources.scopes, sources.staged);
    for (const [file, calls] of staged) {
      if (calls.size) harnesses.add(file);
      else if (sources.staged.some(build => build.test?.test ===
        createHash("sha256").update(sources.readText(file)).digest("hex"))) {
        harnesses.add(file);
        testHarnesses.add(file);
      }
    }
  }
  guardedHarnesses(sources, graph.inclusions, reject, harnesses, testHarnesses);
}

// Only a detached whole-file guard can disqualify an inclusion before
// production reachability is known. Staging evidence is evaluated later.
/** @param {import("./rust-targets.mjs").Sources} sources
 * @param {ReadonlyMap<string, readonly unknown[]>} inclusions
 * @param {(path: string, reason: string) => void} reject
 * @param {Set<string>} [harnesses] @param {Set<string>} [testHarnesses] */
export function guardedHarnesses(sources, inclusions, reject, harnesses = new Set(), testHarnesses = new Set()) {
  for (const [file, edges] of inclusions) {
    if (edges.length || sources.generated?.has(file)) continue;
    const text = sources.readText(file);
    if (!text.includes("cfg")) continue;
    const tokens = tokenize(text, "rs", (_line, reason) => reject(file, reason));
    const guard = tokens.slice(0, 8).map(t => t.value).join(" ");
    if (guard === "# ! [ cfg ( kani ) ]" && proofOperations(tokens)) harnesses.add(file);
    if (guard !== "# ! [ cfg ( test ) ]") continue;
    let depth = 0;
    for (const [i, token] of tokens.entries()) {
      if (!depth && token.value === "#" &&
          tokens.slice(i, i + 5).map(t => t.value).join(" ") === "# [ test ] fn") {
        harnesses.add(file);
        testHarnesses.add(file);
        break;
      }
      depth = metadataDepth(tokens, i, depth);
    }
  }
  return harnesses;
}

// A test observer returns the result of a zero-argument callback. The RPC
// request check runs first, independently of this compiler-proven caller.
/** @param {Tokens} tokens @param {number} fn @param {ReadonlySet<string> | undefined} calls */
export function stagedCallback(tokens, fn, calls) {
  const name = tokens[fn + 1]?.value;
  if (!name || !calls?.has(name)) return false;
  const generic = tokens[fn + 3]?.value;
  /** @type {string[]} */
  const signature = [];
  for (const token of tokens.slice(fn + 2, fn + 40)) {
    signature.push(token.value);
    if (token.value === "{") break;
  }
  const suffix = [":", "impl", "FnOnce", "(", ")", "-", ">", generic, ")", "-", ">", generic, "{"];
  return signature[0] === "<" && signature[2] === ">" && signature[3] === "(" &&
    suffix.every((value, i) => signature.at(i - suffix.length) === value);
}

/** @param {Graph} graph @param {Tests} builds */
export function commandOptions(graph, builds) {
  /** @type {Map<string, string>} */
  const found = new Map();
  if (graph.unverified) return found;
  for (const { command } of builds) {
    if (!command) continue;
    const { file, name, owner } = command;
    const edges = graph.inclusions.get(file);
    if (edges?.length === 1 && edges[0]?.parent === owner && !graph.shared.has(owner) &&
        !graph.shared.has(file) && graph.reachable.has(file)) found.set(file, name);
  }
  return found;
}

// Track attributes and macro input as token trees. A macro may forward
// metadata into an attribute, even when the invocation uses braces.
export const OPEN = new Set(["[", "(", "{"]);
export const CLOSE = new Set(["]", ")", "}"]);

/** @param {Tokens} tokens @param {number} i @param {number} depth */
export function metadataDepth(tokens, i, depth) {
  const value = tokens[i]?.value ?? "";
  if (CLOSE.has(value)) return Math.max(0, depth - 1);
  if (!OPEN.has(value)) return depth;
  const previous = tokens[i - 1]?.value;
  const definition = tokens[i - 3]?.value === "macro_rules" && tokens[i - 2]?.value === "!";
  return depth || definition || previous === "!" || previous === "#" ? depth + 1 : 0;
}

// A helper without its own proof entry must both draw symbolic input
// and check an invariant. Text embedded in another macro is not evidence.
/** @param {Tokens} tokens */
export function proofOperations(tokens) {
  let meta = 0;
  let symbolic = false;
  let assertion = false;
  const values = tokens.map(token => token.value);
  for (const [i, value] of values.entries()) {
    meta = metadataDepth(tokens, i, meta);
    if (meta) continue;
    if (value === "#" && values.slice(i, i + 5).join("") === "#[kani::" &&
        ["proof", "proof_for_contract"].includes(values[i + 5] ?? "")) return true;
    if (value === "kani" && values.slice(i, i + 5).join("") === "kani::any(") symbolic = true;
    if (["assert", "assert_eq", "assert_ne"].includes(value) && values[i + 1] === "!") assertion = true;
  }
  return symbolic && assertion;
}

// Counter tags have no payload or discriminant. Every use must belong to
// the observer signature, a direct notification, or a mutable counter arm.
/** @param {Tokens} tokens @param {number} index @param {ReadonlySet<string>} variants */
export function counterTags(tokens, index, variants) {
  const name = tokens[index + 1]?.value;
  const v = tokens.map(t => t.value);
  if (!name || v[index - 1] !== "]" || v[index + 2] !== "{") return false;
  let start = index - 2;
  while (start > 0 && v[start] !== "[") start--;
  if (v[start + 1] !== "cfg" || ![undefined, ";", "}"].includes(v[start - 2])) return false;
  const uses = v.flatMap((token, i) => token === name && i !== index + 1 ? [i] : []);
  const callbacks = uses.filter(i => v.slice(i - 4, i).join(" ") === ": impl FnMut (" && v[i + 1] === ")");
  const [signature] = callbacks;
  if (signature === undefined || callbacks.length !== 1 || !v[signature - 5]) return false;
  return counterUses(v, uses, variants, signature, tokens);
}

/** @param {string[]} v @param {number[]} uses @param {ReadonlySet<string>} variants
 * @param {number} signature @param {Tokens} tokens */
function counterUses(v, uses, variants, signature, tokens) {
  const callback = v[signature - 5];
  const sent = new Set();
  const counted = new Set();
  /** @type {string | undefined} */
  let parameter;
  for (const i of uses) {
    if (i === signature) continue;
    if (v[i - 1] === ":" && v[i - 2] !== ":" && v[i + 1] === ")" && !parameter) {
      parameter = v[i - 2];
      continue;
    }
    const variant = v[i + 3];
    if (!variant || !variants.has(variant) || v[i + 1] !== ":" || v[i + 2] !== ":") return false;
    if (v[i - 2] === callback && v[i - 1] === "(" && v[i + 4] === ")" && v[i + 5] === ";") {
      sent.add(variant);
    } else if (v.slice(i + 4, i + 10).join(" ") === "= > & mut self ." && v[i + 11] === ",") {
      counted.add(variant);
    } else return false;
  }
  if (!parameter || counted.size !== variants.size || sent.size !== variants.size) return false;
  return incrementsCounter(tokens, v, parameter, v[signature]);
}

/** @param {Tokens} tokens @param {string[]} v @param {string} parameter @param {string | undefined} name */
function incrementsCounter(tokens, v, parameter, name) {
  const match = v.findIndex((value, i) => value === "match" && v[i + 1] === parameter && v[i + 3] === name);
  if (match < 3 || v[match - 3] !== "let" || v[match - 1] !== "=") return false;
  const end = rustTokenGroups(tokens)?.get(match + 2);
  const count = v[match - 2];
  return end !== undefined && v.slice(end + 1, end + 9).join(" ") === `; * ${count} = ${count} . checked_add (`;
}

// A proof spy records a call in local mutable state. Require the transition
// in its own trait implementation and observation by the harness.
/** @param {Tokens} tokens @param {number} index */
export function proofSpy(tokens, index) {
  const pairs = rustTokenGroups(tokens);
  if (!pairs || !proofOperations(tokens) || tokens.some(t =>
    /^(?:serde.*|Serialize|Deserialize|repr|prost|encode|decode)$/u.test(t.value))) return false;
  const items = [...rustItems(tokens, pairs, 0, tokens.length)];
  const owner = items.find(item => item.start === index && item.item === index);
  const name = tokens[index + 1]?.value;
  if (!owner || !name) return false;
  const fields = tokens.slice(owner.body + 1, owner.end - 1);
  if (fields.some(t => ["pub", "#", "!", "{"].includes(t.value))) return false;
  const flag = fields.find((_, i) => [":", "Cell", "<", "bool", ">"].every((v, n) => fields[i + 1 + n]?.value === v))?.value;
  if (!flag) return false;
  let observed = false;
  let initialized = false;
  let checked = false;
  const lifetime = tokens.slice(index + 2, owner.body).map(t => t.value).join(" ");
  const inherent = lifetime ? "impl " + lifetime + " " + name + " " + lifetime : "impl " + name;
  for (const { start, item, body, end } of items) {
    const header = tokens.slice(item, body).map(t => t.value).join(" ");
    const code = tokens.slice(body, end).map(t => t.value).join(" ");
    if (tokens.slice(start, start + 6).map(t => t.value).join("") === "#[kani::proof" &&
        code.includes(" " + name + " : : new (") && code.includes(" . " + flag + " . get ( )")) observed = true;
    if (header === inherent) initialized ||= code.includes(" " + flag + " : Cell : : new ( false )");
    if (header.startsWith("impl ") && header.split(" for ")[1]?.split(" ")[0] === name &&
        code.includes(" assert ! ( ! self . " + flag + " . replace ( true ) )")) checked = true;
  }
  return initialized && observed && checked;
}
