// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { pairedHarness, privateProofChild } from "./rust-verification-guards.mjs";
import { workerManifest } from "./rust-worker-profile.mjs";
import { posix } from "node:path";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";
import { hasRestrictedRustVisibility } from "./protobuf-runtime.mjs";
import { tokenize } from "./protobuf-lex.mjs";
import { metadataDepth } from "./rust-targets.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens */

// Preserve the bytes of literal resources referenced from tracked Rust.
/** @param {string} file @param {string} source @param {Set<string>} resources */
export function embeddedFiles(file, source, resources) {
  if (!/include_(?:bytes|str)/u.test(source)) return;
  const tokens = tokenize(source, "rs", () => {});
  for (const [i, { value }] of tokens.entries()) {
    if (value !== "include_bytes" && value !== "include_str") continue;
    const literal = embeddedLiteral(tokens, i);
    if (!literal) continue;
    const target = posix.join(posix.dirname(file), literal);
    if (isSafeRepoPath(target) && (cargoResource(target) || crateDocumentation(file, tokens, i) ||
        value === "include_bytes" && binaryInput(file, target))) resources.add(target);
  }
}

/** @param {Tokens} tokens @param {number} i */
function embeddedLiteral(tokens, i) {
  const literal = tokens[i + 3]?.literal;
  if (!literal || /[\\:\x00-\x1f\x7f]/u.test(literal) || tokens[i + 1]?.value !== "!" || tokens[i + 2]?.value !== "(" ||
      tokens[i + 4]?.value !== ")" || posix.isAbsolute(literal)) return;
  return literal;
}

// Only a leading crate-level doc include has a fixed README anchor.
/** @param {string} file @param {Tokens} tokens @param {number} i */
function crateDocumentation(file, tokens, i) {
  return i === 5 && /(?:^|\/)src\/lib\.rs$/u.test(file) && tokens[i + 3]?.literal === "../README.md" &&
    tokens.slice(0, i + 6).map(token => token.value).join(" ") === "# ! [ doc = include_str ! ( <literal> ) ]";
}

// Stage only a referenced seed, never a corpus or a sibling checkout's data.
/** @param {string} source @param {string} target */
function binaryInput(source, target) {
  return target.endsWith(".der") || source.startsWith("fuzz/src/") && /^fuzz\/seeds\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/u.test(target);
}

/** @param {string} path */
export function cargoResource(path) {
  return /\.(?:jsonc?|sql|tsv|binpb|pb|css|js)$/u.test(path);
}

// Only resolve parent segments when the literal is relative to a known
// invocation site and the normalized target is part of the staged crate.
/** @param {string | undefined} literal @param {string} path @param {ReadonlySet<string>} files @param {boolean} direct */
function stagedPath(literal, path, files, direct, data = false) {
  if (!literal) return false;
  const target = posix.join(posix.dirname(path), literal);
  if (target.startsWith("fuzz/seeds/") || !data && (cargoResource(literal) || target.endsWith(".der"))) return false;
  if (isSafeRepoPath(literal)) return true;
  if (!direct || posix.isAbsolute(literal) || /[\\:\x00-\x1f\x7f]/u.test(literal)) return false;
  return isSafeRepoPath(target) && (files.has(target) || data && cargoResource(target));
}

/** @param {Tokens} tokens @param {number[]} stack @param {number} depth */
function nestedVectorInput(tokens, stack, depth) {
  // Only direct vec![parse(include_bytes!(...))] keeps its source anchor.
  const start = stack.length - depth;
  const open = stack[start];
  return open !== undefined && tokens[open]?.value === "[" && tokens[open - 1]?.value === "!" &&
    tokens[open - 2]?.value === "vec" && stack.slice(start + 1).every(index =>
      tokens[index]?.value === "(" && tokens[index - 1]?.value !== "!");
}

/** @param {Tokens} tokens @param {number} i @param {string} path @param {ReadonlySet<string>} files
 * @param {number} depth @param {number} braces @param {number[]} stack @param {ReadonlySet<string>} [tracked] */
function supportedPath(tokens, i, path, files, depth, braces, stack, tracked) {
  if (tokens[i]?.value === "path") {
    // A matcher like `$source:path => $target:path` cannot assign a module path.
    if (tokens[i + 2]?.value === ">" && tokens[i - 1]?.value === ":" &&
        /^\$[A-Za-z_]\w*$/u.test(tokens[i - 2]?.value ?? "")) return true;
    // Only a direct file-scope attribute has a known base directory.
    const direct = depth === 1 && !braces && tokens[i - 2]?.value === "#" &&
      tokens[i - 1]?.value === "[" && tokens[i + 3]?.value === "]";
    return stagedPath(tokens[i + 2]?.literal, path, files, direct);
  }
  const literal = embeddedLiteral(tokens, i);
  if (!literal) return false;
  const target = posix.join(posix.dirname(path), literal);
  if (crateDocumentation(path, tokens, i)) {
    return depth === 1 && !braces && !!tracked?.has(target) && tracked.has(posix.join(posix.dirname(target), "Cargo.toml"));
  }
  if (binaryInput(path, target)) {
    if (!isSafeRepoPath(target) || !tracked?.has(target) || tokens[i]?.value !== "include_bytes") return false;
    if (depth === 0) return true;
    return nestedVectorInput(tokens, stack, depth);
  }
  return stagedPath(literal, path, files, depth === 0, tokens[i]?.value !== "include");
}

// Verified generated sources may have more tokens than a single buffer
// can hold. Scan every complete group and the final tail. The lexer keeps
// nested input under its normal limit, and rustc still sees the full file.
/** @param {string} source @param {boolean} generated @param {Set<string>} features
 * @param {string} path @param {ReadonlySet<string>} files
 * @param {(tokens: Tokens) => ReadonlySet<number>} guards
 * @param {{wasm:boolean, tracked?: ReadonlySet<string> | undefined}} targets */
export function unsupportedSource(source, generated, features, path, files, guards, targets) {
  let valid = true;
  /** @type {string | undefined} */
  let failure;
  /** @param {Tokens} tokens */
  function inspect(tokens) {
    failure ??= unsupportedInput(tokens, features, path, files, guards(tokens), targets);
  }
  const tail = tokenize(source, "rs", () => { valid = false; }, generated ? inspect : undefined);
  if (!valid) return "invalid Rust source";
  inspect(tail);
  return failure;
}

// A successful host build cannot certify privacy under an unexamined
// conditional compilation branch or through an unresolved inclusion.
/** @param {Tokens} tokens @param {Set<string>} features @param {string} path @param {ReadonlySet<string>} files
 * @param {ReadonlySet<number>} tests @param {{wasm:boolean, tracked?: ReadonlySet<string> | undefined}} targets */
export function unsupportedInput(tokens, features, path, files, tests, targets) {
  let depth = 0;
  let braces = 0;
  /** @type {number[]} */
  const stack = [];
  for (const [i, token] of tokens.entries()) {
    if (token.value === "{") braces++;
    if (token.value === "}") braces--;
    updateScope(stack, token.value, i);
    if (tests.has(i)) continue;
    depth = metadataDepth(tokens, i, depth);
    const next = tokens[i + 1]?.value;
    const include = ["include", "include_bytes", "include_str"].includes(token.value) && next === "!";
    const assignment = depth > 0 && next === "=" && tokens[i + 2]?.value !== "=";
    if ((include || token.value === "path" && assignment) && !supportedPath(tokens, i, path, files, depth, braces, stack, targets.tracked)) {
      return "unresolved Rust include or module path";
    }
    if (token.value === "feature" && assignment) {
      const name = tokens[i + 2]?.literal;
      if (!name || !/^[A-Za-z0-9_+.-]+$/u.test(name)) return "invalid Rust feature name";
      features.add(name);
    }
    if (depth && ["cfg", "cfg_attr"].includes(token.value) && next === "(" && !verifiedCondition(tokens, i, stack, targets)) {
      return "unverified conditional compilation target (cfg)";
    }
  }
}

/** @param {number[]} stack @param {string} value @param {number} i */
function updateScope(stack, value, i) {
  if (["(", "[", "{"].includes(value)) stack.push(i);
  if ([")", "]", "}"].includes(value)) stack.pop();
}

/** @param {Tokens} tokens @param {number} i @param {number[]} stack @param {{wasm:boolean}} targets */
function verifiedCondition(tokens, i, stack, targets) {
  if (knownConfiguration(tokens, i + 1)) return true;
  if (i === 3 && stack.length === 1 && tokens.slice(0, 3).map(t => t.value).join("") === "#![") {
    return harnessCondition(tokens, i, targets);
  }
  if (tokens[i - 1]?.value !== "[" || tokens[i - 2]?.value !== "#") return false;
  // These proof-only derives leave the declaration in every release build.
  // Do not skip the item's fields, visibility checks or other attributes.
  if (tokens[i]?.value === "cfg_attr") {
    if (stack.length !== 1) return false;
    const arbitrary = "cfg_attr ( kani , derive ( kani : : Arbitrary ) ) ] # [ derive ( Debug , Clone , Copy , PartialEq , Eq ";
    const prefix = tokens.slice(i, i + 36).map(t => t.value).join(" ");
    if (prefix.startsWith("cfg_attr ( kani , derive ( kani : : Arbitrary ) ) ] pub ( super ) enum ")) return true;
    return prefix.startsWith("cfg_attr ( kani , derive ( Debug , PartialEq , Eq ) ) ] enum ") ||
      prefix.startsWith(arbitrary + ") ] pub enum ") || prefix.startsWith(arbitrary + ", Zeroize ) ] pub enum ");
  }
  if (tokens[i]?.value !== "cfg") return false;
  if (nativeFeatureGroup(tokens, i + 2) || pairedTarget(tokens, i, stack.length === 1)) {
    targets.wasm = true;
    return true;
  }
  return localPlatformCondition(tokens, i, stack.slice(0, -1));
}

/** @param {Tokens} tokens @param {number} i @param {boolean} topLevel */
function pairedTarget(tokens, i, topLevel) {
  const clause = tokens.slice(i, i + 24).map(t => t.literal === undefined ? t.value : JSON.stringify(t.literal)).join(" ");
  // The native clock and the explicit Wasm adapter share private helpers.
  // A test arm may also use them. Keep the target pair mandatory and let
  // the enclosing scan collect the feature and inspect the entire item.
  if (topLevel && /^cfg \( any \( not \( target_arch = "wasm32" \) , feature = "wasm"(?: , test)? \) \) \] (?:fn|use) /u.test(clause)) return true;
  return /^cfg \( all \( feature = "native-transport" , not \( target_family = "wasm" \) \) \) \]/u.test(clause) ||
      /^cfg \( all \( feature = "native" , not \( target_arch = "wasm32" \) \) \) \]/u.test(clause) ||
      /^cfg \( not \( all \( feature = "native" , not \( target_arch = "wasm32" \) \) \) \) \]/u.test(clause) ||
      /^cfg \( not \( target_arch = "wasm32" \) \) \]/u.test(clause) ||
      /^cfg \( all \( not \( target_arch = "wasm32" \) , feature = "[A-Za-z0-9_+.-]+" \) \) \]/u.test(clause) ||
      /^cfg \( all \( target_arch = "wasm32" , feature = "[A-Za-z0-9_+.-]+" \) \) \]/u.test(clause) ||
      /^cfg \( all \( feature = "[A-Za-z0-9_+.-]+" , target_arch = "wasm32" \) \) \]/u.test(clause) ||
      /^cfg \( (?:not \( )?all \( target_arch = "wasm32" , target_os = "unknown" \) (?:\) )?\) \]/u.test(clause);
}

/** @param {Tokens} tokens @param {number} i @param {{wasm:boolean}} targets */
function harnessCondition(tokens, i, targets) {
  // The first inner attribute can guard a complete harness. Compile the
  // ordinary features on the host and require the complementary wasm run.
  const inner = tokens.slice(i, i + 40).map(t => t.literal === undefined ? t.value : JSON.stringify(t.literal)).join(" ");
  if (inner.startsWith('cfg ( all ( feature = "native" , not ( target_arch = "wasm32" ) ) ) ] ')) {
    targets.wasm = true;
    return true;
  }
  // This test-only lint attribution cannot add, remove or export an item.
  return inner.startsWith('cfg_attr ( all ( test , feature = "wasm" , feature = "sqlite-wallet-import" , not ( target_arch = "wasm32" ) ) , ') &&
    /^expect \( clippy : : duplicate_mod , reason = <literal> \) \) \] /u.test(
      tokens.slice(i + 22, i + 40).map(t => t.value).join(" "));
}

// A native-only feature group changes visibility on both targets. Match
// just the complete conjunction. The outer scan still collects every
// feature and the compiler must check the complementary Wasm surface.
/** @param {Tokens} tokens @param {number} start */
function nativeFeatureGroup(tokens, start) {
  let i = start;
  /** @param {string} value */
  function take(value) {
    if (tokens[i]?.value !== value) return false;
    i++;
    return true;
  }
  const native = () => take("not") && take("(") && take("target_arch") &&
    take("=") && tokens[i]?.literal === "wasm32" && take("<literal>") && take(")");
  function feature() {
    return take("feature") && take("=") && take("<literal>");
  }
  function group() {
    if (tokens[i]?.value === "feature") return feature();
    if (!take("any") || !take("(")) return false;
    do {
      if (!feature()) return false;
      if (take(")")) return true;
    } while (take(","));
    return false;
  }
  if (!take("all") || !take("(")) return false;
  // Moving a test into a module may split out #[cfg(test)]. A native
  // conjunction still needs every feature checked, and both targets.
  const test = take("test");
  if (test && !take(",")) return false;
  if (test || tokens[i]?.value === "not") {
    if (!native() || !take(",")) return false;
    if (!test && tokens[i]?.value === "any") {
      if (!group()) return false;
    } else {
      if (!feature()) return false;
      while (take(",")) if (!feature()) return false;
    }
  } else if (!group() || !take(",") || !native()) return false;
  return take(")") && take(")") && take("]");
}

/** @param {Tokens} tokens @param {number} start */
function knownConfiguration(tokens, start) {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const value = tokens[i]?.value;
    if (value === "(") depth++;
    else if (value === ")") {
      if (!--depth) return true;
    } else if (depth === 1 && value === "," && tokens[start - 1]?.value === "cfg_attr") return true;
    else if (!["test", "feature", "all", "any", "not", ",", "=", "<literal>"].includes(value ?? "")) return false;
  }
  return false;
}

// An operating-system choice inside a private function can select a local
// expression without selecting a different API. Require a direct source
// item, never a token tree passed to an arbitrary macro or attribute.
/** @param {Tokens} tokens @param {number} i @param {number[]} stack */
function localPlatformCondition(tokens, i, stack) {
  if (tokens[i - 2]?.value !== "#" || tokens[i - 1]?.value !== "[" || tokens[i]?.value !== "cfg") return false;
  const end = tokens.slice(i, i + 16).findIndex(t => t.value === "]");
  if (end < 0) return false;
  const close = i + end;
  const condition = tokens.slice(i + 1, close).map(t => t.value).join("");
  if (!["(unix)", "(windows)", "(not(unix))", "(not(any(unix,windows)))"].includes(condition)) return false;
  if (!stack.length) return metadataPredicate(tokens, i, close, condition);
  const item = enclosingItem(tokens, stack);
  if (!item) return false;
  const start = close + 1;
  const after = tokens.slice(start, start + 14).map(t => t.value).join(" ");
  if (item === "struct") {
    return /^(?!pub )\w+ : \w+(?: : : \w+)* ,/u.test(after);
  }
  if (/^\w+ : : \w+ \( _ \) = > (?:true|false) ,/u.test(after)) return true;
  if (/^Ok \( \w+ \{ \} \) \}/u.test(after)) return true;
  if (condition === "(not(unix))" && after.startsWith("let _ = policy ; Ok ( ( ) ) }")) return true;
  const metadataCheck = condition === "(unix)" && after === "{ use std : : os : : unix : : fs : :";
  return tokens[start]?.value === "{" && expressionBlock(tokens, start, metadataCheck);
}

/** @param {Tokens} tokens @param {number} i @param {number} close @param {string} condition */
function metadataPredicate(tokens, i, close, condition) {
  // A private file-metadata predicate has no exported type surface. Do not
  // accept attributes on the function, generic signatures or nested items.
  if ((condition === "(unix)" || condition === "(not(unix))") &&
      (i === 2 || [";", "}"].includes(tokens[i - 3]?.value ?? ""))) {
    const tokensAfter = tokens.slice(close + 1, close + 38);
    const body = tokensAfter.findIndex(t => t.value === "{");
    if (body < 0) return false;
    const signature = tokensAfter.slice(0, body).map(t => t.value).join(" ");
    const metadata = "& std : : fs : : Metadata";
    const predicate = /^(?:const )?fn (?:integrity_protected|owner_only) \( _?metadata : & std : : fs : : Metadata \) - > bool$/u;
    return (predicate.test(signature) ||
      signature === "fn same_file_snapshot ( left : " + metadata + " , right : " + metadata + " ) - > bool") &&
      expressionBlock(tokens, close + 1 + body);
  }
  return false;
}

/** @param {Tokens} tokens @param {number[]} stack */
function enclosingItem(tokens, stack) {
  let open = stack.shift();
  if (open === undefined || tokens[open]?.value !== "{") return;
  if (tokens[open - 2]?.value === "impl") {
    open = stack.shift();
    if (open === undefined || tokens[open]?.value !== "{") return;
  }
  for (let j = open - 1; j >= 0; j--) {
    const v = tokens[j]?.value;
    if (v === "fn" || v === "struct") {
      if (v === "struct" && stack.length) return;
      if (!hasRestrictedRustVisibility(tokens, j, { allowOpenBrace: true })) return;
      if (stack.some(k => tokens[k - 1]?.value === "!")) return;
      return v;
    }
    if ([";", "{", "}", "!", "#", "="].includes(v ?? "")) return;
  }
}

/** @param {Tokens} tokens @param {number} start @param {boolean} [metadataCheck] */
function expressionBlock(tokens, start, metadataCheck = false) {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const value = tokens[i]?.value;
    if (value === "{") depth++;
    if (value === "}" && !--depth) return true;
    if (["#", "pub", "impl", "mod", "fn", "extern", "trait", "struct", "enum", "type"].includes(value ?? "")) return false;
    if (metadataCheck && value === "!" && tokens.slice(i - 1, i + 10).map(t => t.value).join(" ") ===
        "matches ! ( policy , FileAccessPolicy : : OwnerOnly ) &") continue;
    // Rust inequality is tokenized as two punctuation marks. An actual
    // macro invocation needs a delimiter after the bang.
    if (value === "!" && tokens[i + 1]?.value !== "=" && tokens.slice(i - 4, i).map(t => t.value).join(" ") !== "tokio : : select") return false;
  }
  return false;
}

// The protected launcher can identify a native-only dependency feature for
// a supported Worker build. The host still compiles the full feature matrix.
// Without reviewed target information every combination is required on Wasm.
/** @param {string[][]} features @param {string} manifest @param {string | undefined} raw */
export function wasmConfigurations(features, manifest, raw) {
  if (raw === undefined || workerManifest(manifest)) return features;
  try {
    /** @type {unknown} */
    const profiles = JSON.parse(raw);
    if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) return;
    if (!Object.hasOwn(profiles, manifest)) return features;
    const native = Object.entries(profiles).find(([path]) => path === manifest)?.[1];
    if (typeof native !== "string" || !features.some(enabled => enabled.includes(native))) return;
    return features.filter(enabled => !enabled.includes(native));
  } catch {
    return;
  }
}

// Recognize only an exact private module declaration with a tracked, exclusive
// proof route. The source remains in scope for independent ownership checks.
/** @param {Tokens} tokens @param {number} i @param {string} file
 * @param {ReadonlySet<string>} proofs @param {Set<number>} indices */
export function proofModule(tokens, i, file, proofs, indices) {
  if (tokens[i + 2]?.value !== ";") return;
  // Crate-visible proof modules can share harnesses, but an exported
  // module must never gain private evidence through its module guard.
  const end = tokens.slice(Math.max(0, i - 4), i).map(t => t.value).join(" ") === "pub ( crate )" ? i - 4 : i;
  if (end === i && privateProofChild(tokens, i, file, proofs, indices)) return;
  if (end === i && pairedHarness(tokens, i, file, proofs, indices)) return;
  const path = end - 6;
  if (path < 7 || tokens.slice(path, end).map(t => t.value).join(" ") !== "# [ path = <literal> ]") return;
  // A conjunctive feature narrows the proof route. Disjunction or negation
  // could expose the very same file to a regular Cargo build.
  const plain = "# [ cfg ( kani ) ]";
  const gated = "# [ cfg ( all ( kani , feature = <literal> ) ) ]";
  const expected = tokens[path - 3]?.value === "kani" ? plain : gated;
  const start = path - expected.split(" ").length;
  if (start < 0 || (start > 0 && ![";", "}"].includes(tokens[start - 1]?.value ?? ""))) return;
  const guard = tokens.slice(start, path).map(t => t.value).join(" ");
  if (guard !== expected) return;
  const literal = tokens[end - 2]?.literal;
  if (!literal || !literal.endsWith(".rs") || posix.isAbsolute(literal) || literal.includes("\\")) return;
  const child = posix.join(posix.dirname(file), literal);
  if (!isSafeRepoPath(child) || !proofs.has(child)) return;
  indices.add(start + 2);
  indices.add(path + 2);
}

// Allow a clean dependency build plus time for each requested profile.
// A ceiling still bounds the largest combined native and Wasm matrices.
// A timeout never establishes visibility, even after a partial success.
/** @param {number} profiles @param {string} [manifest] */
export function matrixBudgetMs(profiles, manifest) {
  const initialBuildMs = 300_000;
  const perProfileMs = 8_000;
  const maximumMs = 3_600_000;
  if (manifest && workerManifest(manifest)) return maximumMs;
  return Math.min(maximumMs, initialBuildMs + profiles * perProfileMs);
}

// A private example module may be the subject of a separate Kani harness.
// Admit only its literal guarded edge to proofModule. Never add the shared
// file to graph.proofs or confer test ownership on its example caller.
/** @param {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} graph
 * @param {ReadonlySet<string>} harnesses @param {import("./rust-targets.mjs").Sources} [sources] */
export function guardedExampleEdges(graph, harnesses, sources) {
  const eligible = new Set(harnesses);
  if (graph.unverified || !harnesses.size) return eligible;
  const parents = new Set();
  for (const harness of harnesses) {
    const routes = graph.inclusions.get(harness);
    if (routes?.length === 1 && routes[0]?.proof) parents.add(routes[0].parent);
  }
  if (sources) addProofSupport(graph, sources, harnesses, eligible);
  for (const subject of graph.shared) {
    const edges = graph.inclusions.get(subject);
    if (edges?.length !== 2 || graph.tests.has(subject) || !graph.reachable.has(subject)) continue;
    const guard = edges.find(edge => edge.proof && edge.relocated && !edge.test);
    const caller = edges.find(edge => !edge.proof && edge.relocated && !edge.test);
    if (!guard || !caller || !parents.has(guard.parent)) continue;
    const example = posix.join(posix.dirname(guard.parent), "../examples") + "/";
    if (subject.startsWith(example) && caller.parent.startsWith(example) &&
        graph.reachable.has(caller.parent) && !graph.tests.has(caller.parent)) eligible.add(subject);
  }
  return eligible;
}

// Kani models the writes made by zeroize but cannot execute the assembly
// barrier. The replacement is confined to proofs only if its complete implementation
// is inert and every caller is a stub attribute on an independent harness.
const barrier = "omit_assembly_optimization_barrier";
const stub = "# [ kani : : stub ( zeroize : : optimization_barrier , crate : : proof_support : : " + barrier + " ) ]";
const support = "# [ allow ( dead_code ) ] pub ( crate ) fn " + barrier + " < T : ? Sized > ( _value : & T ) { }";

/** @param {string} text */
function proofWords(text) {
  let valid = true;
  const tokens = tokenize(text, "rs", () => { valid = false; });
  return valid ? tokens.map(t => t.value).join(" ") : "";
}

/** @param {import("./rust-targets.mjs").Sources} sources @param {string} parent @param {string} path
 * @param {ReadonlySet<string>} harnesses */
function onlyProofCalls(sources, parent, path, harnesses) {
  const scope = posix.dirname(parent) + "/";
  let called = false;
  for (const file of sources.trackedFiles) {
    if (!file.startsWith(scope) || !file.endsWith(".rs") || file === path) continue;
    const text = sources.readText(file);
    if (!text.includes("proof_support") && !text.includes(barrier)) continue;
    const words = proofWords(text);
    if (!words) return false;
    if (file === parent) {
      if (!words.includes("mod proof_support ;") ||
          words.replace("mod proof_support ;", "").includes("proof_support") || words.includes(barrier)) return false;
      continue;
    }
    if (!harnesses.has(file) || !words.includes(stub)) return false;
    const other = words.replaceAll(stub, "");
    if (other.includes("proof_support") || other.includes(barrier)) return false;
    called = true;
  }
  return called;
}

/** @param {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} graph
 * @param {import("./rust-targets.mjs").Sources} sources @param {ReadonlySet<string>} harnesses
 * @param {Set<string>} eligible */
function addProofSupport(graph, sources, harnesses, eligible) {
  for (const path of graph.proofs ?? []) {
    if (!path.endsWith("/src/tests/proof_support.rs") || graph.shared.has(path) || graph.tests.has(path)) continue;
    const edges = graph.inclusions.get(path);
    const edge = edges?.[0];
    if (edges?.length !== 1 || !edge?.proof || edge.test || !edge.relocated ||
        edge.parent !== path.replace(/tests\/proof_support\.rs$/u, "lib.rs")) continue;
    if (proofWords(sources.readText(path)) === support && onlyProofCalls(sources, edge.parent, path, harnesses)) {
      eligible.add(path);
    }
  }
}
