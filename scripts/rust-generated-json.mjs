// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { jsonInspections } from "./rust-json-inspections.mjs";
import { verificationJson } from "./rust-json-fixtures.mjs";
import { documentDelegation } from "./rust-document-delegation.mjs";
import { posix } from "node:path";
import { rustItems, rustTokens, rustTokenGroups } from "./rust-native-declarations.mjs";
import { MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} Graph
 * @typedef {(path:string) => Tokens} Read
 * @typedef {{references:Parameters<typeof jsonInspections>[2],
 * visibility?:{native:{borrowedStatus?:ReadonlyMap<string,readonly number[]>, bindings:ReadonlyMap<string, ReadonlySet<number>>}}}} Contract
 * @typedef {{names:Set<string>, blocked:Set<string>, imports:Set<number>, excluded:Set<number>, local:Map<string,Array<[number, number]>>}} Scope
 */

const models = new Set(["JsonValue", "JsonArray", "JsonObject"]);
const labels = new Map([["JsonBuilder", "RULE_JSON_BUILDER"], ["JsonSerializer", "RULE_JSON_SERIALIZER"]]);
const modelCrate = "crates/proto";
const inspector = "scripts/architecture/inspector/src/";
const dependency = "reallyme_ssi_proto";

/** @param {Tokens} tokens @param {string} code */
function contains(tokens, code) {
  const expected = rustTokens(code);
  const pairs = rustTokenGroups(tokens);
  if (!pairs || !expected.length) return false;
  for (let i = 0; i < tokens.length; i++) {
    if (expected.every(({ value, literal }, j) =>
      tokens[i + j]?.value === value && tokens[i + j]?.literal === literal)) return true;
    i = pairs.get(i) ?? i;
  }
  return false;
}

/** @param {Tokens} tokens @param {string} name */
function singleModule(tokens, name, redirectsExpected = 0) {
  const pairs = rustTokenGroups(tokens);
  if (!pairs || tokens.some(t => t.value === "cfg_attr" || t.value === "macro_rules")) return false;
  let count = 0;
  for (const item of rustItems(tokens, pairs, 0, tokens.length)) {
    const index = tokens[item.item]?.value === "pub" ? item.item + 1 : item.item;
    if (tokens[index]?.value !== "mod" || tokens[index + 1]?.value !== name) continue;
    const redirects = tokens.slice(item.start, item.item).filter(t => t.value === "path");
    if (redirects.length !== redirectsExpected) return false;
    count++;
  }
  return count === 1;
}

// Both the package module and its included definitions must have been
// reproduced. A generated-looking path or a matching schema name is insufficient.
/** @param {Read} read @param {ReadonlySet<string>} generated */
function modelDefinitions(read, generated) {
  const directory = modelCrate + "/src/";
  const module = directory + "generated/buffa/identity.json.v1.mod.rs";
  const body = directory + "generated/buffa/identity.json.v1.value.rs";
  const names = new Set();
  if (!generated.has(module) || !generated.has(body)) return names;
  const root = read(directory + "lib.rs");
  const exports = read(directory + "generated.rs");
  const proto = read(modelCrate + "/proto/identity/json/v1/value.proto");
  if (!singleModule(root, "generated") || !contains(root, "pub mod generated;") ||
      !singleModule(exports, "json", 1) ||
      !contains(exports, '#[path = "generated/buffa/identity.json.v1.mod.rs"] pub mod json;') ||
      !contains(read(module), 'include!("identity.json.v1.value.rs");') ||
      !contains(proto, "package identity.json.v1;")) return names;
  const definitions = read(body);
  for (const name of models) {
    if (contains(proto, "message " + name + " {") && contains(definitions, "pub struct " + name + " {") &&
        contains(definitions, "impl ::buffa::Message for " + name + " {")) names.add(name);
  }
  return names;
}

/** @param {Tokens} tokens @param {string} keyword @param {string} name */
function itemBody(tokens, keyword, name) {
  const pairs = rustTokenGroups(tokens);
  if (!pairs) return [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.value === keyword && tokens[i + 1]?.value === name && tokens[i + 2]?.value === "{") {
      return tokens.slice(i + 3, pairs.get(i + 2));
    }
    i = pairs.get(i) ?? i;
  }
  return [];
}

/** @param {Read} read @param {ReadonlySet<string>} generated */
function inspectorLabels(read, generated) {
  const directory = inspector + "generated/";
  const entry = directory + "mod.rs";
  const module = directory + "ssi.inspection.v1.mod.rs";
  const body = directory + "ssi.inspection.v1.syntax.rs";
  const names = new Set();
  if (![entry, module, body].every(p => generated.has(p))) return names;
  const main = read(inspector + "main.rs");
  const schema = read("crates/proto/tools/inspection/ssi/inspection/v1/syntax.proto");
  const namespace = itemBody(itemBody(read(entry), "mod", "ssi"), "mod", "inspection");
  const variants = itemBody(schema, "enum", "Rule");
  const constants = itemBody(read(body), "impl", "Rule");
  if (!singleModule(main, "generated") || !contains(main, "mod generated;") ||
      !contains(main, "use generated::ssi::inspection::v1 as model;") ||
      !contains(main, "mod rust;") || !singleModule(main, "rust") ||
      !contains(namespace, 'pub mod v1 { use super::*; include!("ssi.inspection.v1.mod.rs"); }') ||
      !contains(read(module), 'include!("ssi.inspection.v1.syntax.rs");') ||
      !contains(schema, "package ssi.inspection.v1;") || !contains(schema, "enum Rule {") ||
      !contains(read(body), "pub enum Rule {")) return names;
  for (const [label, variant] of labels) {
    if (contains(variants, variant + " =") && contains(constants, "pub const " + label + ": Self = Self::" + variant + ";")) {
      names.add(label);
    }
  }
  return names;
}

/** @param {Tokens} tokens @param {number} i */
function shadow(tokens, i) {
  const before = tokens[i - 1]?.value;
  if (["as", "type", "trait", "enum", "struct", "union", "mod", "crate", "let", "const", "static", "fn"].includes(before ?? "")) return true;
  return tokens[i + 1]?.value === ":" && tokens[i + 2]?.value !== ":";
}

/** @param {Tokens} tokens @param {ReadonlySet<string>} proven */
function labelSites(tokens, proven) {
  if (!proven.size || !contains(tokens, "use crate::model::{Observation, PathFact, Rule, RustFacts, UseFact};")) return [];
  const pairs = rustTokenGroups(tokens);
  if (!pairs) return [];
  const excluded = isolatedGroups(tokens, pairs);
  const sites = [];
  for (const [i, token] of tokens.entries()) {
    if (token.value === "Rule") {
      const parameter = tokens[i - 1]?.value === ":" && tokens[i - 2]?.value !== ":";
      const imported = tokens[i - 1]?.value === "," && tokens[i - 2]?.value === "PathFact";
      if (shadow(tokens, i) || !(parameter || imported || tokens[i + 1]?.value === ":")) return [];
    }
    if (!excluded.has(i) && proven.has(token.value) && tokens[i + 1]?.value === "," &&
        tokens.slice(i - 7, i).map(t => t.value).join(" ") === "self . observation ( Rule : :") {
      sites.push({ start: i, end: i + 1 });
    }
  }
  return sites;
}

/** @param {Tokens} tokens @param {number} i @param {string} root */
function qualified(tokens, i, root) {
  return i >= 9 && !(tokens[i - 10]?.value === ":" && tokens[i - 11]?.value === ":") &&
    tokens.slice(i - 9, i).map(t => t.value).join(" ") === root + " : : generated : : json : :";
}

// Split a use tree at matching braces. A sibling in the same group can
// refer to an entirely different package or rename a different symbol.
/** @param {Tokens} tokens @param {number} start @param {number} end */
function* imports(tokens, start, end) {
  const groups = [""];
  let prefix = "";
  for (let i = start; i < end; i++) {
    const word = tokens[i]?.value;
    if (word === "{") groups.push(prefix);
    else if (word === "}") groups.pop();
    else if (word !== ",") {
      if (tokens[i + 1]?.value === ":" && tokens[i + 2]?.value === ":") {
        prefix += word + "::";
        i += 2;
        continue;
      }
      yield { index: i, prefix, name: word, alias: tokens[i + 1]?.value === "as" };
    }
    prefix = groups.at(-1) ?? "";
  }
}

/** @param {Scope} scope @param {string} name @param {number} start @param {number} end */
function localBinding(scope, name, start, end) {
  const ranges = scope.local.get(name) ?? [];
  ranges.push([start, end]);
  scope.local.set(name, ranges);
}

// Compare complete attributes, including the string literal in each feature
// predicate. Skip file attributes before walking top-level item boundaries.
/** @param {Tokens} tokens @param {number} index @param {Map<number,number>} pairs
 * @param {Scope} scope @param {string} name */
function guardedUse(tokens, index, pairs, scope, name) {
  const start = tokens.findIndex((t, i) => t.value === "[" && pairs.get(i) === index - 1);
  let first = 0;
  while (tokens[first]?.value === "#" && tokens[first + 1]?.value === "!") {
    first = (pairs.get(first + 2) ?? tokens.length) + 1;
  }
  if (start < 1 || tokens[start - 1]?.value !== "#" || tokens[start + 1]?.value !== "cfg" ||
      start > first + 1 && tokens[start - 2]?.value === "]") return;
  const guard = tokens.slice(start - 1, index);
  for (const item of rustItems(tokens, pairs, first, tokens.length)) {
    if (item.item - item.start !== guard.length || tokens[item.body]?.value !== "{") continue;
    if (!guard.every((t, n) => tokens[item.start + n]?.value === t.value &&
        tokens[item.start + n]?.literal === t.literal)) continue;
    const offset = tokens[item.item]?.value === "pub" ? (pairs.get(item.item + 1) ?? item.item) + 1 : item.item;
    if (tokens[offset]?.value === "fn") localBinding(scope, name, item.start, item.end);
  }
}

/** @param {Tokens} tokens @param {number} index @param {number} block
 * @param {Map<number,number>} pairs @param {Scope} scope @param {string} name */
function recordUse(tokens, index, block, pairs, scope, name) {
  const before = tokens[index - 1]?.value;
  if (before === "pub" || before === ")") return;
  if (before === "]") {
    if (block < 0) guardedUse(tokens, index, pairs, scope, name);
  } else if (block < 0) {
    scope.names.add(name);
  } else {
    const end = pairs.get(block);
    if (end) localBinding(scope, name, block, end);
  }
}

/** @param {Tokens} tokens @param {number} i @param {string} root @param {ReadonlySet<string>} parent
 * @param {Map<number,number>} pairs @param {Scope} scope @param {number} block */
function useTree(tokens, i, root, parent, pairs, scope, block) {
  let end = i + 1;
  while (end < tokens.length && tokens[end]?.value !== ";") end++;
  if (end === tokens.length) return;
  for (const { index, prefix, name, alias } of imports(tokens, i + 1, end)) {
    if (name === "*" || name === dependency) for (const type of models) scope.blocked.add(type);
    if (!name || !models.has(name)) continue;
    if (prefix !== root + "::generated::json::" && !(prefix === "super::" && parent.has(name))) {
      scope.blocked.add(name);
      continue;
    }
    scope.imports.add(index);
    if (!alias) recordUse(tokens, i, block, pairs, scope, name);
  }
}

// Macro arguments and inline modules have no proven ambient bindings.
// Do not promote a token in an expansion to a file-level import.
/** @param {Tokens} tokens @param {Map<number,number>} pairs */
function isolatedGroups(tokens, pairs) {
  const excluded = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const end = pairs.get(i);
    if (!end) continue;
    const prev = tokens[i - 1]?.value;
    if (prev === "!" && ["vec", "matches", "fuzz_target"].includes(tokens[i - 2]?.value ?? "") &&
        !tokens.slice(i, end).some(t => t.value === "use")) continue;
    if (prev !== "!" && prev !== "#" && tokens[i - 2]?.value !== "mod" &&
        tokens[i - 3]?.value !== "macro_rules") continue;
    for (let j = i; j <= end; j++) excluded.add(j);
    i = end;
  }
  return excluded;
}

/** @param {Tokens} tokens @param {number} index */
function genericParameter(tokens, index) {
  if (tokens[index]?.value !== "<") return false;
  if (tokens[index - 1]?.value === "impl") return true;
  return ["fn", "trait", "enum", "struct", "type", "union"].includes(tokens[index - 2]?.value ?? "");
}

/** @param {Tokens} tokens @param {string} root @param {ReadonlySet<string>} parent */
function inspect(tokens, root, parent) {
  /** @type {Scope} */
  const scope = { names: new Set(), blocked: new Set(), imports: new Set(), excluded: new Set(), local: new Map() };
  const pairs = rustTokenGroups(tokens);
  if (!pairs) {
    scope.blocked = new Set(models);
    return scope;
  }
  scope.excluded = isolatedGroups(tokens, pairs);
  let depth = 0;
  const blocks = [];
  for (const [i, { value }] of tokens.entries()) {
    if (scope.excluded.has(i)) continue;
    if (value === "<" && (depth || genericParameter(tokens, i))) depth++;
    if (value === ">" && depth) depth--;
    if (depth && models.has(value)) scope.blocked.add(value);
    if (value === "{") blocks.push(i);
    if (value === "}") blocks.pop();
    if (value === "use") {
      useTree(tokens, i, root, parent, pairs, scope, blocks.at(-1) ?? -1);
    }
    if (models.has(value) && shadow(tokens, i)) scope.blocked.add(value);
    if (value === root && shadow(tokens, i)) for (const name of models) scope.blocked.add(name);
  }
  return scope;
}

// Only literal file-scope includes share imports. In particular an import
// in a sibling module, conditional include, or unrelated crate is no proof.
/** @param {string} path @param {Tokens} tokens @param {Graph} graph */
function includes(path, tokens, graph) {
  const result = [];
  let depth = 0;
  for (const [i, token] of tokens.entries()) {
    const name = tokens[i + 3]?.literal;
    if (!depth && name?.endsWith(".rs") && token.value === "include" && tokens[i - 1]?.value !== "]" &&
        tokens[i + 1]?.value === "!" && tokens[i + 2]?.value === "(" && tokens[i + 4]?.value === ")" &&
        tokens[i + 5]?.value === ";") {
      const file = posix.join(posix.dirname(path), name);
      const parents = graph.inclusions.get(file);
      if (parents?.length === 1 && parents[0]?.parent === path) result.push(file);
    }
    if (["(", "[", "{"].includes(token.value)) depth++;
    if ([")", "]", "}"].includes(token.value)) depth--;
  }
  return result;
}

/** @param {Graph} graph @param {Read} read @param {string} path @param {string} root */
function moduleScope(graph, read, path, root) {
  const names = new Set();
  const blocked = new Set();
  for (const file of [path, ...includes(path, read(path), graph)]) {
    const result = inspect(read(file), root, new Set());
    for (const name of result.names) names.add(name);
    for (const name of result.blocked) blocked.add(name);
  }
  for (const name of blocked) names.delete(name);
  return names;
}

/** @param {Graph} graph @param {Read} read @param {string} path @param {Tokens} tokens @param {string} root */
function localScope(graph, read, path, tokens, root) {
  const edges = graph.inclusions.get(path);
  const parent = edges?.length === 1 ? edges[0]?.parent : undefined;
  const viaModule = parent && edges?.[0]?.module;
  const inherited = viaModule ? moduleScope(graph, read, parent, root) : new Set();
  const scope = inspect(tokens, root, inherited);
  const owner = parent && includes(parent, read(parent), graph).includes(path) ? parent : path;
  for (const name of moduleScope(graph, read, owner, root)) scope.names.add(name);
  return scope;
}

/** @param {Sources} sources */
function modelOwner(sources) {
  const manifest = sources.cargo().get(modelCrate);
  const pkg = manifest?.package;
  const lib = manifest?.lib;
  if (!pkg || typeof pkg !== "object" || !("name" in pkg) || pkg.name !== "reallyme-ssi-proto") return false;
  return lib === undefined || !!lib && typeof lib === "object" &&
    (!("name" in lib) || lib.name === dependency) && (!("path" in lib) || lib.path === "src/lib.rs");
}

/** @param {Sources} sources @param {Graph} graph @param {(dir:string)=>boolean} dependencyBound */
export function generatedJsonSymbols(sources, graph, dependencyBound) {
  const { trackedFiles, generated = new Set() } = sources;
  /** @type {Map<string, Tokens>} */
  const cache = new Map();
  /** @type {Read} */
  const read = file => {
    if (!trackedFiles.has(file)) return [];
    const known = cache.get(file);
    if (known) return known;
    const source = sources.readText(file);
    const tokens = Buffer.byteLength(source) <= MAX_SOURCE_BYTES ? rustTokens(source) : [];
    cache.set(file, tokens);
    return tokens;
  };
  const definitions = modelDefinitions(read, generated);
  if (definitions.size && !modelOwner(sources)) definitions.clear();
  const rules = inspectorLabels(read, generated);
  /** @param {string} path @param {Tokens} tokens @param {Contract} [contract] */
  return (path, tokens, contract) => {
    if (graph.unverified) return [];
    if (path === inspector + "rust.rs") return labelSites(tokens, rules);
    const sites = codecSites({ path, graph, read, generated }, tokens, contract, sources);
    if (!definitions.size || !tokens.some(t => definitions.has(t.value))) return sites;
    let dir = posix.dirname(path);
    while (dir !== "." && !sources.cargo().has(dir)) dir = posix.dirname(dir);
    if (dir !== modelCrate && !dependencyBound(dir)) return sites;
    const root = dir === modelCrate ? "crate" : dependency;
    const scope = localScope(graph, read, path, tokens, root);
    for (const [i, { value }] of tokens.entries()) {
      if (!definitions.has(value) || scope.blocked.has(value) || scope.excluded.has(i) || tokens[i - 1]?.value === ".") continue;
      const qualifiedPath = tokens[i - 1]?.value === ":" && tokens[i - 2]?.value === ":";
      const local = scope.local.get(value)?.some(([start, end]) => start < i && i < end);
      if (scope.imports.has(i) || (qualifiedPath ? qualified(tokens, i, root) : scope.names.has(value) || local)) {
        sites.push({ start: i, end: i + 1 });
      }
    }
    return sites;
  };
}

/** @param {Parameters<typeof jsonInspections>[0]} context @param {Tokens} tokens
 * @param {Contract | undefined} contract @param {Sources} sources */
function codecSites(context, tokens, contract, sources) {
  if (!contract) return [];
  const sites = [];
  if (tokens.some(t => ["serde_json", "JsonValue", "Deserializer", "Serializer"].includes(t.value))) {
    for (const start of contract.visibility?.native.borrowedStatus?.get(context.path) ?? []) {
      if (tokens[start]?.value === "JsonValue") sites.push({ start, end: start + 1 });
    }
    sites.push(...verificationJson(context, tokens, contract.references, sources));
    sites.push(...jsonInspections(context, tokens, contract.references, nativeHarness(context, sources)));
  }
  if (tokens.some(t => t.value === "parse_json" || t.value === "to_json") &&
      contract.references.hasSerde(context.path)) {
    const bindings = contract.visibility?.native.bindings.get(context.path);
    sites.push(...documentDelegation(context, tokens, bindings));
  }
  return sites;
}

/** @param {unknown} input @returns {input is Readonly<Record<string, unknown>>} */
function table(input) {
  return !!input && typeof input === "object" && !Array.isArray(input);
}

/** @param {unknown} item */
function registryVersion(item) {
  if (typeof item === "string") return item.length > 0;
  return table(item) && typeof item.version === "string" && item.version.length > 0 &&
    Object.keys(item).every(key => ["version", "features", "default-features"].includes(key));
}

/** @param {unknown} target @param {unknown} workspace @param {string} name */
function nativeDependency(target, workspace, name) {
  if (!table(target) || Object.keys(target).length !== 1 || !table(workspace)) return false;
  const native = target['cfg(not(target_arch = "wasm32"))'];
  if (!table(native) || !table(native.dependencies) || !table(workspace.dependencies)) return false;
  const spec = native.dependencies[name];
  if (!table(spec) || spec.workspace !== true || !registryVersion(workspace.dependencies[name])) return false;
  return name === "serde_json"
    ? spec.optional === true && Object.keys(spec).length === 2
    : Object.keys(spec).length === 1;
}

/** @param {Sources} sources @param {string} directory */
function nativeManifest(sources, directory) {
  const manifests = sources.cargo();
  const owner = manifests.get(directory);
  if (!owner?.package || owner.lib || owner.dependencies || owner.workspace) return false;
  const features = owner.features;
  if (!table(features)) return false;
  const harness = features["oidf-conformance-harness"];
  if (!Array.isArray(harness) || !harness.includes("dep:serde_json")) return false;
  for (let dir = directory; ; dir = posix.dirname(dir)) {
    const manifest = manifests.get(dir);
    if (manifest?.patch || manifest?.replace || sources.trackedFiles.has(posix.join(dir, ".cargo/config")) ||
        sources.trackedFiles.has(posix.join(dir, ".cargo/config.toml"))) return false;
    if (dir === ".") break;
    if (manifest?.workspace) return false;
  }
  return ["serde_json", "zeroize"].every(name => nativeDependency(owner.target, manifests.get(".")?.workspace, name));
}

// Target dependencies cannot establish crate-wide availability. Follow
// just the guarded harness edge and its literal private module declaration.
/** @param {Parameters<typeof jsonInspections>[0]} context @param {Sources} sources */
function nativeHarness({ path, graph, read }, sources) {
  if (!path.endsWith("/src/strict_json_value.rs")) return false;
  const src = posix.dirname(path);
  const harness = posix.join(src, "serve_oidf_wallet_harness.rs");
  const root = posix.join(src, "lib.rs");
  const parents = graph.inclusions.get(path);
  const route = graph.inclusions.get(harness);
  if (parents?.length !== 1 || !parents[0]?.relocated || parents[0].parent !== harness ||
      route?.length !== 1 || route[0]?.parent !== root) return false;
  return singleModule(read(root), "serve_oidf_wallet_harness") &&
    contains(read(root), '#[cfg(all(not(target_arch = "wasm32"), feature = "oidf-conformance-harness"))] mod serve_oidf_wallet_harness;') &&
    singleModule(read(harness), "strict_json_value", 1) &&
    contains(read(harness), '#[path = "strict_json_value.rs"] mod strict_json_value;') &&
    nativeManifest(sources, posix.dirname(src));
}
